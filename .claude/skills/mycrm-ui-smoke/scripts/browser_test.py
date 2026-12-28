#!/usr/bin/env python3
"""Сквозной проход mycrm в настоящем браузере: вход, Lead, конвертация, правка сделки, выход (sales-path.cjs).

  browser_test.py               собрать сервер и страницу этого дерева и пройти
  browser_test.py --no-build    пройти на том, что уже собрано: server/target/debug/mycrm-server и web/dist

Всё своё: база в контейнере этого дерева, сервер на свободном порту, Chrome с новым профилем. Убирается само — и после ошибки, и
после Ctrl+C, а останавливается только запущенное здесь. Сбой — назван шаг, снимок страницы и журнал сервера — в папке, названной в выводе.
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
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / 'mycrm-feature-wiring/scripts'))
from server_tests import CHILDREN, LABEL, Postgres, Refused, child, run, stop  # noqa: E402

TREE = HERE.parents[3]
SCENARIO_LIMIT = 90  # секунд


def wait_for(file, pattern, process, what, seconds=30):
    """Ждёт строку в файле, который пишет процесс, и отдаёт найденное."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        text = file.read_text(errors='replace') if file.exists() else ''
        if found := re.search(pattern, text):
            return found
        if process.poll() is not None:
            raise Refused(f'{what}: завершился с кодом {process.returncode}\n{text[-2000:]}')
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
            process = child(['nice', '-n', '10', *command], cwd=TREE / folder, stdout=sys.stderr)
            code = process.wait()
            CHILDREN.discard(process)
            if code:
                raise Refused(f'{what}: не собирается')

    def go(self):
        self.lock()
        if not self.is_built:
            self.build()
        for built in (self.server, self.page / 'index.html'):
            if not built.is_file():
                raise Refused(f'не собрано: {built}')
        started = time.monotonic()
        chrome = browser()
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
            **self.env, 'CHROME': f'ws://127.0.0.1:{port[1]}{port[2]}', 'CRM': address, 'USERNAME': 'smoke', 'PASSWORD': password, 'SHOT': str(self.kept / 'page.png')})
        try:
            code = node.wait(timeout=SCENARIO_LIMIT)
        except subprocess.TimeoutExpired:
            print(f'Сценарий не закончился за {SCENARIO_LIMIT} с')
            code = 1
        if code:
            print(f'\nКонец журнала сервера:\n{log.read_text(errors="replace")[-3000:]}')
            print(f'\nИтог: СБОЙ — шаг назван выше; снимок и журнал: {self.kept}')
            return 1
        print(f'\nИтог: пройдено за {time.monotonic() - started:.0f} с')
        return 0

    def clear(self):
        stop()
        for process in list(CHILDREN):
            process.wait()
        if self.folder:
            shutil.rmtree(self.folder, ignore_errors=True)
        if self.is_locked:
            ours = ['--filter', f'name=^{self.base.name}$', '--filter', f'label={LABEL}={self.base.tree}']
            for name in run('docker', 'ps', '-a', *ours, '--format', '{{.Names}}', what='docker').split():
                run('docker', 'rm', '-f', '-v', name, what=f'контейнер {name}')


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--no-build', action='store_true', help='взять уже собранные сервер и страницу')
    args = p.parse_args()
    for number in (signal.SIGTERM, signal.SIGINT):
        signal.signal(number, lambda *_: sys.exit(2))
    one = Pass(args.no_build)
    try:
        return one.go()
    except Refused as e:
        print(f'ПРОХОДА НЕ БЫЛО: {e}')
        return 2
    finally:
        # Второе Ctrl+C уборку не обрывает.
        for number in (signal.SIGTERM, signal.SIGINT):
            signal.signal(number, signal.SIG_IGN)
        one.clear()


if __name__ == '__main__':
    sys.exit(main())
