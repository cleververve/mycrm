#!/usr/bin/env python3
"""Выкатка mycrm: слить готовую ветку в локальный main и перезапустить работающую CRM.

  release.py check  [ветка]   собрать и запустить новую сборку на копии рабочей базы; CRM и main не меняются
  release.py deploy [ветка]   то же, затем перемотка main, сборка, копия базы, перезапуск, сверка числа строк
  release.py backup           копия рабочей базы в папку ежедневных (--daily) и во второе место (--also)
  release.py restore <файл>   проба: копия развёрнута рядом, сверена с рабочей базой и убрана
  release.py restore <файл> --swap   CRM переходит на базу из копии; прежняя остаётся рядом под другим именем

Без ветки — нынешний main (только перезапуск). На GitHub скрипт ничего не отправляет. Разрешение пользователя на слияние
и перезапуск должно быть получено до deploy: скрипт не спрашивает.

Код возврата: 0 — готово (или CRM уже на этой сборке); 1 — отказ, main и база не изменены; 2 — сбой после начала изменений.
При 1 и 2 последняя строка говорит, какая сборка сейчас работает. CRM, которую оставила лежать прерванная выкатка,
следующий deploy поднимает, даже если сам кончился отказом.
"""
import argparse
import datetime
import fcntl
import gzip
import hashlib
import json
import os
import re
import secrets
import select
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

LABEL = 'mycrm-release-trial'
COUNTS = """SELECT table_schema||'.'||table_name||' '||(xpath('/row/c/text()', query_to_xml(format('select count(*) c from only %I.%I',
table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_type = 'BASE TABLE'
AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1"""
VERSIONS = 'SELECT version FROM _sqlx_migrations WHERE success ORDER BY 1'
# Отсюда сервер убирает строки и сам, едва запустится: счета пересчитаны, событие отправлено, сессия кончилась.
TRANSIENT = ('crm.billing_queue', 'crm.flow_delivery', 'crm.session')
# У встроенного Flowman своя уборка: убыль видна только здесь. Остальные его таблицы — запуски, сроки, журнал.
FLOWS = ('flowman.credential_key', 'flowman.credentials', 'flowman.flow_versions', 'flowman.flows', 'flowman.oauth_providers', 'flowman.users')
SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
# Во сколько раз дольше --wait ждать живой процесс: рабочая база медленнее пробной, а прежняя сборка может ждать, пока
# PostgreSQL бросит оборванную миграцию.
PATIENCE = 10
DAILY = 'mycrm-daily'
FAILED = 'mycrm-daily.failed'  # отметка о неудачной копии: её видит и сервер (server/src/backups.rs)
LATE = 2 * 86400  # с какого возраста последней ежедневной копии о ней пора говорить, с
PINNED = 'pinned-packages.json'  # в web/: коммиты соседних пакетов, из которых собирается страница (docs/ci.md)
EDITOR = 'frontend/flowmanui'  # редактор флоу в репозитории Flowman; его коммит закреплён в server/Cargo.toml
FLOWS_KEY, FLOWS_UI = 'CRM_FLOWS_KEY', 'CRM_FLOWS_UI'  # docs/embedded-flows.md
PACKAGES_KEPT = 3  # сколько собранных версий каждого пакета хранить: ветка и main могут закреплять разные


class Refused(Exception):
    """Условие не выполнено."""


class Interrupted(BaseException):
    """Сигнал. Не Exception: ожидание, которое перехватывает отказы, не должно его проглотить."""


def say(text):
    try:
        print(text, flush=True)
    except OSError:  # читатель ушёл (`| head`) или закрыли терминал, а выкатка идёт дальше
        os.dup2(os.open(os.devnull, os.O_WRONLY), 1)


def run(*args, cwd=None, stdin=None, stdout=subprocess.PIPE, env=None, what=None):
    # Ctrl-C приходит всей группе терминала, а docker от него выходит с кодом 0 и пустым ответом, хотя команда в контейнере
    # идёт дальше. Своя сессия: сигнал получает только скрипт. Сборке она нужна, чтобы прерванная завершилась вся: npm и cargo
    # запускают других, и те писали бы дальше.
    own = args[0] in ('docker', 'nice', 'npm')
    with subprocess.Popen([str(a) for a in args], cwd=cwd, stdin=stdin, stdout=stdout, stderr=subprocess.PIPE, env=env, start_new_session=own) as process:
        try:
            out, error = process.communicate()
        except BaseException:
            end_group(process) if own else process.kill()
            raise
    if process.returncode:
        tail = error.decode(errors='replace').strip().splitlines()[-15:]
        raise Refused(f'{what or " ".join(str(a) for a in args[:4])}: код {process.returncode}\n' + '\n'.join(tail))
    return (out or b'').decode().strip()


def end_group(process):
    """Завершает процесс со всеми, кого он запустил, и ждёт, пока их не станет."""
    try:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait()
        for _ in range(100):
            os.killpg(process.pid, 0)
            time.sleep(0.05)
    except ProcessLookupError:
        pass


def git(tree, *args):
    return run('git', '-C', tree, *args)


def unpack(repo, sha, folder):
    """Исходники коммита в стороне: незакоммиченного в них нет, а в самом репозитории ничего не меняется."""
    folder.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryFile() as tar:
        run('git', '-C', repo, 'archive', '--format=tar', sha, stdout=tar, what=f'git archive {repo} {sha[:7]}')
        tar.seek(0)
        run('tar', '-x', '-C', folder, stdin=tar, what=f'исходники {repo} {sha[:7]}')


def main_worktree():
    """Основное дерево, где бы оно ни лежало: скрипт запускают и из дерева ветки."""
    here = Path(__file__).resolve().parent
    try:
        return git(here, 'worktree', 'list', '--porcelain').splitlines()[0].removeprefix('worktree ')
    except (Refused, OSError):  # ежедневной копии git не нужен
        return here.parents[3]


def unquoted(value):
    """Значение из файла настроек, как его читает systemd: снимается одна пара кавычек вокруг всего значения."""
    value = value.strip()
    return value[1:-1] if len(value) > 1 and value[0] == value[-1] and value[0] in '"\'' else value


