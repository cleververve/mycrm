#!/usr/bin/env python3
"""Сквозной проход mycrm в настоящем браузере: вход, Lead, конвертация, правка сделки, выход (sales-path.cjs).

  browser_test.py               собрать сервер и страницу этого дерева и пройти
  browser_test.py --no-build    пройти на том, что уже собрано: server/target/debug/mycrm-server и web/dist

Всё своё: база в контейнере этого дерева, сервер на свободном порту, Chrome с новым профилем. Убирается само — и после ошибки,
Ctrl+C и закрытого терминала (не после kill -9), а останавливается только запущенное здесь. Сбой — назван шаг, снимок страницы и журнал сервера — в папке, названной в выводе.
Нужны docker, Node 20 и новее и google-chrome или chromium (другой — путь в CHROME_PATH).
Коды возврата: 0 — пройдено, 1 — упал шаг или в консоли браузера ошибки, 2 — проход не состоялся.
"""
import argparse
import fcntl
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / 'mycrm-feature-wiring/scripts'))
from server_tests import CHILDREN, LABEL, Postgres, Refused, child, run, stop  # noqa: E402

TREE = HERE.parents[3]
SCENARIO_LIMIT = 90  # секунд
PASSED = 'PASSED'  # последняя строка пройденного сценария


def ended(process, seconds=0):
    """Код завершившегося процесса, иначе None. Из CHILDREN он уходит сразу: его номер мог бы достаться чужой группе."""
    try:
        code = process.wait(timeout=seconds)
    except subprocess.TimeoutExpired:
        return None
    CHILDREN.discard(process)
    return code


def is_running(program):
    """Исполняет ли кто-нибудь этот файл; пересобранный у запущенного помечен « (deleted)»."""
    for link in Path('/proc').glob('[0-9]*/exe'):
        try:
            if os.readlink(link).removesuffix(' (deleted)') == str(program):
                return True
        except OSError:  # уже завершился или чужой
            pass
    return False


