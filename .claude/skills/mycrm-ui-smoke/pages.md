# mycrm: селекторы и приёмы по страницам

Часть скилла `mycrm-ui-smoke` (запуск, помощники и общие грабли — `SKILL.md` рядом). Брать только пункт нужной страницы.
`h` — `scripts/smoke-lib.cjs`, `b` — драйвер `cdp.cjs`.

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
- Токены программ (MC-69): карточка пользователя, `.api-tokens` — форма `.inline-form`, новый токен `.new-token pre` (виден один раз), вопрос при
  отзыве — в той же строке таблицы. Запрос от имени программы — `curl -H "Authorization: Bearer $(cat <файл>)"`.
- Флоу (MC-64, MC-71): `/setup/<объект>/flows/new` — вид: радио в `[role=radiogroup][aria-label="What starts the flow"]` (до, после, кнопка), флоу из списка — `.flow-choices input`, подключение — `/flowman` (`#flowman-url`, `#flowman-token`), роль кнопки `#flow-role`; на карточке —
  `.record-flows`: кнопки `.form-actions button`, занятая — `aria-disabled=true`, итог для скринридера `[role=status]`. Вместо Flowman —
  свой HTTP-сервер: webhook отвечает 202 `{"status": "accepted", "executionId": 41}`, о конце сообщает `POST /api/flow-runs/<id из тела>` с токеном.
- Панели ролей (MC-16, только администратору, в режиме просмотра): на карточке пользователя — `.user-roles`
  (строка «Main role», поиск `input[aria-label="Role to add"]`), на карточке роли — `.role-users`
  (`input[aria-label="User to add"]`); строки — `<панель> tbody tr`, кнопки «Add» и
  `button[aria-label="Remove <название>"]`. Выбор в поиске: `b.click(input)`, `b.type('Edi')`, ждать ~1100 мс,
  `b.key('Enter')`, затем кнопка. После Add фокус — на Remove новой строки, список поиска закрыт.
- Обзор прав (MC-19): `.user-rights` на карточке пользователя, строки — объекты, ячейки — названия ролей;
  поля — кнопка `aria-label="<Объект> fields"`. Пользователи роли — по 50, кнопка «Show more» в `.role-users`.
- Лента активностей (MC-42): `/o/<объект>/<id>?tab=activity`, вся — `/o/<объект>/<id>/timeline`; блок `[data-timeline]`, строки
  `.timeline-row`, название `.timeline-name`, меню `[aria-label="Actions for <название>"]`, флажок «Complete <название>»,
  фильтр `.timeline-gear`, кнопки «New Task», «New Event», «Log a Call». Чужая задача без права правки — без меню и флажка.
- Отчёты (MC-43): `/reports/new` — `#report-label`, `#report-object`, `#report-chart`, `#report-function`, `#report-measure`,
  `#report-group`, `#report-split`; через API — `POST /reports` `{label, shared, definition:{object, chart, measure:{function, field?},
  group?:{field, by?}, split?, order?}}`. Дашборд (MC-44): `/dashboards/new` — `#dashboard-label`, `#dashboard-add` (значение опции —
  Id отчёта), `[aria-label="Goal of <отчёт>"]`, `[aria-label="Width of <отчёт>"]`; плитка — `.dashboard > .card[aria-label="<отчёт>"]`,
  вопрос об уходе — `.leave-question`. Щелчок по графику — `Input.dispatchMouseEvent` по координатам внутри `svg`.
  Суммы проверять на своём поле (`POST /objects/opportunity/fields`): `opportunity.amount` вычисляемое, записать его нельзя.
- Прогноз (MC-49): `/forecast?by=quarter&year=2027&period=2027-01-01&user=<id>`, планы — `/sales-plans?year=2027`
  (`[aria-label="<Имя>: year"]`, `[aria-label="<Имя>: Jan 2027"]`). Массив сделок с планами, отчётами и дашбордом на
  временную базу — `demo/sales.sql` через `psql` (3 с): `docs/demo-data.md`.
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
- Домашняя страница (MC-47): `/` — графики `.dashboard .card[aria-label="<отчёт>"]`, кнопки «Refresh», «Edit page»; редактор —
  `/home/setup`, селекторы как у редактора формы (ручка графика — в `[data-drag-field]`, место броска — `[data-drop-region=side]
  [data-field-area]`), цель — `[aria-label="Goal of <отчёт>"]`. Страница приложения — `?app=<Id>`. Не настроена — администратору подсказка
  «There is nothing to show here yet», остальных `/` уводит на первую вкладку с записями.
- Приложения (MC-52): переключатель — `.app-switch > button`, пункты — `.app-switch [role=menuitemradio]` (последний — «All items»), вкладки — `.sidebar ul a`; сценарию, которому
  нужна страница, проще открыть её по адресу, чем искать в меню. Настройка — `/apps`, `/apps/new`: `#app-label`, `#app-audience`,
  `#app-role`, `#app-add` (значения `object:<имя>`, `page:<имя>`), кнопки «Move <вкладка> up», «Remove <вкладка>».
- Панель Phone (MC-101): сначала включить канал — `PUT /api/channels/practice` `{"is_active": true}` — и открыть страницу заново. Кнопка — `.phone-bar button`
  (входящий — класс `ringing`), панель — `.phone-panel`; набор — `#phone-number` и «Call», входящий — `#phone-caller` и «Ring». Звонок — `.phone-call`:
  кнопки «Answer», «Decline», «Hold», «Mute», «Hang up», «Done»; за другую сторону — `.phone-partner button` («Answers», «Does not answer», «Hangs up»);
  заметки — `.phone-call textarea` (сохраняются через 1,5 с), итог — `.phone-call select`, чей номер — `.phone-callers a`. На карточке звонка —
  `.call-strip`. Идущий или несохранённый звонок спрашивает подтверждение при перезагрузке, и `b.goto` на этом виснет: по CRM ходить
  щелчком по ссылке меню (`nav.sidebar a`), а перезагрузку делать так — `b.send('Page.navigate', {url})` без `await`, пауза,
  `Page.handleJavaScriptDialog {accept: true}`. Кнопки нажимать `b.clickAt` по координатам, если проверяется фокус: `el.click()` его не
  переносит. Роли для проверки открыть поля звонка явно (хотя бы `call_key`): `h.role` полей не открывает.
- Вопрос об уходе с несохранённым — `.leave-question` (редакторы страниц, отчёт, дашборд, строки квоты, правило цены).

## Поле-формула (MC-26)

Мастер — тип `input[name=field-type][value=formula]`; текст — `#field-formula`, итог проверки (через ~600 мс после
правки) — `#field-formula-status`, предупреждение о скрытых полях — `[data-reveals]`, вставка поля —
`h.selectValue('#formula-insert', 'industry')` и `h.btn('Insert field')`. `b.type` теряет `(`, `"` и `&` (их коды — клавиши стрелок и PageDown):
формулы вводить через `b.send('Input.insertText', { text })`. Выражение для ожидания приводить к логическому
(`!!(…)`): узел DOM через CDP не передать.
