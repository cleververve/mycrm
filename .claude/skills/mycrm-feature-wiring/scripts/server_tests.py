#!/usr/bin/env python3
"""Полный прогон тестов сервера mycrm: сборка, все бинарники, итог по строке на каждый.

  server_tests.py                 всё: 6 минут, на перегруженной машине до 12; запускать в фоне
  server_tests.py <имя теста>…    только названные (полное имя или его последняя часть), и помеченные ignore
  server_tests.py --share 1/3     доля: доли вместе — все тесты по одному разу; так их делит CI (docs/ci.md)
  server_tests.py --answers       переписать образцы ответов tests/answers нынешними ответами сервера; что изменилось — в конце вывода
  server_tests.py --down          убрать контейнеры этого дерева

Быстро он идёт потому, что миграции стоят уже в шаблоне базы: тест получает готовую копию, а не применяет их заново.
Поэтому тест с `migrations = false`, которому нужна пустая база, — в schema.rs, а не в api.rs.
Postgres свой у каждого дерева, два контейнера: база разработки и прогоны соседей не задеты. Не собралось — прогона нет.
Проверяется дерево, где лежит скрипт, а не текущая папка: оно названо в первой строке и в итоге.
Коды возврата: 0 — всё прошло, 1 — есть упавшие, 2 — прогон не состоялся.
"""
import argparse
import ctypes
import fcntl
import hashlib
import itertools
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import tomllib
from pathlib import Path

IMAGE = 'postgres:16-alpine'
# Данные временные: надёжность записи не нужна. С jit связанные списки считаются минуту вместо секунд.
SETTINGS = {'fsync': 'off', 'jit': 'off', 'full_page_writes': 'off', 'synchronous_commit': 'off', 'max_connections': '200', 'shared_buffers': '256MB'}
LABEL = 'mycrm.server-tests'
ANSWERS = 'answers::'  # тесты, которые сверяют ответы с образцами (server/tests/api/answers.rs)
SHARED = 'api'  # самый большой набор: идёт частями на шаблоне с миграциями
RESULT = re.compile(r'^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;', re.M)


class Refused(Exception):
    """Прогон не состоялся."""


CHILDREN = set()


def child(command, **more):
    """Сборка и тесты — своей группой: прерванный прогон завершает её целиком (`stop`), а убитый — хотя бы сам процесс."""
    process = subprocess.Popen([str(c) for c in command], stdin=subprocess.DEVNULL, start_new_session=True,
                               preexec_fn=lambda: ctypes.CDLL(None).prctl(1, signal.SIGKILL), **more)
    CHILDREN.add(process)
    return process


def stop():
    for process in list(CHILDREN):
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def run(*command, what, **more):
    done = subprocess.run([str(c) for c in command], capture_output=True, text=True, **more)
    if done.returncode:
        raise Refused(f'{what}: {(done.stderr or done.stdout).strip()[-1500:]}')
    return done.stdout


CLOSED = '/git/checkouts/'  # исходники git-зависимостей у cargo: репозиторий flowman закрытый, а журнал CI виден всем


def closed(node):
    """Ведёт ли хоть одно место сообщения rustc — с примечаниями и раскрытыми макросами — в закрытый исходник."""
    if isinstance(node, dict):
        return CLOSED in str(node.get('file_name')) or any(closed(value) for value in node.values())
    return isinstance(node, list) and any(closed(value) for value in node)


def rendered(message):
    """Ошибка сборки, как её показать: rustc цитирует и чужой исходник, поэтому тогда — только текст и место в своём коде."""
    said = message['message']
    if not closed(said) and not message.get('package_id', '').startswith('git+'):
        return said['rendered']
    code = f"[{said['code']['code']}]" if said.get('code') else ''
    places = [f"  --> {s['file_name']}:{s['line_start']}:{s['column_start']}" for s in said['spans'] if CLOSED not in s['file_name']]
    return '\n'.join([f"error{code}: {said['message']}", *places, '  (исходник закрытой зависимости не показан: полностью — cargo build на своём компьютере)\n'])


def build_log(text):
    """Конец журнала cargo; его ошибка в закрытой зависимости — без подробностей: в них бывают строки её файлов."""
    if CLOSED not in text and not re.search(r'build command for `[^`]*\(https?:', text):
        return text
    return '\n'.join(line for line in text.splitlines() if line.startswith('error'))