def wait_for(file, pattern, process, what, seconds=30):
    """Ждёт строку в файле, который пишет процесс, и отдаёт найденное."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        text = file.read_text(errors='replace') if file.exists() else ''
        if found := re.search(pattern, text):
            return found
        if (code := ended(process)) is not None:
            raise Refused(f'{what}: завершился с кодом {code}\n{text[-2000:]}')
        time.sleep(0.05)
    raise Refused(f'{what}: не ответил за {seconds} с\n{text[-2000:]}')


def browser():
    names = [os.environ.get('CHROME_PATH'), 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
    for path in filter(None, map(shutil.which, filter(None, names))):
        return path
    raise Refused('нет ни google-chrome, ни chromium: установить или назвать путь в CHROME_PATH')


class Pass:
    def __init__(self, is_built):
        self.is_built = is_built
        self.server, self.page = TREE / 'server/target/debug/mycrm-server', TREE / 'web/dist'
        self.base = Postgres(TREE, 'browser')
        self.folder = None
        self.is_locked = False
        self.kept = TREE / 'server/target/browser-test'
        # Переменные рабочей CRM из окружения сюда не доходят.
        self.env = {name: value for name, value in os.environ.items() if not name.startswith('CRM_') and name != 'DATABASE_URL'}

    def lock(self):
        self.kept.mkdir(parents=True, exist_ok=True)
        self.lock_file = open(self.kept / 'lock', 'w')
        try:
            fcntl.flock(self.lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused('проход в этом дереве уже идёт: контейнер у них один')
        self.is_locked = True

    def build(self):
        for what, command, folder in (('сервер', ['cargo', 'build', '-q'], 'server'), ('страница', ['npx', 'vite', 'build', '--logLevel', 'warn'], 'web')):
            if ended(child(['nice', '-n', '10', *command], cwd=TREE / folder, stdout=sys.stderr), None):
                raise Refused(f'{what}: не собирается')

    def go(self):
        for tool in ('docker', 'node', *(() if self.is_built else ('cargo', 'npx'))):
            if not shutil.which(tool):
                raise Refused(f'не установлено: {tool}')
        chrome = browser()
        self.lock()
        if not self.is_built:
            # В основном дереве это рабочая CRM: после сборки она перезапустилась бы уже другой.
            if is_running(self.server):
                raise Refused(f'{self.server} сейчас запущен, а сборка его заменит: пройти из другого дерева или на собранном (--no-build)')
            self.build()
        for built in (self.server, self.page / 'index.html'):
            if not built.is_file():
                raise Refused(f'не собрано: {built}')
        started = time.monotonic()
        for old in (self.kept / 'page.png', self.kept / 'server.log'):
            old.unlink(missing_ok=True)
        self.base.up()
        self.base.migrated(TREE / 'migrations')
        self.base.psql('DROP DATABASE IF EXISTS crm_browser WITH (FORCE)', 'CREATE DATABASE crm_browser')
        password = secrets.token_urlsafe(12)
        env = {**self.env, 'DATABASE_URL': self.base.url.rsplit('/', 1)[0] + '/crm_browser', 'CRM_BIND': '127.0.0.1:0', 'CRM_COOKIE_SECURE': 'false', 'CRM_WEB': str(self.page), 'NO_COLOR': '1'}
        run(self.server, 'create-admin', 'smoke', 'Smoke Test', what='администратор', env=env, input=password + '\n')
        self.folder = tempfile.mkdtemp(prefix='mycrm-browser-')
        log, profile = self.kept / 'server.log', Path(self.folder) / 'profile'
        with open(log, 'wb') as out:
            server = child([self.server], env=env, stdout=out, stderr=subprocess.STDOUT)
        address = wait_for(log, r'listening on (http://127\.0\.0\.1:\d+)', server, 'сервер')[1]
        window = child([chrome, '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--lang=en-US', '--window-size=1280,900', '--remote-debugging-port=0',
                        f'--user-data-dir={profile}', 'about:blank'], env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        port = wait_for(profile / 'DevToolsActivePort', r'(\d+)\n(/\S+)', window, 'Chrome')
        print(f'База, сервер и Chrome готовы за {time.monotonic() - started:.0f} с', flush=True)
        node = child(['node', '--no-warnings', '--experimental-websocket', HERE / 'sales-path.cjs'], env={
            **self.env, 'CHROME': f'ws://127.0.0.1:{port[1]}{port[2]}', 'CRM': address, 'USERNAME': 'smoke', 'PASSWORD': password, 'SHOT': str(self.kept / 'page.png')}, stdout=subprocess.PIPE, text=True)
        said = []

        def follow():
            for line in node.stdout:
                said.append(line.strip())
                print(line, end='', flush=True)
        reader = threading.Thread(target=follow, daemon=True)
        reader.start()
        code = ended(node, SCENARIO_LIMIT)
        if code is None:
            print(f'Сценарий не закончился за {SCENARIO_LIMIT} с')
        else:
            reader.join(5)
            if code == 0 and said[-1:] != [PASSED]:
                print('Сценарий оборвался, не дойдя до конца')
        if code != 0 or said[-1:] != [PASSED]:
            print(f'\nКонец журнала сервера:\n{log.read_text(errors="replace")[-3000:]}')
            shot = 'снимок и ' if (self.kept / 'page.png').is_file() else ''
            print(f'\nИтог: СБОЙ — шаг назван выше; {shot}журнал: {self.kept}')
            return 1
        print(f'\nИтог: пройдено за {time.monotonic() - started:.0f} с')
        return 0

    def clear(self):
        stop()
        for process in list(CHILDREN):
            ended(process, 10)
        if self.folder:
            shutil.rmtree(self.folder, ignore_errors=True)
        if self.is_locked:
            ours = ['--filter', f'name=^{self.base.name}$', '--filter', f'label={LABEL}={self.base.tree}']
            try:
                for name in run('docker', 'ps', '-a', *ours, '--format', '{{.Names}}', what='docker', timeout=60).split():
                    run('docker', 'rm', '-f', '-v', name, what=f'контейнер {name}', timeout=60)
            except (Refused, OSError, subprocess.TimeoutExpired) as e:  # код прохода это не меняет
                print(f'Контейнер {self.base.name} мог остаться — убрать: docker rm -f -v {self.base.name}\n{e}')


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--no-build', action='store_true', help='взять уже собранные сервер и страницу')
    args = p.parse_args()
    numbers = [signal.SIGTERM, signal.SIGINT]
    if signal.getsignal(signal.SIGHUP) != signal.SIG_IGN:  # под nohup закрытый терминал не помеха
        numbers.append(signal.SIGHUP)
    for number in numbers:
        signal.signal(number, lambda *_: sys.exit(2))
    one = Pass(args.no_build)
    try:
        return one.go()
    except Refused as e:
        print(f'ПРОХОДА НЕ БЫЛО: {e}')
        return 2
    except Exception as e:  # сбой самого скрипта — не «упал шаг»
        print(f'ПРОХОДА НЕ БЫЛО: {e!r}')
        return 2
    finally:
        # Второе Ctrl+C уборку не обрывает.
        for number in numbers:
            signal.signal(number, signal.SIG_IGN)
        one.clear()


if __name__ == '__main__':
    sys.exit(main())
