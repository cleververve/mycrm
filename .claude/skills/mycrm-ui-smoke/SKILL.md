---
name: mycrm-ui-smoke
description: Живая проверка интерфейса mycrm без браузера пользователя — запуск сервера и Vite (или переиспользование уже запущенных), вход, headless-сценарии через cdp.cjs с готовыми помощниками (вход, клик по кнопке/вкладке, ввод в React-поле и select, перетаскивание за ручку в редакторе формы), селекторы по страницам (`pages.md`), временные данные через API, стенд на временной базе с ролями и пользователями (заготовка сценария), проверка ширин грида, уборка после себя. Читать перед любой проверкой карточки записи, редактора формы, менеджера объектов или списков mycrm «глазами», после того как тесты зелёные.
---

# Смоук интерфейса mycrm

Общие грабли CDP-драйвера — глобальный скилл `claude-in-chrome-local-smoke`; здесь только то, что
специфично для mycrm (проверено 2026-12-14 на вкладках формы записи).

## Готовый проход

Основной путь (вход → Lead → конвертация → правка сделки → выход) проверяет одна команда, со своей базой, сервером и браузером:
`python3 -B .claude/skills/mycrm-ui-smoke/scripts/browser_test.py` (`--no-build` — на уже собранном; MC-90, `docs/ci.md`). Сценарий —
`scripts/sales-path.cjs`, драйвер без зависимостей — `scripts/cdp.cjs`: `find`, `click`, `type`, `select` сами ждут элемент и щёлкают мышью, а не
событием. Своей проверке новой страницы — ручной смоук ниже; новый шаг сюда — только если без него не продать.

## Запуск

0. Сначала `ps -eo pid,args | grep -E 'mycrm-server|vite'`: 8080 и 5173 занимает рабочая CRM пользователя (с MC-56 — один сервер, без
   Vite), её не трогать и для смоука не использовать. Стенд прошлой сессии на 8081/5174 — сверить дерево и сборку. Свой поднимать
   рядом: `CRM_BIND=127.0.0.1:8081 … ./target/debug/mycrm-server`, Vite к нему
   `CRM_API=http://127.0.0.1:8081 npx vite --host 127.0.0.1 --port 5174 --strictPort`, сценарий с `MYCRM_WEB=http://127.0.0.1:5174`.
1. Только временная база — своя, не `mycrm` контейнера `mycrm-db-1`: это рабочая CRM пользователя. `CREATE DATABASE smoke` в своём
   тестовом контейнере, `cd server && cargo build`, затем в фоне `DATABASE_URL=…/smoke CRM_BIND=127.0.0.1:8081 CRM_COOKIE_SECURE=false
   CRM_MIGRATE=true ./target/debug/mycrm-server`. Без `CRM_MIGRATE=true` сервер новых миграций не применяет и не запускается (MC-53).
2. Vite в фоне: `cd web && CRM_API=http://127.0.0.1:8081 npx vite --host 127.0.0.1 --port 5174 --strictPort`. Порты 8080 и 5173 — у CRM
   пользователя. Проверить саму сборку (CSP, HTTPS) — `npm run build` и серверу `CRM_WEB=…/web/dist`: страница на 8081 (`docs/https.md`).
   Перед выпуском, который меняет сборку, зависимости или загрузку страницы, это обязательно: раздел «Собранная страница» ниже.
3. Готовность: `until curl -s -o /dev/null 127.0.0.1:8081/api/me && curl -s -o /dev/null 127.0.0.1:5174; do sleep 1; done`.
4. Учётка: пароля пользователя `admin` у агента нет. Свой администратор — пароль первой строкой stdin:
   `echo "$PW" | DATABASE_URL=… ./target/debug/mycrm-server create-admin <логин> "<Имя>"` (пароль хранить в
   scratchpad, логин и пароль назвать пользователю; удалить его агент не может — сказать пользователю).
   Администратор `smoke` заведён 2026-12-14: его пароль ищется в scratchpad прошлых сессий —
   `ls /tmp/claude-1000/s/*/scratchpad/smoke_pw` (скопировать в свой scratchpad); нет файла — завести нового.
   Сменить пароль `admin` пользователь может сам: `! … mycrm-server set-password admin`.