class Postgres:
    """Контейнер этого дерева: `api` — с миграциями в template1, `plain` — обычный."""

    def __init__(self, tree, kind):
        self.name = f'mycrm-tests-{hashlib.sha256(str(tree).encode()).hexdigest()[:8]}-{kind}'
        self.tree = str(tree)

    def psql(self, *commands, script=None, database='postgres'):
        shown = [part for command in commands for part in ('-c', command)]
        return run('docker', 'exec', '-i', self.name, 'psql', '-qAtX', '-v', 'ON_ERROR_STOP=1', '-U', 'mycrm', '-d', database, *shown,
                   what=f'база {self.name}', input=script).strip()

    def up(self):
        options = [part for name, value in SETTINGS.items() for part in ('-c', f'{name}={value}')]
        made = hashlib.sha256(' '.join([IMAGE, *options]).encode()).hexdigest()[:12]
        shown = f'{{{{.State}}}}\t{{{{.Label "{LABEL}"}}}}\t{{{{.Label "{LABEL}.made"}}}}'
        found = run('docker', 'ps', '-a', '--filter', f'name=^{self.name}$', '--format', shown, what='docker').strip()
        if found and found.split('\t')[1:2] != [self.tree]:
            raise Refused(f'контейнер {self.name} — не этого дерева')
        if found != f'running\t{self.tree}\t{made}':
            if found:  # остановленный мог быть испорчен сбоем питания (fsync выключен), а данные в нём одноразовые
                run('docker', 'rm', '-f', '-v', self.name, what=f'контейнер {self.name}')
            run('docker', 'run', '-d', '--name', self.name, '--label', f'{LABEL}={self.tree}', '--label', f'{LABEL}.made={made}', '-e', 'POSTGRES_USER=mycrm', '-e', 'POSTGRES_PASSWORD=mycrm',
                '-e', 'POSTGRES_DB=mycrm', '-p', '127.0.0.1::5432', IMAGE, *options, what=f'контейнер {self.name}')
        deadline = time.monotonic() + 90
        # По сокету ответил бы и временный сервер, который образ поднимает на время заведения базы.
        while subprocess.run(['docker', 'exec', self.name, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'mycrm', '-d', 'mycrm'], capture_output=True).returncode:
            if time.monotonic() > deadline:
                raise Refused(f'база {self.name} не ответила за 90 с; завести заново — --down и повторить')
            time.sleep(0.3)
        port = run('docker', 'port', self.name, '5432', what=f'порт {self.name}').split()[0].rsplit(':', 1)[1]
        self.url = f'postgres://mycrm:mycrm@127.0.0.1:{port}/mycrm'
        # Базы прерванного прогона: их ещё может держать процесс, запущенный тестом.
        self.psql(script="SELECT format('DROP DATABASE %I WITH (FORCE)', datname) FROM pg_database WHERE starts_with(datname, '_sqlx_test_') \\gexec\n")

    def migrated(self, folder):
        """template1 со всеми миграциями и журналом sqlx. Отпечаток ставится последним: недостроенный шаблон соберётся заново."""
        files = sorted(folder.glob('*.sql'))
        script = ['CREATE TABLE _sqlx_migrations (version BIGINT PRIMARY KEY, description TEXT NOT NULL, installed_on TIMESTAMPTZ NOT NULL DEFAULT now(), '
                  'success BOOLEAN NOT NULL, checksum BYTEA NOT NULL, execution_time BIGINT NOT NULL);']
        for file in files:
            version, title = file.stem.split('_', 1)
            text = file.read_bytes().decode()  # как есть: сумму sqlx считает по байтам
            title = title.replace('_', ' ').replace("'", "''")
            begin, commit = ('', '') if text.startswith('-- no-transaction') else ('BEGIN;', 'COMMIT;')
            script.append(f"{begin}\n{text}\n;INSERT INTO _sqlx_migrations VALUES ({int(version)}, '{title}', now(), true, "
                          f"'\\x{hashlib.sha384(text.encode()).hexdigest()}', 0);\n{commit}")
        script = '\n'.join(script)
        mark = hashlib.sha256(script.encode()).hexdigest()
        known = "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = 'template1'"
        if self.psql(known) == mark:
            return
        self.psql("UPDATE pg_database SET datistemplate = false WHERE datname = 'template1'", 'DROP DATABASE IF EXISTS template1 WITH (FORCE)',
                  'CREATE DATABASE template1 TEMPLATE template0')
        self.psql(script=script, database='template1')
        self.psql("UPDATE pg_database SET datistemplate = true WHERE datname = 'template1'", f"COMMENT ON DATABASE template1 IS '{mark}'")
        print(f'Шаблон базы собран: миграций {len(files)}', flush=True)


