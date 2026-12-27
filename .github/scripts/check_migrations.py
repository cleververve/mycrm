#!/usr/bin/env python3
"""Миграции, уже бывшие в main, не изменены и не удалены, а номера новых идут дальше (docs/ci.md).

  check_migrations.py <прежний коммит main> [--merged]

Сравнивает закоммиченное: HEAD с названным коммитом. База помнит сумму каждой применённой миграции, и сервер на изменённой не запустится.
--merged — новые уже в main: номер меньше прежних тогда только предупреждение, ведь применённую миграцию не переименовать.
Код возврата: 0 — всё в порядке, 1 — есть нарушения, 2 — сравнить не удалось.
"""
import re
import subprocess
import sys


def migrations(commit):
    """Файл миграции → его содержимое (идентификатор blob)."""
    done = subprocess.run(['git', 'ls-tree', '-r', '-z', '--full-tree', commit, '--', 'migrations/'], capture_output=True, text=True)
    if done.returncode:
        print(f'::error::Коммита {commit} нет в этой копии репозитория: миграции сравнить не с чем, сверить их руками (docs/ci.md). {done.stderr.strip()}')
        sys.exit(2)
    return {path: about.split()[2] for about, path in (entry.split('\t', 1) for entry in done.stdout.split('\0') if entry) if path.endswith('.sql')}


def number(path):
    found = re.fullmatch(r'migrations/(\d{4,})_\w+\.sql', path)
    return int(found[1]) if found else None


def check(before, after, merged):
    """Нарушения и предупреждения: пары «файл, что не так»."""
    wrong, warned = [], []
    for path, content in before.items():
        if path not in after:
            wrong.append((path, 'удалена или переименована, а она уже в main: вернуть, а новое — новой миграцией'))
        elif after[path] != content:
            wrong.append((path, 'изменена, а она уже в main: вернуть прежнюю, а новое — новой миграцией'))
    last = max((number(path) or 0 for path in before), default=0)
    owners = {}
    for path in sorted(after):
        if number(path) is None:
            wrong.append((path, 'имя не вида 0001_name.sql'))
            continue
        if (first := owners.setdefault(number(path), path)) != path:
            wrong.append((path, f'номер уже занят: {first}'))
        if path not in before and number(path) <= last:
            (warned if merged else wrong).append((path, f'номер не больше последнего в main ({last:04}): взять следующий'))
    return wrong, warned


def main():
    arguments = [a for a in sys.argv[1:] if a != '--merged']
    if len(arguments) != 1 or arguments[0].startswith('-'):
        print(__doc__)
        sys.exit(2)
    before, after = migrations(arguments[0]), migrations('HEAD')
    wrong, warned = check(before, after, '--merged' in sys.argv)
    for kind, found in (('error', wrong), ('warning', warned)):
        for path, text in found:
            print(f'::{kind} file={path}::{path}: {text}')
    print(f'Миграций: {len(after)}, новых: {len(after.keys() - before.keys())}, нарушений: {len(wrong)}')
    sys.exit(bool(wrong))


if __name__ == '__main__':
    main()