## Сценарий

Запуск из `web/` (там Node 20 без `ws`):
`CDP_PORT=<свой> CDP_PROFILE=<scratchpad>/cdp-profile node --experimental-websocket ~/.claude/skills/claude-in-chrome-local-smoke/scripts/cdp.cjs <сценарий.cjs>`.
Порт отладки (по умолчанию 9333) и профиль — свои у каждой сессии: иначе две сессии делят один браузер, а cookie на `127.0.0.1`
общие для всех портов, и чужой вход выбрасывает сценарий на страницу входа посреди работы (MC-36).
Помощники — `scripts/smoke-lib.cjs` этого скилла (`const h = require('<путь>/smoke-lib.cjs')(b)`):
`login`, `btn('Edit')`, `tab(/Contacts/)`, `tabs()`, `setValue('#field-website', v)`, `selectValue(sel, v)`, `shot(путь)`,
`pos(expr)`, `drag(exprРучки, async () => ({x, y}), {escape, shot})`, `layoutTree()` (черновик редактора формы строкой),
`api(method, '/objects/…', body)` → `{status, body}` (тело текстом), `errors()` — консоль без шума Vite;
`json(…)` → `{status, body}` с разобранным телом (для отказов), `ok(…)` → тело, отказ — исключение (для подготовки
данных), `relogin(user, pw)`, `role(name, permissions, fields?)` → id, `user(name, username, roleId, pw, extra?)` → id,
`actions()` — подписи кнопок панели действий карточки, `holdKey('Enter')` — удержанная клавиша с автоповтором. Заготовка сценария с ними — `scripts/scenario-template.cjs`
(проверена 2026-12-16): начинать новый сценарий с её копии, а не с чистого листа.

- Рядом работает второй агент — свой порт браузера: `CDP_PORT=9341` и свой `CDP_PROFILE`. На занятом 9333 драйвер молча
  подключается к чужому браузеру и сценарий висит без вывода (MC-41). Занятость: `ss -ltn | grep 9333`. Вывод сценария —
  в файл, а не в `tail`: при обрыве по `timeout` видно, где он встал.
- Вход — `fetch('/api/auth/login')` из страницы (cookie сессионная: вход в начале КАЖДОГО сценария).
- Записи: `GET /api/records/<object>?limit=50` → `records[].id/name`. Форма объекта: `GET|PUT|DELETE /api/objects/<object>/layout`
  (PUT — тело `{page}`, GET отдаёт `{layout: null | {page, …}}`; снимок «до» — сохранить и вернуть в `finally`:
  был `null` → `DELETE`). Describe объекта — `GET /api/objects/<object>` (не `/describe`); свойство поля —
  `PATCH /api/objects/<object>/fields/<field>` (`{track_history}`, `{searchable}`); история записи —
  `GET /api/records/<object>/<id>/history`; поиск — `GET /api/search?q=`.
- Временный триггер (таблица триггеров пуста у всех стандартных объектов): `POST /api/objects/<object>/triggers`
  `{label, active, timing:'before', events:['insert'], order, source:'// smoke'}` → 201 `{id}`; `import`/`export` в
  `source` → 400 `invalid_script`. Удалить в `finally`: `DELETE …/triggers/<id>` → 204.
- Временное правило проверки: `POST /api/objects/<object>/rules` `{label, description, message, error_field, condition:{conditions:[…]}}`
  → 201 `{id}`; действует сразу на все сохранения объекта в общей базе — удалить в `finally` (`DELETE …/rules/<id>` → 204).
  Страница правила: `#rule-label`, `#rule-description`, `#rule-message`, `#rule-error-field`, условия — `select[aria-label=Field]`,
  `select[aria-label=Operator]`, значение `.condition-row input`; список — `.rule-list`; ошибка под полем карточки — `.field-error`.