class Binary:
    def __init__(self, name, path, env):
        self.name, self.path, self.env = name, path, env

    def tests(self, server):
        listed = run(self.path, '--list', '--format', 'terse', what=f'{self.name} --list', cwd=server, env=self.env)
        return [line.removesuffix(': test') for line in listed.splitlines() if line.endswith(': test')]


class Part:
    """Один процесс с тестами: доля бинарника или весь он."""

    def __init__(self, binary, tests, url, log, threads, more=()):
        self.binary, self.tests, self.log = binary, tests, log
        self.passed = self.failed = self.ignored = self.seconds = 0
        self.failures, self.broken = [], 'не запускался'
        self.env = {**binary.env, 'DATABASE_URL': url}
        self.command = ['nice', '-n', '10', binary.path, '--exact', *tests, f'--test-threads={threads}', *more]

    def go(self, server):
        started = time.monotonic()
        with open(self.log, 'wb') as out:
            process = child(self.command, cwd=server, env=self.env, stdout=out, stderr=subprocess.STDOUT)
            self.code = process.wait()
            CHILDREN.discard(process)  # номер завершённого мог бы достаться чужой группе
        self.seconds = time.monotonic() - started
        text = self.log.read_text(errors='replace')
        found = RESULT.findall(text)
        self.passed, self.failed, self.ignored = map(int, found[-1]) if found else (0, 0, 0)
        blocks = re.split(r'^---- (\S+) stdout ----$', text, flags=re.M)
        self.failures = [(name, said.split('\nfailures:')[0].strip()) for name, said in zip(blocks[1::2], blocks[2::2])]
        told = {name for name, _ in self.failures}
        self.failures += [(name, '(без вывода)') for name in re.findall(r'^test (\S+)(?: - should panic)? \.\.\. FAILED$', text, re.M) if name not in told]
        # Переполнение стека или сигнал обрывают процесс до итоговой строки, и отобранный вывод был бы просто пуст.
        ran = self.passed + self.failed + self.ignored
        self.broken = None
        if not found or ran != len(self.tests):
            self.broken = f'оборвался с кодом {self.code}, итог есть у {ran} из {len(self.tests)}:\n' + '\n'.join(text.splitlines()[-8:])
        elif bool(self.code) != bool(self.failed):
            self.broken = f'код {self.code}, а упавших {self.failed}'


