---
name: mycrm-ui-smoke
description: Живая проверка интерфейса mycrm без браузера пользователя — запуск сервера и Vite (или переиспользование уже запущенных), вход, headless-сценарии через cdp.cjs с готовыми помощниками (вход, клик по кнопке/вкладке, ввод в React-поле и select, перетаскивание за ручку в редакторе формы), селекторы карточки записи и таблиц менеджера объектов, временные данные через API, стенд на временной базе с ролями и пользователями (заготовка сценария), проверка ширин грида, уборка после себя. Читать перед любой проверкой карточки записи, редактора формы, менеджера объектов или списков mycrm «глазами», после того как тесты зелёные.
---

# Смоук интерфейса mycrm

Общие грабли CDP-драйвера — глобальный скилл `claude-in-chrome-local-smoke`; здесь только то, что
специфично для mycrm (проверено 2026-12-14 на вкладках формы записи).

## Запуск

0. Сначала `ps -eo pid,args | grep -E 'mycrm-server|vite --host'`: сервер и Vite часто уже запущены прошлой сессией
   из этого же дерева — Vite отдаёт текущие правки, их переиспользовать и не останавливать (не свои). Перезапуск
   сервера нужен, только если менялся `server/`; чужой сервер на 8080 со старой сборкой не трогать — поднять свой
   рядом: `CRM_BIND=127.0.0.1:8081 … ./target/debug/mycrm-server`, Vite к нему
   `CRM_API=http://127.0.0.1:8081 npx vite --host 127.0.0.1 --port 5174 --strictPort`, сценарий с `MYCRM_WEB=http://127.0.0.1:5174`.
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
- Временное правило проверки: `POST /api/objects/<object>/rules` `{label, message, error_field, condition:{conditions:[…]}}`
  → 201 `{id}`; действует сразу на все сохранения объекта в общей базе — удалить в `finally` (`DELETE …/rules/<id>` → 204).
  Страница правила: `#rule-label`, `#rule-message`, `#rule-error-field`, условия — `select[aria-label=Field]`,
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
- Селекторы: поле ввода карточки `#field-<api-имя>`; полоса вкладок `.tab-strip button` (`aria-selected`);
  метка ошибки на вкладке — в тексте кнопки («Details! 1 error»); баннер ошибки `.error-banner`.
- Редактор формы (`/setup/<object>/form`): ручка `.drag-handle` внутри `[data-drag-field]`, `.layout-block-bar`,
  `.layout-tabs > .layout-tab`, `.layout-palette-list li`; цели и их атрибуты — `docs/layout-drag.md`. Во время жеста
  есть `.drag-ghost` и `.drop-line` (над палитрой линии нет — подсветка `.palette-target`). Сохранение — кнопка Save.
- Поле (MC-25): список — `/setup/<object>` (подпись — ссылка), мастер — `/setup/<object>/new-field`, страница —
  `/setup/<object>/fields/<поле>`. Свойства — `#field-label`, `#field-name`, `#field-length`, `#field-required`,
  `#field-history` (`[data-track-history]`), `#field-searchable`, `#field-external-id`; тип в мастере —
  `input[name=field-type][value=<тип>]`, значения — `#field-values`, права — `input[aria-label="<Роль>: Read and edit"]`,
  форма — `#field-on-form`; кнопки — «Next», «Back», «Create field», «Save properties», «Save values», «Save access».
- Редактор условий (правило, связанный список, история, видимость; MC-27): строки `.condition-row[role=group]`, номер —
  `.condition-number`, связка — `h.selectValue('[aria-label="How the conditions combine"]', 'custom')` (вариант есть
  от двух строк), выражение — `.condition-logic`, ошибка — `.conditions .warning`, кнопки —
  `[aria-label="Move condition 1 down"]`, `[aria-label="Remove condition 1"]`; видимость в редакторе формы открывает
  `[aria-label^="Visibility of"]`.
- Карточка History: `[data-history]`, строки `tr[data-history-event=created|changed|deleted|restored]`, кнопка «Show
  more»; на стандартной форме она на вкладке Related (`h.tab(/Related/)`). В редакторе формы — опция `History` в
  `select[aria-label^="Add a related list"]`, удаление — кнопка `aria-label="Remove related list History"`.
- Глобальный поиск (шапка `header.topbar`, прокручивается `.content-body`): `input[type=search][aria-label="Search
  records"]`; вводить настоящими клавишами `b.type(...)` после `b.click(...)`, ответ ~250 мс задержки + запрос —
  ждать ~900 мс; список `.global-search-popup`, строки `[role=option]`, выбранная — `aria-activedescendant` поля.
  Прокрутку выбора проверять на низком окне (высота 450): иначе все строки влезают и `scrollTop` всегда 0.
- Карточка роли (`/o/role/<id>`, MC-14): блок `.role-permissions`; раскрывашка полей объекта — кнопка с
  `aria-label` «`<Объект> fields: N of M open`»; флажки — `input[aria-label="Account › Phone: Read"]` (и `: Edit`),
  «все» — `input[aria-label="Account: Read for all fields"]`; сохранение — кнопка «Save permissions» (не «Save»);
  проверка — `GET /api/roles/<id>/permissions` → `fields.<объект>[{name, access}]`. Роль и пользователь — обычные
  записи (`POST /api/records/role`, `/records/app_user` с `role_id`), пароль — `PUT /api/users/<id>/password`.
