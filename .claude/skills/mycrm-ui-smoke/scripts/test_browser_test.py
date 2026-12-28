"""Проверка browser_test.py и сценария на подставных Chrome, docker и сервере: python3 test_browser_test.py. Настоящих не трогает."""
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import browser_test  # noqa: E402

RUNNER = HERE.parents[1] / 'mycrm-feature-wiring/scripts/server_tests.py'
# Chrome, у которого любая страница подходит сценарию. FATE: `close N` — пропал на команде N, `silent N` — замолчал, `crash N` — упала
# вкладка, `mute` — ничего не находит, а о тексте и снимке молчит,
# `stale` — остаётся на прежней странице. Число принятых команд — в файле COUNT.
CHROME = r'''#!/usr/bin/env python3
import base64, hashlib, json, os, socket, struct, sys
from pathlib import Path
fate, at = (os.environ.get('FATE', 'fine 0') + ' 0').split()[:2]
door = socket.create_server(('127.0.0.1', 0))
profile = next((a.partition('=')[2] for a in sys.argv if a.startswith('--user-data-dir=')), None)
if profile: Path(profile).mkdir(); (Path(profile) / 'DevToolsActivePort').write_text(f'{door.getsockname()[1]}\n/devtools')
print(door.getsockname()[1], flush=True)
s = door.accept()[0]; stream = s.makefile('rb'); key = ''
while (line := stream.readline().strip()):
    if line.lower().startswith(b'sec-websocket-key:'): key = line.split()[1].decode()
accept = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
s.sendall(f'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n'.encode())
def say(message):
    data = json.dumps(message).encode()
    s.sendall(b'\x81' + (bytes([len(data)]) if len(data) < 126 else b'\x7e' + struct.pack('>H', len(data))) + data)
count = 0
while (head := stream.read(2)) and head[0] & 15 == 1:
    size = head[1] & 127
    if size == 126: size = struct.unpack('>H', stream.read(2))[0]
    mask = stream.read(4)
    asked = json.loads(bytes(b ^ mask[i % 4] for i, b in enumerate(stream.read(size))))
    count += 1
    if os.environ.get('COUNT'): Path(os.environ['COUNT']).write_text(str(count))
    if count == int(at):
        if fate == 'close': os._exit(1)
        if fate == 'crash': say({'method': 'Inspector.targetCrashed', 'params': {}})
    if at != '0' and count >= int(at) and fate in ('silent', 'crash'): continue
    text = asked['params'].get('expression', '')
    if fate == 'mute' and ('innerText.slice' in text or asked['method'] == 'Page.captureScreenshot'): continue
    value = False if fate == 'stale' and 'isLeft &&' in text else 401 if '/api/me' in text else {'x': 1, 'y': 1} if 'getBoundingClientRect' in text else fate != 'mute'
    say({'id': asked['id'], 'result': {'targetId': 'T', 'sessionId': 'S', 'data': '', 'result': {'value': value}}})
'''
SERVER = '''#!/usr/bin/env python3
import sys, time
if len(sys.argv) > 1: sys.stdin.read(); sys.exit()
print('listening on http://127.0.0.1:1', flush=True); time.sleep(60)
'''
DOCKER = r'''#!/usr/bin/env python3
import os, sys
from pathlib import Path
D, a = Path(os.environ['FAKE']), sys.argv[1:]
with open(D / 'docker.log', 'a') as f: f.write(' '.join(a[:4]) + '\n')
if (D / 'refuses').exists(): sys.exit('Cannot connect to the Docker daemon')
if a[0] == 'run': (D / 'container').write_text(a[a.index('--name') + 1])
if a[0] == 'port': print('127.0.0.1:1')
if a[0] == 'ps' and '{{.Names}}' in a and (D / 'container').exists(): print((D / 'container').read_text())
if a[0] == 'rm': (D / 'container').unlink()
'''


