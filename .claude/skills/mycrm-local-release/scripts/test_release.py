"""Проверка release.py на подставной CRM: python3 test_release.py. Рабочую CRM, docker и её базу не трогает.

Подставные docker, cargo, npm лежат первыми в PATH; «база» — папка с файлами «таблица число»; «сервер» — маленькая
программа на Rust, которая при запуске применяет свои миграции к такому файлу и отвечает 401.
"""
import fcntl
import importlib.util
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import termios
import time
import unittest
import urllib.request
import warnings
from pathlib import Path

HERE = Path(__file__).resolve().parent
DOCKER = r'''#!/usr/bin/env python3
import os, re, sys, time, pathlib
D = pathlib.Path(os.environ['CRM_FAKE_DIR']); a = sys.argv[1:]
def info(c): return (D / 'containers' / c).read_text().split('\n')
def base(c, name): return D / info(c)[0] / name
def hang(point):
    if (D / ('fail-' + point)).exists(): sys.exit('no space left on device')
    if (D / ('hang-' + point)).exists():
        (D / 'hanging').touch()
        while (D / ('hang-' + point)).exists(): time.sleep(0.05)
if a[0] == 'port': print('127.0.0.1:' + info(a[1])[0])
elif a[0] == 'inspect': print('postgres')
elif a[0] == 'ps':
    want = [a[i + 1].removeprefix('label=') for i, x in enumerate(a) if x == '--filter']
    fits = lambda label: all(label == w or label.split('=')[0] == w for w in want)
    print('\n'.join(p.name for p in (D / 'containers').iterdir() if fits(info(p.name)[1])))
elif a[0] == 'rm':
    for c in a[2:]: (D / 'containers' / c).unlink()
elif a[0] == 'run':
    n = a[a.index('--name') + 1]; q = str(50000 + os.getpid() % 9000)
    (D / q).mkdir(); (D / q / 'trial').write_text(''); (D / 'containers' / n).write_text(q + '\n' + a[a.index('--label') + 1])
elif a[0] == 'exec':
    a = [x for i, x in enumerate(a) if i and x not in ('-i', '-e') and a[i - 1] != '-e']; c, tool = a[0], a[1]
    if tool == 'pg_dump':
        text = base(c, a[-1]).read_text()
        if '-Fc' in a: print('TABLE DATA', flush=True); hang('backup')
        else: hang('trial')
        sys.stdout.write(text)
    elif tool == 'pg_restore':
        text = sys.stdin.read()
        if '-l' in a: sys.stdout.write(text)
        elif 'crm.' not in text: sys.exit('input file does not appear to be a valid archive')
        else: base(c, a[a.index('-d') + 1]).write_text(text)
    elif tool == 'printenv': print({'POSTGRES_USER': 'mycrm', 'POSTGRES_DB': 'crm'}[a[2]])
    elif a[a.index('-d') + 1] == 'postgres':
        sql = a[-1]; names = re.findall('"([^"]+)"', sql); D.joinpath('admin').open('a').write(sql + '\n')
        if sql.startswith('CREATE'): base(c, names[0]).touch()
        elif sql.startswith('DROP'): base(c, names[0]).unlink(missing_ok=True)
        else:
            if (D / 'fail-back').exists() and '_before_' in names[2]: sys.exit('database is being accessed by other users')
            for old, new in zip(names[::2], names[1::2]): base(c, old).rename(base(c, new))
            hang('renamed')
    else:
        f = base(c, a[a.index('-d') + 1]); sql = a[-1]; lines = f.read_text().splitlines()
        if 'query_to_xml' in sql:
            hang('counts')
            if c == 'db': hang('counts-live')
            print('\n'.join(l for l in lines if not l.startswith(('mig', 'flowmig'))))
        elif 'flowman._sqlx_migrations' in sql: print('\n'.join(l.split()[1] for l in lines if l.startswith('flowmig')))
        elif '_sqlx_migrations' in sql:
            if c != 'db': hang('versions')
            stands = [l[4:] for l in lines if l.startswith('mig')]
            if 'to_regclass' not in sql and not stands: sys.exit('relation "_sqlx_migrations" does not exist')
            print('\n'.join(stands))
        elif sql == 'SELECT 1': hang('ready'); print(1)
        elif sql == 'ANALYZE': hang('analyze'); D.joinpath('admin').open('a').write(f'ANALYZE {f.name}\n')
        else: f.write_text(sys.stdin.read())
'''
# Сборка, чей потомок не слушает сигналов родителя и пишет в папку, пока жив.
BUSY = '''#!/bin/sh
(while [ -e "$CRM_FAKE_DIR/hang-$1" ]; do i=$((i + 1)); mkdir -p "busy/$((i % 50))"; : > "busy/$((i % 50))/$i"; [ $i -gt 50 ] && echo x > "$CRM_FAKE_DIR/hanging"; done) &
echo $! > "$CRM_FAKE_DIR/busy-pid"; wait
'''
CARGO = '#!/bin/sh\n[ -e "$CRM_FAKE_DIR/hang-cargo" ] && { mkdir -p target; cd target; sh "$CRM_FAKE_DIR/../bin/busy" cargo; exit 1; }\n[ -e "$CRM_FAKE_DIR/fail-build" ] && { echo "error: does not compile" >&2; exit 101; }\nmkdir -p target/debug\nexec rustc -C debuginfo=0 -C strip=symbols --remap-path-prefix "$PWD"=/s src/main.rs -o target/debug/mycrm-server\n'
# Сборка без --outDir — соседнего пакета: его dist делается из src. Страница несёт в себе то, что нашлось в node_modules.
NPM = '''#!/bin/sh
[ "$1 $2 $4" != 'run build ' ] && [ "$1 $2 $4" != 'run build --base' ] || { echo "$*" >> "$CRM_FAKE_DIR/npm-package"; [ ! -e "$CRM_FAKE_DIR/fail-package" ] || { echo 'the package does not build' >&2; exit 2; }; [ ! -e "$CRM_FAKE_DIR/hang-package" ] || sh "$CRM_FAKE_DIR/../bin/busy" package; mkdir dist && cp src dist/index.js; exit; }
case "$1 $2" in
  'run build') [ -e "$CRM_FAKE_DIR/fail-client" ] && { echo 'TS2322: a type error' >&2; exit 2; }; echo "$PWD $*" >> "$CRM_FAKE_DIR/npm-build"; [ -e "$CRM_FAKE_DIR/no-page" ] || cat package.json page node_modules/@x/*/dist/index.js node_modules/react/index.js > "$5/index.html" 2> /dev/null || true
  [ ! -e "$CRM_FAKE_DIR/stale-gz" ] || echo old | gzip > "$5/index.html.gz";;
  'ci --no-audit') ;;
  'ci --dry-run') cat ../../*/package.json > "$CRM_FAKE_DIR/npm-linked" 2> /dev/null; [ ! -e "$CRM_FAKE_DIR/fail-lock" ] || { echo 'lock file is not in sync' >&2; exit 1; };;
  'install --no-save') touch "$CRM_FAKE_DIR/npm";;
  *) exit 9;;
esac
'''
SERVER = r'''use std::io::{Read, Write};
const MIGRATIONS: &[(u32, &str)] = &[@];
extern "C" { fn signal(number: i32, handler: usize) -> usize; }
extern "C" fn slow_exit(_: i32) { std::thread::sleep(std::time::Duration::from_secs(1)); std::process::exit(0); }
fn hang(live: bool, point: &str) {
    let dir = std::env::var("CRM_FAKE_DIR").unwrap();
    let file = format!("{dir}/hang-{point}");
    while live && std::path::Path::new(&file).exists() {
        std::fs::write(format!("{dir}/hanging"), "").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}
// Как настоящий сервер: сначала миграции, потом порт.
fn main() {
    let url = std::env::var("DATABASE_URL").unwrap();
    let rest = url.rsplit(':').next().unwrap().to_string();
    let live = rest.ends_with("/crm");
    let dir = std::env::var("CRM_FAKE_DIR").unwrap();
    let given: Vec<String> = std::env::vars().filter(|(name, _)| name.starts_with("CRM_")).map(|(name, value)| format!("{name}={value}")).collect();
    std::fs::write(format!("{dir}/env-{}", if live { "live" } else { "trial" }), given.join("\n")).unwrap();
    let file = format!("{dir}/{rest}");
    if std::path::Path::new(&format!("{dir}/slow-exit")).exists() { unsafe { signal(15, slow_exit as *const () as usize); } }
    for (v, act) in MIGRATIONS {
        let text = std::fs::read_to_string(&file).unwrap();
        // Без разрешения выкатки сборка базу не меняет.
        if !text.lines().any(|l| l == format!("mig {v}")) && std::env::var("CRM_MIGRATE").as_deref() != Ok("true") { eprintln!("migration {v} is not allowed"); std::process::exit(1); }
        if text.lines().any(|l| l == format!("mig {v}")) { continue; }
        hang(live, "migration");
        if *act == "fail" || (*act == "fail-live" && live) { eprintln!("migration {v} failed"); std::process::exit(1); }
        let mut lines: Vec<String> = text.lines().map(String::from).collect();
        lines.push(format!("mig {v}"));
        if *act == "lose" || (*act == "lose-live" && live) { lines.retain(|l| l != "crm.account 3"); lines.push("crm.account 1".into()); }
        else if *act == "sweep" || *act == "forget" { lines.retain(|l| l != "crm.session 5"); if *act == "sweep" { lines.push("crm.session 1".into()); } } else { lines.push(format!("crm.new_{v} 0")); }
        std::fs::write(&file, lines.join("\n") + "\n").unwrap();
        if *act == "die-once" && live { eprintln!("panicked after migration"); std::process::exit(1); }
    }
    if live && MIGRATIONS.iter().any(|m| m.1 == "die-live") { eprintln!("panicked after migration"); std::process::exit(1); }
    hang(live, "bind");
    let listener = std::net::TcpListener::bind(std::env::var("CRM_BIND").unwrap()).unwrap();
    for s in listener.incoming() {
        let mut s = s.unwrap(); let mut b = [0u8; 2048]; let _ = s.read(&mut b);
        // Страница — из CRM_WEB, как у настоящего.
        if b.starts_with(b"GET / ") {
            let page = std::env::var("CRM_WEB").ok().and_then(|d| std::fs::read(format!("{d}/index.html")).ok());
            if let Some(page) = page { let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", page.len()).as_bytes()); let _ = s.write_all(&page); continue; }
        }
        if b.starts_with(b"GET /api/health ") {
            let fails = |name: &str| std::path::Path::new(&format!("{dir}/{name}")).exists();
            let works = !fails("fail-flows") && !(live && fails("fail-flows-live"));
            if fails("silent-flows") { continue; }
            let body = if std::env::var("CRM_FLOWS_KEY").is_ok_and(|key| !key.is_empty()) { format!("{{\"flows\": {works}}}") } else { "{}".into() };
            let _ = s.write_all(format!("HTTP/1.1 503 Service Unavailable\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
            continue;
        }
        let _ = s.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
}
'''