- Панели ролей (MC-16, только администратору, в режиме просмотра): на карточке пользователя — `.user-roles`
  (строка «Main role», поиск `input[aria-label="Role to add"]`), на карточке роли — `.role-users`
  (`input[aria-label="User to add"]`); строки — `<панель> tbody tr`, кнопки «Add» и
  `button[aria-label="Remove <название>"]`. Выбор в поиске: `b.click(input)`, `b.type('Edi')`, ждать ~1100 мс,
  `b.key('Enter')`, затем кнопка. После Add фокус — на Remove новой строки, список поиска закрыт.
- Обзор прав (MC-19): `.user-rights` на карточке пользователя, строки — объекты, ячейки — названия ролей;
  поля — кнопка `aria-label="<Объект> fields"`. Пользователи роли — по 50, кнопка «Show more» в `.role-users`.
- Кнопка, после которой фокус переходит на другую кнопку (Add → Remove новой строки, Remove → Remove
  соседней), обязана пройти пробу удержанной клавишей: сфокусировать кнопку (`el.focus()`), `h.holdKey('Enter')`,
  сверить перечень через API. На MC-16 удержанный Enter на Add добавлял строку и снимал весь перечень —
  нашло только финальное ревью; защита — `onKeyDown={ignoreKeyRepeat}` (`web/src/lib/assignments.ts`). Пробу
  делать и на запасном пути фокуса: удержанный Enter на ПОСЛЕДНЕМ Remove уводит фокус в поле поиска — оно
  не должно ничего выбрать (`LookupInput` повтор Enter игнорирует).
- Поле-ссылка формы с выбранным значением — не `input`, а `.lookup-chip` с кнопкой `aria-label="Clear"`;
  `#field-<имя>` появляется только после очистки: `document.querySelector('#field-<имя>-label')
  .parentElement.querySelector('button[aria-label=Clear]').click()`, затем ввод и Enter.
- Лента активностей (MC-42): `/o/<объект>/<id>?tab=activity`, вся — `/o/<объект>/<id>/timeline`; блок `[data-timeline]`, строки
  `.timeline-row`, название `.timeline-name`, меню `[aria-label="Actions for <название>"]`, флажок «Complete <название>»,
  фильтр `.timeline-gear`, кнопки «New Task», «New Event», «Log a Call». Чужая задача без права правки — без меню и флажка.
- Отчёты (MC-43): `/reports/new` — `#report-label`, `#report-object`, `#report-chart`, `#report-function`, `#report-measure`,
  `#report-group`, `#report-split`; через API — `POST /reports` `{label, shared, definition:{object, chart, measure:{function, field?},
  group?:{field, by?}, split?, order?}}`. Дашборд (MC-44): `/dashboards/new` — `#dashboard-label`, `#dashboard-add` (значение опции —
  Id отчёта), `[aria-label="Goal of <отчёт>"]`, `[aria-label="Width of <отчёт>"]`; плитка — `.dashboard > .card[aria-label="<отчёт>"]`,
  вопрос об уходе — `.leave-question`. Щелчок по графику — `Input.dispatchMouseEvent` по координатам внутри `svg`.
  Суммы проверять на своём поле (`POST /objects/opportunity/fields`): `opportunity.amount` вычисляемое, записать его нельзя.
- Тёмная тема: `b.send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme', value:'dark'}]})`.
- Панель Sharing карточки (MC-15): кнопка «Sharing» в `.actions` (есть при `_access.share`), панель
  `.record-sharing`; строки получателей — `.record-sharing tbody tr`, уровень — `select[aria-label="Access for <Имя>"]`
  (`h.selectValue(…, 'edit')`), снятие — `button[aria-label="Remove <Имя>"]`; добавление —
  `b.click('input[aria-label="User to share with"]')`, `b.type('Rita')`, ждать ~1100 мс, `b.key('Enter')`, `h.btn('Share')`.
  Получатель-роль (MC-18): вид — `h.selectValue('select[aria-label="Share with"]', 'role')`, поиск —
  `input[aria-label="Role to share with"]`, метки строк роли — «Remove <Название> (role)» / «Access for <Название>
  (role)»; уровень строки добавления — `select[aria-label="Access for the new user"]` (или `… role`).
  Обзор для администратора: `.user-shares` на карточке пользователя (под `.user-roles`), `.object-shares` в
  `/setup/<object>`; кнопка «Show more», счётчик и подсказки — `p.hint`; API — `GET /api/users/<id>/shares`,
  `GET /api/objects/<object>/shares`. Готовый сценарий — `scripts/mc18-sharing.cjs` (панель, роли, обзоры).
  Проверка — `GET /api/records/<object>/<id>/shares`. Объект закрыть: `PUT /api/objects/<object>/sharing {sharing:'private'}`;
  руководитель — `manager_id` у пользователя. Новая роль не видит настраиваемых полей (MC-14) — для проверки
  доступа к записям хватает Name и владельца.
