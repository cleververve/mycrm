---
name: mycrm-feature-wiring
description: Куда и как встраивать новую функцию mycrm, которая касается сохранения записей, условий в формате фильтра или полей объекта — путь записи и порядок триггеров/правил, гарантия отката, что путь записи не видит (корзина, каскады — триггер базы), ход запроса Run, несколько ошибок в ответе, часовой пояс клиента, новый флажок у поля (свой SQL-setter, коды ошибок по HINT, триггер/индекс на таблице объекта), новый тип блока формы, последние версии переопределяемых SQL-функций, защита полей от удаления, точность чисел (JSON ответа собирать в SQL), списки полей на клиенте, помощники интеграционных тестов. Читать перед проектированием задач вроде пакетной обработки (MC-13), правки в списке (MC-11), прав (MC-8) и всего, что проверяет или меняет запись при сохранении или добавляет свойство полю.
---

# Как встраивать функции в mycrm

Карта собрана на MC-4 (импорт CSV), MC-6 (правила проверки), MC-5 (история полей) и MC-7 (глобальный
поиск), 2026-12-15. Контракты — `docs/csv-import-export.md`, `docs/validation-rules.md`,
`docs/field-history.md`, `docs/global-search.md`.

## Путь записи (server/src/batch.rs, с MC-13)

- Любая запись (insert/update) — пачка `batch::save`: форма и `POST`/`PATCH` (`insert_record`/`update_record`
  в records.rs — обёртки над пачкой из одной записи), `db.insert`/`db.update` из триггеров (одна запись или
  массив — вложенная пачка «всё или ничего»), импорт, `POST /api/records/{object}/batch`, конвертация лида.
  Новую проверку или побочный эффект сохранения вешать только в этапы пачки. Контракт — `docs/bulk-save.md`.
- Этапы попытки: проверки записи (права, ссылки) → before-триггеры (построчные и `scope: batch` в общем
  `order`) → запись одним оператором (ошибка базы → построчно в точках сохранения) → цикл правил проверки
  без повторного before → after-триггеры. Создания и правки — отдельные группы (сначала создания).
- Частичный успех: отказ после записи, или выпавшая на этапах 2–4 запись при изменяющих `db.*` в попытке
  (`Run.writes`), — откат попытки и до 2 повторов (бюджет лимитов сбрасывается); пачка из одной записи и
  `all_or_none` — всё или ничего (`rolled_back`). Любая `Err` откатывается своей точкой сохранения.
- Дубль ключа MC-12 (23505 по индексу `_extid`) → 409 `duplicate_value` с полем — разбор в `batch.rs`
  (`write_error`/`duplicate_key`), поиск колонки индекса — `crm.external_id_index` (по `pg_depend`, не по имени).
- Чего путь записи не видит: пересчёт сводных полей и каскадное удаление делает база (триггеры `rollup_*` —
  на оператор, `REFERENCING NEW TABLE`), отметка лида конвертированным — ``batch::save` в режиме конвертации`.
  Корзина и возврат — `crm.delete_record`/`undelete_record` (UPDATE `is_deleted`), каскад master-detail —
  `tg_cascade_bin`, очистка ссылок при purge — `crm.clear_lookups`: всё мимо пачки.
- Побочный эффект на КАЖДОЕ изменение строки (вкл. корзину, каскады, очистку ссылок) — триггер базы
  `AFTER INSERT OR UPDATE FOR EACH ROW` на таблице объекта (образец — `_field_history`, 0023): откатывается
  вместе с savepoint строки импорта/вызова `db.*`. Пользователь — `nullif(current_setting('crm.user_id',
  true), '')`, иначе `crm.system_user_id()`. Purge — хук в `crm.tg_before_delete` (стирание своих строк).
- `Run` (server/src/triggers.rs) — ход одного запроса: лимиты триггеров на пачку (10 с, 1000 вызовов,
  глубина 10), кэш триггеров и правил объекта, системный доступ, часовой пояс. Импорт — один `Run` на пачку
  запроса; подпачка режется на повторе Id/ключа и перед ссылкой на запись, создаваемую выше в подпачке.

## Права на поля (MC-14, `docs/field-permissions.md`)

- Поле без строки в `crm.field_permission` для роли скрыто; всегда открытые — `crm.field_is_open` (0029).
  Миграция, добавляющая стандартное поле, сама раздаёт на него права ролям, иначе его никто не увидит.
