# Запуск CRM при включении компьютера (MC-54)

Службы systemd пользователя, файлы — в `deploy/systemd/`:

| Служба | Что делает |
|---|---|
| `mycrm-db` | запускает контейнер `mycrm-db-1` и ждёт, пока база ответит (до 5 минут: Docker поднимается не сразу) |
| `mycrm-server` | сервер и страница CRM ([https.md](https.md)), после базы; журнал — `~/.local/state/mycrm/server.log`, что в нём и как проверить сервер — [server-log.md](server-log.md) |
| `mycrm-backup` + таймер | ночная копия, см. [backup.md](backup.md) |

## Установка

```sh
mkdir -p -m 700 ~/.config/mycrm
deploy/https/make-cert.sh
(umask 077; $EDITOR ~/.config/mycrm/server.env)   # что в нём — docs/https.md
cp deploy/systemd/mycrm-* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable mycrm-server && systemctl --user enable --now mycrm-backup.timer
loginctl enable-linger   # запуск без входа в систему
```

Пути в файлах — `~/Projects/mycrm`. Страница должна быть уже собрана: её кладёт первая выкатка. `enable` без `--now` работающую CRM не трогает.

Осталась служба `mycrm-web` (Vite, до MC-56) — выключить её: она займёт порт сервера ([https.md](https.md), «Переход с Vite»).

## Как это уживается с выкаткой

- Порт занят — служба ничего не запускает: второго сервера не будет.
- `release.py` останавливает сервер обычным сигналом, служба его не поднимает, и новую сборку запускает сам скрипт. До следующего
  включения компьютера она работает без присмотра службы: упадёт — поднять `systemctl --user start mycrm-server`.
- Выкатка берёт переменные `CRM_*` из `server.env`: поменять настройку — поправить файл и запустить `release.py deploy`.
- `CRM_MIGRATE` в `server.env` нет: сборка, которой нужны новые миграции, при включении не запустится и назовёт их в журнале.

Сервер, запущенный службой, после падения поднимается сам (до 5 раз за 5 минут). Выключить автозапуск:
`systemctl --user disable mycrm-server`.

## Остановилась только база

Docker перезапустили, а компьютер работал — база поднимется сама (`restart: unless-stopped` в `compose.yaml`), и сервер соединится с
ней заново. Контейнеру, созданному раньше этой настройки, её дают один раз: `docker update --restart unless-stopped mycrm-db-1`.
Контейнер остановили руками — сам он не вернётся: `docker start mycrm-db-1`. `systemctl --user start mycrm-db` не поможет: служба
считает себя запущенной.