def server(*migrations):
    return SERVER.replace('@', ', '.join(f'({v}, "{a}")' for v, a in migrations))


OLD, NEW = [(60, 'add')], [(60, 'add'), (61, 'add')]


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        warnings.simplefilter('ignore', ResourceWarning)
        self.dir = Path(tempfile.mkdtemp(prefix='release-test-'))
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.fake, self.repo, self.tree = self.dir / 'fake', self.dir / 'crm', self.dir / 'branch'
        for d in ('fake/containers', 'fake/5432', 'bin', 'home', 'state'):
            (self.dir / d).mkdir(parents=True)
        (self.fake / 'containers/db').write_text('5432\n')
        (self.fake / '5432/crm').write_text('crm.account 3\nmig 60\n')
        for name, text in (('docker', DOCKER), ('cargo', CARGO), ('npm', NPM), ('busy', BUSY)):
            (self.dir / 'bin' / name).write_text(text)
            (self.dir / 'bin' / name).chmod(0o755)
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            self.port = s.getsockname()[1]
        self.env = {**os.environ, 'PATH': f'{self.dir}/bin:{os.environ["PATH"]}', 'CRM_FAKE_DIR': str(self.fake)}
        self.env.pop('DATABASE_URL', None)
        self.addCleanup(self.kill_servers)
        (self.repo / 'server/src').mkdir(parents=True)
        (self.repo / 'web').mkdir()
        (self.repo / 'web/package.json').write_text('{}')
        (self.repo / '.gitignore').write_text('target\nnode_modules\n')
        self.git(self.repo, 'init', '-qb', 'main')
        self.commit(self.repo, OLD)
        subprocess.run(['cargo'], cwd=self.repo / 'server', env=self.env, check=True)
        self.git(self.repo, 'worktree', 'add', '-q', '-b', 'mc-1', self.tree)
        for tree in (self.repo, self.tree):
            (tree / 'web/node_modules').mkdir()
        self.old = self.serve()

    def tearDown(self):
        for hang in self.fake.glob('hang-*'):  # подставные docker дожидаются этого сами
            hang.unlink()

    # --- Помощники -------------------------------------------------------------

    def git(self, tree, *args):
        return subprocess.run(['git', '-C', tree, '-c', 'user.name=t', '-c', 'user.email=t@t', *map(str, args)], check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, tree, migrations):
        (tree / 'server/src/main.rs').write_text(server(*migrations))
        self.git(tree, 'add', '-A')
        self.git(tree, 'commit', '-qm', 'x', '--allow-empty')

    def serve(self):
        env = {'DATABASE_URL': 'postgres://mycrm:pw@127.0.0.1:5432/crm', 'CRM_BIND': f'127.0.0.1:{self.port}', 'CRM_FAKE_DIR': str(self.fake), 'PATH': os.environ['PATH']}
        p = subprocess.Popen(['./target/debug/mycrm-server'], cwd=self.repo / 'server', env=env, stderr=subprocess.DEVNULL)
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        self.wait(lambda: self.listening() == p.pid)
        return p

    def listening(self):
        out = subprocess.run(['ss', '-Hltnp', f'sport = :{self.port}'], capture_output=True, text=True).stdout
        found = re.search(r'pid=(\d+)', out)
        return int(found[1]) if found else None

    def kill_servers(self):
        for pid in self.servers():
            os.kill(pid, signal.SIGKILL)

    def wait(self, ready):
        for _ in range(600):
            if ready():
                return
            time.sleep(0.1)
        self.fail('не дождались')

    def command(self, *args):
        # Имя копии — с точностью до секунды, и вторая выкатка в ту же секунду отказалась бы.
        while any(time.strftime('%Y-%m-%d-%H%M%S') in p.name for p in self.backups()):
            time.sleep(0.05)
        return [sys.executable, HERE / 'release.py', '--repo', self.repo, '--container', 'db', '--port', str(self.port), '--settings', self.dir / 'server.env',
                '--state', self.dir / 'state', '--backups', self.dir / 'home', '--daily', self.dir / 'daily', '--wait', '5', *args]

    def release(self, *args, code):
        done = subprocess.run(self.command(*args), env=self.env, capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(done.returncode, code, done.stdout + done.stderr)
        self.assertNotIn('Traceback', done.stderr)
        self.old.poll()
        return done.stdout

    def begin(self, point, *args):
        """Выкатка, застывшая в точке point; дальше её пускает finish."""
        (self.fake / f'hang-{point}').touch()
        p = subprocess.Popen(self.command('deploy', 'mc-1', *args), env=self.env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
        self.addCleanup(p.wait)
        self.addCleanup(p.kill)
        self.wait(lambda: (self.fake / 'hanging').exists() or p.poll() is not None)
        self.assertIsNone(p.poll(), p.poll() is not None and p.stdout.read())
        return p

    def finish(self, p, point, code):
        (self.fake / f'hang-{point}').unlink(missing_ok=True)
        out = p.communicate(timeout=90)[0]
        (self.fake / 'hanging').unlink(missing_ok=True)
        self.old.poll()
        self.assertEqual(p.returncode, code, out)
        self.assertNotIn('Traceback', out)
        return out

    def interrupt(self, point, sig, code):
        p = self.begin(point)
        p.send_signal(sig)
        p.wait(90)
        return self.finish(p, point, code)

    def containers(self):
        return sorted(p.name for p in (self.fake / 'containers').iterdir())

    def servers(self):
        found = []
        for p in Path('/proc').iterdir():
            try:
                if p.name.isdigit() and str(self.dir) in os.readlink(p / 'exe'):
                    found.append(int(p.name))
            except OSError:
                pass
        return found

    def base(self):
        return (self.fake / '5432/crm').read_text().split('\n')

    def head(self):
        return self.git(self.repo, 'rev-parse', 'main')

    def backups(self):
        return sorted((self.dir / 'home').iterdir())

    def untouched(self, head):
        self.assertEqual((self.listening(), self.head(), self.backups()), (self.old.pid, head, []))
        self.assertNotIn('mig 61', self.base())
        self.assertEqual(self.containers(), ['db'])

    # --- Обычный ход -----------------------------------------------------------

    def test_check_changes_nothing_and_deploy_does_it_all(self):
        self.commit(self.tree, NEW)
        head = self.head()
        out = self.release('check', 'mc-1', code=0)
        self.assertIn('Новые миграции: 0061', out)
        self.assertIn('crm.new_61: нет → 0', out)
        self.untouched(head)
        out = self.release('deploy', 'mc-1', code=0)
        self.assertEqual(self.head(), self.git(self.tree, 'rev-parse', 'HEAD'))
        self.assertIn('mig 61', self.base())
        self.assertNotIn(self.listening(), (None, self.old.pid))
        [copy] = self.backups()
        self.assertNotIn('mig 61', copy.read_text())
        self.assertEqual(copy.stat().st_mode & 0o777, 0o600)
        self.assertRegex(copy.name, r'^mycrm-backup-\d{4}-\d\d-\d\d-\d{6}-v0060\.dump$')
        self.assertNotIn('pw@', out)
        self.assertFalse((self.dir / 'state/release-env').exists())
        self.assertFalse((self.fake / 'npm').exists())
        self.assertRegex(out, r'Готово')
        # Второй раз — нечего делать: CRM уже на этой сборке.
        pid = self.listening()
        self.assertIn('перезапуск не нужен', self.release('deploy', code=0))
        self.assertEqual((self.listening(), len(self.backups())), (pid, 1))

    def test_restart_on_a_main_that_moved_before(self):
        self.commit(self.repo, NEW)
        self.release('deploy', code=0)
        self.assertIn('mig 61', self.base())

    def test_merges_without_a_restart_when_the_server_is_the_same(self):
        self.commit(self.tree, OLD)
        self.release('deploy', 'mc-1', code=0)
        pid, copies = self.listening(), self.backups()
        (self.tree / 'notes').write_text('x')
        self.commit(self.tree, OLD)
        self.assertIn('CRM не перезапускалась', self.release('deploy', 'mc-1', code=0))
        self.assertEqual((self.listening(), self.backups()), (pid, copies))
        self.assertEqual(self.head(), self.git(self.tree, 'rev-parse', 'HEAD'))

    def test_installs_the_dependencies_of_the_client(self):
        (self.tree / 'web/package.json').write_text('{"a":1}')
        self.commit(self.tree, NEW)
        npm = (self.dir / 'bin/npm').read_text()
        (self.dir / 'bin/npm').write_text(npm.replace("'install --no-save') ", "'install --no-save') exit 1;"))
        out = self.release('deploy', 'mc-1', code=2)
        self.assertIn(f'CRM: работает прежний сервер, pid {self.old.pid}', out)
        self.assertIn(f'main на {self.head()[:7]}', out)
        # main уже сдвинут, но зависимости всё ещё ждут — и когда сервер новый, и когда выкатывать больше нечего.
        self.release('deploy', 'mc-1', code=2)
        (self.dir / 'bin/npm').write_text(npm)
        self.release('deploy', code=0)
        # Сначала зависимости, потом сборка: без новых она бы не прошла.
        self.assertLess((self.fake / 'npm').stat().st_ctime, (self.fake / 'npm-build').stat().st_ctime)
        (self.fake / 'npm').unlink()
        (self.dir / 'state/release-npm').touch()
        self.assertIn('перезапуск не нужен', self.release('deploy', code=0))
        self.assertTrue((self.fake / 'npm').exists())

    def test_builds_the_client_of_the_branch_before_the_merge(self):
        (self.tree / 'web/page').write_text('x')
        self.commit(self.tree, NEW)
        head = self.head()
        for point, text in (('client', 'TS2322'), ('lock', 'not in sync')):
            (self.fake / f'fail-{point}').touch()
            self.assertIn(text, self.release('deploy', 'mc-1', code=1))
            (self.fake / f'fail-{point}').unlink()
        (self.tree / 'web/node_modules').rmdir()
        self.assertIn('не установлены', self.release('check', 'mc-1', code=1))
        (self.tree / 'web/node_modules').mkdir()
        self.untouched(head)
        self.assertIn('Клиент собран', self.release('check', 'mc-1', code=0))
        # Собрано из ветки, но не в её папке.
        built = (self.fake / 'npm-build').read_text()
        self.assertRegex(built, rf'^({self.dir}/state/release-web-[^/]+)/\S+/web run build -- --outDir \1/out --emptyOutDir\n$')
        self.assertEqual((self.dir / 'state/web' / self.pages()[0] / 'index.html').read_text(), '{}x')
        self.assertEqual(self.git(self.tree, 'status', '--porcelain', '--ignored', 'web'), '')
        self.assertEqual(list((self.dir / 'state').glob('release-*-*')), [])

    # --- Закреплённые пакеты -----------------------------------------------------

    def grid(self, text):
        """Коммит соседнего пакета `grid`; его SHA."""
        folder = self.dir / 'grid'
        if not folder.exists():
            folder.mkdir()
            self.git(folder, 'init', '-qb', 'main')
            (folder / '.gitignore').write_text('dist\n')
        (folder / 'package.json').write_text(f'{{"package":"{text}"}}')
        (folder / 'src').write_text(f'<{text}>')
        self.git(folder, 'add', '-A')
        self.git(folder, 'commit', '-qm', text)
        return self.git(folder, 'rev-parse', 'HEAD')

    def pin(self, sha):
        """Страница ветки пользуется пакетом; в node_modules — ссылка на рабочую папку соседа, как после npm ci."""
        (self.tree / 'web/package.json').write_text('{"dependencies":{"@x/grid":"file:../../grid","react":"1"}}')
        (self.tree / 'web/pinned-packages.json').write_text(json.dumps(sha if isinstance(sha, dict) else {'@x/grid': sha}))
        for modules in (self.tree / 'web/node_modules', self.repo / 'web/node_modules'):
            (modules / '@x').mkdir(exist_ok=True)
            (modules / 'react').mkdir(exist_ok=True)
            (modules / 'react/index.js').write_text('<react>')
            if not (modules / '@x/grid').is_symlink():
                (modules / '@x/grid').symlink_to(self.dir / 'grid')
        self.commit(self.tree, OLD)

    def kept(self):
        return {p.name for p in (self.dir / 'state/packages').iterdir()}

    def test_the_page_takes_the_pinned_packages(self):
        first, second = self.grid('one'), self.grid('two')
        self.pin(first)
        folder = self.dir / 'grid'
        (folder / 'dist').mkdir()
        (folder / 'dist/index.js').write_text('<working>')
        (folder / 'src').write_text('<unsaved>')
        state = lambda: sorted((str(p), p.stat().st_mtime_ns) for p in folder.rglob('*'))
        before = state()
        self.assertIn(f'Сборка grid {first[:7]}', self.release('check', 'mc-1', code=0))
        out = self.release('deploy', 'mc-1', code=0)
        # Сосед ушёл вперёд: страница прежняя, а как взять новую — сказано.
        self.assertRegex(self.page(), '<one><react>$')
        self.assertIn(f'(новых коммитов: 1), а сборка идёт с закреплённым {first[:7]}', out)
        self.assertIn(f'вписать в web/pinned-packages.json и закоммитить {second}', out)
        self.assertEqual((self.fake / 'npm-linked').read_text(), '{"package":"one"}')  # и сверка package-lock.json — с ним же
        self.assertNotIn('Сборка grid', out)  # готовое взято с пробы
        self.pin(second)
        out = self.release('deploy', 'mc-1', code=0)
        self.assertRegex(self.page(), '<two><react>$')
        self.assertIn(f'Сборка grid {second[:7]}', out)
        self.assertNotIn('Внимание: grid', out)
        self.assertEqual(state(), before)  # у соседа ничего не собрано и не переключено
        self.assertEqual(self.kept(), {f'grid-{first}', f'grid-{second}'})

    def test_a_package_that_cannot_be_pinned_is_a_refusal(self):
        sha, head = self.grid('one'), self.head()
        for pins, text in (({}, 'web/pinned-packages.json: нужен полный SHA'), ({'@x/grid': sha[:7]}, 'нужен полный SHA'), ({'@x/grid': 'main'}, 'нужен полный SHA'),
                           ({'@x/grid': sha, '@x/more': sha}, '@x/more'), ({'@x/grid': 'a' * 40}, f'нет закреплённого коммита {"a" * 40}')):
            self.pin(pins)
            self.assertIn(text, self.release('deploy', 'mc-1', code=1))
        self.pin(sha)
        (self.fake / 'fail-package').touch()
        self.assertIn('the package does not build', self.release('deploy', 'mc-1', code=1))
        (self.fake / 'fail-package').unlink()
        self.assertEqual(self.kept() if (self.dir / 'state/packages').exists() else set(), set())
        self.untouched(head)
        (self.dir / 'grid').rename(self.dir / 'moved')
        self.assertIn('нет закреплённого коммита', self.release('deploy', 'mc-1', code=1))

    def test_a_sibling_that_is_behind_is_not_advised(self):
        first, second = self.grid('one'), self.grid('two')
        self.pin(second)
        folder = self.dir / 'grid'
        self.git(folder, 'switch', '-qc', 'older', first)
        out = self.release('check', 'mc-1', code=0)
        self.assertIn(f'grid в соседней папке на {first[:7]}, а сборка идёт с закреплённым {second[:7]}: соседняя папка отстаёт, в ней нет закреплённых коммитов: 1', out)
        self.grid('other')  # разошлись: новое есть, но закреплённого в нём нет
        for out in (out, self.release('check', 'mc-1', code=0)):
            self.assertIn('соседняя папка отстаёт', out)
            self.assertNotIn('вписать', out)

    def test_an_interrupted_build_ends_with_all_it_started(self):
        self.pin(self.grid('one'))
        head = self.head()
        for point in ('package', 'cargo'):
            out = self.interrupt(point, signal.SIGTERM, 1)
            self.assertIn('прервано сигналом SIGTERM', out)
            self.assertFalse(Path('/proc', (self.fake / 'busy-pid').read_text().strip()).exists())
            self.assertEqual(list((self.dir / 'state').glob('release-*-*')), [])
            self.untouched(head)
            shutil.rmtree(self.tree / 'server/target', ignore_errors=True)
        self.release('deploy', 'mc-1', code=0)
        self.assertRegex(self.page(), '<one><react>$')

    def test_old_packages_do_not_pile_up(self):
        made = [self.grid(str(n)) for n in range(4)]
        killed = self.dir / 'state/release-package-killed'
        killed.mkdir()
        # Последней нужна была первая: убирается та, что не нужна дольше всех, а не самая старая.
        for sha in (*made[:3], made[0], made[3]):
            self.pin(sha)
            self.release('check', 'mc-1', code=0)
        self.assertEqual(self.kept(), {f'grid-{made[n]}' for n in (0, 2, 3)})
        self.assertFalse(killed.exists())

    # --- Встроенные флоу -------------------------------------------------------

    def editor(self, text):
        """Коммит соседнего Flowman, закреплённый в ветке; его SHA."""
        folder = self.dir / 'flowman'
        inside = folder / 'frontend/flowmanui'
        if not folder.exists():
            inside.mkdir(parents=True)
            self.git(folder, 'init', '-qb', 'main')
        (inside / 'package.json').write_text('{}')
        (inside / 'src').write_text(text)
        self.git(folder, 'add', '-A')
        self.git(folder, 'commit', '-qm', text)
        sha = self.git(folder, 'rev-parse', 'HEAD')
        (self.tree / 'server/Cargo.toml').write_text(f'flowman-client = {{ git = "x", rev = "other" }}\nflowman-server = {{ git = "x", rev = "{sha}" }}\n')
        self.commit(self.tree, OLD)
        return sha

    def given(self, which):
        return dict(line.split('=', 1) for line in (self.fake / f'env-{which}').read_text().splitlines())

    def test_flows_get_their_editor_and_a_key(self):
        sha, file = self.editor('one'), self.dir / 'server.env'
        self.settings('CRM_COOKIE_SECURE=false')
        file.chmod(0o644)
        before = file.read_text()
        self.release('check', 'mc-1', code=0)
        self.assertEqual(file.read_text(), before)
        # Проба сама ничего не начинает, а рабочая CRM — начинает.
        self.assertEqual((self.given('trial')['CRM_REHEARSAL'], (self.fake / 'npm-package').read_text()), ('true', 'run build -- --base /flowman/\n'))
        out = self.release('deploy', 'mc-1', code=0)
        live, saved = self.given('live'), dict(line.split('=', 1) for line in file.read_text().splitlines() if '=' in line)
        self.assertNotIn('CRM_REHEARSAL', live)
        self.assertRegex(live['CRM_FLOWS_KEY'], '^[0-9a-f]{64}$')
        self.assertEqual((saved['CRM_FLOWS_KEY'], saved['CRM_COOKIE_SECURE'], file.stat().st_mode & 0o777), (live['CRM_FLOWS_KEY'], 'false', 0o600))
        self.assertIn('заведён ключ флоу', out)
        self.assertNotIn(live['CRM_FLOWS_KEY'], out)
        editor = Path(live['CRM_FLOWS_UI'])
        self.assertEqual((editor.parent.name, (editor / 'index.js').read_text()), (f'flowman-{sha}', 'one'))
        self.assertEqual(os.path.realpath(saved['CRM_FLOWS_UI']), str(editor))  # так её найдёт служба
        kept = file.read_text()
        self.assertIn('перезапуск не нужен', self.release('deploy', code=0))
        # Новый коммит Flowman — новый редактор; ключ прежний.
        self.editor('two')
        self.release('deploy', 'mc-1', code=0)
        now = self.given('live')
        self.assertEqual((now['CRM_FLOWS_KEY'], (Path(now['CRM_FLOWS_UI']) / 'index.js').read_text()), (live['CRM_FLOWS_KEY'], 'two'))
        self.assertEqual((file.read_text(), os.path.realpath(saved['CRM_FLOWS_UI'])), (kept, now['CRM_FLOWS_UI']))

    def test_flows_that_do_not_start_are_a_refusal(self):
        self.editor('one')
        self.settings('')
        head, before = self.head(), (self.dir / 'server.env').read_text()
        # Молчание — тоже не «работают».
        for why in ('fail-flows', 'silent-flows'):
            (self.fake / why).touch()
            self.assertIn('на копии базы не запустились флоу', self.release('deploy', 'mc-1', code=1))
            self.untouched(head)
            self.assertEqual((self.dir / 'server.env').read_text(), before)
            (self.fake / why).unlink()
        # На копии работали, а на рабочей базе нет: CRM остаётся на новой сборке, но это не «Готово».
        (self.fake / 'fail-flows-live').touch()
        out = self.release('deploy', 'mc-1', code=2)
        self.assertIn('флоу не запустились', out)
        self.assertRegex(out.splitlines()[-1], 'работает новая сборка.*ФЛОУ НЕ РАБОТАЮТ')
        self.assertNotIn('Готово', out)

    def test_new_migrations_of_flows_are_named(self):
        self.editor('one')
        self.settings('')
        self.release('deploy', 'mc-1', code=0)
        kept = SERVER
        try:
            globals()['SERVER'] = SERVER.replace('    hang(live, "bind");', '    { use std::fs::OpenOptions; let _ = writeln!(OpenOptions::new().append(true).open(&file).unwrap(), "flowmig 17"); }\n    hang(live, "bind");')
            self.editor('two')
        finally:
            globals()['SERVER'] = kept
        self.assertRegex(self.release('check', 'mc-1', code=0), 'Новые миграции: нет[^\\n]*\\n  у Flowman — 17:')

    def test_a_key_that_left_the_settings_comes_back(self):
        self.editor('one')
        self.settings('')
        self.release('deploy', 'mc-1', code=0)
        key = self.given('live')['CRM_FLOWS_KEY']
        self.settings('CRM_COOKIE_SECURE=false')
        out = self.release('deploy', code=0)
        self.assertIn('ключ флоу возвращён в настройки', out)
        self.assertIn(f'\nCRM_FLOWS_KEY={key}\n', (self.dir / 'server.env').read_text())
        self.assertEqual(self.given('live')['CRM_FLOWS_KEY'], key)
        # Пустой — выключены нарочно.
        self.settings('CRM_FLOWS_KEY=\n')
        self.release('deploy', code=0)
        self.assertEqual(self.given('live')['CRM_FLOWS_KEY'], '')
        self.assertIn('CRM_FLOWS_KEY=\n', (self.dir / 'server.env').read_text())

    def test_flows_are_off_when_there_is_nowhere_to_keep_the_key(self):
        self.editor('one')
        self.assertIn('флоу выключены', self.release('deploy', 'mc-1', code=0))
        self.assertNotIn('CRM_FLOWS_KEY', self.given('live'))
        self.assertFalse((self.dir / 'server.env').exists())

    def test_the_editor_in_use_is_not_removed(self):
        used = self.editor('0')
        self.settings('')
        self.release('deploy', 'mc-1', code=0)
        for n in range(1, 5):
            self.editor(str(n))
            self.release('check', 'mc-1', code=0)
        self.assertTrue((self.dir / f'state/packages/flowman-{used}/dist').is_dir())
        self.assertEqual(len([p for p in (self.dir / 'state/packages').iterdir() if p.name != 'flowman']), 4)

    def test_only_what_people_made_in_flows_is_counted(self):
        spec = importlib.util.spec_from_file_location('release', HERE / 'release.py')
        release = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(release)
        diff = {'flowman.flows': (2, 1), 'flowman.executions': (9, 3), 'flowman.timers': (1, 0), 'crm.account': (2, 1), 'crm.session': (3, 1), 'crm.gone': (1, None), 'flowman.gone': (1, None)}
        self.assertEqual(release.lost(diff), ['crm.account', 'crm.gone', 'flowman.flows', 'flowman.gone'])

    def settings(self, text):
        (self.dir / 'server.env').write_text(f'CRM_FAKE_DIR={self.fake}\n{text}')

    def page(self):
        with urllib.request.urlopen(f'http://127.0.0.1:{self.port}/') as r:
            return r.read().decode()

    def pages(self):
        return sorted(p.name for p in (self.dir / 'state/web').iterdir() if p.name != 'current')

    def test_the_page_changes_together_with_the_server(self):
        def change(text):
            (self.tree / 'web/page').write_text(text)
            self.commit(self.tree, OLD)
        change('one')
        self.release('check', 'mc-1', code=0)
        self.assertEqual(self.listening(), self.old.pid)
        # Сервер прежний, а страница новая — он перезапускается, чтобы её прочитать.
        self.release('deploy', 'mc-1', code=0)
        self.assertEqual(self.page(), '{}one')
        first = os.path.realpath(self.dir / 'state/web/current')
        for text in ('two', 'three'):
            change(text)
            self.release('deploy', 'mc-1', code=0)
        self.assertEqual(self.page(), '{}three')
        # Остаются нынешняя и предыдущая.
        self.assertEqual(len(self.pages()), 2)
        self.assertNotIn(Path(first).name, self.pages())
        now = os.path.realpath(self.dir / 'state/web/current')
        self.assertIn(Path(now).name, self.pages())
        # Поменялся только сервер: прежняя страница нужна открытым вкладкам и дальше.
        both = self.pages()
        (self.tree / 'server/src/note.rs').write_text('// правка сервера')
        self.commit(self.tree, OLD)
        self.release('deploy', 'mc-1', code=0)
        self.assertEqual(self.pages(), both)
        # Новая сборка не поднялась — возвращается прежняя, со своей страницей.
        (self.tree / 'web/page').write_text('four')
        self.commit(self.tree, OLD + [(62, 'fail-live')])
        self.release('deploy', 'mc-1', code=2)
        self.assertEqual(self.page(), '{}three')
        self.assertEqual(os.path.realpath(self.dir / 'state/web/current'), now)
        # Исправили только сервер: страница main всё равно новая, а не та, с которой вернулась прежняя сборка.
        self.commit(self.tree, OLD)
        self.release('deploy', 'mc-1', code=0)
        self.assertEqual(self.page(), '{}four')

    def test_the_page_follows_the_build_that_recovered(self):
        (self.tree / 'web/page').write_text('new')
        self.commit(self.tree, OLD + [(62, 'die-once')])
        self.release('deploy', 'mc-1', code=2)
        self.assertEqual(self.page(), '{}new')
        self.assertEqual((self.dir / 'state/web/current/index.html').read_text(), '{}new')

    def current(self):
        return (self.dir / 'state/web/current/index.html').read_text()

    def test_current_survives_a_deploy_refused_after_a_killed_one(self):
        self.settings(f'CRM_WEB={self.dir}/state/web/current\n')
        (self.tree / 'web/page').write_text('one')
        self.commit(self.tree, OLD)
        self.release('deploy', 'mc-1', code=0)
        (self.tree / 'web/page').write_text('two')
        self.commit(self.tree, OLD + [(61, 'add')])
        p = self.begin('bind')
        p.kill()
        p.wait()
        for pid in self.servers():
            os.kill(pid, signal.SIGKILL)
        (self.fake / 'hang-bind').unlink()
        (self.fake / 'fail-client').touch()
        # Собрать страницу не вышло, но CRM поднята — и страница для службы на месте.
        self.release('deploy', code=1)
        self.assertEqual((self.page(), self.current()), ('{}one', '{}one'))
        (self.fake / 'fail-client').unlink()
        self.release('deploy', code=0)
        self.assertEqual((self.page(), self.current()), ('{}two', '{}two'))

    def test_current_survives_a_restore_with_the_settings_of_the_service(self):
        (self.tree / 'web/page').write_text('one')
        self.commit(self.tree, OLD)
        self.release('deploy', 'mc-1', code=0)
        os.kill(self.listening(), signal.SIGKILL)
        self.wait(lambda: self.listening() is None)
        (self.dir / 'copy.dump').write_text('crm.account 3\nmig 60\n')
        self.env.update(DATABASE_URL='postgres://mycrm:pw@127.0.0.1:5432/crm', CRM_COOKIE_SECURE='false', CRM_WEB=f'{self.dir}/state/web/current', CRM_BIND=f'127.0.0.1:{self.port}')
        self.release('restore', self.dir / 'copy.dump', '--swap', code=0)
        self.assertEqual((self.page(), self.current()), ('{}one', '{}one'))

    def test_a_new_certificate_restarts_the_server(self):
        for name in ('crt', 'key'):
            (self.dir / name).write_text('x')
        self.settings(f'CRM_HTTPS=0.0.0.0:1\nCRM_HTTPS_CERT={self.dir}/crt\nCRM_HTTPS_KEY="{self.dir}/key"\nCRM_FONTS=/fonts\n')
        self.release('deploy', 'mc-1', code=0)
        pid = self.listening()
        self.assertIn('перезапуск не нужен', self.release('deploy', code=0))
        time.sleep(1)
        (self.dir / 'key').write_text('y')
        self.release('deploy', code=0)
        self.assertNotEqual(self.listening(), pid)
        # Убрана настройка — больше не действует.
        self.settings('CRM_COOKIE_SECURE=false\n')
        self.release('deploy', code=0)
        env = Path(f'/proc/{self.listening()}/environ').read_text()
        self.assertNotIn('CRM_FONTS', env)
        self.assertNotIn('CRM_HTTPS', env)

    def test_a_build_without_a_page_is_refused(self):
        (self.tree / 'web/page').write_text('x')
        self.commit(self.tree, NEW)
        head = self.head()
        (self.fake / 'no-page').touch()
        self.assertIn('не дала index.html', self.release('deploy', 'mc-1', code=1))
        (self.fake / 'no-page').unlink()
        (self.fake / 'stale-gz').touch()
        self.assertIn('не совпадают с обычными: index.html.gz', self.release('deploy', 'mc-1', code=1))
        self.untouched(head)

    def test_the_new_server_takes_its_settings_from_the_file(self):
        with socket.socket() as busy:
            busy.bind(('127.0.0.1', 0))
            busy.listen()
            port = busy.getsockname()[1]
            self.settings(f'# настройки\nDATABASE_URL=postgres://other\nCRM_MIGRATE=false\nCRM_HTTPS=0.0.0.0:{port}\nCRM_HTTPS_CERT=/nowhere\n'
                          'CRM_SMTP_FROM="Us, Inc <a@us.test>"\nCRM_SMTP_PASSWORD=\'a"b="\'\nCRM_SMTP_USER=x"\n')
            head = self.head()
            # Порт HTTPS занят — узнать об этом надо до остановки CRM.
            self.assertIn('его надо освободить', self.release('check', 'mc-1', code=0))
            self.assertIn(f'порт HTTPS {port} занял другой процесс', self.release('deploy', 'mc-1', code=1))
            self.untouched(head)
        out = self.release('deploy', 'mc-1', code=0)
        self.assertIn('кончается меньше чем через 60 дней', out)
        self.assertIn(f'HTTPS на порту {port} не отвечает', out)  # подставной сервер его не открывает
        env = Path(f'/proc/{self.listening()}/environ').read_text().split('\0')
        self.assertIn(f'CRM_HTTPS=0.0.0.0:{port}', env)
        self.assertIn('DATABASE_URL=postgres://mycrm:pw@127.0.0.1:5432/crm', env)
        self.assertIn('CRM_MIGRATE=true', env)
        for given in ('CRM_SMTP_FROM=Us, Inc <a@us.test>', 'CRM_SMTP_PASSWORD=a"b="', 'CRM_SMTP_USER=x"'):
            self.assertIn(given, env)
        self.assertIn('перезапуск не нужен', self.release('deploy', code=0))

    # --- Ежедневная копия и восстановление ----------------------------------------

    def copies(self, folder='daily'):
        return sorted(p.name for p in (self.dir / folder).iterdir())

    def test_the_daily_copy(self):
        self.old.kill()  # CRM может и не работать
        self.old.wait()
        args = ('backup', '--daily', self.dir / 'daily', '--keep', '2')
        self.assertIn('только на этом компьютере', self.release(*args, code=0))
        [first] = self.copies()
        self.assertRegex(first, r'^mycrm-daily-\d{4}-\d\d-\d\d-\d{6}-v0060\.dump$')
        self.assertEqual(((self.dir / 'daily' / first).stat().st_mode & 0o777, (self.dir / 'daily').stat().st_mode & 0o777), (0o600, 0o700))
        time.sleep(1.1)  # имя копии — с точностью до секунды
        # Диск не подключён: своя копия снята, а папка вместо него не создана.
        out = self.release(*args, '--also', self.dir / 'disk', code=2)
        self.assertIn('второго места нет', out)
        self.assertFalse((self.dir / 'disk').exists())
        self.assertEqual(len(self.copies()), 3)
        # О неудаче остаётся отметка: её видит CRM. Удачная копия отметку убирает.
        failed = self.dir / 'daily/mycrm-daily.failed'
        self.assertIn('второго места нет', failed.read_text())
        time.sleep(1.1)
        # Лишние убираются в обоих местах, но только свои.
        (self.dir / 'disk').mkdir()
        old = ['mycrm-daily-2026-01-01-000000-v0050.dump', 'mycrm-daily-2026-01-02-000000-v0050.dump']
        theirs = ['mycrm-backup-2026-01-01-000000-v0050.dump', 'mycrm-daily-notes.dump']
        for name in old + theirs:
            (self.dir / 'daily' / name).write_text('x')
            (self.dir / 'disk' / name).write_text('x')
        for name, age in (('mycrm-daily-2026-01-03-000000-v0050.dump.partial', 2 * 86400), ('mycrm-daily-2026-01-04-000000-v0050.dump.partial', 0)):
            (self.dir / 'disk' / name).touch()
            os.utime(self.dir / 'disk' / name, (time.time() - age,) * 2)
        self.release(*args, '--also', self.dir / 'disk', code=0)
        self.assertFalse(failed.exists())
        [part] = (self.dir / 'disk').glob('*.partial')
        self.assertIn('2026-01-04', part.name)
        part.unlink()
        here, there = self.copies(), self.copies('disk')
        self.assertEqual([n for n in here if n in old + theirs], theirs)
        self.assertEqual(len(here), 4)
        self.assertEqual((there[0], there[1], there[3]), (theirs[0], old[1], theirs[1]))
        self.assertIn('\n'.join(self.base()), (self.dir / 'disk' / there[2]).read_text())
        (self.fake / 'fail-backup').touch()
        self.release(*args, code=1)
        self.assertTrue(failed.exists())
        failed.unlink()
        self.assertEqual(self.copies(), here)

    def test_stopped_daily_copies_are_noticed(self):
        said = lambda: [line for line in self.release('check', code=0).splitlines() if 'опи' in line and line.startswith('Внимание')]
        late, unset = said()
        self.assertIn('свежей ежедневной копии базы нет', late)
        self.assertIn('CRM_BACKUPS', unset)
        (self.dir / 'server.env').write_text(f'CRM_FAKE_DIR={self.fake}\nCRM_BACKUPS={self.dir}/daily\n')
        (self.dir / 'daily').mkdir()
        copy = self.dir / 'daily/mycrm-daily-2026-01-01-030000-v0060.dump'
        copy.touch()
        self.assertEqual(said(), [])
        os.utime(copy, (time.time() - 3 * 86400,) * 2)
        self.assertEqual(said(), [late])
        copy.with_name('mycrm-daily.failed').touch()
        [failed] = said()
        self.assertIn('не удалась', failed)

    def test_the_daily_copy_waits_for_a_release(self):
        self.commit(self.tree, NEW)
        first = self.begin('trial')
        daily = subprocess.Popen(self.command('backup', '--daily', self.dir / 'daily'), env=self.env, stdout=subprocess.PIPE, text=True)
        self.addCleanup(daily.kill)
        time.sleep(1)
        self.assertIsNone(daily.poll())
        self.finish(first, 'trial', 0)
        daily.communicate(timeout=60)
        self.assertEqual(daily.returncode, 0)
        self.assertIn('-v0061.dump', self.copies()[0])

    def bases(self):
        return sorted(p.name for p in (self.fake / '5432').iterdir())

    def test_restore_tries_the_copy_and_leaves_the_base_alone(self):
        copy = self.dir / 'copy.dump'
        copy.write_text('crm.account 2\nmig 60\n')
        out = self.release('restore', copy, code=0)
        self.assertIn('crm.account: 3 → 2', out)
        self.assertIn('Копия годится', out)
        self.assertEqual((self.bases(), self.listening()), (['crm'], self.old.pid))
        self.assertIn('crm.account 3', self.base())
        self.assertIn('нет файла', self.release('restore', self.dir / 'none', code=1))
        self.release('restore', code=1)
        copy.write_text('обрывок')
        self.assertIn('valid archive', self.release('restore', copy, '--swap', code=1))
        self.assertEqual((self.bases(), self.listening()), (['crm'], self.old.pid))

    def test_restore_swaps_the_bases(self):
        copy = self.dir / 'copy.dump'
        copy.write_text('crm.account 2\n')  # старше нынешней сборки: миграции она поставит сама
        out = self.release('restore', copy, '--swap', code=0)
        self.assertNotIn(self.listening(), (None, self.old.pid))
        self.assertIn('crm.account 2', self.base())
        self.assertIn('mig 60', self.base())
        [now, before] = self.bases()
        self.assertEqual(now, 'crm')
        self.assertRegex(before, r'^crm_before_\d{8}_\d{6}$')
        self.assertIn(before, out)
        self.assertIn('crm.account 3', (self.fake / '5432' / before).read_text())
        self.assertFalse((self.dir / 'state/release-env').exists())
        # Статистика собрана у базы из копии и до того, как на неё перешли.
        made, analyzed, renamed, *_ = (self.fake / 'admin').read_text().splitlines()
        self.assertEqual(analyzed, 'ANALYZE ' + re.search('"(.+)"', made)[1])
        self.assertTrue(renamed.startswith('ALTER DATABASE'))

    def test_a_copy_without_statistics_is_still_restored(self):
        copy = self.dir / 'copy.dump'
        copy.write_text('crm.account 2\nmig 60\n')
        (self.fake / 'fail-analyze').touch()
        self.assertIn('статистику для запросов собрать не вышло', self.release('restore', copy, '--swap', code=0))
        self.assertIn('crm.account 2', self.base())

    def test_restore_on_a_new_computer(self):
        """База пустая, CRM ещё не запускали; скрипт сам знает, где лежит дерево."""
        self.kill_servers()
        self.old.wait()
        (self.fake / '5432/crm').write_text('')
        copy = self.dir / 'copy.dump'
        copy.write_text('crm.account 2\nmig 60\n')
        self.env |= {'DATABASE_URL': 'postgres://mycrm:pw@127.0.0.1:5432/crm', 'CRM_COOKIE_SECURE': 'false', 'CRM_BIND': f'127.0.0.1:{self.port}'}
        self.release('restore', copy, '--swap', code=0)
        self.assertIsNotNone(self.listening())
        self.assertIn('crm.account 2', self.base())

    def test_the_first_installation(self):
        """База пустая, копии нет: выкатка заводит схему сама и копировать ничего не требует."""
        self.kill_servers()
        self.old.wait()
        (self.fake / '5432/crm').write_text('')
        self.env |= {'DATABASE_URL': 'postgres://mycrm:pw@127.0.0.1:5432/crm', 'CRM_COOKIE_SECURE': 'false', 'CRM_BIND': f'127.0.0.1:{self.port}'}
        self.assertIn('первая установка', self.release('deploy', code=0))
        self.assertIsNotNone(self.listening())
        self.assertEqual((self.backups(), 'mig 60' in self.base()), ([], True))

    def test_the_script_knows_its_main_tree(self):
        place = Path('.claude/skills/mycrm-local-release/scripts')
        (self.repo / place).mkdir(parents=True)
        shutil.copy(HERE / 'release.py', self.repo / place)
        self.commit(self.repo, OLD)
        self.git(self.repo, 'worktree', 'add', '-q', '-b', 'mc-2', self.dir / 'other')
        shutil.copytree(self.repo / '.claude', self.dir / 'plain/.claude')
        asked = 'import sys; sys.path.insert(0, sys.argv[1]); import release; print(release.main_worktree())'
        for tree, main in ((self.repo, self.repo), (self.dir / 'other', self.repo), (self.dir / 'plain', self.dir / 'plain')):
            said = subprocess.run([sys.executable, '-Bc', asked, tree / place], capture_output=True, text=True, check=True, env={**self.env, 'GIT_CEILING_DIRECTORIES': str(self.dir)})
            self.assertEqual(said.stdout.strip(), str(main))

    def test_a_restore_that_fails_after_the_swap_goes_back(self):
        self.commit(self.repo, [(60, 'die-live')])
        subprocess.run(['cargo'], cwd=self.repo / 'server', env=self.env, check=True)
        copy = self.dir / 'copy.dump'
        copy.write_text('crm.account 2\nmig 60\n')
        self.assertIn('не тот сервер', self.release('restore', copy, '--swap', code=1))
        self.old.kill()
        self.old.wait()
        self.env.update(DATABASE_URL='postgres://mycrm:pw@127.0.0.1:5432/crm', CRM_BIND=f'127.0.0.1:{self.port}', CRM_COOKIE_SECURE='false')
        out = self.release('restore', copy, '--swap', code=2)
        self.assertIn('новый сервер не ответил', out)
        self.assertEqual(self.bases(), ['crm'])
        self.assertIn('crm.account 3', self.base())

    def test_a_signal_during_the_swap_brings_the_real_base_back(self):
        copy = self.dir / 'copy.dump'
        copy.write_text('crm.account 2\nmig 60\n')
        for back in (True, False):
            (self.fake / 'hang-renamed').touch()
            ours = subprocess.Popen(self.command('restore', copy, '--swap'), env=self.env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
            self.addCleanup(ours.kill)
            self.wait((self.fake / 'hanging').exists)
            ours.send_signal(signal.SIGTERM)
            if not back:
                (self.fake / 'fail-back').touch()
            out = self.finish(ours, 'renamed', 2)
            if back:
                self.assertIn('crm.account 3', self.base())
                self.assertEqual(self.bases(), ['crm'])
                self.assertIn(f'CRM: работает прежняя сборка, pid {self.listening()}', out)
        # Имена не вернулись: CRM на чужих данных не поднимается, а настоящая база названа.
        self.assertIsNone(self.listening())
        self.assertRegex(out, r'настоящая база — crm_before_\d{8}_\d{6}')

    def test_a_closed_terminal_does_not_leave_the_crm_down(self):
        self.commit(self.tree, NEW)
        (self.fake / 'hang-migration').touch()
        master, slave = os.openpty()
        ours = subprocess.Popen(self.command('deploy', 'mc-1'), env=self.env, stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
                                preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0))
        self.addCleanup(ours.wait)
        self.addCleanup(ours.kill)
        os.close(slave)
        self.wait((self.fake / 'hanging').exists)
        self.assertNotEqual(self.listening(), self.old.pid)
        # Терминал закрыт: ядро шлёт SIGHUP, а печатать больше некуда.
        os.close(master)
        time.sleep(1.5)
        (self.fake / 'hang-migration').unlink()
        self.assertEqual(ours.wait(90), 2)
        self.old.poll()
        self.assertIsNotNone(self.listening())

    def test_ctrl_c_in_a_terminal_does_not_reach_docker(self):
        # Ctrl-C получает вся группа. Настоящий docker на это выходит с кодом 0 и пустым ответом — подставной здесь тоже.
        docker = self.dir / 'bin/docker'
        docker.write_text(docker.read_text().replace('def info(c)', 'import signal; signal.signal(signal.SIGINT, lambda *_: os._exit(0))\ndef info(c)', 1))
        copy = self.dir / 'copy.dump'
        copy.write_text('crm.account 2\nmig 60\n')
        (self.fake / 'hang-renamed').touch()
        ours = subprocess.Popen(self.command('restore', copy, '--swap'), env=self.env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
        self.addCleanup(ours.kill)
        self.wait((self.fake / 'hanging').exists)
        os.killpg(ours.pid, signal.SIGINT)
        time.sleep(0.5)
        self.assertIsNone(ours.poll())  # обмен ещё идёт, и его конца ждут
        out = self.finish(ours, 'renamed', 2)
        self.assertIn('crm.account 3', self.base())
        self.assertEqual(self.bases(), ['crm'])
        self.assertIn(f'CRM: работает прежняя сборка, pid {self.listening()}', out)

    # --- Отказы: ничего не изменено ---------------------------------------------

    def test_refuses_before_any_change(self):
        self.commit(self.tree, NEW)
        head = self.head()
        (self.tree / 'extra').write_text('x')
        self.assertIn('незакоммиченное', self.release('deploy', 'mc-1', code=1))
        (self.tree / 'extra').unlink()
        (self.repo / 'extra').write_text('x')
        self.assertIn('незакоммиченное', self.release('deploy', 'mc-1', code=1))
        (self.repo / 'extra').unlink()
        self.release('deploy', 'no-such', code=1)
        (self.fake / 'fail-build').touch()
        self.assertIn('does not compile', self.release('deploy', 'mc-1', code=1))
        (self.fake / 'fail-build').unlink()
        (self.fake / 'containers/db').write_text('5999\n')
        self.assertIn('не контейнер', self.release('deploy', 'mc-1', code=1))
        (self.fake / 'containers/db').write_text('5432\n')
        self.untouched(head)
        self.commit(self.repo, OLD)
        self.assertIn('не продолжает main', self.release('deploy', 'mc-1', code=1))

    def test_refuses_a_foreign_server_on_the_port(self):
        self.old.kill()
        self.old.wait()
        other = subprocess.Popen([sys.executable, '-m', 'http.server', str(self.port), '--bind', '127.0.0.1'], cwd=self.dir, stderr=subprocess.DEVNULL)
        self.addCleanup(other.wait)
        self.addCleanup(other.kill)
        self.wait(self.listening)
        self.assertIn('занимает не CRM', self.release('deploy', code=1))
        self.assertIsNone(other.poll())
        other.kill()
        other.wait()
        # Та же сборка, но запущена не из дерева CRM.
        env = {'DATABASE_URL': 'postgres://mycrm:pw@127.0.0.1:5432/crm', 'CRM_BIND': f'127.0.0.1:{self.port}', 'CRM_FAKE_DIR': str(self.fake)}
        apart = subprocess.Popen([self.repo / 'server/target/debug/mycrm-server'], cwd=self.dir, env=env)
        self.addCleanup(apart.wait)
        self.addCleanup(apart.kill)
        self.wait(self.listening)
        self.assertIn('занимает не CRM', self.release('deploy', code=1))
        self.assertIsNone(apart.poll())

    def test_refuses_a_migration_that_fails_or_loses_rows_on_the_copy(self):
        head = self.head()
        self.commit(self.tree, [(60, 'add'), (61, 'fail')])
        self.assertIn('migration 61 failed', self.release('deploy', 'mc-1', code=1))
        self.untouched(head)
        self.commit(self.tree, [(60, 'add'), (61, 'lose')])
        out = self.release('deploy', 'mc-1', code=1)
        self.assertIn('crm.account: 3 → 1', out)
        self.untouched(head)
        self.release('deploy', 'mc-1', '--allow-loss', code=0)
        self.assertIn('crm.account 1', self.base())

    def test_rows_the_server_removes_itself_are_shown_and_not_lost(self):
        (self.fake / '5432/crm').write_text('crm.account 3\ncrm.session 5\nmig 60\n')
        self.commit(self.tree, [(60, 'add'), (61, 'forget')])
        self.assertIn('убавляет строки: crm.session', self.release('check', 'mc-1', code=1))  # таблицы не стало вовсе
        self.commit(self.tree, [(60, 'add'), (61, 'sweep')])
        out = self.release('deploy', 'mc-1', code=0)
        self.assertEqual(out.count('  crm.session: 5 → 1'), 2, out)  # на пробе и на рабочей базе
        self.assertIn('Внимание: с новой миграцией убыли временные строки — crm.session: 5 → 1', out)
        self.assertIn('crm.session 1', self.base())

    def test_a_stopped_crm_needs_its_environment(self):
        self.old.kill()
        self.old.wait()
        self.assertIn('DATABASE_URL не задан', self.release('deploy', code=1))
        self.env['DATABASE_URL'] = 'postgres://mycrm:se/cret@127.0.0.1:5432/crm'
        self.assertIn('CRM_COOKIE_SECURE', self.release('deploy', code=1))
        self.env['CRM_COOKIE_SECURE'] = 'false'
        self.assertNotIn('se', self.release('deploy', code=1).split('DATABASE_URL')[1].splitlines()[0])
        self.env.update(DATABASE_URL='postgres://mycrm:pw@127.0.0.1:5432/crm', CRM_BIND=f'127.0.0.1:{self.port}')
        self.assertIn('Готово', self.release('deploy', code=0))
        self.assertIsNotNone(self.listening())

    def test_two_at_once(self):
        self.commit(self.tree, NEW)
        first = self.begin('trial')
        self.assertIn('уже ведёт другой процесс', self.release('deploy', 'mc-1', code=1))
        self.finish(first, 'trial', 0)

    # --- Вмешательство другого агента --------------------------------------------

    def test_another_agent_restarts_the_crm_during_the_trial(self):
        self.commit(self.tree, NEW)
        head = self.head()
        ours = self.begin('trial')
        self.old.kill()
        self.old.wait()
        self.old = self.serve()
        self.assertIn('перезапустил другой процесс', self.finish(ours, 'trial', 1))
        self.untouched(head)

    def test_another_agent_moves_main_during_the_trial(self):
        self.commit(self.tree, NEW)
        ours = self.begin('trial')
        self.commit(self.repo, OLD)
        head = self.head()
        self.assertIn('main тем временем сдвинулся', self.finish(ours, 'trial', 1))
        self.untouched(head)
        # Выкатка самого main: слияния, которое отказало бы само, здесь нет.
        self.commit(self.repo, NEW)
        (self.fake / 'hang-trial').touch()
        ours = subprocess.Popen(self.command('deploy'), env=self.env, stdout=subprocess.PIPE, text=True)
        self.addCleanup(ours.kill)
        self.wait((self.fake / 'hanging').exists)
        self.commit(self.repo, NEW)
        self.assertIn('main тем временем сдвинулся', self.finish(ours, 'trial', 1))
        self.untouched(self.head())

    def test_a_branch_changed_while_it_was_built(self):
        self.commit(self.tree, NEW)
        cargo = self.dir / 'bin/cargo'
        cargo.write_text(cargo.read_text().replace('exec rustc', f'touch {self.tree}/extra; exec rustc'))
        self.assertIn('во время сборки', self.release('deploy', 'mc-1', code=1))

    def test_a_trial_of_another_release_is_not_touched(self):
        self.commit(self.tree, NEW)
        (self.fake / 'containers/theirs').write_text('5000\nmycrm-release-trial=/another/state')
        (self.fake / 'containers/ours').write_text(f'5001\nmycrm-release-trial={(self.dir / "state").resolve()}')
        self.release('check', 'mc-1', code=0)
        self.assertEqual(self.containers(), ['db', 'theirs'])

    def occupy(self):
        other = subprocess.Popen([sys.executable, '-c', f"""
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(401); self.end_headers()
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', {self.port}), H).serve_forever()"""])
        self.addCleanup(other.wait)
        self.addCleanup(other.kill)
        self.wait(lambda: self.listening() == other.pid)
        return other

    def test_the_port_is_taken_before_the_new_server_starts(self):
        self.commit(self.tree, NEW)
        ours = self.begin('counts-live')
        other = self.occupy()
        out = self.finish(ours, 'counts-live', 2)
        self.assertIn(f'занял другой процесс: pid {other.pid}', out)
        self.assertIn('не из этой выкатки', out)
        self.assertNotIn('mig 61', self.base())

    def test_the_port_is_taken_while_the_new_server_migrates(self):
        self.commit(self.tree, NEW)
        ours = self.begin('bind')
        other = self.occupy()
        time.sleep(1)  # чужой 401 уже слышен, а наш сервер порта ещё не занял
        out = self.finish(ours, 'bind', 2)
        self.assertNotIn('Готово', out)
        self.assertIn(f'pid {other.pid}, не из этой выкатки', out)

    def test_a_restart_unseen_by_the_trial_is_still_noticed(self):
        # pid сменился уже после пробы: подменный npm (идёт после слияния) перезапускает CRM, как это сделал бы другой агент.
        (self.tree / 'web/package.json').write_text('{"a":1}')
        self.commit(self.tree, NEW)
        shutil.copy(self.dir / 'bin/npm', self.dir / 'bin/npm-before')
        (self.dir / 'bin/npm').write_text(f'#!/bin/sh\n[ "$1" = install ] || exec npm-before "$@"\nkill {self.old.pid}; sleep 0.3; cd {self.repo}/server\n'
                                          f'DATABASE_URL=postgres://mycrm:pw@127.0.0.1:5432/crm CRM_BIND=127.0.0.1:{self.port} setsid ./target/debug/mycrm-server >/dev/null 2>&1 &\nsleep 1\n')
        out = self.release('deploy', 'mc-1', code=2)
        self.assertIn('перезапустил другой процесс', out)
        self.assertIn(f'pid {self.listening()}, не из этой выкатки', out)
        self.assertEqual(self.backups(), [])

    # --- Сбой и остановка посреди выкатки ------------------------------------------

    def test_a_failed_backup_brings_the_old_build_back(self):
        self.commit(self.tree, NEW)
        (self.fake / 'slow-exit').touch()
        self.old.kill()
        self.old.wait()
        self.old = self.serve()
        (self.fake / 'fail-backup').touch()
        out = self.release('deploy', 'mc-1', code=2)
        self.assertEqual(self.backups(), [])
        self.assertNotIn('mig 61', self.base())
        [pid] = self.servers()  # прежний вышел, запущен ровно один
        self.assertEqual(self.listening(), pid)
        self.assertIn(f'CRM: работает прежняя сборка, pid {pid}', out)
        self.assertFalse((self.dir / 'state/release-env').exists())
        # Возвращённый сервер останавливается обычным сигналом: следующая выкатка доводит дело до конца.
        (self.fake / 'slow-exit').unlink()
        (self.fake / 'fail-backup').unlink()
        self.release('deploy', code=0)
        self.assertIn('mig 61', self.base())

    def test_a_migration_that_fails_only_on_the_live_base_brings_the_old_build_back(self):
        self.commit(self.tree, [(60, 'add'), (61, 'fail-live')])
        began = time.monotonic()
        out = self.release('deploy', 'mc-1', code=2)
        self.assertLess(time.monotonic() - began, 40, 'умершего сервера ждать незачем')
        self.assertIn('migration 61 failed', out)
        self.assertIn('CRM: работает прежняя сборка', out)
        self.assertEqual(len(self.backups()), 1)

    def test_a_new_server_that_dies_after_the_migration(self):
        self.commit(self.tree, [(60, 'add'), (61, 'die-once')])
        out = self.release('deploy', 'mc-1', code=2)
        self.assertIn(f'CRM: работает новая сборка, pid {self.listening()}; миграции базы — до 0061', out)
        self.commit(self.tree, [(60, 'add'), (61, 'add'), (62, 'die-live')])
        out = self.release('deploy', 'mc-1', code=2)
        self.assertIn('CRM: ОСТАНОВЛЕНА; миграции базы — до 0062', out)
        self.assertIn(str(self.backups()[1]), out)
        self.assertIsNone(self.listening())

    def test_rows_lost_only_on_the_live_base(self):
        self.commit(self.tree, [(60, 'add'), (61, 'lose-live')])
        out = self.release('deploy', 'mc-1', code=2)
        self.assertIn('строк стало меньше, чем на пробе: crm.account', out)
        self.assertIn(f'CRM: работает новая сборка, pid {self.listening()}', out)

    def test_a_failure_after_the_start_says_that_the_new_build_works(self):
        self.commit(self.tree, NEW)
        ours = self.begin('bind')
        (self.fake / 'fail-counts').touch()
        out = self.finish(ours, 'bind', 2)
        self.assertIn(f'CRM: работает новая сборка, pid {self.listening()}; миграции базы — до 0061', out)

    def test_a_build_that_fails_after_the_merge(self):
        self.commit(self.tree, NEW)
        ours = self.begin('versions')
        (self.fake / 'fail-build').touch()
        out = self.finish(ours, 'versions', 2)
        self.assertIn(f'CRM: работает прежний сервер, pid {self.old.pid}', out)
        self.assertEqual(self.listening(), self.old.pid)

    def test_interrupted_while_the_live_base_migrates(self):
        self.commit(self.tree, NEW)
        # База ещё прежняя — возвращается прежняя сборка.
        ours = self.begin('migration')
        ours.send_signal(signal.SIGTERM)
        out = self.finish_later(ours, 'migration')
        self.assertIn('CRM: работает прежняя сборка', out)
        self.assertNotIn('mig 61', self.base())
        # База уже новая — исправный новый сервер не трогают.
        (self.fake / 'hang-bind').touch()
        ours = subprocess.Popen(self.command('deploy'), env=self.env, stdout=subprocess.PIPE, text=True)
        self.addCleanup(ours.kill)
        self.wait((self.fake / 'hanging').exists)
        [new] = self.servers()
        ours.send_signal(signal.SIGTERM)
        out = self.finish_later(ours, 'bind')
        self.assertIn(f'CRM: работает новая сборка, pid {new}', out)

    def finish_later(self, p, point):
        """Скрипт успевает заняться восстановлением раньше, чем сервер идёт дальше."""
        time.sleep(1.5)
        return self.finish(p, point, 2)

    def test_an_old_build_that_starts_slowly_is_waited_for(self):
        self.commit(self.tree, NEW)
        (self.fake / 'fail-backup').touch()
        ours = self.begin('bind', '--wait', '1')
        time.sleep(3)
        self.assertIn('CRM: работает прежняя сборка', self.finish(ours, 'bind', 2))

    def test_killed_during_the_trial(self):
        self.commit(self.tree, NEW)
        head = self.head()
        for point in ('ready', 'trial', 'versions'):
            self.interrupt(point, signal.SIGTERM, 1)
            self.untouched(head)
        for point in ('trial', 'versions'):
            self.interrupt(point, signal.SIGKILL, -9)
            self.wait(lambda: self.servers() == [self.old.pid])  # пробный сервер ушёл вместе со скриптом
        self.release('deploy', 'mc-1', code=0)
        self.assertEqual(self.containers(), ['db'])

    def test_killed_after_the_crm_was_stopped(self):
        self.commit(self.tree, NEW)
        out = self.interrupt('backup', signal.SIGTERM, 2)
        self.assertIn('CRM: работает прежняя сборка', out)
        self.assertIsNotNone(self.listening())
        self.assertEqual(self.backups(), [])
        # SIGKILL: CRM стоит, но следующий запуск её поднимет — и тогда, когда сам не дойдёт до конца.
        self.interrupt('backup', signal.SIGKILL, -9)
        self.assertIsNone(self.listening())
        (self.fake / 'fail-trial').touch()
        self.release('check', code=1)
        self.assertIsNone(self.listening())
        self.assertIn('CRM: работает прежняя сборка', self.release('deploy', code=1))
        (self.fake / 'fail-trial').unlink()
        self.interrupt('backup', signal.SIGKILL, -9)
        (self.fake / 'fail-backup').touch()
        out = self.release('deploy', code=2)
        self.assertIn('окружение взято у прерванной выкатки', out)
        self.assertIn('CRM: работает прежняя сборка', out)
        (self.fake / 'fail-backup').unlink()
        self.interrupt('backup', signal.SIGKILL, -9)
        self.release('deploy', code=0)
        self.assertIn('mig 61', self.base())

    def test_the_reader_of_the_output_leaves(self):
        self.commit(self.tree, NEW)
        ours = self.begin('trial')
        ours.stdout.close()
        (self.fake / 'hang-trial').unlink()
        self.assertEqual(ours.wait(90), 0)
        self.assertIn('mig 61', self.base())

    def test_never_overwrites_a_backup(self):
        sys.path.insert(0, str(HERE))
        self.addCleanup(sys.path.remove, str(HERE))
        import release
        fixed = release.datetime.datetime(2026, 12, 24, 6, 16, 38)
        theirs = self.dir / 'home/mycrm-backup-2026-12-24-061638-v0060.dump'
        theirs.write_text('чужая копия')
        r = object.__new__(release.Release)
        r.args = type('A', (), {'backups': self.dir / 'home', 'container': 'db'})
        r.db = type('D', (), {'user': 'mycrm', 'name': 'crm'})
        clock = type('C', (), {'datetime': type('T', (), {'now': staticmethod(lambda: fixed)})})
        real, release.datetime = release.datetime, clock
        self.addCleanup(setattr, release, 'datetime', real)
        for name in ('PATH', 'CRM_FAKE_DIR'):  # и здесь docker — только подставной
            self.addCleanup(os.environ.update, {name: os.environ.get(name, '')})
            os.environ[name] = self.env[name]
        with self.assertRaises(FileExistsError):
            r.make_backup([60])
        self.assertEqual(theirs.read_text(), 'чужая копия')
        self.assertEqual(self.backups(), [theirs])


if __name__ == '__main__':
    sys.dont_write_bytecode = True
    unittest.main()
