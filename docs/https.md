# HTTPS и страница CRM (MC-56)

Страницу отдаёт сам сервер: собранный клиент и API — на одном адресе. Vite (`npx vite`) остаётся только для разработки.

| Адрес | Кому | Что |
|---|---|---|
| `https://<адрес компьютера>:5173` | всем в сети | страница и API, соединение шифруется |
| `http://<тот же адрес>:5173` | — | переводит на `https://`: старые закладки работают |
| `http://127.0.0.1:8080` | только этот компьютер | страница и API; отсюда же `mycrm` и выкатка |

## Настройки сервера

`~/.config/mycrm/server.env`, пути — полные:

```sh
DATABASE_URL=postgres://…
CRM_COOKIE_SECURE=false
CRM_WEB=/home/<пользователь>/.local/state/mycrm/web/current
CRM_HTTPS=0.0.0.0:5173
CRM_HTTPS_CERT=/home/<пользователь>/.config/mycrm/https/server.crt
CRM_HTTPS_KEY=/home/<пользователь>/.config/mycrm/https/server.key
```

По HTTPS cookie сессии — всегда `Secure`; `CRM_COOKIE_SECURE=false` относится к порту 8080, который снаружи не виден.

## Сертификат

`deploy/https/make-cert.sh` заводит в `~/.config/mycrm/https/` свой центр сертификации и сертификат сервера: имя компьютера,
`<имя>.local`, `localhost` и его адрес в сети; другие имена и адреса — `make-cert.sh <папка> <имя или адрес>…`.

- `mycrm-ca.crt` — его один раз устанавливают на каждом компьютере, с которого открывают CRM. Файл не секретный, но переносить его
  надо надёжно (диск, буфер обмена удалённого рабочего стола), а при установке сверить отпечаток: его печатает скрипт.
- `ca.key` — секрет: никому не отдавать. Центр ограничен этим компьютером и частными сетями, подделать им чужой сайт нельзя.
- `server.crt`, `server.key` — у сервера; срок — 800 дней. Подходит к концу — выкатка предупредит.

Сменился адрес компьютера — запустить скрипт ещё раз и перезапустить сервер; на остальных компьютерах ничего менять не надо.
Лучше закрепить адрес за компьютером в настройках роутера.

**Установка центра**

| Где | Как |
|---|---|
| Windows (Chrome, Edge) | двойной щелчок по файлу → Install Certificate → Current User → Place in the following store → **Trusted Root Certification Authorities** |
| macOS | открыть в Keychain Access, у сертификата Trust → When using this certificate → **Always Trust** |
| Linux, Chrome | `chrome://certificate-manager` → Custom → Installed by you → Trusted Certificates → Import |
| Firefox | Settings → Privacy & Security → View Certificates → Authorities → Import → Trust this CA to identify websites |

После установки браузер перезапустить.

## Сборка

Клиента собирает выкатка: `~/.local/state/mycrm/web/<отпечаток>`, `current` — у работающей CRM. Сервер читает файлы при запуске,
поэтому страница меняется вместе с ним, а откат возвращает обе. Открытая страница прежней сборки работает дальше; редко открываемую
часть (редактор триггеров) ей придётся загрузить заново — обновить страницу.
