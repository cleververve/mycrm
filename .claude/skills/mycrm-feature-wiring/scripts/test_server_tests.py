"""Проверка server_tests.py на подставных docker и cargo: python3 test_server_tests.py. Настоящих контейнеров и сборки не трогает."""
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name('server_tests.py')
# Контейнер — папка с файлами label, state, mark; psql понимает лишь то, что спрашивает скрипт.
DOCKER = r'''#!/usr/bin/env python3
import os, re, shutil, sys
from pathlib import Path
D, a = Path(os.environ['FAKE']) / 'containers', sys.argv[1:]
with open(D.parent / 'docker.log', 'a') as f: f.write(' '.join(a)[:300] + '\n')
def value(flag): return a[a.index(flag) + 1]
if a[0] == 'ps':
    kind, _, want = value('--filter').partition('=')
    for c in sorted(D.iterdir()):
        label = (c / 'label').read_text()
        made = (c / 'made').read_text()
        if kind == 'name' and want == f'^{c.name}$': print((c / 'state').read_text(), label, made, sep='\t')
        if kind == 'label' and label: print(c.name, label, sep='\t')
elif a[0] == 'run':
    c = D / value('--name'); c.mkdir(); (c / 'label').write_text(value('--label').partition('=')[2]); (c / 'state').write_text('running')
    (c / 'made').write_text(a[a.index('--label', a.index('--label') + 1) + 1].partition('=')[2])
elif a[0] == 'port': print('127.0.0.1:' + ('1111' if a[1].endswith('-api') else '2222'))
elif a[0] == 'rm': [shutil.rmtree(D / c) for c in a[3:]]
elif a[3] == 'psql':
    c, text = D / a[2], ' '.join(a)
    if 'shobj_description' in text: print((c / 'mark').read_text() if (c / 'mark').exists() else '')
    if 'DROP DATABASE' in text: (c / 'mark').unlink(missing_ok=True); open(c / 'rebuilt', 'a').write('x')
    script = '' if '-c' in a else sys.stdin.read()
    if 'gexec' in script: open(c / 'swept', 'a').write('x')
    if value('-d') == 'template1':
        (c / 'script').write_text(script)
        if 'BAD' in script: sys.exit('ERROR: syntax error at or near "BAD"')
    if m := re.search(r"COMMENT ON DATABASE template1 IS '(\w+)'", text): (c / 'mark').write_text(m[1])
'''
CARGO = r'''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
D = Path(os.environ['FAKE'])
if (D / 'messages').exists():
    print((D / 'messages').read_text()); sys.exit((D / 'stderr').read_text() if (D / 'stderr').exists() else 101)
if (D / 'broken').exists():
    print(json.dumps({'reason': 'compiler-message', 'message': {'level': 'error', 'rendered': 'error[E0425]: cannot find value `x`'}})); sys.exit(101)
print(json.dumps({'reason': 'compiler-artifact', 'target': {'name': 'serde', 'kind': ['lib']}, 'profile': {'test': False}, 'executable': None}))
print(json.dumps({'reason': 'compiler-artifact', 'target': {'name': 'mycrm-server', 'kind': ['bin']}, 'profile': {'test': False}, 'executable': '/bin/false'}))
for name, kind in json.loads((D / 'binaries').read_text()):
    print(json.dumps({'reason': 'compiler-artifact', 'target': {'name': name, 'kind': [kind]}, 'profile': {'test': True}, 'executable': str(D / 'bin' / f'{name}-{kind}')}))
print('{"reason": "build-finished", "success": true}')
'''
# Бинарник: тесты и их судьба — в соседнем файле.
BINARY = r'''#!/usr/bin/env python3
import json, os, sys, time
tests = json.loads(open(__file__ + '.json').read())
if '--list' in sys.argv: [print(t + ': test') for t in tests]; print('b: benchmark'); sys.exit()
names = [a for a in sys.argv[1:] if not a.startswith('--')]; everything = '--include-ignored' in sys.argv
with open(os.environ['FAKE'] + '/ran', 'a') as f: f.write(' '.join([os.path.basename(__file__), os.environ['DATABASE_URL'].split(':')[3][:4], os.environ.get('RUST_MIN_STACK', '-'), *names]) + '\n')
open(os.environ['FAKE'] + '/answers', 'a').write(os.environ.get('CRM_ANSWERS', '-'))
fate = [tests[n] for n in names]
if 'overflow' in fate: print("thread 'x' has overflowed its stack"); sys.stdout.flush(); os.abort()
bad = [n for n in names if tests[n] in ('fail', 'mute')]; skipped = 0 if everything else fate.count('ignored')
if 'child' in fate: import subprocess; open(os.environ['FAKE'] + '/grandchild', 'w').write(str(subprocess.Popen(['sleep', '60']).pid)); open(os.environ['FAKE'] + '/pid', 'w').write(str(os.getpid())); time.sleep(60)
if 'quit' in fate: print('test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.1s'); sys.exit(0)
if 'late' in fate: print(f'test result: ok. {len(names)} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.1s'); sys.exit(101)
[print(f'test {n} ... FAILED') for n in bad]
if bad:
    print('\nfailures:\n'); [print(f"---- {n} stdout ----\n\nthread '{n}' panicked at tests/api.rs:1:1:\nassertion failed: {n}\n\n") for n in bad if tests[n] == 'fail']
    print('\nfailures:\n' + '\n'.join('    ' + n for n in bad) + '\n')
print(f"test result: {'FAILED' if bad else 'ok'}. {len(names) - len(bad) - skipped} passed; {len(bad)} failed; {skipped} ignored; 0 measured; 3 filtered out; finished in 0.1s")
sys.exit(101 if bad else 0)
'''


class ServerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='server-tests-')
        self.addCleanup(temporary.cleanup)
        self.dir = Path(temporary.name).resolve()
        self.tree, self.fake = self.dir / 'tree', self.dir / 'fake'
        for folder in ('tree/server/tests', 'tree/migrations', 'tree/.cargo', 'fake/containers', 'fake/bin', 'path'):
            (self.dir / folder).mkdir(parents=True)
        (self.tree / 'server/Cargo.toml').write_text('')
        (self.tree / '.cargo/config.toml').write_text('[env]\nRUST_MIN_STACK = "8388608"\n')
        (self.tree / 'migrations/0001_first.sql').write_text("SELECT 'one'")
        (self.tree / "migrations/0002_it's.sql").write_text('SELECT 2; -- конец без перевода строки')
        self.program(self.dir / 'path/docker', DOCKER)
        self.program(self.dir / 'path/cargo', CARGO)
        self.env = {**os.environ, 'PATH': f"{self.dir / 'path'}:{os.environ['PATH']}", 'FAKE': str(self.fake), 'RUST_BACKTRACE': '1'}
        self.binaries = {}
        self.binary('api', 'test', {f'api_{i}': 'ok' for i in range(9)})
        self.binary('mycrm_server', 'lib', {'rules::tests::adds': 'ok', 'later': 'ignored'})
        self.binary('schema', 'test', {'empty_base': 'ok'})

    def program(self, path, text):
        path.write_text(text)
        path.chmod(0o755)

    def binary(self, name, kind, tests):
        self.binaries[name, kind] = tests
        if kind == 'test':
            (self.tree / f'server/tests/{name}.rs').touch()
        self.program(self.fake / f'bin/{name}-{kind}', BINARY)
        (self.fake / f'bin/{name}-{kind}.json').write_text(json.dumps(tests))
        (self.fake / 'binaries').write_text(json.dumps(list(self.binaries)))

    def command(self, *args):
        return [sys.executable, '-B', str(SCRIPT), '--tree', str(self.tree), *args]

    def go(self, *args, code, error=None):
        done = subprocess.run(self.command(*args), env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(done.returncode, code, done.stdout + done.stderr)
        self.assertIn(error, done.stderr) if error else self.assertEqual(done.stderr, '')
        return done.stdout

    def ran(self):
        file = self.fake / 'ran'
        lines = [line.split() for line in file.read_text().splitlines()] if file.exists() else []
        file.unlink(missing_ok=True)
        return lines

    def container(self, kind):
        [found] = (self.fake / 'containers').glob(f'mycrm-tests-*-{kind}')
        return found

    def test_everything_runs_once_and_on_its_own_base(self):
        out = self.go(code=0)
        self.assertIn('api: прошло 9, упало 0, пропущено 0', out)
        self.assertIn('mycrm_server (lib): прошло 1, упало 0, пропущено 1', out)
        self.assertIn('Итог: всё прошло', out)
        ran = self.ran()
        self.assertEqual(sorted(t for line in ran for t in line[3:]), sorted(t for tests in self.binaries.values() for t in tests))
        # api — четырьмя частями на базе с миграциями, остальное — на обычной; переменные .cargo/config.toml доходят.
        self.assertEqual([(line[0], line[1]) for line in sorted(ran)], [('api-test', '1111')] * 4 + [('mycrm_server-lib', '2222'), ('schema-test', '2222')])
        self.assertEqual({line[2] for line in ran}, {'8388608'})

    def test_only_the_named_tests(self):
        self.go('api_3', 'adds', code=0)
        self.assertEqual(sorted(t for line in self.ran() for t in line[3:]), ['api_3', 'rules::tests::adds'])
        self.assertIn('таких тестов нет: api_33', self.go('api_3', 'api_33', code=2))
        self.assertEqual(self.ran(), [])

    def test_the_samples_of_answers_are_rewritten_only_when_asked(self):
        self.binary('api', 'test', {'answers::quote': 'ok', 'answers::report': 'ok', 'no_answers': 'ok'})
        self.env['CRM_ANSWERS'] = 'write'
        self.go(code=0)
        self.assertEqual({*(self.fake / 'answers').read_text()}, {'-'})
        self.ran()
        (self.fake / 'answers').unlink()
        subprocess.run(['git', 'init', '-q', self.tree], check=True)
        (self.tree / 'tests/answers').mkdir(parents=True)
        (self.tree / 'tests/answers/quote.ts').touch()
        out = self.go('--answers', code=0)
        self.assertIn('новые:\ntests/answers/quote.ts', out)
        self.assertIn('Итог: образцы переписаны', out)
        self.assertEqual(sorted(t for line in self.ran() for t in line[3:]), ['answers::quote', 'answers::report'])
        self.assertEqual((self.fake / 'answers').read_text(), 'write' * 2)
        self.go('--answers', 'api_3', code=2, error='без имён')

    def test_the_shares_are_everything_once(self):
        everything = sorted(t for tests in self.binaries.values() for t in tests)
        for shares in (2, 3):
            parts = []
            for i in range(shares):
                self.assertIn(f'доля {i + 1}/{shares} прошла', self.go('--share', f'{i + 1}/{shares}', code=0))
                parts.append([t for line in self.ran() for t in line[3:]])
            self.assertEqual(sorted(t for part in parts for t in part), everything)
            self.assertLessEqual(max(map(len, parts)) - min(map(len, parts)), 1)
        for wrong in ('0/3', '4/3', '3'):
            self.go('--share', wrong, code=2, error='доля — вида 1/3')
        self.assertEqual(self.ran(), [])

    def test_the_database_is_the_one_of_compose(self):
        compose = (SCRIPT.parents[4] / 'compose.yaml').read_text()
        self.assertEqual(re.findall(r'image: (\S+)', compose), re.findall(r"^IMAGE = '(.+)'$", SCRIPT.read_text(), re.M))

    def test_failures_are_shown_with_the_reason(self):
        self.binary('api', 'test', {f'api_{i}': 'fail' if i in (2, 3, 7) else 'ok' for i in range(9)})
        out = self.go(code=1)
        self.assertIn('api: прошло 6, упало 3', out)
        for i in (2, 3, 7):
            self.assertIn(f'assertion failed: api_{i}\n', out)
        self.assertIn('ЕСТЬ УПАВШИЕ', out)
        out = self.go('--show', '1', code=1)
        self.assertEqual(out.count('УПАЛ api'), 1)
        self.assertIn('…и ещё 2', out)

    def test_a_crash_is_not_a_silence(self):
        self.binary('schema', 'test', {'empty_base': 'overflow'})
        out = self.go(code=1)
        self.assertIn('ОБОРВАН schema', out)
        self.assertIn('has overflowed its stack', out)
        # Итог есть, но не о том, что просили; итог хороший, а код — нет.
        for fate, said in (('quit', 'итог есть у 0 из 1'), ('late', 'код 101, а упавших 0')):
            self.binary('schema', 'test', {'empty_base': fate})
            self.assertIn(said, self.go(code=1))
        self.binary('schema', 'test', {'empty_base': 'mute'})
        self.assertIn('УПАЛ schema empty_base', self.go(code=1))

    def test_green_means_that_the_tests_ran(self):
        self.go('--parts', '0', code=2, error='--parts')
        # Названный тест выполняется, даже помеченный ignore; прогон из одних пропущенных — не успех.
        self.assertIn('mycrm_server (lib): прошло 1', self.go('later', code=0))
        self.binary('api', 'test', {'slow': 'ignored'})
        self.binary('mycrm_server', 'lib', {'later': 'ignored'})
        self.binary('schema', 'test', {})
        self.assertIn('ни один тест не выполнен', self.go(code=2))
        self.binary('api', 'test', {})
        self.binary('mycrm_server', 'lib', {})
        self.assertIn('нет ни одного теста', self.go(code=2))
        (self.tree / 'server/tests/lost.rs').touch()
        self.assertIn('cargo не собрал наборы tests/: lost', self.go(code=2))
        # Сбой самого скрипта — не «есть упавшие».
        self.program(self.dir / 'path/cargo', '#!/bin/sh\necho "{oops"\n')
        self.assertIn('ПРОГОНА НЕ БЫЛО: JSONDecodeError', self.go(code=2))

    def test_the_tree_is_named(self):
        for args in (['init', '-qb', 'mc-1'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x', '--allow-empty']):
            subprocess.run(['git', '-C', self.tree, *args], check=True)
        out = self.go(code=0)
        self.assertEqual(out.count(f'{self.tree}, ветка mc-1 '), 2)
        self.assertIn('незакоммиченных файлов: 3', out)

    def test_code_that_does_not_build_runs_nothing(self):
        self.go(code=0)
        self.ran()
        # Прежние бинарники на месте и прошли бы.
        (self.fake / 'broken').touch()
        self.assertIn('error[E0425]', self.go(code=2))
        self.assertEqual(self.ran(), [])

    def test_the_source_of_a_closed_dependency_is_not_shown(self):
        # Журнал CI публичный, а rustc цитирует и исходник закрытой git-зависимости: в самом месте, в примечании, в раскрытом макросе.
        theirs = {'file_name': '/home/x/.cargo/git/checkouts/flowman-1/29fe74d/src/lib.rs', 'line_start': 7, 'column_start': 1, 'expansion': None}
        ours = {'file_name': 'src/flows.rs', 'line_start': 12, 'column_start': 5, 'expansion': None}

        def said(spans, children=(), package='path+file:///x/server#mycrm-server@0.1.0'):
            message = {'level': 'error', 'code': {'code': 'E0308'}, 'message': 'mismatched types', 'spans': spans, 'children': list(children), 'rendered': 'error: mismatched types\n7 | fn secret()\n'}
            (self.fake / 'messages').write_text(json.dumps({'reason': 'compiler-message', 'package_id': package, 'message': message}))
            return self.go(code=2)
        self.assertIn('fn secret()', said([ours]))  # свой код показывается, как был
        note = {'level': 'note', 'message': 'defined here', 'code': None, 'children': [], 'rendered': None}
        for spans, children in (([ours, theirs], []), ([ours], [{**note, 'spans': [theirs]}]), ([ours], [{**note, 'spans': [], 'children': [{**note, 'spans': [theirs]}]}]),
                                ([{**ours, 'expansion': {'span': ours, 'def_site_span': theirs, 'macro_decl_name': 'm!'}}], [])):
            out = said(spans, children)
            self.assertNotIn('secret', out)
            self.assertIn('error[E0308]: mismatched types\n  --> src/flows.rs:12:5\n', out)
            self.assertNotIn('lib.rs', out)
        self.assertNotIn('secret', said([ours], package='git+https://example.com/closed.git?rev=1#closed@0.1.0'))
        # То, что cargo пишет мимо сообщений rustc.
        (self.fake / 'messages').write_text('')
        for text, shown in (('error: failed to parse manifest at `/home/x/.cargo/git/checkouts/flowman-1/29fe74d/Cargo.toml`\n7 | secret = 1', False),
                            ('error: failed to run custom build command for `closed v0.1.0 (https://example.com/closed.git?rev=1#1)`\n--- stderr\nsecret', False),
                            ('error: linking failed\nsecret', True)):
            (self.fake / 'stderr').write_text(text)
            out = self.go(code=2)
            self.assertIn(text.split('\n')[0], out)
            self.assertEqual('secret' in out, shown)

    def test_the_template_follows_the_migrations(self):
        self.go(code=0)
        script = (self.container('api') / 'script').read_text()
        self.assertIn("VALUES (2, 'it''s', now(), true", script)
        self.assertIn('перевода строки\n;INSERT', script)
        self.assertIn(hashlib.sha384(b"SELECT 'one'").hexdigest(), script)
        self.assertEqual(script.count('BEGIN;'), 2)
        self.assertFalse((self.container('plain') / 'script').exists())
        self.go(code=0)
        self.assertEqual((self.container('api') / 'rebuilt').read_text(), 'x')
        (self.tree / 'migrations/0001_first.sql').write_text('BAD')
        # Недостроенный шаблон не принимается за готовый — ни с той же миграцией, ни с прежней.
        self.assertIn('syntax error', self.go(code=2))
        self.assertIn('syntax error', self.go(code=2))
        (self.tree / 'migrations/0001_first.sql').write_text("SELECT 'one'")
        self.go(code=0)
        self.assertEqual((self.container('api') / 'rebuilt').read_text(), 'xxxx')

    def test_containers_belong_to_the_tree(self):
        self.go(code=0)
        said = (self.fake / 'docker.log').read_text()
        self.assertEqual(said.count('-p 127.0.0.1::5432 '), 2)
        self.assertIn('pg_isready -q -h 127.0.0.1', said)
        self.assertEqual({(c / 'swept').read_text() for c in (self.fake / 'containers').iterdir()}, {'x'})

        def stranger(name, label):
            folder = self.fake / 'containers' / name
            folder.mkdir()
            for file, text in (('label', label), ('state', 'running'), ('made', '')):
                (folder / file).write_text(text)
        stranger('mycrm-db-1', '')
        stranger('mycrm-tests-near-api', str(self.dir))
        stranger('mycrm-tests-gone-api', str(self.dir / 'gone'))
        # Остановленный и заведённый с другими настройками — заново: данные в них одноразовые.
        for file, text in (('state', 'exited'), ('made', 'old')):
            (self.container('plain') / file).write_text(text)
            self.go(code=0)
            self.assertNotEqual((self.container('plain') / file).read_text(), text)
        (self.container('plain') / 'label').write_text(str(self.dir))
        self.assertIn('не этого дерева', self.go(code=2))
        self.assertIn('Убрано контейнеров: 2', self.go('--down', code=0))
        left = sorted(c.name for c in (self.fake / 'containers').iterdir())
        self.assertEqual((len(left), left[0], left[-1]), (3, 'mycrm-db-1', 'mycrm-tests-near-api'))
        said = (self.fake / 'docker.log').read_text()
        self.assertNotIn('mycrm-db-1', said)
        self.assertEqual([line for line in said.splitlines() if line.startswith('rm') and not line.startswith('rm -f -v ')], [])

    def test_one_run_at_a_time_and_nothing_left_behind(self):
        self.binary('schema', 'test', {'empty_base': 'child'})
        for number in (signal.SIGTERM, signal.SIGKILL, signal.SIGINT):
            p = subprocess.Popen(self.command(), env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            pid = self.fake / 'pid'
            deadline = time.monotonic() + 20
            while not (pid.exists() and pid.read_text()) and time.monotonic() < deadline:
                time.sleep(0.05)
            child = int(pid.read_text())
            grandchild = int((self.fake / 'grandchild').read_text())
            self.addCleanup(subprocess.run, ['kill', str(grandchild)], capture_output=True)
            self.assertIn('уже идёт', self.go(code=2))
            self.assertIn('уже идёт', self.go('--down', code=2))
            p.send_signal(number)
            self.assertNotEqual(p.wait(10), 0)
            deadline = time.monotonic() + 5
            while Path(f'/proc/{child}').exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertFalse(Path(f'/proc/{child}').exists(), number)
            if number != signal.SIGKILL:  # убитому скрипту завершить внуков нечем: их базы снимет следующий прогон
                self.assertFalse(Path(f'/proc/{grandchild}').exists(), number)
            pid.unlink()


if __name__ == '__main__':
    unittest.main()
