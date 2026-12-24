# mycrm: тесты

Часть скилла `mycrm-feature-wiring` (обзор — `SKILL.md` рядом). Читать до написания тестов сервера, SQL и клиента, до
проверки мутациями и до подъёма своего Postgres.

## Интеграционные тесты (server/tests/api.rs)

- `Users::new(&db, &["root", "dana"])` — root администратор; `u.ok/refused/create/listed/share/give_role`;
  фикстура `gizmo(&u)` (все типы полей), `add_trigger(&u, obj, label, "before insert,update", src)`,
  `add_rule`, `rule_errors`, `import`, `row_error`. Роли и ручной доступ: `role_with(&u, name, permissions)` → Id,
  `add_role(&u, who, role)` (дополнительная), `share_with_role`, `shares_of` (перечень строками), `access_of(&u, who,
  path)` (`_access` карточки), `set_manager`, `set_share_date` (равные даты для теста порядка), `user_overview` /
  `object_overview`. Гонки: `lock_record(&db, &u, who, object, id)` держит строку в своей транзакции, запрос уходит в
  `tokio::spawn`, `wait_for_lock(&db, &task)` ждёт, пока он встанет на блокировку (и падает, если запрос кончился
  раньше), затем `commit` и разбор ответа.
- Тест порядка при равных ключах — данные в ОБОИХ порядках вставки (две записи: добор по Id совпадает со вставкой у
  одной и противоположен у другой) плюс страницы `limit=1`: с одним порядком мутант «без добора» выживал — Hash Join
  отдавал строки в порядке, обратном вставке (`namesake_recipients_in_both_insert_orders`).
- Новый свой объект роли «Standard User» недоступен (403): `u.give_role("dana", "…", json!({"gizmo": full()}))`.
  `give_role` заодно открывает роли (`open_fields`) все настраиваемые поля читаемых объектов — но только те,
  что есть на момент вызова: поле, созданное позже, для не-администратора скрыто (MC-14) — `u.open_fields(role)`
  ещё раз либо `set_fields`; уровни — `field_level`, роль пользователя — `role_of`.
- Триггеры в тесте, создающие записи друг друга, упираются в глубину 10 («triggers call each other more
  than 10 levels deep») — разрывать условием.
- «Сегодня в поясе клиента» — пояса Киритимати и Паго-Паго, приём в глобальном скилле `rust-postgres-gotchas`
  (пример — `validation_rules_count_days_in_the_client_time_zone`).
- Число запросов — подписчик `tracing` на `sqlx::query` (образец `view_warnings_take_the_same_number_of_queries`):
  только `set_global_default` со счётчиком в `thread_local!`; `set_default` на поток терял события рядом с другими
  тестами.
- Мутацией проверять, что тест ловит дефект (подменить строку, прогнать один тест, вернуть из копии). Цикл ожидания
  в тесте — всегда с пределом попыток: мутант «без порядка блокировок» повесил тест навсегда (MC-24).
- `cargo test` останавливается на первом упавшем бинарнике: после падения `api` тесты `schema` не запускались вовсе
  (MC-26) — полный прогон с `--no-fail-fast`. Тесты лимита триггеров (`trigger_limits_are_per_batch`) меряют 10 с по
  часам и рядом с параллельной сборкой падают ложно (MC-24) — повторить без нагрузки, прежде чем искать дефект.
- Запись в psql на черновой базе — после `SELECT set_config('crm.user_id', crm.system_user_id(), false)`, иначе отказ
  `tg_system_fields`; окончательное удаление — `crm.delete_record`, затем `crm.purge_record`. Полю, которое тест
  удалит через `drop_field`, при создании — `p_custom => true`.
- `tests/*.sql` входят в `cargo test` с MC-20: `server/tests/schema.rs` гоняет каждый на своей базе (новый файл
  обязательно вписать в `sql_tests!` — за этим следит тест). Заполнение данных миграцией проверяется там же:
  `#[sqlx::test(migrations = false)]`, `migrate(&db, 1..=N)`, данные, `migrate(&db, N+1..=N+1)`. Вне остаётся только
  `tests/rollup_concurrency_test.sh`. Два одновременных `cargo test` против
  одного Postgres дают ложные падения (имя тестовой базы sqlx зависит только от имени теста). Второму
  прогону (ревьюер с мутациями рядом с исполнителем) — свой Postgres: `docker run -d --name <имя> -e
  POSTGRES_USER=mycrm -e POSTGRES_PASSWORD=mycrm -e POSTGRES_DB=mycrm -p 127.0.0.1:5433:5432
  postgres:16-alpine -c fsync=off -c jit=off` (с JIT `related_lists_test` идёт 61 с вместо 1,6 — MC-28), `DATABASE_URL=postgres://mycrm:mycrm@127.0.0.1:5433/mycrm`, в конце `docker rm -f <имя>`.
