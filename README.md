# mycrm

CRM на своём сервере: клиенты, контакты, лиды и сделки, квоты с настройкой продуктов и ценами, заказы, подписки и счета, отчёты и прогноз продаж.
Объекты, поля, формы, права, правила, триггеры и флоу настраивают на страницах, без правки кода.

| Папка | Что в ней |
|---|---|
| `server/` | сервер: Rust (axum, sqlx), один исполняемый файл — API, страница, фоновые дела |
| `web/` | страница: React, TypeScript, Vite |
| `cli/` | команда `mycrm` поверх API — для скриптов ([docs/cli.md](docs/cli.md)) |
| `migrations/` | схема PostgreSQL; новые сервер применяет при запуске, если разрешено (`CRM_MIGRATE=true`) |
| `locale/` | переводы |
| `docs/` | контракты: как что устроено и почему |
| `tests/` | тесты SQL и примеры, общие для сервера и страницы |

## Что нужно для сборки

- Rust — версия в `rust-toolchain.toml`: `rustup` возьмёт её сам, а если её нет — скачает.
- Node.js 20.19 или новее (`engines` в `web/package.json`), npm.
- Docker — для базы и тестов: PostgreSQL 16.
- Соседние репозитории, закрытые; без доступа к ним собираются только `cli/` и словари. Лежат рядом с этой папкой:
  - `../datagrid` и `../charts` — таблица и графики страницы. В каждом один раз `npm ci && npm run build`: страница берёт их `dist`.
    С какими коммитами собирают выкатка и CI, записано в `web/pinned-packages.json` ([docs/ci.md](docs/ci.md)).
  - `flowman` — движок флоу: cargo сам скачивает его по коммиту из `server/Cargo.toml`, если git может прочитать репозиторий.

## Запуск

База для разработки — своя, `mycrm_dev`, а не `mycrm`: в той живёт рабочая CRM, если она есть на этом компьютере. **Сборку из ветки с рабочей базой не
запускать**: с `CRM_MIGRATE=true` она применит к ней свои миграции, и прежняя сборка с такой базой уже не запустится. Порты здесь тоже не рабочие (8080 и 5173).

```sh
docker compose up -d                                          # PostgreSQL на 127.0.0.1:5432; рабочая CRM есть — он уже запущен
docker exec mycrm-db-1 createdb -U mycrm mycrm_dev            # один раз; имя контейнера — из docker compose ps

cd server
export DATABASE_URL=postgres://mycrm:mycrm@127.0.0.1:5432/mycrm_dev
export CRM_MIGRATE=true                                       # применить миграции к этой базе
export CRM_BIND=127.0.0.1:8081
export CRM_COOKIE_SECURE=false                                # вход без HTTPS — только на своём компьютере
cargo run -- create-admin admin "Имя"                         # первый администратор; пароль спросит на терминале
cargo run                                                     # API: http://127.0.0.1:8081

cd ../web                                                     # в другом терминале
npm ci
CRM_API=http://127.0.0.1:8081 npm run dev -- --port 5174      # страница: http://localhost:5174
```

Все настройки сервера — над `fn main` в `server/src/main.rs`. Страница без Vite, HTTPS и сеть — [docs/https.md](docs/https.md), копии базы —
[docs/backup.md](docs/backup.md), вход и защита — [docs/security.md](docs/security.md). Данные для знакомства — [docs/demo-data.md](docs/demo-data.md).

## Проверки

```sh
python3 .claude/skills/mycrm-feature-wiring/scripts/server_tests.py    # сервер и SQL; базы заводит сам, потом --down
python3 .claude/skills/mycrm-ui-smoke/scripts/browser_test.py          # сквозной проход в настоящем браузере
cd web && npm run typecheck && npm run lint && npm test                # страница
cd cli && cargo test                                                   # CLI
```

Те же проверки идут на GitHub: [docs/ci.md](docs/ci.md). Задачи и открытые находки — `todo.md`.
