---
name: mycrm-ui-smoke
description: Живая проверка интерфейса mycrm без браузера пользователя — запуск сервера и Vite (или переиспользование уже запущенных), вход, headless-сценарии через cdp.cjs с готовыми помощниками (вход, клик по кнопке/вкладке, ввод в React-поле и select), селекторы карточки записи и таблиц менеджера объектов, временные данные через API, проверка ширин грида, уборка после себя. Читать перед любой проверкой карточки записи, редактора формы, менеджера объектов или списков mycrm «глазами», после того как тесты зелёные.
---

# Смоук интерфейса mycrm

Общие грабли CDP-драйвера — глобальный скилл `claude-in-chrome-local-smoke`; здесь только то, что
специфично для mycrm (проверено 2026-12-14 на вкладках формы записи).

## Запуск

0. Сначала `ps -eo pid,args | grep -E 'mycrm-server|vite --host'`: сервер и Vite часто уже запущены прошлой сессией
   из этого же дерева — Vite отдаёт текущие правки, их переиспользовать и не останавливать (не свои). Перезапуск
   сервера нужен, только если менялся `server/`.
1. `docker compose up -d` в корне; сервер: `cd server && cargo build`, затем в фоне
   `DATABASE_URL=postgres://mycrm:mycrm@127.0.0.1:5432/mycrm CRM_COOKIE_SECURE=false ./target/debug/mycrm-server`
   (при старте сам применяет новые миграции к базе `mycrm` — до этого снять дамп затрагиваемых таблиц:
   `docker compose exec -T db pg_dump -U mycrm -d mycrm -t crm.<таблица>`).
2. Vite в фоне: `cd web && npx vite --host 127.0.0.1 --port 5173`.
3. Готовность: `until curl -s -o /dev/null 127.0.0.1:8080/api/me && curl -s -o /dev/null 127.0.0.1:5173; do sleep 1; done`.
4. Учётка: пароля пользователя `admin` у агента нет. Свой администратор — пароль первой строкой stdin:
   `echo "$PW" | DATABASE_URL=… ./target/debug/mycrm-server create-admin <логин> "<Имя>"` (пароль хранить в
   scratchpad, логин и пароль назвать пользователю; удалить его агент не может — сказать пользователю).
   Администратор `smoke` заведён 2026-12-14: его пароль ищется в scratchpad прошлых сессий —
   `ls /tmp/claude-1000/s/*/scratchpad/smoke_pw` (скопировать в свой scratchpad); нет файла — завести нового.
   Сменить пароль `admin` пользователь может сам: `! … mycrm-server set-password admin`.

## Сценарий

Запуск из `web/` (там Node 20 без `ws`):
`CDP_PROFILE=<scratchpad>/cdp-profile node --experimental-websocket ~/.claude/skills/claude-in-chrome-local-smoke/scripts/cdp.cjs <сценарий.cjs>`.
Помощники — `scripts/smoke-lib.cjs` этого скилла (`const h = require('<путь>/smoke-lib.cjs')(b)`):
`login`, `btn('Edit')`, `tab(/Contacts/)`, `tabs()`, `setValue('#field-website', v)`, `selectValue(sel, v)`, `shot(путь)`.

- Вход — `fetch('/api/auth/login')` из страницы (cookie сессионная: вход в начале КАЖДОГО сценария).
- Записи: `GET /api/records/<object>?limit=50` → `records[].id/name`. Форма объекта: `GET|PUT|DELETE /api/objects/<object>/layout`.
- Временный триггер (таблица триггеров пуста у всех стандартных объектов): `POST /api/objects/<object>/triggers`
  `{label, active, timing:'before', events:['insert'], order, source:'// smoke'}` → 201 `{id}`; `import`/`export` в
  `source` → 400 `invalid_script`. Удалить в `finally`: `DELETE …/triggers/<id>` → 204.
- Селекторы: поле ввода карточки `#field-<api-имя>`; полоса вкладок `.tab-strip button` (`aria-selected`);
  метка ошибки на вкладке — в тексте кнопки («Details! 1 error»); баннер ошибки `.error-banner`.
- Ширина: `Emulation.setDeviceMetricsOverride` (узкий экран — < 900px).
- Ширины грида: горизонтальная прокрутка — `.dg-virtualScroller` с `scrollWidth > clientWidth` (у
  `.dg-virtualScrollerRenderZone` `clientWidth` 0 — ложное срабатывание); обрезанный заголовок —
  `.dg-columnHeaderTitle` с `scrollWidth > clientWidth`. Проверять на 1300px после любой смены колонок.

## Грабли

- `Illegal invocation` при вводе — см. глобальный скилл (раздел «Что не блокируется»); помощники `smoke-lib.cjs` бросают понятную ошибку сами.
- Условия видимости/фильтр в PUT: `logic` обязателен (`"and"|"or"`), `null` → 400 `invalid_filter`.
- Текст пустого состояния в правке или на форме новой записи («Nothing to fill in…») — кандидат в дефект, а не норма:
  2026-12-14 такой снимок был пропущен, дефект нашло только ревью.
- `b.click(sel)` кликает по координатам центра: элемент ниже экрана (длинная таблица полей) он не достанет —
  сначала `scrollIntoView({block:'center'})`. Таблицы настройки (`.setup-grid`, грид с `autoHeight`) рисуют все
  строки: `[role=row][data-id=<api-имя>]`; в заголовке колонки первая кнопка — сортировка, меню — `.dg-menuIconButton`.
- После проверки вернуть настройку, которую менял (форма: `DELETE …/layout`), и остановить свои фоновые процессы по id задачи.