- Временная форма объекта (у которого формы нет — проверить `GET …/layout` → `layout: null`, иначе не трогать):
  `PUT /api/objects/<o>/layout` `{page:{template:'one_column', regions:{main:[{type:'tabs', default:null, tabs:[{id,
  label, visibility:null, blocks:[{type:'section', label, columns:2, visibility:null, fields:[{field, visibility:null}]},
  {type:'related_list', object, field, label:null, columns:null, sort:'created_date', rows:10, visibility:null}]}]}]}}}`
  → 200; в `finally` — `DELETE …/layout`. На стандартной форме в правке вкладка Related скрыта (на ней нет полей).
- Сколько запросов делает страница (повторная загрузка списков): после `goto` обернуть `window.fetch` счётчиком
  (`window.__calls.push(String(u))`), читать `window.__calls.splice(0)`; `goto` перезагружает страницу — обёртку заново.
  Нужен статус ответа — `p.then(r => …, () => {})`: без второго аргумента отменённый запрос даёт в консоли ложный
  `AbortError` (необработанный отказ обёртки, не приложения).
  Клавиатура — `b.key('ArrowRight'|'Home'|'End'|'Tab', {alt})` по сфокусированному элементу (`el.focus()` через eval).
- Свою тестовую запись убрать: одиночный `DELETE /api/records/<object>/<id>` → 204 (в корзину) проходит; массовое — нет.
- Селекторы страниц — `pages.md` рядом: редактор формы и домашней страницы, поле и поле-формула, условия, история, поиск, роли,
  права, Sharing, лента, отчёты и дашборды, представления, корзина, импорт. Нужный пункт — `grep -n "^- \|^## " pages.md`.
- Селекторы: поле ввода карточки `#field-<api-имя>`; полоса вкладок `.tab-strip button` (`aria-selected`);
  метка ошибки на вкладке — в тексте кнопки («Details! 1 error»); баннер ошибки `.error-banner`.
- Кнопка, после которой фокус переходит на другую кнопку (Add → Remove новой строки, Remove → Remove
  соседней), обязана пройти пробу удержанной клавишей: сфокусировать кнопку (`el.focus()`), `h.holdKey('Enter')`,
  сверить перечень через API. На MC-16 удержанный Enter на Add добавлял строку и снимал весь перечень —
  нашло только финальное ревью; защита — `onKeyDown={ignoreKeyRepeat}` (`web/src/lib/assignments.ts`). Пробу
  делать и на запасном пути фокуса: удержанный Enter на ПОСЛЕДНЕМ Remove уводит фокус в поле поиска — оно
  не должно ничего выбрать (`LookupInput` повтор Enter игнорирует).
- Поле-ссылка формы с выбранным значением — не `input`, а `.lookup-chip` с кнопкой `aria-label="Clear"`;
  `#field-<имя>` появляется только после очистки: `document.querySelector('#field-<имя>-label')
  .parentElement.querySelector('button[aria-label=Clear]').click()`, затем ввод и Enter.
- Тёмная тема: `b.send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme', value:'dark'}]})`.
- «Другой администратор, пока карточка открыта» (MC-17) — без второй сессии: `h.ok(...)` из той же страницы
  меняет данные на сервере, а открытая карточка остаётся со старым снимком. Тело запроса страницы — обёртка
  `window.fetch`, собирающая `o.body` у `PUT …/permissions` (ставить после каждого `goto`).
- Вторая сессия (администратор меняет что-то, пока у пользователя открыта страница): `curl` из сценария через
  `execSync` со своим cookie-файлом (`-c jar` на `POST :8081/api/auth/login`, тело — из файла), страница не трогается.
  Смена пользователя в одной вкладке — `POST /api/auth/logout`, затем `h.login`.