- Всё о правах на поля — через `Access` (`access.rs`): `field_access`/`field_hidden`/`hidden_fields`,
  `record_json(object)` — JSON записи псевдонима `t` без скрытых ключей (любая выдача записи пользователю —
  через него, не голым `to_jsonb(t)`), `without_hidden_fields(object, error)` — ошибка для пользователя без
  скрытого поля и с общим текстом (текст администратора — `ApiError::authored` — не заменяется). Системный
  `Access` (`Run::system_access`) и администратор скрытых полей не имеют.
- `Source::new(obj, access)`: скрытое поле (своё, путь через скрытую ссылку, поле связанной записи) для
  `column()` неизвестно — фильтр, сортировка и `include` отказывают `unknown_field` сами. Доверенный разбор
  (скрытые условия общего представления) — только под стражем `source.trusted()`.
- Запись: `writable_columns(obj, Some(access), body)` в `prepare` — по телу пользователя; второй вызов в
  `write` с `None` — по природе поля (триггер вправе ставить закрытое). Ошибки путей мимо пачки (удаление,
  восстановление, конвертация) чистить `without_hidden_fields` самому; ошибку вложенного `db.*` скрипту —
  `with_generic_text` (код и поле остаются).
- Новое место, где имя или значение поля уходит не-администратору (описание, форма, представление, поиск,
  история, текст ошибки), — тест с ролью, у которой поле `none`: образцы — `hidden_and_read_only_fields_in_records`,
  `errors_do_not_name_hidden_fields` в `server/tests/api.rs`.

## Ответ и ошибки

- Несколько ошибок разом: `ApiError::several(code, Vec<FieldError>)` → `error.errors[{message, field}]`,
  `message` через `; `, `field` первой. Клиент: `ApiError.errors`, раскладка по форме — `formErrors` /
  `withoutFieldError` (`web/src/lib/rules.ts`), баннер многострочный (`white-space: pre-line`).
- Ошибка без поля для чужой формы (конвертация лида): `error.without_fields()`.

## Условия в формате фильтра (server/src/filter.rs)

- Числа и даты уходят в SQL текстом и приводятся (`$n::text::numeric`, `::date`) только при выполнении.
  Сохраняемое условие, которое потом выполняется при каждой записи, проверять `Filter::check_values` при
  сохранении — иначе одно негодное значение ломает все сохранения объекта (найдено ревью MC-6).
- Особые условия правил — `Filter::to_rule_sql` + `Saving` (`changed`/`unchanged`, `$record` new/existing).
- Поля связанной записи — `Source::connect` + `from_sql()`; системный доступ — `run.system_access(conn)`.
- Часовой пояс: клиент шлёт `X-Time-Zone` с каждым запросом (`web/src/api.ts`), сервер — экстрактор
  `rules::ClientTimeZone` → `Run::in_time_zone`; незнакомый базе пояс → UTC через кэш (`pg_timezone_names`
  читается медленно). У импорта пояс в теле (`time_zone`).

## Миграции и поля

- Последние версии переопределяемых функций (тело `CREATE OR REPLACE` — копия ПОСЛЕДНЕЙ + своё; проверять
  `grep -ln "FUNCTION crm.<имя>\b" migrations/*.sql`): `field_blockers` — 0022, `tg_before_delete` — 0023,
  `page_condition_fields` — 0023, `register_object` — 0024 (ставит на новую таблицу и индекс поиска),
  `tg_relationship_join_layout` и `set_field_history` — 0026 (пределы страницы: 50 списков, 20 вкладок —
  `crm.page_lists_full`, те же числа, что `MAX_RELATED_LISTS`/`MAX_TABS` в `layouts.rs`).
- Доступ к записям — только `Access::condition` (`access.rs`): списки, карточка, `/api/names`, колонки связанных
  записей, поиск, история, корзина, проверка ссылок, импорт. Своих проверок `owner_id = current_user` не писать —
  их не увидит иерархия руководителей (MC-8, `docs/role-hierarchy.md`).
- Новый флажок у поля (образцы `track_history` 0023, `is_searchable` 0024): колонка `crm.field` + своя
  функция `crm.set_field_<x>(regclass, text, bool)`, вызываемая из `meta::update_field` ПОСЛЕ
  `crm.alter_field` (тот у стандартных/системных полей разрешает только подпись). Отказ — `RAISE … USING
  HINT = '<код>'`, не текст сообщения: с MC-8 общий `From<sqlx::Error>` (`error.rs`, ветка P0001) сам
  делает однословный HINT (`[a-z_]+`) кодом ответа, а `COLUMN = '<поле>'` — `error.field`; своего
  разбора не нужно (`meta.rs` разбирает HINT только ради `field` = имя флажка). HINT-фраза с пробелами → `rejected`. Триггер или
  индекс на таблице объекта ставить/снимать по факту наличия (`pg_trigger`, `pg_index` с `indrelid`), не по
  счётчику; конкурентные PATCH и удаление поля сериализовать `FOR NO KEY UPDATE` на `crm.object_type`.
