# Запуск CRM при включении компьютера (MC-54)

Службы systemd пользователя, файлы — в `deploy/systemd/`:

| Служба | Что делает |
|---|---|
| `mycrm-db` | запускает контейнер `mycrm-db-1` и ждёт, пока база ответит (до 5 минут: Docker поднимается не сразу) |
| `mycrm-server` | сервер на 8080, после базы; журнал — `~/.local/state/mycrm/server.log` |
| `mycrm-web` | клиент (Vite) на 5173; журнал — `~/.local/state/mycrm/vite.log` |
| `mycrm-backup` + таймер | ночная копия, см. [backup.md](backup.md) |

## Установка

```sh
mkdir -p -m 700 ~/.config/mycrm
(umask 077; printf 'DATABASE_URL=postgres://…\nCRM_COOKIE_SECURE=false\n' > ~/.config/mycrm/server.env)
cp deploy/systemd/mycrm-* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable mycrm-server mycrm-web && systemctl --user enable --now mycrm-backup.timer
loginctl enable-linger   # запуск без входа в систему
```

Пути в файлах — `~/Projects/mycrm` и node из `~/.local/opt/node`. `enable` без `--now` работающую CRM не трогает.

## Как это уживается с выкаткой

- Порт занят — служба ничего не запускает: второго сервера не будет.
- `release.py` останавливает сервер обычным сигналом, служба его не поднимает, и новую сборку запускает сам скрипт. До следующего
  включения компьютера она работает без присмотра службы: упадёт — поднять `systemctl --user start mycrm-server`.
- `CRM_MIGRATE` в `server.env` нет: сборка, которой нужны новые миграции, при включении не запустится и назовёт их в журнале.

Сервер, запущенный службой, после падения поднимается сам (до 5 раз за 5 минут). Выключить автозапуск:
`systemctl --user disable mycrm-server mycrm-web`.
