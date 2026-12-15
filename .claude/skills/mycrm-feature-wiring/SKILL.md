---
name: mycrm-feature-wiring
description: Куда и как встраивать новую функцию mycrm, которая касается сохранения записей, условий в формате фильтра или полей объекта — путь записи и порядок триггеров/правил, гарантия отката, ход запроса Run, несколько ошибок в ответе, часовой пояс клиента, защита полей от удаления в миграции, точность чисел при круговороте через serde_json (ссылка на rust-postgres-gotchas), списки полей на клиенте, помощники интеграционных тестов. Читать перед проектированием задач вроде истории полей (MC-5), пакетной обработки (MC-13), правки в списке (MC-11) и всего, что проверяет или меняет запись при сохранении.
---

# Как встраивать функции в mycrm

Карта собрана на MC-4 (импорт CSV) и MC-6 (правила проверки), 2026-12-15. Контракты —
`docs/csv-import-export.md`, `docs/validation-rules.md`.

## Путь записи (server/src/records.rs)

- Любая запись — `insert_record` / `update_record` → `save_update`: форма, API, импорт, `db.insert`/`db.update`
  из триггеров, конвертация лида. Новую проверку или побочный эффект сохранения вешать только туда.
- Порядок: права и ссылки → before-триггеры → INSERT/UPDATE → `rules::check` → after-триггеры. Проверка
  ПОСЛЕ записи безопасна: ошибка (`Err`) откатывается вызывающим на любом пути — транзакция обработчика,
  `SAVEPOINT import_row` на строку импорта, savepoint на каждый вызов `db.*` из скрипта (пойманная скриптом
  ошибка всё равно не оставляет строку), `leads::convert` до commit.
- Чего путь записи не видит: пересчёт сводных полей и каскадное удаление делает база (триггеры `rollup_*` —
  на оператор, `REFERENCING NEW TABLE`), отметка лида конвертированным — `save_update(conversion=true)`.
- `Run` (server/src/triggers.rs) — ход одного запроса: лимиты триггеров (10 с, 1000 вызовов, глубина 10),
  кэш триггеров и правил объекта, системный доступ, часовой пояс. Импорт создаёт `Run` на строку — кэши
  перечитываются на каждую строку (цена изоляции лимитов).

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

- Новая таблица, которая упоминает поля (условия, место показа), — блокировать удаление поля:
  `CREATE OR REPLACE FUNCTION crm.field_blockers` в новой миграции, тело — копия ПОСЛЕДНЕЙ версии
  (`grep -n "FUNCTION crm.field_blockers" migrations/*.sql`, сейчас 0022) плюс своё условие через
  `crm.field_paths` / `crm.path_matches` (они покрывают своё поле, путь через ссылку и поле чужого объекта).
- Таблица с `object_rel … REFERENCES crm.object_type (rel) ON DELETE CASCADE` уходит вместе с объектом.

## Грабли

- Прежние значения записи, которые возвращаются в SQL, — сырым текстом `to_jsonb(t)::text`
  (`rules::snapshot`), не через `serde_json::Value`: почему — глобальный скилл `rust-postgres-gotchas`.
- Клиент: `toFilter` приводит значение флажка к boolean — операции без значения должны быть в
  `WITHOUT_VALUE` (`web/src/lib/filters.ts`), иначе сервер получит `value: false` и откажет.
- Списки полей на клиенте: для условий — `availableListFields` (без `id`, `is_deleted`, служебных), для
  правки — `editableFields`; `describe.fields` целиком тащит служебные поля (смоук MC-6).

## Интеграционные тесты (server/tests/api.rs)

- `Users::new(&db, &["root", "dana"])` — root администратор; `u.ok/refused/create/listed/share/give_role`;
  фикстура `gizmo(&u)` (все типы полей), `add_trigger(&u, obj, label, "before insert,update", src)`,
  `add_rule`, `rule_errors`, `import`, `row_error`.
- Новый свой объект роли «Standard User» недоступен (403): `u.give_role("dana", "…", json!({"gizmo": full()}))`.
- Триггеры в тесте, создающие записи друг друга, упираются в глубину 10 («triggers call each other more
  than 10 levels deep») — разрывать условием.
- «Сегодня в поясе клиента» — пояса Киритимати и Паго-Паго, приём в глобальном скилле `rust-postgres-gotchas`
  (пример — `validation_rules_count_days_in_the_client_time_zone`).
- Мутацией проверять, что тест ловит дефект (подменить строку, прогнать один тест, вернуть из копии).