class Tests:
    def __init__(self, args):
        self.args = args
        self.tree = Path(args.tree or Path(__file__).resolve().parents[4]).resolve()
        self.server = self.tree / 'server'
        if not args.down and not (self.server / 'Cargo.toml').is_file():
            raise Refused(f'{self.tree} — не дерево mycrm: нет server/Cargo.toml')
        self.out = self.server / 'target/server-tests'
        self.api, self.plain = Postgres(self.tree, 'api'), Postgres(self.tree, 'plain')

    def lock(self):
        self.out.mkdir(parents=True, exist_ok=True)
        self.lock_file = open(self.out / 'lock', 'w')
        try:
            fcntl.flock(self.lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused('прогон в этом дереве уже идёт: имена тестовых баз у них общие')

    def build(self):
        """Бинарники именно этой сборки: в target лежат и прежние, они были бы зелёными при любой ошибке в коде."""
        with open(self.out / 'build.log', 'w') as log:
            done = child(['nice', '-n', '10', 'cargo', 'test', '--no-run', '--message-format=json', '-j', self.args.jobs], cwd=self.server,
                         stdout=subprocess.PIPE, stderr=log, text=True)
            said = done.communicate()[0]
            CHILDREN.discard(done)
        messages = [json.loads(line) for line in said.splitlines() if line.startswith('{')]
        if done.returncode:
            errors = [rendered(m) for m in messages if m['reason'] == 'compiler-message' and m['message']['level'] == 'error']
            raise Refused('не собирается:\n' + ('\n'.join(errors) or build_log((self.out / 'build.log').read_text()))[:4000])
        config = self.tree / '.cargo/config.toml'
        extra = tomllib.loads(config.read_text()).get('env', {}) if config.exists() else {}
        env = {**os.environ, **{name: str(value['value'] if isinstance(value, dict) else value) for name, value in extra.items()}}  # мимо cargo эти переменные не приходят
        env.pop('RUST_BACKTRACE', None)
        env.pop('CRM_ANSWERS', None)
        if self.args.answers:
            env['CRM_ANSWERS'] = 'write'
        built = [Binary(m['target']['name'] + ('' if m['target']['kind'] == ['test'] else f" ({m['target']['kind'][0]})"), m['executable'], env)
                for m in messages if m['reason'] == 'compiler-artifact' and m['profile']['test'] and m['executable']]
        if missing := {f.stem for f in (self.server / 'tests').glob('*.rs')} - {b.name for b in built}:
            raise Refused(f'cargo не собрал наборы tests/: {", ".join(sorted(missing))}')
        return built

    def plan(self, binaries):
        more = ['--include-ignored'] if self.args.names else []  # назван — значит, нужен, даже помеченный ignore
        wanted, lists = set(self.args.names), {b: b.tests(self.server) for b in binaries}
        if wanted:
            hit = {name: [t for tests in lists.values() for t in tests if t == name or t.endswith('::' + name)] for name in wanted}
            if missing := sorted(name for name, found in hit.items() if not found):
                raise Refused(f'таких тестов нет: {", ".join(missing)}')
            chosen = {t for found in hit.values() for t in found}
            lists = {b: [t for t in tests if t in chosen] for b, tests in lists.items()}
        if self.args.answers:
            lists = {b: [t for t in tests if t.startswith(ANSWERS)] for b, tests in lists.items()}
        share, shares = self.args.share
        place = itertools.count()
        lists = {b: [t for t in tests if next(place) % shares == share - 1] for b, tests in sorted(lists.items(), key=lambda item: item[0].name)}
        lanes, rest = [], []
        for binary, tests in lists.items():
            if not tests:
                continue
            if binary.name == SHARED:
                count = min(self.args.parts, len(tests))
                lanes += [[Part(binary, tests[i::count], self.api.url, self.out / f'{SHARED}-{i + 1}.log', 3, more)] for i in range(count)]
            else:
                rest.append(Part(binary, tests, self.plain.url, self.out / f'{re.sub(r"[^a-z0-9_-]", "", binary.name)}.log', 3, more))
        if not lanes and not rest:
            raise Refused('в собранных бинарниках нет ни одного теста')
        return lanes + [rest] * bool(rest)

    def about(self):
        """Что именно проверяется: у mycrm несколько деревьев, и зелёный итог соседнего ничего не говорит об этом."""
        git = lambda *a: subprocess.run(['git', '-C', self.tree, *a], capture_output=True, text=True).stdout.strip()
        changed = len(git('status', '--porcelain').splitlines())
        return f"{self.tree}, ветка {git('branch', '--show-current') or '—'} {git('rev-parse', '--short', 'HEAD')}, незакоммиченных файлов: {changed}"

    def go(self):
        self.lock()
        self.subject = self.about()
        print(f'Дерево: {self.subject}', flush=True)
        started = time.monotonic()
        binaries = self.build()
        print(f'Собрано за {time.monotonic() - started:.0f} с, бинарников с тестами: {len(binaries)}', flush=True)
        self.api.up()
        self.plain.up()
        self.api.migrated(self.tree / 'migrations')
        lanes = self.plan(binaries)

        def follow(lane):
            for part in lane:
                try:
                    part.go(self.server)
                except Exception as e:
                    part.broken = f'сбой прогона: {e!r}'
        threads = [threading.Thread(target=follow, args=(lane,), daemon=True) for lane in lanes]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        return self.report([part for lane in lanes for part in lane])

    def rewritten(self):
        """Какие образцы разошлись с git: их просматривают и коммитят."""
        git = lambda *a: run('git', '-C', self.tree, *a, '--', 'tests/answers', what='git').rstrip()
        try:
            changed, new = git('diff', '--stat'), git('ls-files', '--others', '--exclude-standard')
        except Refused as e:
            return f'Что изменилось в образцах, неизвестно: {e}'
        return '\n'.join(filter(None, ['Изменилось в tests/answers:', changed, new and f'новые:\n{new}'])) if changed or new else 'Образцы прежние.'

    def report(self, parts):
        bad = False
        for name in dict.fromkeys(p.binary.name for p in parts):
            own = [p for p in parts if p.binary.name == name]
            total = {key: sum(getattr(p, key) for p in own) for key in ('passed', 'failed', 'ignored')}
            print(f"{name}: прошло {total['passed']}, упало {total['failed']}, пропущено {total['ignored']}, {max(p.seconds for p in own):.0f} с")
        if not any(p.passed or p.failed or p.broken for p in parts):
            raise Refused('ни один тест не выполнен: все пропущены')
        shown = 0
        for p in parts:
            if p.broken:
                bad = True
                print(f'\nОБОРВАН {p.binary.name} ({p.log}): {p.broken}')
            bad |= bool(p.failed)
            for name, said in p.failures:
                shown += 1
                if shown <= self.args.show:
                    print(f'\nУПАЛ {p.binary.name} {name} ({p.log})\n' + '\n'.join(line[:400] for line in said.splitlines()[:10]))
        if shown > self.args.show:
            print(f'\n…и ещё {shown - self.args.show}: в журналах {self.out}')
        if self.args.answers:
            print(f'\n{self.rewritten()}')
        good = 'названные прошли' if self.args.names else 'образцы переписаны' if self.args.answers else 'всё прошло'
        if self.args.share != (1, 1):
            good = 'доля {}/{} прошла'.format(*self.args.share)
        print('\nИтог: ' + ('ЕСТЬ УПАВШИЕ' if bad else good) + f' — {self.subject}')
        return int(bad)

    def down(self):
        """Контейнеры этого дерева и деревьев, которых больше нет."""
        if self.server.is_dir():
            self.lock()
        listed = run('docker', 'ps', '-a', '--filter', f'label={LABEL}', '--format', f'{{{{.Names}}}}\t{{{{.Label "{LABEL}"}}}}', what='docker').splitlines()
        names = [name for name, tree in (line.split('\t') for line in listed) if tree == str(self.tree) or not Path(tree).is_dir()]
        if names:
            run('docker', 'rm', '-f', '-v', *names, what='docker rm')
        print(f'Убрано контейнеров: {len(names)}')
        return 0


def share(text):
    found = re.fullmatch(r'(\d+)/(\d+)', text)
    if not found or not 1 <= int(found[1]) <= int(found[2]):
        raise argparse.ArgumentTypeError('доля — вида 1/3')
    return int(found[1]), int(found[2])


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('names', nargs='*', help='имена тестов; без них — все')
    p.add_argument('--tree', help='дерево mycrm (по умолчанию — то, где лежит скрипт)')
    p.add_argument('--parts', type=int, default=4, help='на сколько процессов делить api (4)')
    p.add_argument('--share', type=share, default=(1, 1), help='какую долю тестов прогнать, например 1/3 (все)')
    p.add_argument('--jobs', type=int, default=6, help='сколько ядер отдать сборке (6)')
    p.add_argument('--show', type=int, default=15, help='сколько упавших показать с причиной (15); остальные — в журналах')
    p.add_argument('--answers', action='store_true', help='переписать образцы ответов tests/answers')
    p.add_argument('--down', action='store_true', help='убрать контейнеры этого дерева и выйти')
    args = p.parse_args()
    if args.parts < 1:
        p.error('--parts — не меньше 1')
    if args.answers and (args.names or args.share != (1, 1)):
        p.error('--answers переписывает все образцы сразу: без имён и --share')
    for number in (signal.SIGTERM, signal.SIGINT):  # у запущенного через & Ctrl-C выключен: включить явно
        signal.signal(number, lambda *_: sys.exit(2))
    try:
        tests = Tests(args)
        return tests.down() if args.down else tests.go()
    except Refused as e:
        print(f'ПРОГОНА НЕ БЫЛО: {e}')
    except Exception as e:  # сбой самого скрипта — не «есть упавшие»
        print(f'ПРОГОНА НЕ БЫЛО: {e!r}')
    finally:
        stop()
    return 2


if __name__ == '__main__':
    sys.exit(main())
