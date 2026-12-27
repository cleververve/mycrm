"""Проверка check_migrations.py на своём маленьком репозитории: python3 test_check_migrations.py."""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name('check_migrations.py')


class CheckMigrationsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.repo = Path(folder.name)
        self.git('init', '-qb', 'main')
        (self.repo / 'migrations').mkdir()
        self.write('0001_first', 'one')
        self.write('0003_third', 'three')
        self.base = self.commit()

    def git(self, *args):
        return subprocess.run(['git', '-C', self.repo, '-c', 'user.name=t', '-c', 'user.email=t@t', *args], check=True, capture_output=True, text=True).stdout.strip()

    def write(self, name, text):
        (self.repo / f'migrations/{name}.sql').write_text(text)

    def commit(self):
        self.git('add', '-A')
        self.git('commit', '-qm', 'x')
        return self.git('rev-parse', 'HEAD')

    def check(self, code, *args, base=None):
        done = subprocess.run([sys.executable, '-B', SCRIPT, base or self.base, *args], cwd=self.repo, capture_output=True, text=True)
        self.assertEqual((done.returncode, done.stderr), (code, ''), done.stdout)
        return done.stdout

    def test_new_migrations_go_after_the_old_ones(self):
        self.assertIn('новых: 0', self.check(0))
        self.write('0004_fourth', 'four')
        self.write('0006_sixth', 'six')
        self.commit()
        self.assertIn('Миграций: 4, новых: 2, нарушений: 0', self.check(0))

    def test_a_changed_migration_is_named(self):
        self.write('0001_first', 'one ')
        self.commit()
        # Правка, спрятанная за следующим коммитом, тоже видна.
        self.write('0004_fourth', 'four')
        self.commit()
        self.assertIn('::error file=migrations/0001_first.sql::migrations/0001_first.sql: изменена', self.check(1))
        self.assertIn('изменена', self.check(1, '--merged'))

    def test_a_removed_or_renamed_migration_is_named(self):
        (self.repo / 'migrations/0003_third.sql').rename(self.repo / 'migrations/0004_third.sql')
        self.commit()
        out = self.check(1)
        self.assertIn('migrations/0003_third.sql: удалена или переименована', out)
        self.assertIn('нарушений: 1', out)

    def test_numbers(self):
        self.write('0002_second', 'two')
        self.commit()
        self.assertIn('::error file=migrations/0002_second.sql::migrations/0002_second.sql: номер не больше последнего в main (0003)', self.check(1))
        # Уже слитую переименовать нельзя: её могла применить база.
        self.assertIn('::warning file=migrations/0002_second.sql', self.check(0, '--merged'))
        self.write('0004_a', 'a')
        self.write('0004_b', 'b')
        self.write('5-c', 'c')
        self.commit()
        out = self.check(1, '--merged')
        self.assertIn('migrations/0004_b.sql: номер уже занят: migrations/0004_a.sql', out)
        self.assertIn('migrations/5-c.sql: имя не вида', out)

    def test_a_name_that_git_would_quote(self):
        self.write('0004_счета', 'four')
        base = self.commit()
        self.assertIn('Миграций: 3, новых: 0', self.check(0, base=base))
        self.write('0004_счета', 'changed')
        self.commit()
        self.assertIn('migrations/0004_счета.sql: изменена', self.check(1, base=base))

    def test_nothing_to_compare_with_is_not_a_success(self):
        self.assertIn('сравнить не с чем', self.check(2, base='0' * 40))


if __name__ == '__main__':
    unittest.main()