def script(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(0o755)
    return path


class Fake(unittest.TestCase):
    def setUp(self):
        self.fake = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.chrome = script(self.fake / 'chrome', CHROME)


class ScenarioTests(Fake):
    """sales-path.cjs: код 0 и PASSED — только после последней проверки."""

    def go(self, fate='fine', name='x'):
        browser = subprocess.Popen([sys.executable, self.chrome], env={**os.environ, 'FATE': fate, 'COUNT': str(self.fake / f'count-{name}')}, stdout=subprocess.PIPE, text=True)
        with browser:
            port = browser.stdout.readline().strip()
            env = {**os.environ, 'CHROME': f'ws://127.0.0.1:{port}/', 'CRM': 'http://crm', 'USERNAME': 'u', 'PASSWORD': 'p', 'SHOT': str(self.fake / f'{name}.png'), 'CDP_ANSWER_MS': '1000' if fate in ('silent 20', 'mute') else '15000'}
            try:
                done = subprocess.run(['node', '--no-warnings', '--experimental-websocket', HERE / 'sales-path.cjs'], env=env, capture_output=True, text=True, timeout=40)
            finally:
                browser.kill()
        return done.returncode, done.stdout + done.stderr

    def test_chrome_lost_at_any_command_is_a_failure(self):
        code, said = self.go()
        self.assertEqual((code, said.splitlines()[-1]), (0, 'PASSED'), said)
        commands = int((self.fake / 'count-x').read_text())
        self.assertGreater(commands, 50)
        cases = [(fate, n) for fate in ('close', 'crash') for n in range(1, commands + 1)]
        with ThreadPoolExecutor(4) as pool:
            answers = [pool.submit(self.go, f'{fate} {n}', f'{fate}-{n}') for fate, n in cases]
            try:
                for (fate, n), answer in zip(cases, answers):
                    code, said = answer.result()
                    said = f'{fate} {n}: {said}'
                    self.assertEqual(code, 1, said)
                    self.assertIn('FAILED at', said)
                    self.assertIn('Chrome has closed' if fate == 'close' else 'the page has crashed', said)
                    self.assertNotRegex(said, 'not in 10 s|no answer in')  # ждать больше нечего
                    self.assertNotIn('PASSED', said)
            finally:
                pool.shutdown(cancel_futures=True)  # нашёлся сбой — остальных не ждать

    def test_a_silent_page_neither_hangs_nor_hides_the_failure(self):
        # Замолчала посреди прохода; не дождались элемента, а страница не отвечает и на вопрос о тексте со снимком.
        for fate in ('silent 20', 'mute'):
            with self.subTest(fate=fate):
                code, said = self.go(fate)
                self.assertEqual(code, 1, said)
                self.assertIn('FAILED at', said)
                self.assertIn('no screenshot: Page.captureScreenshot: no answer', said)


    def test_the_old_page_is_not_taken_for_a_new_one(self):
        code, said = self.go('stale')
        self.assertEqual(code, 1, said)
        self.assertIn('FAILED at "sign in": http://crm does not open', said)


class RunnerTests(Fake):
    def setUp(self):
        super().setUp()
        self.tree, self.temp = self.fake / 'tree', self.fake / 'temp'
        self.temp.mkdir()
        self.scripts = self.tree / '.claude/skills/mycrm-ui-smoke/scripts'
        self.scripts.mkdir(parents=True)
        for name in ('browser_test.py', 'cdp.cjs', 'sales-path.cjs'):
            shutil.copy(HERE / name, self.scripts)
        (self.tree / '.claude/skills/mycrm-feature-wiring/scripts').mkdir(parents=True)
        shutil.copy(RUNNER, self.tree / '.claude/skills/mycrm-feature-wiring/scripts')
        (self.tree / 'migrations').mkdir()
        self.server = script(self.tree / 'server/target/debug/mycrm-server', SERVER)
        script(self.tree / 'web/dist/index.html', '')
        self.bin = self.fake / 'bin'
        script(self.bin / 'docker', DOCKER)
        for tool in ('node', 'python3', 'nice'):
            (self.bin / tool).symlink_to(shutil.which(tool))
        self.env = {**os.environ, 'FAKE': str(self.fake), 'PATH': str(self.bin), 'TMPDIR': str(self.temp), 'CHROME_PATH': str(self.chrome)}

    def start(self, *args):
        return subprocess.Popen([sys.executable, '-uB', self.scripts / 'browser_test.py', *args], env=self.env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)

    def go(self, *args, code=0):
        process = self.start(*args)
        said = process.communicate(timeout=60)[0]
        self.assertEqual(process.returncode, code, said)
        self.assertNotIn('Traceback', said)
        self.assertCleared()
        return said

    def assertCleared(self):
        self.assertEqual((list(self.temp.iterdir()), (self.fake / 'container').exists()), ([], False))

    def test_a_pass_needs_the_whole_scenario(self):
        self.assertIn('Итог: пройдено', self.go('--no-build', code=0))
        self.env['FATE'] = 'close 30'
        self.assertIn('Chrome has closed', self.go('--no-build', code=1))
        (self.scripts / 'sales-path.cjs').write_text("console.log('sign in: 0.1 s')")
        self.assertIn('оборвался, не дойдя до конца', self.go('--no-build', code=1))

    def test_a_process_that_ended_is_no_longer_ours_to_stop(self):
        process = browser_test.child(['true'])
        self.assertEqual(browser_test.ended(process, 10), 0)
        self.assertNotIn(process, browser_test.CHILDREN)

    def test_what_is_missing_is_named(self):
        (self.fake / 'refuses').touch()
        said = self.go('--no-build', code=2)
        self.assertIn('ПРОХОДА НЕ БЫЛО: docker: Cannot connect', said)
        self.assertIn('мог остаться', said)
        self.assertIn('не установлено: cargo', self.go(code=2))
        for tool in ('node', 'docker'):
            (self.bin / tool).unlink()
            self.assertIn(f'не установлено: {tool}', self.go('--no-build', code=2))

    def test_a_closed_terminal_leaves_nothing(self):
        for number in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
            with self.subTest(number=number):
                self.env['FATE'] = 'silent 20'
                process = self.start('--no-build')
                for line in process.stdout:
                    if 'готовы' in line:
                        break
                self.assertTrue((self.fake / 'container').exists())
                process.send_signal(number)
                process.communicate(timeout=30)
                self.assertEqual(process.returncode, 2)
                self.assertCleared()

    def test_a_running_server_is_not_rebuilt(self):
        script(self.bin / 'npx', '#!/bin/sh\nexit 1')
        script(self.bin / 'cargo', f'#!{shutil.which("sh")}\n: > "$FAKE/built"\nexit 1')
        self.server.unlink()
        shutil.copy(shutil.which('sh'), self.server)
        with subprocess.Popen([self.server, '-c', 'read x'], stdin=subprocess.PIPE) as running:
            try:
                self.assertIn('сейчас запущен', self.go(code=2))
                self.server.unlink()  # так её и заменяет cargo
                self.assertIn('сейчас запущен', self.go(code=2))
                self.assertFalse((self.fake / 'built').exists())
            finally:
                running.kill()
        self.assertIn('сервер: не собирается', self.go(code=2))
        self.assertTrue((self.fake / 'built').exists())


if __name__ == '__main__':
    unittest.main()