- Ширина: `Emulation.setDeviceMetricsOverride` (узкий экран — < 900px).
- Ширины грида: горизонтальная прокрутка — `.dg-virtualScroller` с `scrollWidth > clientWidth` (у
  `.dg-virtualScrollerRenderZone` `clientWidth` 0 — ложное срабатывание); обрезанный заголовок —
  `.dg-columnHeaderTitle` с `scrollWidth > clientWidth` — НЕ ловит «Requir…» в заголовке колонки фиксированной
  ширины (2026-12-15): заголовки смотреть ещё и на снимке. Проверять на 1300 и 1200px после любой смены колонок:
  ширина грида таблицы полей (`.dg-virtualScroller` `clientWidth`) — 1016 / 1001 / 901 px при окне 1440 / 1300 /
  1200 (содержимое не растёт шире ~1000), так что сумма min-ширин колонок ≤ ~900 (2026-12-15: таблица правил с
  930 и таблица полей с 1110 прокручивались вбок; «Required» с меню и сортировкой — не уже 130 px).

## Собранная страница (MC-56)

Vite при разработке не показывает ни CSP сервера, ни ошибок сборки: редактор триггеров работал на Vite и падал в сборке.

- Стенд: `CRM_WEB=<web/dist>`, для HTTPS — `CRM_HTTPS=0.0.0.0:5174` и сертификат из `deploy/https/make-cert.sh <своя папка>`; драйверу —
  `CDP_IGNORE_CERT=1`, `MYCRM_WEB=https://<адрес>:5174`. Сервер читает страницу при запуске: пересобрал клиента — перезапустить.
- Нарушения CSP в консоль страницы сами не попадают. До первого `goto`: `b.send('Page.enable')` и
  `Page.addScriptToEvaluateOnNewDocument` с `addEventListener('securitypolicyviolation', (e) => console.error('CSP ' + e.violatedDirective
  + ' ' + e.blockedURI))`; в конце — `h.errors()`.
- Обойти все разделы и обязательно `lazy`-страницы (`/setup/account/triggers/new` — редактор кода), PDF во фрейме (шаблон документа →
  Show the PDF), вход, поиск.
- Ошибка есть в браузере, а в файлах `dist` её не найти — смотреть `.gz`: браузеру уходит он (`cmp <(gunzip -c f.gz) f`). Плагин, который
  сжимает в `generateBundle`, опережает последний шаг Vite (`__VITE_PRELOAD__ is not defined`) — только `writeBundle`.

## Грабли

- `Illegal invocation` при вводе — см. глобальный скилл (раздел «Что не блокируется»); помощники `smoke-lib.cjs` бросают понятную ошибку сами.
- Условия видимости/фильтр в PUT: `logic` обязателен (`"and"|"or"`), `null` → 400 `invalid_filter`.
- Текст пустого состояния в правке или на форме новой записи («Nothing to fill in…») — кандидат в дефект, а не норма:
  2026-12-14 такой снимок был пропущен, дефект нашло только ревью.
- `b.click(sel)` кликает по координатам и сам прокручивает к элементу за краем окна (глобальный скилл). Таблицы настройки (`.setup-grid`, грид с `autoHeight`) рисуют все
  строки: `[role=row][data-id=<api-имя>]`; в заголовке колонки первая кнопка — сортировка, меню — `.dg-menuIconButton`.
- Перетаскивание — только помощником `drag`: без `buttons: 1` в `mouseMoved` dnd-kit не начинает жест; цель за краем
  окна уезжает при автопрокрутке, помощник ведёт указатель в зону прокрутки и доводит до цели повторно.
- После проверки вернуть настройку, которую менял (форма: `DELETE …/layout`), и остановить свои фоновые процессы по id задачи.
- Агент-сборщик со своим стендом может перезаписать файлы контроллера в общем scratchpad (2026-12-16: `smoke_pw`
  затёрт паролем временной базы, вход `smoke` → 401). В бриф сборщика/фиксера: «в scratchpad контроллера ничего не
  перезаписывать, свои файлы — в подпапку». Подбирать пароль к `smoke` в `mycrm` или заводить там нового
  администратора auto mode запрещает — смоук только на временной базе: `CREATE DATABASE <имя>` в своём контейнере, сервер
  на 8081 с этой базой и `CRM_MIGRATE=true`, `create-admin` в неё, Vite на 5174, в конце `DROP DATABASE`.