- Полный прогон сервера быстрее половинами (MC-42, 6–9 мин при загрузке 30–45): `cargo test --no-run`, взять бинарники
  `target/debug/deps/*`, имена — `api --list`; чётные и нечётные — `--exact --test-threads 5` одновременно на ДВУХ своих
  Postgres, рядом остальные бинарники; `trigger_limits_are_per_batch` и `scripts_save_arrays_as_one_batch` — после, отдельно.
  Бинарник, запущенный мимо cargo, не получает `[env]` из `.cargo/config.toml`: нужен `RUST_MIN_STACK=8388608`. Без
  него `lib` и `api` падают переполнением стека ДО строки `test result`, и отфильтрованный вывод просто пуст (MC-44): пустой
  итог — это сбой, в фильтр добавлять `overflow`.
- Мутации прямо в рабочем дереве опасны: остановленный прогон оставил мутанта в `timeline.rs` (MC-42). Гонять на копии; сначала
  прогон без мутаций, иначе «пойман» мутант, которого уронил уже красный тест; остановил — сверить `git diff`.
- Компонентный тест на 100+ строках: `getByRole` в jsdom ищет секундами и упирается в 5 с — брать элемент через `querySelector`.
- Копия дерева для мутантов и зондов (ревьюер, фиксер): брать вместе с корневым `.cargo/config.toml`
  (`RUST_MIN_STACK` — без него тесты глубины триггеров падают переполнением стека в debug) и со СВОИМ
  `CARGO_TARGET_DIR` (почему — `sdd-model-economy/toolchain-gotchas.md`, «Один `CARGO_TARGET_DIR` на два пути»;
  здешний признак — 404 на новый маршрут).
- Правку «обернуть/проверить во всех местах вида X» закреплять мутантом на КАЖДОЕ место: на MC-15 из шести
  обёрток `Access::flag` тестами были закрыты четыре, две нашёл только финальный ревьюер.
- Тесты клиента — `npm test -- <файлы>`; голый `npx vitest` без `TZ=UTC` ложно роняет тесты дат (MC-23, MC-25).
- Компонентные тесты клиента (MC-17): vitest + jsdom + `@testing-library/react`, помощник
  `web/src/test/dom.ts` (`installDomStubs`/`restoreDomStubs`); страницу с `useBlocker` рендерить через
  `createMemoryRouter` + `RouterProvider`; `../api` и `../App` (`useObjects`) подменять `vi.mock`, datagrid —
  настоящий. Образцы — `RecordList.test.tsx`, `RolePermissions.test.tsx`, `RecycleBin.test.tsx`. Проводку
  («страница действительно передаёт X») закреплять здесь, мутантом на каждую строку вызова. Файл в поле
  `type=file` — `fireEvent.change` с `new File(...)`. jsdom — `^29` (31 требует Node новее здешнего 20).
  Фикстуры, из-за которых мутанты выживали (ревью MC-17): ответ сохранения, равный загруженному (не видно, что
  ответ положен в состояние), `id`, равный названию записи, параметр с умолчанием `null` (потерянный аргумент
  не заметит и tsc), единственная отрицательная проверка (`queryBy…` → `null`) без положительного контроля.
- Новый файл миграции пересобирает сервер сам (`server/build.rs`, `rerun-if-changed=../migrations`). Cargo смотрит
  только на время изменения: копию для мутантов распаковывать `git archive <sha> | tar -xm` (без `-m` файлы
  получают время коммита, и правка миграции старше последней сборки копии не подхватится).
- Миграцию можно править, пока её нет в базе разработки: `SELECT max(version) FROM _sqlx_migrations` в `mycrm`
  (сервер применяет новые при запуске). Прежняя сборка на базе с более новой миграцией не стартует
  («migration N was previously applied but is missing») — откат кода требует ручной чистки. Правка миграции
  на месте ломает контрольную сумму на всех базах, где применена прежняя её версия (временная база смоука, базы
  замеров) — их пересоздать.