- Имена своих индексов не должны совпадать по схеме с индексами связей `<таблица>_<колонка>_idx`
  (0003, 0008): у поиска — `<таблица>_<attnum>_trgm`.
- Растущая таблица с FK на `crm.field`/`crm.object_type`/пользователя — индекс под каждый FK (каскад
  `drop_field` иначе сканирует её целиком под ACCESS EXCLUSIVE).
- Новый тип блока формы (образец `history`, MC-5): сервер — `layouts.rs` (`Block`, `PageCheck`,
  `hide_unavailable`, предел списков), SQL — `page_condition_fields`, клиент — все разборы `block.type` в
  `web/src/lib/page.ts` (`storedContent`, `withoutUnknown`, `shownPage`, `pageProblem`…) и `LayoutPage.tsx`.
  Сервер сам кладёт блок только на СОХРАНЁННУЮ форму; стандартную (`layout: null`) строит `standardPage`.
- Новая таблица, которая упоминает поля (условия, место показа), — блокировать удаление поля:
  `CREATE OR REPLACE FUNCTION crm.field_blockers` в новой миграции, тело — копия ПОСЛЕДНЕЙ версии
  (`grep -n "FUNCTION crm.field_blockers" migrations/*.sql`, сейчас 0022) плюс своё условие через
  `crm.field_paths` / `crm.path_matches` (они покрывают своё поле, путь через ссылку и поле чужого объекта).
- Таблица с `object_rel … REFERENCES crm.object_type (rel) ON DELETE CASCADE` уходит вместе с объектом.

## Грабли

- Прежние значения записи, которые возвращаются в SQL, — сырым текстом `to_jsonb(t)::text`
  (`rules::snapshot`), не через `serde_json::Value`: почему — глобальный скилл `rust-postgres-gotchas`.
  Ответ с значениями полей (история, поиск) — JSON собрать в SQL и отдать текстом (`history.rs`).
- Дорогие вычисления на строку (какое поле совпало, обрезка текста) — только для строк страницы: CTE
  держит `id` и ключи сортировки, страница — `LIMIT/OFFSET`, затем JOIN с представлением (`search.rs`;
  иначе ×3 времени и десятки МБ temp на 100k строк). Помощники: `meta::view_name`,
  `records::page_bounds_within`.
- Клиент: `toFilter` приводит значение флажка к boolean — операции без значения должны быть в
  `WITHOUT_VALUE` (`web/src/lib/filters.ts`), иначе сервер получит `value: false` и откажет.
- Списки полей на клиенте: для условий — `availableListFields` (без `id`, `is_deleted`, служебных), для
  правки — `editableFields`; `describe.fields` целиком тащит служебные поля (смоук MC-6).

## Интеграционные тесты (server/tests/api.rs)

- `Users::new(&db, &["root", "dana"])` — root администратор; `u.ok/refused/create/listed/share/give_role`;
  фикстура `gizmo(&u)` (все типы полей), `add_trigger(&u, obj, label, "before insert,update", src)`,
  `add_rule`, `rule_errors`, `import`, `row_error`.
- Новый свой объект роли «Standard User» недоступен (403): `u.give_role("dana", "…", json!({"gizmo": full()}))`.
  `give_role` заодно открывает роли (`open_fields`) все настраиваемые поля читаемых объектов — но только те,
  что есть на момент вызова: поле, созданное позже, для не-администратора скрыто (MC-14) — `u.open_fields(role)`
  ещё раз либо `set_fields`; уровни — `field_level`, роль пользователя — `role_of`.
- Триггеры в тесте, создающие записи друг друга, упираются в глубину 10 («triggers call each other more
  than 10 levels deep») — разрывать условием.
- «Сегодня в поясе клиента» — пояса Киритимати и Паго-Паго, приём в глобальном скилле `rust-postgres-gotchas`
  (пример — `validation_rules_count_days_in_the_client_time_zone`).
- Мутацией проверять, что тест ловит дефект (подменить строку, прогнать один тест, вернуть из копии).