- Стенд на временной базе — порядок (2026-12-16, MC-14/MC-15): (1) `docker exec <свой контейнер> psql -U mycrm -d postgres
  -q -c "CREATE DATABASE <имя>"`; (2) фоном `cd server && DATABASE_URL=…/<имя> CRM_COOKIE_SECURE=false CRM_MIGRATE=true
  CRM_BIND=127.0.0.1:8081 ./target/debug/mycrm-server`; (3) фоном Vite на 5174 (команда — в «Запуске»); (4) дождаться
  обоих портов, затем `create-admin`; (5) сценарий. Фоновые команды с `cd` — по одной на сообщение: вторая в том же
  сообщении получает от auto mode «no verdict» (повторить тем же вводом отдельным вызовом). После правки `server/`:
  остановить сервер по id задачи, пересобрать (`cargo test` пересобирает и бинарник — но после прогона мутантов
  бинарник собран из последнего мутанта: вернув файл, выполнить `cargo build`), **пересоздать базу** (данные
  сценария заняли username — повторный прогон иначе падает на подготовке), снова `create-admin`. Vite перезапускать
  не нужно. Чужую базу `_sqlx_test_…` в контейнере не трогать.
- Результат шага не тот, что ждали, — сначала сверить предусловия сценария с фикстурой API-теста: `give_role`
  в тестах открывает роли все поля, а `h.role` — нет (MC-17: два «отказа» оказались ошибками сценария).
- Новый контрол в строке таблицы или панели — снять ширины (`getBoundingClientRect().width` поля, выбора, панели) на
  окне 1200 и 800 и посмотреть снимок: MC-18 — поле поиска в 20 px при зелёных тестах (причина — в
  `mycrm-feature-wiring/client.md`, стили).
- Подготовка данных: контакт создаётся телом `{ last_name }` — `name` у него вычисляемое (`400 read_only_field`).
- Высоту документа сверять с окном: `document.documentElement.scrollHeight === innerHeight`. Прокручивается только
  `.content-body`; больше — кто-то вылез за неё (MC-19: `.visually-hidden` дал вторую полосу прокрутки).
- Назначенную роль API в корзину не пускает (409 `record_in_use`). «Роль в корзине» у пользователя: удалить
  пользователя, удалить роль, вернуть пользователя (`POST /api/records/app_user/<id>/undelete`).
- Сценарий завис на `b.goto` со страницы с несохранёнными правками — это её `beforeunload` (верное поведение): сначала
  `h.btn('Cancel')` (MC-25). Первый прогон на только что запущенном Vite может повиснуть или упасть на входе с `Failed to fetch` — повторить (MC-26, MC-44).
- Сценарий, снятый по `timeout`, оставляет свой браузер жить на порту отладки: следующий запуск молча подключится к нему — с прежними
  вкладками, cookie и открытым диалогом (MC-101: «чужая» вкладка закрыла запись звонка). Перед повтором — `pkill -f
  'remote-debugging-port=<свой порт>'`.
- Скрипт, который поднимает стенд в фоне, не соединять с `| tail`: Vite держит конвейер, и команда висит. Вывод — в файл (MC-42).
- pid своего Vite: `setsid npx vite … & echo $!` записывает не тот процесс, и сервер остаётся жить. Запускать
  `node node_modules/vite/bin/vite.js … & echo $!`; потерянный — найти по порту (`ss -ltnp`) и сверить cwd.
- Регулярное выражение внутри `b.eval(\`…\`)`: обратную косую удваивать (`/\\s+/g`), иначе в страницу уйдёт `/s+/`.
- Колонки грида виртуализованы по горизонтали: после правки ячейки справа грид уезжает вбок, и `Name` пропадает из
  DOM — перед кликом по заголовку `document.querySelector('.dg-virtualScroller').scrollLeft = 0`.