- «Другой администратор, пока карточка открыта» (MC-17) — без второй сессии: `h.ok(...)` из той же страницы
  меняет данные на сервере, а открытая карточка остаётся со старым снимком. Тело запроса страницы — обёртка
  `window.fetch`, собирающая `o.body` у `PUT …/permissions` (ставить после каждого `goto`).
- Представления списка (MC-17): `POST /api/objects/<o>/views` `{label, shared, filter:{conditions:[…]}, sort,
  columns}`; страница — `/o/<o>?view=<id>`, выбор — `select[aria-label="List view"]`; подсказка администратору —
  `p.hint.warning` под панелью; строки грида — `[role=row][data-id]`. Чтобы у роли сработал отказ «не читает
  связанный объект», а не «условие скрыто», ей надо открыть само поле-ссылку (`fields: {contact: {account_id:
  'read'}}`): у новой роли настраиваемые поля скрыты, и получится `view_unavailable`.
- Корзина (`/recycle-bin`): флажок строки — `[role=row][data-id="<id>"] input[type=checkbox]`, кнопка «Delete
  permanently», подтверждение — `[role=alertdialog] button.danger`, итог — `p.notice`. Окончательное удаление
  через API — `DELETE /api/records/<o>/<id>?permanent=true`. Роль без права Delete на объект получает 403 на
  любой id; 404 «как у несуществующей» — у роли с правом Delete, но без доступа к самой записи.
- Мастер импорта (`/o/<o>/import`): файл — `DOM.getDocument` → `DOM.querySelector` (`input[type=file]`) →
  `DOM.setFileInputFiles {nodeId, files:[путь]}`; режимы — `fieldset.choices input[type=radio]` (второй —
  «Create and update»), ключ — `.match-by select` (значение — API-имя поля, пусто — Id), подсказка —
  `.match-by .hint`; сопоставление — `select[aria-label="Field for column <заголовок>"]`; запуск — кнопка
  «Import»; ключ-поле — `PATCH /api/objects/<o>/fields/<f>` `{external_id: true}`.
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
  администратора auto mode запрещает — смоук тогда на временной базе: `CREATE DATABASE <имя>` в контейнере, сервер
  на 8081 с этой базой (миграции применятся сами), `create-admin` в неё, Vite на 5174, в конце `DROP DATABASE`.
- Стенд на временной базе — порядок (2026-12-16, MC-14/MC-15): (1) `docker compose exec -T db psql -U mycrm -d mycrm
  -q -c "CREATE DATABASE <имя>"`; (2) фоном `cd server && DATABASE_URL=…/<имя> CRM_COOKIE_SECURE=false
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
  `mycrm-feature-wiring`, «Грабли», стили).
- Подготовка данных: контакт создаётся телом `{ last_name }` — `name` у него вычисляемое (`400 read_only_field`).
- Высоту документа сверять с окном: `document.documentElement.scrollHeight === innerHeight`. Прокручивается только
  `.content-body`; больше — кто-то вылез за неё (MC-19: `.visually-hidden` дал вторую полосу прокрутки).
- Назначенную роль API в корзину не пускает (409 `record_in_use`). «Роль в корзине» у пользователя: удалить
  пользователя, удалить роль, вернуть пользователя (`POST /api/records/app_user/<id>/undelete`).
- Сценарий завис на `b.goto` со страницы с несохранёнными правками — это её `beforeunload` (верное поведение): сначала
  `h.btn('Cancel')` (MC-25). Первый прогон на только что запущенном Vite может повиснуть или упасть на входе с `Failed to fetch` — повторить (MC-26, MC-44).
- Скрипт, который поднимает стенд в фоне, не соединять с `| tail`: Vite держит конвейер, и команда висит. Вывод — в файл (MC-42).
- pid своего Vite: `setsid npx vite … & echo $!` записывает не тот процесс, и сервер остаётся жить. Запускать
  `node node_modules/vite/bin/vite.js … & echo $!`; потерянный — найти по порту (`ss -ltnp`) и сверить cwd.
- Регулярное выражение внутри `b.eval(\`…\`)`: обратную косую удваивать (`/\\s+/g`), иначе в страницу уйдёт `/s+/`.
- Колонки грида виртуализованы по горизонтали: после правки ячейки справа грид уезжает вбок, и `Name` пропадает из
  DOM — перед кликом по заголовку `document.querySelector('.dg-virtualScroller').scrollLeft = 0`.

## Поле-формула (MC-26)

Мастер — тип `input[name=field-type][value=formula]`; текст — `#field-formula`, итог проверки (через ~600 мс после
правки) — `#field-formula-status`, предупреждение о скрытых полях — `[data-reveals]`, вставка поля —
`h.selectValue('#formula-insert', 'industry')` и `h.btn('Insert field')`. `b.type` теряет `(`, `"` и `&` (их коды — клавиши стрелок и PageDown):
формулы вводить через `b.send('Input.insertText', { text })`. Выражение для ожидания приводить к логическому
(`!!(…)`): узел DOM через CDP не передать.