def digest(path):
    with open(path, 'rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest() if hasattr(hashlib, 'file_digest') else hashlib.sha256(f.read()).hexdigest()


def listener(port):
    """pid процесса, который слушает порт; None — порт свободен."""
    lines = run('ss', '-Hltnp', f'sport = :{port}').splitlines()
    pids = {int(p) for line in lines for p in re.findall(r'pid=(\d+)', line)}
    if lines and len(pids) != 1:
        raise Refused(f'порт {port} занят, но процесс не определить однозначно: {sorted(pids) or "чужой пользователь"}')
    return pids.pop() if pids else None


def status(port, path='/api/me', scheme='http'):
    # Сертификат выписан своим центром, а соединение — с этим же компьютером.
    trusting = ssl._create_unverified_context() if scheme == 'https' else None
    try:
        with urllib.request.urlopen(f'{scheme}://127.0.0.1:{port}{path}', timeout=3, context=trusting) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except OSError:
        return None


def flows_work(port):
    """Работают ли встроенные флоу; None — выключены, или сборка о них не знает."""
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/health', timeout=10) as r:
            text = r.read()
    except urllib.error.HTTPError as e:  # 503 — ответ и тогда, когда не работает другое
        text = e.read()
    except OSError:
        return None
    try:
        return json.loads(text).get('flows')
    except (ValueError, AttributeError):
        return None


def answers(port, process, seconds):
    """Ответил 401 именно этот процесс: порт сервер занимает после миграций, и до того ответить может чужой."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if process.poll() is not None:
            return False
        if status(port) == 401 and listener(port) == process.pid:
            return True
        time.sleep(0.2)
    return False


def with_parent():
    """Пробный сервер не переживает скрипт, даже убитый SIGKILL."""
    import ctypes
    ctypes.CDLL(None).prctl(1, signal.SIGKILL)


def on_signals(handler):
    for s in SIGNALS:
        signal.signal(s, handler)


def plain_signals():
    """Сервер иначе унаследовал бы SIG_IGN и блокировку сигналов, и его не остановил бы никто."""
    on_signals(signal.SIG_DFL)
    signal.pthread_sigmask(signal.SIG_UNBLOCK, SIGNALS)


class Database:
    def __init__(self, container, url):
        self.container, self.url = container, urlsplit(url)
        self.user, self.name = self.url.username, self.url.path.lstrip('/')
        try:
            port = self.url.port
        except ValueError:  # текст ошибки содержит кусок пароля
            port = None
        if not (port and self.user and self.name):
            raise Refused('DATABASE_URL сервера: не разобрать порт, пользователя или базу')

    def psql(self, sql, name=None):
        return run('docker', 'exec', '-e', 'PGOPTIONS=-clock_timeout=30s', self.container, 'psql', '-h', '127.0.0.1', '-U', self.user, '-d', name or self.name, '-v', 'ON_ERROR_STOP=1', '-Atc', sql, what='psql')

    def counts(self):
        return {t: int(n) for t, n in (line.rsplit(' ', 1) for line in self.psql(COUNTS).splitlines())}

    def versions(self):
        if not self.psql("SELECT to_regclass('_sqlx_migrations')"):
            return []  # пустая база нового компьютера
        return [int(v) for v in self.psql(VERSIONS).split()]

    def flow_versions(self):
        """Миграции встроенного Flowman: свой журнал в своей схеме."""
        if not self.psql("SELECT to_regclass('flowman._sqlx_migrations')"):
            return []
        return [int(v) for v in self.psql(VERSIONS.replace('_sqlx_migrations', 'flowman._sqlx_migrations')).split()]


def changes(before, after):
    return {t: (before.get(t), after.get(t)) for t in sorted({*before, *after}) if before.get(t) != after.get(t)}


def lost(diff):
    kept = lambda t: t not in TRANSIENT and (not t.startswith('flowman.') or t in FLOWS)
    return sorted(t for t, (a, b) in diff.items() if b is None or b < (a or 0) and kept(t))


def show(diff):
    rows = [f'  {t}: {"нет" if a is None else a} → {"нет" if b is None else b}' for t, (a, b) in diff.items()]
    say('\n'.join(rows[:40] + ([f'  … и ещё {len(rows) - 40}'] if len(rows) > 40 else [])) or '  без изменений')


class Release:
    def __init__(self, args):
        self.args = args
        self.repo = Path(args.repo).resolve()
        self.server = self.repo / 'server'
        self.binary = self.server / 'target/debug/mycrm-server'
        self.state = Path(args.state).expanduser()
        self.state.mkdir(parents=True, exist_ok=True)
        self.kept, self.kept_env = self.state / 'release-old-server', self.state / 'release-env'
        self.npm_due = self.state / 'release-npm'
        self.log = self.state / 'server.log'
        self.db = self.new = self.title = self.pid = self.pidfd = self.backup = None
        self.editors = self.state.resolve() / 'packages'
        self.has_flows = False  # новой сборке есть с чем запустить флоу
        self.new_settings = {}  # чего не было в файле настроек: допишет выкатка
        self.pages = self.state.resolve() / 'web'  # собранные клиенты: папка названа по содержимому, `current` — у работающей CRM
        self.next = None  # окружение новой сборки; прежняя возвращается со своим
        self.kept_versions = None  # миграции базы, с которыми работала прежняя сборка
        self.started = False  # начались ли изменения
        self.swapped = False  # рабочее имя — у базы из копии
        self.aside = None  # имя настоящей базы, если вернуть его не удалось
        self.down = False  # CRM остановлена выкаткой — этой или прерванной

    # --- Условия ---------------------------------------------------------------

    def lock(self):
        self.lock_file = open(self.state / 'release.lock', 'w')
        try:
            # Ежедневная копия дождётся конца выкатки, остальное — отказ.
            fcntl.flock(self.lock_file, fcntl.LOCK_EX | (0 if self.args.command == 'backup' else fcntl.LOCK_NB))
        except BlockingIOError:
            raise Refused('выкатку уже ведёт другой процесс (release.lock)')

    def main_tree(self):
        if git(self.repo, 'branch', '--show-current') != 'main':
            raise Refused(f'{self.repo}: открыта не ветка main')
        if dirty := git(self.repo, 'status', '--porcelain'):
            raise Refused(f'{self.repo}: есть незакоммиченное\n{dirty[:600]}')
        return git(self.repo, 'rev-parse', 'HEAD')

    def branch_tree(self):
        """Дерево, где собирается новая сборка, и её коммит."""
        branch = self.args.branch
        self.main = self.main_tree()
        if branch in (None, 'main'):
            return self.repo, self.main
        sha = git(self.repo, 'rev-parse', '--verify', f'refs/heads/{branch}^{{commit}}')
        if subprocess.run(['git', '-C', self.repo, 'merge-base', '--is-ancestor', self.main, sha]).returncode:
            raise Refused(f'{branch} не продолжает main: сначала перенести ветку (git rebase main) и повторить проверки')
        if sha == self.main:
            return self.repo, sha
        tree = None
        for block in git(self.repo, 'worktree', 'list', '--porcelain').split('\n\n'):
            if f'branch refs/heads/{branch}' in block.splitlines():
                tree = Path(block.splitlines()[0].removeprefix('worktree '))
        if tree is None:
            raise Refused(f'у ветки {branch} нет своего worktree: собрать её негде')
        if dirty := git(tree, 'status', '--porcelain'):
            raise Refused(f'{tree}: есть незакоммиченное\n{dirty[:600]}')
        return tree, sha

    def running(self):
        """pid и окружение работающей CRM; остановлена — окружение прерванной выкатки или DATABASE_URL вызова."""
        pid = listener(self.args.port)
        if pid is None:
            if self.kept.exists() and self.kept_env.exists():
                say('CRM не запущена: окружение взято у прерванной выкатки')
                kept = json.loads(self.kept_env.read_text())
                self.kept_versions, self.down = kept['versions'], self.args.command == 'deploy'
                return None, kept['env']
            if os.environ.get('DATABASE_URL'):
                if 'CRM_COOKIE_SECURE' not in os.environ:
                    raise Refused('CRM не запущена, а в окружении вызова нет CRM_COOKIE_SECURE (на этой машине — false): без него не войти')
                return None, self.chosen(os.environ)
            raise Refused(f'на порту {self.args.port} сервера нет, и DATABASE_URL не задан')
        self.pidfd = os.pidfd_open(pid)  # номер мог бы достаться другому процессу, дескриптор — нет
        cwd, exe = os.readlink(f'/proc/{pid}/cwd'), os.readlink(f'/proc/{pid}/exe').removesuffix(' (deleted)')
        if Path(cwd) != self.server or Path(exe) not in (self.binary, self.kept):
            raise Refused(f'порт {self.args.port} занимает не CRM из {self.repo}: pid {pid}, {exe}, папка {cwd}')
        self.kept_env.unlink(missing_ok=True)  # CRM работает: запасное окружение прежнего сбоя устарело
        raw = Path(f'/proc/{pid}/environ').read_bytes().decode().split('\0')
        return pid, self.chosen(dict(line.split('=', 1) for line in raw if '=' in line))

    @staticmethod
    def chosen(env):
        # Миграции разрешает сама выкатка (`allowed`): сервер, запущенный этим окружением руками, базу не меняет.
        # `current` сдвинется, а сборка должна вернуться со своей страницей: ссылка разбирается сразу.
        env = {k: os.path.realpath(v) if k in ('CRM_WEB', FLOWS_UI) else v for k, v in env.items()}
        return {k: v for k, v in env.items() if k in ('DATABASE_URL', 'PATH', 'HOME', 'LANG', 'TZ') or k != 'CRM_MIGRATE' and k.startswith(('CRM_', 'RUST_'))}

    def database(self, env):
        if 'DATABASE_URL' not in env:
            raise Refused('у работающего сервера нет DATABASE_URL')
        db = Database(self.args.container, env['DATABASE_URL'])
        ports = {line.rsplit(':', 1)[1] for line in run('docker', 'port', self.args.container, '5432').splitlines()}
        if db.url.hostname not in ('127.0.0.1', 'localhost') or str(db.url.port) not in ports:
            raise Refused(f'сервер работает с {db.url.hostname}:{db.url.port}, а это не контейнер {self.args.container}')
        return db

    def allowed(self, env=None, **more):
        """Окружение сборки, которой можно применить свои миграции."""
        return {**(env or self.next or self.env), 'CRM_MIGRATE': 'true', **more}

    def aloof(self, url, port):
        """Окружение пробы: своя база, свой порт, сама ничего не начинает — в копии те же расписания и письма; HTTPS — на случайном, чтобы проверить сертификат, не мешая работающей CRM."""
        env = self.allowed(DATABASE_URL=url, CRM_BIND=f'127.0.0.1:{port}', CRM_REHEARSAL='true')
        return {**env, 'CRM_HTTPS': '127.0.0.1:0'} if 'CRM_HTTPS' in env else env

    def settings(self):
        """Окружение новой сборки: переменные `CRM_*` — из файла служб (docs/autostart.md), и убранная из него больше не действует."""
        path = Path(self.args.settings).expanduser()
        if not path.exists():
            return dict(self.env)
        given = dict(line.split('=', 1) for line in path.read_text().splitlines() if '=' in line and not line.startswith('#'))
        return self.chosen({**{k: v for k, v in self.env.items() if not k.startswith('CRM_') or k == 'CRM_BIND'},
                            **{k: unquoted(v) for k, v in given.items() if k.startswith('CRM_')}})

    def certificate_changed(self):
        """Сервер читает сертификат при запуске: перевыпущенный начнёт действовать только после перезапуска."""
        ticks = int(Path(f'/proc/{self.pid}/stat').read_text().rsplit(')', 1)[1].split()[19])
        started = time.time() - float(Path('/proc/uptime').read_text().split()[0]) + ticks / os.sysconf('SC_CLK_TCK')
        files = [Path(self.next[name]) for name in ('CRM_HTTPS_CERT', 'CRM_HTTPS_KEY') if 'CRM_HTTPS' in self.next and name in self.next]
        return any(path.exists() and path.stat().st_ctime > started for path in files)

    def https_port(self):
        return int(self.next['CRM_HTTPS'].rsplit(':', 1)[1]) if 'CRM_HTTPS' in self.next else None

    # --- Сборка и проба --------------------------------------------------------

    def packages(self, web):
        """Соседние пакеты страницы, собранные из закреплённых коммитов: имя → папка. Рабочие папки соседей в сборку не входят."""
        linked = {n: v[5:] for n, v in json.loads((web / 'package.json').read_text()).get('dependencies', {}).items() if v.startswith('file:')}
        pinned = json.loads((web / PINNED).read_text()) if (web / PINNED).exists() else {}
        if wrong := sorted({*linked} ^ {*pinned}) or [n for n, sha in pinned.items() if not re.fullmatch('[0-9a-f]{40}', str(sha))]:
            raise Refused(f'web/{PINNED}: нужен полный SHA для каждой file:-зависимости web/package.json и ни для чего больше: {", ".join(wrong)}')
        return {name: self.package(Path(os.path.normpath(self.repo / 'web' / path)), pinned[name]) for name, path in linked.items()}

    def editor(self, tree):
        """Папка с редактором флоу того коммита Flowman, с которым собран сервер; None — в этой сборке флоу не встроены."""
        manifest = tree / 'server/Cargo.toml'
        pin = re.search(r'^flowman-server = .*\brev = "([^"]*)"', manifest.read_text() if manifest.exists() else '', re.M)
        if pin is None:
            return None
        if not re.fullmatch('[0-9a-f]{40}', pin[1]):
            raise Refused('server/Cargo.toml: у flowman-server нужен полный SHA')
        return self.package(self.repo.parent / 'flowman', pin[1], 'server/Cargo.toml', EDITOR, ('--', '--base', '/flowman/')) / 'dist'

    def embed_flows(self, tree):
        """Настройки встроенных флоу: редактор и ключ их учётных данных. Ключ в первый раз выкатка заводит сама; пустой в файле
        настроек — флоу выключены нарочно."""
        editor = self.editor(tree)
        if editor is None:
            return
        is_kept = Path(self.args.settings).expanduser().exists()
        if is_kept and FLOWS_UI not in self.next:
            self.new_settings[FLOWS_UI] = str(self.editors / 'flowman')
        self.next[FLOWS_UI] = str(editor)
        if 'CRM_URL' not in self.next:
            say('Внимание: в настройках нет CRM_URL — вход OAuth2 у флоу вернёт браузер на http://localhost:8080')
        self.has_flows = bool(self.next.get(FLOWS_KEY))
        if FLOWS_KEY in self.next:
            return
        if not is_kept:
            return say(f'Внимание: флоу выключены — в окружении сервера нет {FLOWS_KEY} (docs/embedded-flows.md)')
        # Из файла ключ пропал, а CRM с ним ещё работает: другого такого нет.
        self.next[FLOWS_KEY] = self.new_settings[FLOWS_KEY] = self.env.get(FLOWS_KEY) or secrets.token_hex(32)
        self.has_flows = True

    def save_settings(self):
        """До запуска: ключ, которым уже что-то зашифровано, терять нельзя."""
        if not self.new_settings:
            return
        path = Path(self.args.settings).expanduser()
        old = path.read_text()
        path.chmod(0o600)
        with open(path, 'a') as out:
            out.write('\n' * bool(old and not old.endswith('\n')))
            out.write('# Встроенные флоу (docs/embedded-flows.md)\n')
            out.writelines(f'{name}={value}\n' for name, value in self.new_settings.items())
            out.flush()
            os.fsync(out.fileno())
        if FLOWS_KEY in self.new_settings:
            what = 'ключ флоу возвращён в настройки' if self.env.get(FLOWS_KEY) else 'заведён ключ флоу'
            say(f'Внимание: {what}, {FLOWS_KEY} в {path}. Его нет в копиях базы: сохранить в надёжном месте')

    def package(self, sibling, sha, pinned=f'web/{PINNED}', source='.', build=()):
        """Готовый пакет — package.json и dist; собирается один раз на коммит."""
        if subprocess.run(['git', '-C', sibling, 'cat-file', '-e', f'{sha}^{{commit}}'], capture_output=True).returncode:
            raise Refused(f'в {sibling} нет закреплённого коммита {sha} ({pinned}); забрать его: git -C {sibling} fetch')
        if (head := git(sibling, 'rev-parse', 'HEAD')) != sha:
            count = lambda commits: git(sibling, 'rev-list', '--count', commits)
            where = f'Внимание: {sibling.name} в соседней папке на {head[:7]}'
            if behind := int(count(f'{head}..{sha}')):
                say(f'{where}, а сборка идёт с закреплённым {sha[:7]}: соседняя папка отстаёт, в ней нет закреплённых коммитов: {behind}')
            else:
                say(f'{where} (новых коммитов: {count(f"{sha}..{head}")}), а сборка идёт с закреплённым {sha[:7]}. '
                    f'Чтобы взять новый, вписать в {pinned} и закоммитить {head}')
        kept = self.editors
        ready = kept / f'{sibling.name}-{sha}'
        if not ready.is_dir():
            say(f'Сборка {sibling.name} {sha[:7]}')
            with tempfile.TemporaryDirectory(dir=self.state, prefix='release-package-', ignore_cleanup_errors=True) as out:
                unpack(sibling, sha, Path(out))
                work = Path(out) / source
                run('npm', 'ci', '--no-audit', '--no-fund', cwd=work, what=f'зависимости {sibling.name}')
                run('nice', '-n', '10', 'npm', 'run', 'build', *build, cwd=work, what=f'сборка {sibling.name}')
                if not (work / 'dist').is_dir():
                    raise Refused(f'сборка {sibling.name} не дала dist')
                partial = kept / f'{ready.name}.partial'
                shutil.rmtree(partial, ignore_errors=True)
                shutil.copytree(work / 'dist', partial / 'dist')
                shutil.copy(work / 'package.json', partial)
                partial.rename(ready)
        os.utime(ready)  # хранятся те, что нужны были последними
        versions = [p for p in kept.iterdir() if re.fullmatch(re.escape(sibling.name) + '-[0-9a-f]{40}', p.name)]
        used = self.env.get(FLOWS_UI, '')  # с этим редактором вернётся прежняя сборка
        for old in sorted(versions, key=lambda p: p.stat().st_mtime_ns)[:-PACKAGES_KEPT]:
            if not used.startswith(f'{old}/'):
                shutil.rmtree(old)
        return ready

    @staticmethod
    def link_modules(installed, modules, packages):
        """Установленное — ссылками, закреплённые пакеты — папками, как из реестра: React им достаётся тот же, что у страницы."""
        for source in [*installed.glob('[!.@]*'), *installed.glob('@*/*'), installed / '.bin']:
            name = source.relative_to(installed)
            if str(name) not in packages and source.exists():
                (modules / name).parent.mkdir(parents=True, exist_ok=True)
                (modules / name).symlink_to(source.resolve())
        for name, ready in packages.items():
            shutil.copytree(ready, modules / name)

    def build_client(self, tree, sha):
        """Страница новой сборки: папка в `self.pages`, названная по содержимому. Собирается всегда: CRM могла остаться на прежней."""
        installed = tree / 'web/node_modules'
        if not installed.is_dir():
            raise Refused(f'{tree}/web: зависимости клиента не установлены (npm ci)')
        for left in [*self.state.glob('release-web-*'), *self.state.glob('release-package-*')]:
            shutil.rmtree(left, ignore_errors=True)  # от убитого запуска; блокировка у нас, чужого здесь нет
        with tempfile.TemporaryDirectory(dir=self.state, prefix='release-web-', ignore_cleanup_errors=True) as work:
            # Сборка — в стороне: в дереве ветки пакеты ведут в рабочие папки соседей.
            web, out = Path(work) / '1/2/3/web', Path(work) / 'out'
            unpack(tree, sha, web.parent)
            packages = self.packages(web)
            for name, path in json.loads((web / 'package.json').read_text()).get('dependencies', {}).items():
                if name in packages:
                    link = Path(os.path.normpath(web / path[5:]))
                    link.parent.mkdir(parents=True, exist_ok=True)
                    link.symlink_to(packages[name])
            # Сверка package.json с package-lock.json — до node_modules: даже пробная установка их переписывает.
            run('npm', 'ci', '--dry-run', '--no-audit', '--no-fund', cwd=web, what='package-lock.json клиента')
            self.link_modules(installed, web / 'node_modules', packages)
            out.mkdir()
            run('nice', '-n', '10', 'npm', 'run', 'build', '--', '--outDir', out, '--emptyOutDir', cwd=web, what='сборка клиента')
            if not (out / 'index.html').is_file():
                raise Refused('сборка клиента не дала index.html')
            files = sorted(p for p in out.rglob('*') if p.is_file())
            # Браузеру уходят сжатые: разошлись с обычными — страница сломана, а по обычным этого не увидеть.
            if stale := [p.name for p in files if p.suffix == '.gz' and gzip.decompress(p.read_bytes()) != p.with_suffix('').read_bytes()]:
                raise Refused(f'сжатые файлы клиента не совпадают с обычными: {", ".join(stale)}')
            name = hashlib.sha256('\n'.join(f'{p.relative_to(out)} {digest(p)}' for p in files).encode()).hexdigest()[:16]
            page = self.pages / name
            if not page.is_dir():
                self.pages.mkdir(exist_ok=True)
                partial = self.pages / f'{name}.partial'
                shutil.rmtree(partial, ignore_errors=True)
                shutil.copytree(out, partial)
                partial.rename(page)
        say(f'Клиент собран: {page.name}' + ''.join(f', {ready.name[:-33]}' for ready in packages.values()))
        return str(page)

    def keep_page(self):
        """CRM работает с новой страницей: на неё указывает `current` — для запуска службой. Остаются она и прежняя: из неё сервер
        отдаёт части открытым вкладкам. Страница та же — та же и прежняя."""
        self.point(self.editors / 'flowman', (self.next or self.env).get(FLOWS_UI, ''))
        page = Path((self.next or self.env).get('CRM_WEB', ''))
        if page.parent != self.pages or not re.fullmatch(r'[0-9a-f]{16}', page.name) or not page.is_dir():
            return
        self.point(self.pages / 'current', page)
        if str(page) == self.env.get('CRM_WEB'):
            return
        for old in self.pages.iterdir():
            if re.fullmatch(r'[0-9a-f]{16}', old.name) and str(old) not in (str(page), self.env.get('CRM_WEB')):
                shutil.rmtree(old)

    @staticmethod
    def point(link, target):
        """Ссылка для запуска службой — на то, с чем CRM работает сейчас."""
        if not str(target).startswith(f'{link.parent}/'):
            return
        fresh = link.with_name(f'.{link.name}')
        fresh.unlink(missing_ok=True)
        fresh.symlink_to(os.path.relpath(target, link.parent))
        os.replace(fresh, link)

    def build(self, tree):
        env = {**os.environ, 'CARGO_BUILD_JOBS': str(self.args.jobs)}
        env.pop('CARGO_TARGET_DIR', None)
        run('nice', '-n', '10', 'cargo', 'build', cwd=tree / 'server', env=env, what='cargo build')
        return tree / 'server/target/debug/mycrm-server'

    def drop_trials(self):
        # Метка названа по папке блокировки: под блокировкой такие контейнеры могли остаться только от убитого запуска.
        for c in run('docker', 'ps', '-aq', '--filter', f'label={self.label}').split():
            run('docker', 'rm', '-fv', c)

    def trial(self, binary):
        say('Проба новой сборки на копии базы')
        image = run('docker', 'inspect', '-f', '{{.Config.Image}}', self.args.container)
        name, process = f'{LABEL}-{os.getpid()}', None
        self.label = f'{LABEL}={self.state.resolve()}'
        self.drop_trials()
        try:
            run('docker', 'run', '-d', '--name', name, '--label', self.label, '-e', f'POSTGRES_USER={self.db.user}', '-e', 'POSTGRES_PASSWORD=trial',
                '-e', 'POSTGRES_DB=trial', '-p', '127.0.0.1::5432', image, '-c', 'fsync=off')
            port = run('docker', 'port', name, '5432').splitlines()[0].rsplit(':', 1)[1]
            copy = Database(name, f'postgres://{self.db.user}:trial@127.0.0.1:{port}/trial')
            for left in range(120, -1, -1):
                try:
                    copy.psql('SELECT 1')
                    break
                except Refused:
                    if not left:
                        raise
                    time.sleep(0.25)
            self.copy_into(copy)
            before = copy.counts()
            with socket.socket() as s:
                s.bind(('127.0.0.1', 0))
                free = s.getsockname()[1]
            log = self.state / 'release-trial.log'
            with open(log, 'w') as out:
                process = subprocess.Popen([binary], cwd=self.server, env=self.aloof(copy.url.geturl(), free), stdin=subprocess.DEVNULL, stdout=out, stderr=out, preexec_fn=with_parent)
            if not answers(free, process, self.args.wait):
                raise Refused(f'на копии базы новая сборка не запустилась; конец {log}:\n' + '\n'.join(log.read_text().splitlines()[-8:]))
            if status(free, '/') != 200:
                raise Refused('новая сборка не отдаёт страницу CRM')
            if self.has_flows and not flows_work(free):
                raise Refused(f'на копии базы не запустились флоу; конец {log}:\n' + '\n'.join(log.read_text().splitlines()[-8:]))
            versions = copy.versions()
            added = sorted(set(versions) - set(self.db.versions()))
            flow_versions = sorted(set(copy.flow_versions()) - set(self.db.flow_versions()))
            diff = changes(before, copy.counts())
        finally:
            if process and process.poll() is None:
                process.kill()
                process.wait()
            subprocess.run(['docker', 'rm', '-fv', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        say(f'Новые миграции: {", ".join(f"{v:04}" for v in added) or "нет"}. Число строк на копии:')
        if flow_versions:
            say(f'  у Flowman — {", ".join(map(str, flow_versions))}: сорвётся выкатка после них — с прежней сборкой CRM работает, а флоу нет')
        show(diff)
        # Сервер убирает эти строки и сам, но стереть их могла и миграция: решает человек.
        if added and (fewer := [f'{t}: {diff[t][0]} → {diff[t][1]}' for t in TRANSIENT if t in diff and diff[t][1] is not None and diff[t][1] < (diff[t][0] or 0)]):
            say(f'Внимание: с новой миграцией убыли временные строки — {", ".join(fewer)}')
        if lost(diff) and not self.args.allow_loss:
            raise Refused(f'миграция убавляет строки: {", ".join(lost(diff))}. Так задумано — повторить с --allow-loss')
        return lost(diff), versions

    def copy_into(self, copy):
        dump = subprocess.Popen(['docker', 'exec', self.args.container, 'pg_dump', '--lock-wait-timeout=30s', '-U', self.db.user, self.db.name], stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        try:
            run('docker', 'exec', '-i', copy.container, 'psql', '-q', '-U', copy.user, '-d', copy.name, '-v', 'ON_ERROR_STOP=1',
                stdin=dump.stdout, stdout=subprocess.DEVNULL, what='восстановление копии')
        except BaseException:
            dump.kill()
            raise
        finally:
            dump.stdout.close()
            error = dump.stderr.read().decode(errors='replace')
            code = dump.wait()
        if code:
            raise Refused(f'pg_dump: {error[-600:]}')

    # --- Выкатка ---------------------------------------------------------------

    def unchanged(self, main):
        """Никто не вмешался с начала: другой агент мог перезапустить CRM или сдвинуть main."""
        if (now := listener(self.args.port)) != self.pid:
            raise Refused(f'CRM тем временем перезапустил другой процесс: pid был {self.pid}, стал {now}')
        if (head := self.main_tree()) != main:
            raise Refused(f'main тем временем сдвинулся: {main[:7]} → {head[:7]}')

    def make_backup(self, versions, folder=None, name='mycrm-backup'):
        stamp = datetime.datetime.now().strftime('%Y-%m-%d-%H%M%S')
        path = (folder or Path(self.args.backups).expanduser()) / f'{name}-{stamp}-v{max(versions, default=0):04}.dump'
        partial = path.with_name(path.name + '.partial')
        # Своё имя копия получает целой: оборванную под именем .dump приняли бы за годную. O_EXCL и link не
        # перезаписывают ничего, в том числе чужого.
        fd = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with open(fd, 'wb') as out:
                run('docker', 'exec', self.args.container, 'pg_dump', '--lock-wait-timeout=30s', '-U', self.db.user, '-Fc', self.db.name, stdout=out, what='pg_dump')
                os.fsync(out.fileno())
            with open(partial, 'rb') as f:
                listing = run('docker', 'exec', '-i', self.args.container, 'pg_restore', '-l', stdin=f, what='pg_restore -l')
            if 'TABLE DATA' not in listing:
                raise Refused('в копии базы нет данных')
            os.link(partial, path)
        finally:
            partial.unlink()
        self.backup = path

    def start(self, binary, title):
        """Запускает сборку. Сигнал посреди запуска ждёт, пока процесс записан: иначе о нём никто бы не узнал."""
        mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        try:
            with open(self.log, 'ab') as out:
                env = self.allowed(self.env if binary == self.kept else None)
                self.new, self.title = subprocess.Popen([binary], cwd=self.server, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=out,
                                                        start_new_session=True, preexec_fn=plain_signals), title
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, mask)

    def stop(self, versions):
        if self.pid is None:
            return
        # Прежняя сборка, окружение и версии базы — до остановки: по ним CRM поднимет и следующий запуск, если этот убьют.
        shutil.copy2(f'/proc/{self.pid}/exe', self.kept.with_suffix('.new'))
        os.replace(self.kept.with_suffix('.new'), self.kept)
        with open(os.open(self.kept_env, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
            json.dump({'versions': versions, 'env': self.env}, f)
        self.kept_versions, self.down = versions, True
        signal.pidfd_send_signal(self.pidfd, signal.SIGTERM)
        if not select.select([self.pidfd], [], [], self.args.wait)[0]:
            raise Refused(f'прежний сервер (pid {self.pid}) не остановился за {self.args.wait} с')

    def restart(self, expected_loss, expected_versions):
        versions = self.db.versions()
        self.stop(versions)
        before = self.db.counts()
        if versions or before:
            self.make_backup(versions)
            say(f'Копия базы: {self.backup}')
        else:
            say('База пустая: первая установка, копировать нечего')
        self.launch('новая сборка')
        diff, versions = changes(before, self.db.counts()), self.db.versions()
        say(f'CRM запущена: pid {self.new.pid}, миграции базы — до {max(versions, default=0):04}. Число строк:')
        show(diff)
        if (port := self.https_port()) and status(port, scheme='https') != 401:
            say(f'Внимание: HTTPS на порту {port} не отвечает')
        if unexpected := set(lost(diff)) - set(expected_loss):
            raise Refused(f'строк стало меньше, чем на пробе: {", ".join(sorted(unexpected))}; копия — {self.backup}')
        if versions != expected_versions:
            raise Refused(f'миграции базы не те, что после пробы: {sorted(set(versions) ^ set(expected_versions))}')
        if self.has_flows and not flows_work(self.args.port):
            raise Refused('CRM работает, а флоу не запустились')

    def launch(self, title):
        if (other := listener(self.args.port)) is not None:
            raise Refused(f'порт {self.args.port} занял другой процесс: pid {other}')
        self.start(self.binary, title)
        if not answers(self.args.port, self.new, self.args.wait * PATIENCE):
            raise Refused('новый сервер не ответил; конец журнала:\n' + '\n'.join(self.log.read_text(errors='replace').splitlines()[-8:]))
        self.down = False
        self.kept_env.unlink(missing_ok=True)
        self.kept.unlink(missing_ok=True)
        self.keep_page()

    def check_https(self):
        port = self.https_port()
        if port is None:
            return
        cert = self.next.get('CRM_HTTPS_CERT', '')
        if subprocess.run(['openssl', 'x509', '-checkend', str(60 * 86400), '-noout', '-in', cert], capture_output=True).returncode:
            say(f'Внимание: сертификат HTTPS кончается меньше чем через 60 дней — deploy/https/make-cert.sh ({cert})')
        if (other := listener(port)) not in (None, self.pid):
            text = f'порт HTTPS {port} занял другой процесс: pid {other}'
            if self.args.command == 'deploy':
                raise Refused(text)
            say(f'Внимание: {text}; до выкатки его надо освободить')

    # --- Ежедневная копия --------------------------------------------------------

    def daily(self):
        """Работает и при остановленной CRM: о базе спрашивает сам контейнер."""
        box = self.args.container
        port = run('docker', 'port', box, '5432').splitlines()[0].rsplit(':', 1)[1]
        user, name = (run('docker', 'exec', box, 'printenv', key) for key in ('POSTGRES_USER', 'POSTGRES_DB'))
        self.db = Database(box, f'postgres://{user}@127.0.0.1:{port}/{name}')
        folder = Path(self.args.daily).expanduser()
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.make_backup(self.db.versions(), folder, DAILY)
        self.prune(folder)
        say(f'Копия базы: {self.backup}')
        self.started = True  # копия уже есть: дальше может подвести только второе место
        if not self.args.also:
            return say('Второе место не задано (--also): копия лежит только на этом компьютере')
        place = Path(self.args.also).expanduser()
        if not place.is_dir():  # отключённый диск: создать папку значило бы писать на свой же
            raise Refused(f'второго места нет: {place}')
        second, partial = place / self.backup.name, place / (self.backup.name + '.partial')
        try:
            fd = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with open(self.backup, 'rb') as source, open(fd, 'wb') as out:
                shutil.copyfileobj(source, out)
                out.flush()
                os.fsync(out.fileno())
            if digest(partial) != digest(self.backup):
                raise Refused(f'копия во втором месте не совпала: {place}')
            os.rename(partial, second)
        finally:
            partial.unlink(missing_ok=True)
        self.prune(place)
        say(f'И во втором месте: {second}')

    def prune(self, folder):
        """Старше последних --keep убираются только ежедневные копии: снятые выкаткой и чужие файлы не трогаются."""
        for old in self.copies(folder)[:-self.args.keep]:
            old.unlink()
        # Оборванные вместе с компьютером: сама копия своё недописанное убирает.
        for part in self.copies(folder, '.partial'):
            if time.time() - part.stat().st_mtime > 86400:
                part.unlink()

    @staticmethod
    def copies(folder, end=''):
        names = re.compile(DAILY + r'-\d{4}-\d\d-\d\d-\d{6}-v\d{4,}\.dump' + re.escape(end))
        return sorted(p for p in folder.iterdir() if names.fullmatch(p.name)) if folder.is_dir() else []

    def mark(self, failure):
        """Отметка о неудачной копии (None — удалась): по ней CRM скажет администратору."""
        mark = Path(self.args.daily).expanduser() / FAILED
        try:
            if failure is None:
                return mark.unlink(missing_ok=True)
            mark.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            mark.touch(mode=0o600)
            mark.write_text(f'{datetime.datetime.now():%Y-%m-%d %H:%M} {failure}\n')
        except OSError as e:  # диск полон: о копии скажет её возраст
            say(f'Отметка о копии: {e}')

    def check_copies(self):
        folder = Path(self.next.get('CRM_BACKUPS', self.args.daily)).expanduser()
        newest = max((p.stat().st_mtime for p in self.copies(folder)), default=0)
        if (folder / FAILED).exists():
            say(f'Внимание: последняя ежедневная копия базы не удалась — systemctl --user status mycrm-backup, {folder / FAILED}')
        elif time.time() - newest > LATE:
            say(f'Внимание: свежей ежедневной копии базы нет ({folder}) — systemctl --user list-timers mycrm-backup.timer')
        if 'CRM_BACKUPS' not in self.next:
            say(f'Внимание: в настройках нет CRM_BACKUPS={folder} — остановятся ежедневные копии, и CRM об этом не скажет')

    # --- Восстановление ----------------------------------------------------------

    def restore(self):
        source = Path(self.args.branch).expanduser().resolve()
        if not source.is_file():
            raise Refused(f'нет файла копии: {source}')
        self.pid, self.env = self.running()
        self.db = self.database(self.env)
        if self.args.swap and self.pid and digest(self.binary) != digest(f'/proc/{self.pid}/exe'):
            raise Refused('в основном дереве собран не тот сервер, что работает: сначала release.py deploy')
        stamp = datetime.datetime.now().strftime('%Y%m%d_%H%M%S')
        fresh, before = f'{self.db.name}_restore_{stamp}', f'{self.db.name}_before_{stamp}'
        self.db.psql(f'CREATE DATABASE "{fresh}"', 'postgres')
        try:
            with open(source, 'rb') as f:
                run('docker', 'exec', '-i', self.args.container, 'pg_restore', '--exit-on-error', '-U', self.db.user, '-d', fresh, stdin=f, what='pg_restore')
            copy = Database(self.args.container, self.db.url._replace(path='/' + fresh).geturl())
            try:
                copy.psql('ANALYZE')  # у развёрнутой базы нет статистики, и списки были бы медленными, пока её не соберёт autovacuum
            except Refused as e:
                say(f'Внимание: статистику для запросов собрать не вышло, первое время CRM может быть медленной: {e}')
            versions = copy.versions()
            say(f'Копия {source.name}: миграции до {max(versions, default=0):04}. Число строк сейчас → в копии:')
            try:
                show(changes(self.db.counts(), copy.counts()))
            except Refused as e:  # возвращаются к копии и тогда, когда рабочая база испорчена
                say(f'  рабочую базу не прочитать: {e}')
            self.try_on(copy)
            if self.args.swap:
                self.swap(fresh, before)
        finally:
            if not self.swapped:
                self.db.psql(f'DROP DATABASE IF EXISTS "{fresh}" WITH (FORCE)', 'postgres')
        if not self.args.swap:
            return say('Копия годится: сервер на ней работает. Рабочая база не менялась. Перейти на копию — повторить с --swap')
        say(f'CRM работает на базе из копии, pid {self.new.pid}. Прежняя база цела: {before} в том же контейнере')

    def try_on(self, copy):
        """Нынешняя сборка на развёрнутой копии: недостающие миграции ставит здесь же, до остановки CRM."""
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            free = s.getsockname()[1]
        log = self.state / 'release-trial.log'
        with open(log, 'w') as out:
            process = subprocess.Popen([self.binary], cwd=self.server, env=self.aloof(copy.url.geturl(), free),
                                       stdin=subprocess.DEVNULL, stdout=out, stderr=out, preexec_fn=with_parent)
        try:
            if not answers(free, process, self.args.wait * PATIENCE):
                raise Refused(f'на этой копии сервер не запустился; конец {log}:\n' + '\n'.join(log.read_text().splitlines()[-8:]))
            if flows_work(free) is False:  # данные CRM важнее
                say(f'Внимание: на этой копии флоу не работают, причина — в {log}. Часто это другой {FLOWS_KEY}: нужен тот, что был при копии')
        finally:
            process.kill()
            process.wait()

    def swap(self, fresh, before):
        name = self.db.name
        try:
            versions = self.db.versions()
        except Refused:  # рабочая база испорчена
            versions = None
        self.started = True
        self.stop(versions)
        # Одной транзакцией: база с рабочим именем есть всегда. Прежняя остаётся целой — отдельная её копия не нужна.
        rename = 'ALTER DATABASE "{}" RENAME TO "{}"; ALTER DATABASE "{}" RENAME TO "{}"'
        # Сигнал посреди обмена ждёт: иначе не узнать, чья база теперь рабочая. Приходит он уже внутри try — и обмен откатится.
        mask = signal.pthread_sigmask(signal.SIG_BLOCK, SIGNALS)
        try:
            try:
                self.db.psql(rename.format(name, before, fresh, name), 'postgres')
                self.swapped = True
            finally:
                signal.pthread_sigmask(signal.SIG_SETMASK, mask)
            self.launch('сервер на базе из копии')
        except BaseException:
            on_signals(signal.SIG_IGN)  # второй сигнал не должен прервать возврат; дальше их не слушает и main
            if self.new and self.new.poll() is None:
                self.new.kill()
                self.new.wait()
            if self.swapped:
                self.aside = before
                self.db.psql(rename.format(name, fresh, before, name), 'postgres')
                self.swapped, self.aside = False, None
            raise

    def recover(self):
        """CRM лежит: оставить работать ту сборку, которая подходит базе. Прежняя на базе с новой миграцией не запустится."""
        if self.aside:
            raise Refused('под рабочим именем осталась база из копии: CRM не запускается, пока имена не возвращены')
        port, seconds = self.args.port, self.args.wait * PATIENCE
        versions = self.db.versions()
        if not versions:  # по пустому ответу не решить, какая сборка подходит, а новая ещё и поставила бы миграции
            raise Refused('база не ответила, какие миграции в ней стоят')
        if self.new and self.new.poll() is None:
            if versions == self.kept_versions:
                self.new.terminate()
                self.new.wait(self.args.wait)
            else:
                say('База уже изменена миграцией: новый сервер не остановлен, ждём его ответа')
                if answers(port, self.new, seconds):
                    self.keep_page()
                return
        if listener(port) is not None or self.kept_versions is None:
            return None
        if self.db.versions() == self.kept_versions:
            self.start(self.kept, 'прежняя сборка')
        else:
            say('База уже изменена миграцией: прежняя сборка на ней не запустится, ещё раз запускаем новую')
            self.start(self.binary, 'новая сборка')
        if answers(port, self.new, seconds):
            self.kept_env.unlink(missing_ok=True)
            if self.title == 'новая сборка':
                self.keep_page()

    def report(self):
        """Что сейчас с CRM — по порту и процессам, а не по тому, что скрипт собирался сделать."""
        pid = listener(self.args.port)
        if pid is None:
            alive = self.new and self.new.poll() is None
            crm = f'ЕЩЁ ЗАПУСКАЕТСЯ, {self.title}, pid {self.new.pid}; журнал — {self.log}' if alive else 'ОСТАНОВЛЕНА'
        elif pid == self.pid:
            crm = f'работает прежний сервер, pid {pid}'
        elif self.new and pid == self.new.pid:
            crm = f'работает {self.title}, pid {pid}'
            if self.title == 'прежняя сборка' and 'CRM_WEB' not in self.env:
                say('Прежняя сборка страницу не отдаёт: если Vite был остановлен, запустить его снова')
        else:
            crm = f'на порту {self.args.port} pid {pid}' + (', не из этой выкатки' if self.db else '')
        if pid and flows_work(self.args.port) is False:
            crm += f', но ФЛОУ НЕ РАБОТАЮТ, причина — в {self.log}'
        if self.aside:
            say(f'ВНИМАНИЕ: настоящая база — {self.aside}, а {self.db.name} — база из копии. Переименовать их обратно, потом release.py deploy')
        base = f'миграции базы — до {max(self.db.versions(), default=0):04}' if self.db else 'база не проверена'
        head = git(self.repo, 'rev-parse', '--short', 'HEAD')
        say(f'CRM: {crm}; {base}; main на {head}; копия базы: {self.backup or "не снята"}')

    def client(self):
        """Зависимости клиента: отметка переживает сбой, и следующий запуск установит их, хотя main уже сдвинут."""
        if self.npm_due.exists():
            # Не `npm ci`: он стирает node_modules, из которых прямо сейчас работает клиент. Файлы main не меняются.
            run('npm', 'install', '--no-save', '--no-audit', '--no-fund', cwd=self.repo / 'web', what='npm install')
            self.npm_due.unlink()
            say('Зависимости клиента обновлены')

    def go(self):
        self.lock()
        if self.args.command == 'backup':
            self.daily()
            return self.mark(None)
        if self.args.command == 'restore':
            return self.restore()
        tree, sha = self.branch_tree()
        self.pid, self.env = self.running()
        self.db = self.database(self.env)
        say(f'main {self.main[:7]} → {sha[:7]}, CRM: {f"pid {self.pid}" if self.pid else "остановлена"}, база {self.db.name} на {max(self.db.versions(), default=0):04}')
        built = self.build(tree)
        if git(tree, 'rev-parse', 'HEAD') != sha or git(tree, 'status', '--porcelain'):
            raise Refused(f'{tree} изменили во время сборки: собрано не то, что выкатывается')
        self.next = self.settings()
        self.check_https()
        self.check_copies()
        if self.args.command == 'deploy' and sha == self.main and self.npm_due.exists():
            self.started = True
            self.client()
        self.next['CRM_WEB'] = self.build_client(tree, sha)
        self.embed_flows(tree)
        same = self.next == self.env and not (self.pid and self.certificate_changed())
        if same and sha == self.main and self.pid and digest(built) == digest(f'/proc/{self.pid}/exe'):
            if self.args.command == 'deploy':
                self.keep_page()
            return say('CRM уже работает на этой сборке: перезапуск не нужен')
        expected = self.trial(built)
        if self.args.command == 'check':
            return say('Проба прошла. CRM и main не менялись')
        self.unchanged(self.main)
        self.started = True
        if sha != self.main:
            if git(self.repo, 'diff', '--name-only', self.main, sha, '--', 'web/package.json', 'web/package-lock.json'):
                self.npm_due.touch()
            git(self.repo, 'merge', '--ff-only', sha)
            say(f'main переведён на {sha[:7]}')
        self.client()
        if sha != self.main:
            self.build(self.repo)
        self.unchanged(sha)
        if same and self.pid and digest(self.binary) == digest(f'/proc/{self.pid}/exe'):
            self.keep_page()
            return say(f'Сервер и страница в {sha[:7]} не изменились: CRM не перезапускалась')
        self.save_settings()
        self.restart(*expected)
        ahead = subprocess.run(['git', '-C', self.repo, 'rev-list', '--count', 'origin/main..main'], capture_output=True, text=True).stdout.strip()
        say(f'Готово. На GitHub не отправлено коммитов: {ahead or "неизвестно"}. Записать в память: {sha[:7]}, копия {self.backup or "не нужна"}')


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(1, f'{message}\n')


def main():
    p = Parser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('command', choices=['check', 'deploy', 'backup', 'restore'], help='check — только проба на копии; deploy — выкатить; backup — ежедневная копия; restore — вернуть базу из копии')
    p.add_argument('branch', nargs='?', help='ветка со своим worktree; без неё — нынешний main; для restore — файл копии')
    p.add_argument('--allow-loss', action='store_true', help='миграция вправе убавить строки (по умолчанию — отказ)')
    p.add_argument('--swap', action='store_true', help='restore: перевести CRM на базу из копии (по умолчанию — только проба)')
    p.add_argument('--daily', default='~/.local/state/mycrm/backups', help='backup: папка ежедневных копий')
    p.add_argument('--also', help='backup: второе место, например папка на другом диске')
    p.add_argument('--keep', type=int, default=30, help='backup: сколько ежедневных копий хранить в каждом месте (30)')
    p.add_argument('--jobs', type=int, default=4, help='сколько ядер отдать cargo (4)')
    p.add_argument('--wait', type=int, default=30, help='сколько секунд ждать остановки и запуска сервера (30)')
    p.add_argument('--repo', help='основное дерево, из которого работает CRM (то, которому принадлежит скрипт)')
    p.add_argument('--container', default='mycrm-db-1', help='контейнер рабочей базы')
    p.add_argument('--port', type=int, default=8080, help='порт сервера CRM')
    p.add_argument('--settings', default='~/.config/mycrm/server.env', help='настройки сервера: переменные CRM_*')
    p.add_argument('--state', default='~/.local/state/mycrm', help='папка журналов и блокировки')
    p.add_argument('--backups', default='~', help='папка копий базы')
    args = p.parse_args()
    if args.command == 'restore' and not args.branch:
        p.error('restore: не назван файл копии')
    if args.keep < 1:
        p.error('--keep: хотя бы одна копия')
    args.repo = args.repo or main_worktree()
    release = Release(args)

    def interrupted(number, _):
        raise Interrupted(f'прервано сигналом {signal.Signals(number).name}')
    on_signals(interrupted)
    try:
        release.go()
    except (Exception, Interrupted) as e:  # любая причина обязана дать код и состояние, а не трассировку
        on_signals(signal.SIG_IGN)
        if args.command == 'backup':
            release.mark(e)
        say(f'{"СБОЙ" if release.started else "ОТКАЗ, main и база не изменены"}: {e}')
        for step in ([release.recover] if release.down else []) + [release.report]:
            try:
                step()
            except Exception as error:  # noqa: BLE001 — следующий шаг всё равно нужен
                say(f'{"Восстановление CRM" if step == release.recover else "Состояние"}: не удалось, {error}')
        sys.exit(2 if release.started else 1)


if __name__ == '__main__':
    main()
