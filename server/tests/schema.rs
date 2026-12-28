//! Проверки схемы `tests/*.sql`, которые раньше запускались только руками, и заполнения
//! данных миграциями. Каждый файл получает свою чистую базу с применёнными миграциями.

use std::collections::BTreeSet;
use std::path::Path;

use sqlx::PgPool;

/// Файл целиком простым протоколом: он сам открывает и откатывает транзакцию, а ошибка
/// любого оператора — провал теста.
async fn run(db: &PgPool, sql: &'static str) {
    let mut conn = db.acquire().await.unwrap();
    sqlx::raw_sql(sql).execute(&mut *conn).await.unwrap();
}

macro_rules! sql_tests {
    ($($name:ident),+ $(,)?) => {
        $(
            #[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
            async fn $name(db: PgPool) {
                run(&db, include_str!(concat!("../../tests/", stringify!($name), ".sql"))).await;
            }
        )+

        /// Новый файл `tests/*.sql` обязан попасть в список: иначе он снова не запускался бы.
        #[test]
        fn every_sql_test_is_listed() {
            let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests");
            let files: BTreeSet<String> = std::fs::read_dir(dir)
                .unwrap()
                .filter_map(|entry| entry.unwrap().file_name().into_string().unwrap().strip_suffix(".sql").map(String::from))
                .collect();
            assert_eq!(files, BTreeSet::from([$(stringify!($name).to_string()),+]));
        }
    };
}

sql_tests!(
    access_test,
    account_contact_test,
    action_plans_test,
    condition_logic_test,
    fields_test,
    formula_fields_test,
    lead_conversion_test,
    list_views_test,
    lookup_relationships_test,
    master_detail_test,
    quotes_test,
    record_layouts_test,
    record_share_test,
    recycle_bin_test,
    related_lists_test,
    rollup_summary_test,
    sales_forecast_test,
    sales_objects_test,
    schema_changes_test,
    system_fields_test,
    triggers_test,
    user_role_test,
);

/// Что держит поле и что стирается вместе с записью — реестры (0104). Новая миграция добавляет функцию и строку, а не переопределяет
/// `field_blockers` и `tg_before_delete`: копия их прежнего тела потеряла бы чужое.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn blockers_and_purge_steps_are_added_to_their_registries(db: PgPool) {
    for (function, last) in [("field_blockers", 95), ("tg_before_delete", 88)] {
        let call = format!("FUNCTION crm.{function}(");
        // Не вызов в `CREATE TRIGGER`, а определение: за скобками — `RETURNS`.
        let defines = |sql: &str| sql.split(&call).skip(1).any(|rest| rest.split(')').nth(1).is_some_and(|end| end.trim_start().starts_with("RETURNS")));
        let versions: Vec<i64> = mycrm_server::MIGRATOR.iter().filter(|m| defines(m.sql.as_str())).map(|m| m.version).collect();
        assert_eq!(versions[versions.len() - 2..], [last, 104], "crm.{function} is a registry: add a function and a row, not a new body");
    }
    // Написанное и не внесённое в реестр не работало бы.
    let forgotten: Vec<String> = sqlx::query_scalar(
        "SELECT p.oid::regprocedure::text FROM pg_proc p
          WHERE p.pronamespace = 'crm'::regnamespace
            AND (p.proname LIKE 'field_used_by_%' AND p.oid NOT IN (SELECT source FROM crm.field_blocker_source)
              OR p.proname LIKE 'purge_%' AND p.proname <> 'purge_record' AND p.oid NOT IN (SELECT step FROM crm.purge_step))",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(forgotten, Vec::<String>::new());

    // Добавленное — после прежнего, и отказывает им сама база.
    sqlx::raw_sql(
        "SELECT set_config('crm.user_id', crm.system_user_id(), false);
         SELECT crm.add_field('crm.account', 'tier', 'text', 'Tier', p_custom => true);
         INSERT INTO crm.report (label, object_rel, definition)
         VALUES ('Tiers', 'crm.account', '{\"filter\": {\"conditions\": [{\"field\": \"tier\", \"op\": \"empty\"}, {\"field\": \"phone\", \"op\": \"empty\"}]}}');
         CREATE FUNCTION crm.field_used_by_test(regclass, text) RETURNS text[] LANGUAGE sql AS $$ SELECT ARRAY['a test uses it'] $$;
         INSERT INTO crm.field_blocker_source VALUES ('test', 200, 'crm.field_used_by_test(regclass, text)');
         CREATE TABLE crm.test_purged (id text);
         CREATE FUNCTION crm.purge_test(p_id text) RETURNS void LANGUAGE sql AS $$ INSERT INTO crm.test_purged VALUES (p_id) $$;
         INSERT INTO crm.purge_step VALUES ('test', 200, 'crm.purge_test(text)');",
    )
    .execute(&mut *db.acquire().await.unwrap())
    .await
    .unwrap();
    let blockers: Vec<String> = sqlx::query_scalar("SELECT crm.field_blockers('crm.account', 'tier')").fetch_one(&db).await.unwrap();
    assert_eq!(blockers, ["report \"Tiers\" uses it", "a test uses it"]);
    let refused = sqlx::query("SELECT crm.drop_field('crm.account', 'tier')").execute(&db).await.unwrap_err().to_string();
    assert!(refused.contains("field \"Tier\" cannot be deleted: report \"Tiers\" uses it; a test uses it"), "{refused}");
    let standard: Vec<String> = sqlx::query_scalar("SELECT crm.field_blockers('crm.account', 'phone')").fetch_one(&db).await.unwrap();
    assert_eq!(standard, ["it is a standard field", "report \"Tiers\" uses it"]);

    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(
        "SELECT set_config('crm.user_id', crm.system_user_id(), true);
         INSERT INTO crm.account (name) VALUES ('Gone');
         SELECT crm.delete_record(id), crm.purge_record(id) FROM crm.account WHERE name = 'Gone';",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    let purged: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.test_purged").fetch_one(&mut *tx).await.unwrap();
    assert_eq!(purged, 1);
}

/// Миграции `versions` по порядку, каждая — своей транзакцией, как у сервера.
async fn migrate(db: &PgPool, versions: std::ops::RangeInclusive<i64>) {
    for m in mycrm_server::MIGRATOR.iter().filter(|m| versions.contains(&m.version)) {
        let mut tx = db.begin().await.unwrap();
        sqlx::raw_sql(m.sql.clone()).execute(&mut *tx).await.unwrap_or_else(|e| panic!("migration {}: {e}", m.version));
        tx.commit().await.unwrap();
    }
}

/// Заполнение `was_configurable` в 0032 — на полях, какие были до неё (MC-17,
/// docs/field-permissions.md, «Как устроено»).
#[sqlx::test(migrations = false)]
async fn migration_0032_marks_the_fields_that_were_configurable(db: PgPool) {
    migrate(&db, 1..=31).await;
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(
        "SELECT set_config('crm.user_id', crm.system_user_id(), true);
         INSERT INTO crm.role (name) VALUES ('Before');
         -- Настраиваемое; закрытое всем; созданное обязательным; обязательное с настройкой и без неё.
         SELECT crm.add_field('crm.account', 'plain', 'text', 'Plain');
         SELECT crm.add_field('crm.account', 'was_set', 'text', 'Was set');
         SELECT crm.add_field('crm.account', 'was_closed', 'text', 'Was closed');
         UPDATE crm.field SET is_required = true
          WHERE object_rel = 'crm.account'::regclass AND column_name IN ('was_set', 'was_closed');
         INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
         SELECT id, 'crm.account', 'was_set', false FROM crm.role WHERE name = 'Before';",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    migrate(&db, 32..=32).await;

    let marked = |field: &'static str| {
        let db = &db;
        async move {
            sqlx::query_scalar::<_, bool>(
                "SELECT was_configurable FROM crm.field WHERE object_rel = 'crm.account'::regclass AND column_name = $1",
            )
            .bind(field)
            .fetch_one(db)
            .await
            .unwrap()
        }
    };
    assert!(marked("plain").await && marked("industry").await, "configurable now");
    assert!(marked("was_set").await, "required now, but a role has a setting");
    assert!(!marked("was_closed").await, "required and without settings counts as created required");
    assert!(!marked("name").await && !marked("owner_id").await && !marked("id").await, "always open");

    // Снятие обязательности: настройка прежняя, а поле без настроек получают все роли.
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(
        "SELECT set_config('crm.user_id', crm.system_user_id(), true);
         UPDATE crm.field SET is_required = false
          WHERE object_rel = 'crm.account'::regclass AND column_name IN ('was_set', 'was_closed');",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let rights: Vec<(String, i64, i64)> = sqlx::query_as(
        "SELECT p.column_name, count(*), count(*) FILTER (WHERE p.can_edit) FROM crm.field_permission p
          WHERE p.column_name IN ('was_set', 'was_closed') GROUP BY p.column_name ORDER BY p.column_name",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    let roles: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.role").fetch_one(&db).await.unwrap();
    assert_eq!(rights, [("was_closed".to_string(), roles, roles), ("was_set".to_string(), 1, 0)]);
}

/// Свой объект с именем активности: 0060 отказывает понятным текстом, а не ошибкой создания таблицы.
#[sqlx::test(migrations = false)]
async fn migration_0060_names_the_objects_in_its_way(db: PgPool) {
    migrate(&db, 1..=59).await;
    sqlx::raw_sql("CREATE TABLE crm.event () INHERITS (crm.sobject); SELECT crm.register_object('crm.event', 'a77', 'Event');")
        .execute(&db)
        .await
        .unwrap();
    let m = mycrm_server::MIGRATOR.iter().find(|m| m.version == 60).unwrap();
    let mut tx = db.begin().await.unwrap();
    let refused = sqlx::raw_sql(m.sql.clone()).execute(&mut *tx).await.unwrap_err().to_string();
    assert!(refused.contains("already taken: event;"), "{refused}");
}

/// История назначений в 0037 начинается с дополнительных ролей, которые уже назначены
/// (MC-22, docs/user-roles.md): с их автором и датой.
#[sqlx::test(migrations = false)]
async fn migration_0037_starts_the_history_with_the_present_assignments(db: PgPool) {
    migrate(&db, 1..=36).await;
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(
        "SELECT set_config('crm.user_id', crm.system_user_id(), true);
         INSERT INTO crm.role (name) VALUES ('Main'), ('Extra');
         INSERT INTO crm.app_user (name, username, role_id) SELECT 'Dana', 'dana', id FROM crm.role WHERE name = 'Main';
         INSERT INTO crm.user_role (user_id, role_id, created_by_id, created_date)
         SELECT u.id, r.id, u.id, '2026-01-02T03:04:05Z' FROM crm.app_user u, crm.role r
          WHERE u.username = 'dana' AND r.name = 'Extra';",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    migrate(&db, 37..=37).await;
    let events: Vec<(String, String, bool, String, bool)> = sqlx::query_as(
        "SELECT r.name, h.event, h.is_main, c.username, h.created_date = '2026-01-02T03:04:05Z'
           FROM crm.role_assignment_history h
           JOIN crm.role r ON r.id = h.role_id JOIN crm.app_user c ON c.id = h.created_by_id",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(events, [("Extra".into(), "assigned".into(), false, "dana".into(), true)]);
}

/// 0041 на базе с данными: прежние прайс-листы, цены и продукты остаются как были, а цены квот видит
/// только роль, которой открыта сумма сделки.
#[sqlx::test(migrations = false)]
async fn migration_0041_keeps_prices_and_does_not_open_amounts(db: PgPool) {
    migrate(&db, 1..=40).await;
    run(&db, "BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        INSERT INTO crm.product (name) VALUES ('Seat'), ('Gone');
        INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price)
        SELECT b.id, p.id, 50 FROM crm.pricebook b, crm.product p;
        INSERT INTO crm.opportunity (name, close_date, stage) VALUES ('Deal', current_date, 'Prospecting');
        INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity)
        SELECT o.id, e.id, 2 FROM crm.opportunity o, crm.pricebook_entry e;
        SELECT crm.delete_record(id) FROM crm.product WHERE name = 'Gone';
        INSERT INTO crm.role (name) VALUES ('Open'), ('Closed');
        INSERT INTO crm.object_permission (role_id, object_rel, can_read) SELECT id, 'crm.opportunity', true FROM crm.role WHERE name <> 'Standard User';
        DELETE FROM crm.field_permission WHERE column_name = 'amount' AND role_id IN (SELECT id FROM crm.role WHERE name = 'Closed');
        INSERT INTO crm.field_permission (role_id, object_rel, column_name) SELECT id, 'crm.opportunity', 'amount' FROM crm.role WHERE name = 'Open'
            ON CONFLICT DO NOTHING;
        CREATE TABLE before AS SELECT id::text, system_modstamp, name FROM crm.pricebook_entry UNION ALL SELECT id::text, system_modstamp, name FROM crm.pricebook;
        COMMIT;").await;
    migrate(&db, 41..=41).await;
    let changed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM before b LEFT JOIN (SELECT id::text, system_modstamp, name FROM crm.pricebook_entry
            UNION ALL SELECT id::text, system_modstamp, name FROM crm.pricebook) n USING (id)
          WHERE ROW(n.system_modstamp, n.name) IS DISTINCT FROM ROW(b.system_modstamp, b.name)",
    ).fetch_one(&db).await.unwrap();
    assert_eq!(changed, 0);
    let state: (String, String, i64) = sqlx::query_as(
        "SELECT (SELECT string_agg(DISTINCT currency, ' ') FROM crm.pricebook),
                (SELECT string_agg(DISTINCT selling_model || coalesce(billing_period, ''), ' ') FROM crm.pricebook_entry),
                (SELECT amount::bigint FROM crm.opportunity)",
    ).fetch_one(&db).await.unwrap();
    assert_eq!(state, ("USD".to_string(), "One-time".to_string(), 200));
    let open: Vec<(String, bool, bool)> = sqlx::query_as(
        "SELECT r.name, bool_or(f.column_name = 'total_price'), bool_or(f.column_name = 'term')
           FROM crm.role r JOIN crm.field_permission f ON f.role_id = r.id AND f.object_rel = 'crm.quote_line'::regclass
          WHERE r.name IN ('Open', 'Closed') GROUP BY r.name ORDER BY r.name",
    ).fetch_all(&db).await.unwrap();
    assert_eq!(open, [("Closed".to_string(), false, true), ("Open".to_string(), true, true)]);
}

/// 0047 на базе с квотами: скидка посчитана и у строки в корзине, а даты и авторы записей прежние.
#[sqlx::test(migrations = false)]
async fn migration_0047_counts_the_discount_and_keeps_the_dates(db: PgPool) {
    migrate(&db, 1..=46).await;
    run(&db, "BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        INSERT INTO crm.product (name) VALUES ('Seat');
        INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) SELECT b.id, p.id, 100 FROM crm.pricebook b, crm.product p;
        INSERT INTO crm.opportunity (name, close_date, stage, pricebook_id)
        SELECT 'Deal', current_date, 'Prospecting', id FROM crm.pricebook;
        INSERT INTO crm.quote (opportunity_id, is_primary) SELECT id, true FROM crm.opportunity;
        INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity, list_price, unit_price)
        SELECT q.id, e.id, n, 100, 100 - 10 * n FROM crm.quote q, crm.pricebook_entry e, generate_series(1, 3) n;
        SELECT crm.delete_record(id) FROM crm.quote_line WHERE quantity = 3;
        CREATE TABLE before AS SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.quote_line
            UNION ALL SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.quote;
        COMMIT;").await;
    migrate(&db, 47..=47).await;
    let changed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM before b LEFT JOIN (SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.quote_line
            UNION ALL SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.quote) n USING (id)
          WHERE ROW(n.last_modified_date, n.last_modified_by_id) IS DISTINCT FROM ROW(b.last_modified_date, b.last_modified_by_id)",
    ).fetch_one(&db).await.unwrap();
    assert_eq!(changed, 0);
    let lines: String =
        sqlx::query_scalar("SELECT string_agg(net_discount::text, ' ' ORDER BY quantity) FROM crm.quote_line").fetch_one(&db).await.unwrap();
    assert_eq!(lines, "10.00 20.00 30.00");
    // 1 × 90 + 2 × 80 из 300.
    let quote: String = sqlx::query_scalar("SELECT concat_ws(' ', list_total, net_total, max_discount, average_discount) FROM crm.quote")
        .fetch_one(&db).await.unwrap();
    assert_eq!(quote, "300.00 250.00 20.00 16.67");
}

/// 0050 на базе с квотами и подписками: значений ещё нет, квоты считаются полными, даты и авторы записей прежние.
#[sqlx::test(migrations = false)]
async fn migration_0050_leaves_quotes_as_they_were(db: PgPool) {
    migrate(&db, 1..=47).await;
    run(&db, "BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        INSERT INTO crm.product (name) VALUES ('Seat');
        INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price, selling_model, billing_period)
        SELECT b.id, p.id, 100, 'Evergreen', 'Month' FROM crm.pricebook b, crm.product p;
        INSERT INTO crm.account (name) VALUES ('Acme');
        INSERT INTO crm.opportunity (name, account_id, close_date, stage, pricebook_id)
        SELECT 'Deal', a.id, current_date, 'Prospecting', b.id FROM crm.pricebook b, crm.account a;
        INSERT INTO crm.quote (opportunity_id, is_primary) SELECT id, n = 1 FROM crm.opportunity, generate_series(1, 2) n;
        INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity, list_price, unit_price, total_price, start_date)
        SELECT q.id, e.id, 2, 100, 100, 200, '2027-01-01' FROM crm.quote q, crm.pricebook_entry e;
        UPDATE crm.quote SET status = 'Accepted' WHERE is_primary;
        SELECT crm.accept_quote(id) FROM crm.quote WHERE is_primary;
        CREATE TABLE before AS SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.quote_line
            UNION ALL SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.quote
            UNION ALL SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.subscription;
        COMMIT;").await;
    migrate(&db, 48..=50).await;
    let (kept, all): (i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE n.last_modified_date = b.last_modified_date AND n.last_modified_by_id = b.last_modified_by_id), count(*)
           FROM before b LEFT JOIN (SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.quote_line
            UNION ALL SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.quote
            UNION ALL SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.subscription) n USING (id)",
    ).fetch_one(&db).await.unwrap();
    assert_eq!((kept, all), (5, 5));
    let clean: bool = sqlx::query_scalar(
        "SELECT bool_and(configuration_problems = 0) AND (SELECT bool_and(attributes = '{}' AND configuration_error IS NULL) FROM crm.quote_line)
            AND (SELECT bool_and(attributes = '{}') FROM crm.subscription) FROM crm.quote",
    ).fetch_one(&db).await.unwrap();
    assert!(clean);
}

/// 0051 на базе с квотой и подпиской: деревьев ещё нет, записи не тронуты, количество меняется как прежде.
#[sqlx::test(migrations = false)]
async fn migration_0051_leaves_lines_as_they_were(db: PgPool) {
    migrate(&db, 1..=50).await;
    run(&db, "BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        INSERT INTO crm.product (name) VALUES ('Seat');
        INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price, selling_model, billing_period)
        SELECT b.id, p.id, 100, 'Evergreen', 'Month' FROM crm.pricebook b, crm.product p;
        INSERT INTO crm.account (name) VALUES ('Acme');
        INSERT INTO crm.opportunity (name, account_id, close_date, stage, pricebook_id)
        SELECT 'Deal', a.id, current_date, 'Prospecting', b.id FROM crm.pricebook b, crm.account a;
        INSERT INTO crm.quote (opportunity_id, is_primary) SELECT id, n = 1 FROM crm.opportunity, generate_series(1, 2) n;
        INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity, list_price, unit_price, total_price, start_date)
        SELECT q.id, e.id, 2, 100, 100, 200, '2027-01-01' FROM crm.quote q, crm.pricebook_entry e;
        UPDATE crm.quote SET status = 'Accepted' WHERE is_primary;
        SELECT crm.accept_quote(id) FROM crm.quote WHERE is_primary;
        CREATE TABLE before AS SELECT id::text, last_modified_date FROM crm.quote_line
            UNION ALL SELECT id::text, last_modified_date FROM crm.quote UNION ALL SELECT id::text, last_modified_date FROM crm.subscription;
        COMMIT;").await;
    migrate(&db, 51..=51).await;
    let kept: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM before b JOIN (SELECT id::text, last_modified_date FROM crm.quote_line
            UNION ALL SELECT id::text, last_modified_date FROM crm.quote UNION ALL SELECT id::text, last_modified_date FROM crm.subscription) n
          USING (id, last_modified_date)",
    ).fetch_one(&db).await.unwrap();
    assert_eq!(kept, 5);
    let clean: bool = sqlx::query_scalar(
        "SELECT bool_and(parent_line_id IS NULL AND root_line_id IS NULL AND component_quantity IS NULL AND NOT coalesce(is_included, false)
                         AND bundle_error IS NULL AND coalesce(problem_count, 0) = 0) AND (SELECT bool_and(parent_subscription_id IS NULL) FROM crm.subscription)
           FROM crm.quote_line",
    ).fetch_one(&db).await.unwrap();
    assert!(clean);
    run(&db, "BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        UPDATE crm.quote_line SET quantity = 3 WHERE quote_id = (SELECT id FROM crm.quote WHERE NOT is_primary);
        COMMIT;").await;
}

/// 0061 на базе с ценами клиента, квотой и подпиской: заполняет ступени и не трогает авторов и даты, корзины тоже.
#[sqlx::test(migrations = false)]
async fn migration_0061_fills_tiers_and_keeps_records(db: PgPool) {
    migrate(&db, 1..=60).await;
    run(&db, "BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        INSERT INTO crm.product (name) VALUES ('Seat');
        INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price, selling_model, billing_period)
        SELECT b.id, p.id, 100, 'Evergreen', 'Month' FROM crm.pricebook b, crm.product p;
        INSERT INTO crm.account (name) VALUES ('Acme');
        INSERT INTO crm.contracted_price (account_id, product_id, currency, unit_price, valid_from, valid_to)
        SELECT a.id, p.id, 'USD', 90, d, d + 9 FROM crm.account a, crm.product p, unnest(ARRAY[date '2027-01-01', date '2028-01-01']) d;
        INSERT INTO crm.opportunity (name, account_id, close_date, stage, pricebook_id)
        SELECT 'Deal', a.id, current_date, 'Prospecting', b.id FROM crm.pricebook b, crm.account a;
        INSERT INTO crm.quote (opportunity_id, is_primary) SELECT id, true FROM crm.opportunity;
        INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity, list_price, contracted_price, unit_price, total_price, start_date)
        SELECT q.id, e.id, 2, 100, 90, 90, 180, '2027-01-01' FROM crm.quote q, crm.pricebook_entry e;
        UPDATE crm.quote SET status = 'Accepted';
        SELECT crm.accept_quote(id) FROM crm.quote;
        COMMIT;
        BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        SELECT crm.delete_record(id::text) FROM crm.contracted_price WHERE valid_from = '2028-01-01';
        CREATE TABLE before AS SELECT id::text, last_modified_date FROM crm.quote_line
            UNION ALL SELECT id::text, last_modified_date FROM crm.quote UNION ALL SELECT id::text, last_modified_date FROM crm.subscription
            UNION ALL SELECT id::text, last_modified_date FROM crm.contracted_price;
        COMMIT;").await;
    migrate(&db, 61..=61).await;
    let kept: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM before b JOIN (SELECT id::text, last_modified_date FROM crm.quote_line
            UNION ALL SELECT id::text, last_modified_date FROM crm.quote UNION ALL SELECT id::text, last_modified_date FROM crm.subscription
            UNION ALL SELECT id::text, last_modified_date FROM crm.contracted_price) n
          USING (id, last_modified_date)",
    ).fetch_one(&db).await.unwrap();
    assert_eq!(kept, 5);
    let filled: bool = sqlx::query_scalar(
        "SELECT bool_and(quantity_from = 0) AND count(*) = 2 AND count(*) FILTER (WHERE is_deleted) = 1
                AND (SELECT bool_and(contracted_price = 90) FROM crm.quote_line)
                AND NOT (SELECT is_custom FROM crm.field WHERE object_rel = 'crm.quote_line'::regclass AND column_name = 'contracted_price')
           FROM crm.contracted_price",
    ).fetch_one(&db).await.unwrap();
    assert!(filled);
}

/// 0063 ставит скидку квоты и нижнюю границу в каждую процедуру: перед изменением подписки и сроком, где они есть.
#[sqlx::test(migrations = false)]
async fn migration_0063_adds_steps_to_procedures(db: PgPool) {
    migrate(&db, 1..=62).await;
    run(&db, r#"INSERT INTO crm.price_procedure (label, position, steps) VALUES
        ('Short', 1, '[{"kind": "price", "from": ["list"]}, {"kind": "manual_discount"}]'),
        ('Full', 2, '[{"kind": "price", "from": ["list"]}, {"kind": "rules", "set": "A"}, {"kind": "amendment", "mode": "added_only"}, {"kind": "term"}]')"#).await;
    migrate(&db, 63..=63).await;
    let steps: Vec<(String, String)> = sqlx::query_as(
        "SELECT label, (SELECT string_agg(s ->> 'kind', ' ' ORDER BY n) FROM jsonb_array_elements(steps) WITH ORDINALITY u (s, n))
           FROM crm.price_procedure ORDER BY label",
    ).fetch_all(&db).await.unwrap();
    let steps: Vec<(&str, &str)> = steps.iter().map(|(label, steps)| (label.as_str(), steps.as_str())).collect();
    assert_eq!(steps, [
        ("Full", "price rules quote_discount floor amendment term"),
        ("Short", "price manual_discount quote_discount floor"),
        ("Standard", "price rules manual_discount quote_discount floor amendment term"),
    ]);
}

/// 0102 даёт вид записанным шагам цены — и у принятых квот, которые больше не пересчитают; остальное в шаге прежнее.
#[sqlx::test(migrations = false)]
async fn migration_0102_names_the_kinds_of_price_steps(db: PgPool) {
    migrate(&db, 1..=101).await;
    run(&db, r#"
        BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        INSERT INTO crm.pricebook (name) VALUES ('Retail');
        INSERT INTO crm.product (name) VALUES ('Seat');
        INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) SELECT b.id, p.id, 100 FROM crm.pricebook b, crm.product p WHERE b.name = 'Retail';
        INSERT INTO crm.account (name) VALUES ('Acme');
        INSERT INTO crm.opportunity (name, account_id, close_date, stage, pricebook_id)
        SELECT 'Deal', a.id, current_date, 'Prospecting', b.id FROM crm.pricebook b, crm.account a WHERE b.name = 'Retail';
        INSERT INTO crm.quote (opportunity_id, is_primary) SELECT id, true FROM crm.opportunity;
        INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity, list_price, unit_price, total_price)
        SELECT q.id, e.id, n, 100, 90, 90 * n FROM crm.quote q, crm.pricebook_entry e, generate_series(1, 2) n;
        INSERT INTO crm.quote_line_pricing (line_id, steps)
        SELECT id, CASE quantity WHEN 1 THEN '[]' ELSE '[
            {"label": "List price", "before": null, "after": "1", "percent": "20", "base": "5"}, {"label": "Contracted price"}, {"label": "Subscription price"},
            {"label": "First purchase price"}, {"label": "Indexation"}, {"label": "Manual discount"}, {"label": "Quote discount"},
            {"label": "Group discount"}, {"label": "Lowest price"}, {"label": "Added units only"}, {"label": "Included in the bundle price"}]'::jsonb END
          FROM crm.quote_line;
        UPDATE crm.quote SET status = 'Accepted';
        SELECT crm.accept_quote(id) FROM crm.quote;
        COMMIT;"#).await;
    migrate(&db, 102..=102).await;
    let (kinds, first, empty): (String, serde_json::Value, i64) = sqlx::query_as(
        "SELECT (SELECT string_agg(s ->> 'kind', ' ' ORDER BY n) FROM jsonb_array_elements(p.steps) WITH ORDINALITY u (s, n)), p.steps -> 0,
                (SELECT count(*) FROM crm.quote_line_pricing WHERE steps = '[]')
           FROM crm.quote_line_pricing p WHERE steps <> '[]'",
    ).fetch_one(&db).await.unwrap();
    assert_eq!(kinds, "list contracted subscription first_purchase rule manual_discount quote_discount group_discount floor added_units included");
    assert_eq!(first, serde_json::json!({ "kind": "list", "label": "List price", "before": null, "after": "1", "percent": "20", "base": "5" }));
    assert_eq!(empty, 1);
}

/// 0110 открывает номера звонка только роли, от которой не скрыт ни один телефон контактов, лидов и клиентов; права на сам
/// объект — те же, что на задачи.
#[sqlx::test(migrations = false)]
async fn migration_0110_opens_the_numbers_of_a_call_to_those_who_see_phones(db: PgPool) {
    migrate(&db, 1..=109).await;
    run(&db, "
        BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        INSERT INTO crm.role (name) VALUES ('Edits'), ('Reads'), ('Half'), ('Blind');
        CREATE TEMP TABLE mine ON COMMIT DROP AS SELECT id, name FROM crm.role WHERE name IN ('Edits', 'Reads', 'Half', 'Blind');
        CREATE TEMP TABLE phones ON COMMIT DROP AS
        SELECT * FROM (VALUES ('crm.account'::regclass, 'phone'), ('crm.contact', 'phone'), ('crm.contact', 'mobile_phone'),
                              ('crm.lead', 'phone'), ('crm.lead', 'mobile_phone')) AS p (rel, name);
        DELETE FROM crm.field_permission p USING mine m, phones f WHERE p.role_id = m.id AND p.object_rel = f.rel AND p.column_name = f.name;
        INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
        SELECT m.id, f.rel, f.name, m.name = 'Edits' FROM mine m CROSS JOIN phones f
         WHERE m.name IN ('Edits', 'Reads') OR m.name = 'Half' AND (f.rel, f.name) <> ('crm.lead'::regclass, 'mobile_phone');
        DELETE FROM crm.object_permission p USING mine m WHERE p.role_id = m.id AND p.object_rel = 'crm.task'::regclass;
        INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit)
        SELECT id, 'crm.task', true, true, name = 'Edits' FROM mine WHERE name IN ('Edits', 'Blind');
        COMMIT;").await;
    migrate(&db, 110..=110).await;
    let rights: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT r.name,
                coalesce((SELECT string_agg(p.column_name || CASE WHEN p.can_edit THEN '' ELSE '(read)' END, ' ' ORDER BY p.column_name)
                            FROM crm.field_permission p
                           WHERE p.role_id = r.id AND p.object_rel = 'crm.voice_call'::regclass
                             AND p.column_name IN ('from_number', 'to_number', 'outcome', 'duration', 'name')), ''),
                coalesce((SELECT concat_ws(' ', CASE WHEN o.can_read THEN 'read' END, CASE WHEN o.can_create THEN 'create' END,
                                           CASE WHEN o.can_edit THEN 'edit' END, CASE WHEN o.can_delete THEN 'delete' END)
                            FROM crm.object_permission o WHERE o.role_id = r.id AND o.object_rel = 'crm.voice_call'::regclass), '')
           FROM crm.role r WHERE r.name IN ('Edits', 'Reads', 'Half', 'Blind') ORDER BY r.name",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    let rights: Vec<(&str, &str, &str)> = rights.iter().map(|(role, fields, object)| (role.as_str(), fields.as_str(), object.as_str())).collect();
    assert_eq!(
        rights,
        [
            // Телефонов не видит — номеров звонка тоже; остальное открыто.
            ("Blind", "duration(read) outcome", "read create"),
            ("Edits", "duration(read) from_number outcome to_number", "read create edit"),
            // Скрыт один телефон лида — звонок лида его выдал бы.
            ("Half", "duration(read) outcome", ""),
            // Видит телефоны только на чтение — номер звонка всё равно правит: без него звонок руками не записать.
            ("Reads", "duration(read) from_number outcome to_number", ""),
        ]
    );
    // Поля с номерами отмечены, и у каждого — индекс по цифрам с конца.
    let marked: Vec<String> = sqlx::query_scalar(
        "SELECT c.relname || '.' || f.column_name
           FROM crm.field f JOIN pg_class c ON c.oid = f.object_rel
          WHERE f.text_format = 'phone'
            AND EXISTS (SELECT 1 FROM pg_index i JOIN pg_class n ON n.oid = i.indexrelid
                         WHERE i.indrelid = f.object_rel AND n.relname = crm.phone_index_name(f.object_rel, f.column_name))
          ORDER BY 1",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(
        marked,
        ["account.phone", "contact.mobile_phone", "contact.phone", "lead.mobile_phone", "lead.phone", "voice_call.from_number", "voice_call.to_number"]
    );
}

/// Формулы, заведённые миграциями (0042, 0076, 0101, 0106): их SQL — тот же, что собрал бы сервер.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn formulas_of_migrations_are_what_the_server_compiles(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    type Stored = (String, String, String, String, Option<i32>, Vec<String>);
    let stored: Vec<Stored> = sqlx::query_as(
        "SELECT c.relname::text, x.column_name, x.expression, x.sql, f.scale,
                ARRAY(SELECT used_column FROM crm.formula_reference r WHERE (r.object_rel, r.column_name) = (x.object_rel, x.column_name) ORDER BY 1)
           FROM crm.formula x JOIN crm.field f USING (object_rel, column_name) JOIN pg_class c ON c.oid = x.object_rel ORDER BY 2",
    ).fetch_all(&mut *conn).await.unwrap();
    let names: Vec<&str> = stored.iter().map(|f| f.1.as_str()).collect();
    assert_eq!(names, ["is_in_effect", "is_overdue", "on_sale", "period_total_today", "quantity_today", "unit_price_today"]);
    for (object, field, expression, sql, scale, used) in &stored {
        let kind = if scale.is_some() { "decimal" } else { "checkbox" };
        let compiled = mycrm_server::formula::compile(&mut conn, object, expression, kind, *scale).await.unwrap();
        assert_eq!(sql, compiled.sql(), "{field}");
        assert_eq!(*used, compiled.used().iter().map(|(_, name)| name.clone()).collect::<Vec<_>>(), "{field}");
    }
}

/// 0106 на базе с принятыми вперёд изменениями: прежние значения берутся из истории, нет её — нынешние. Записи, счета и
/// события не тронуты, поля видит роль, которой открыто всё, из чего они складываются.
#[sqlx::test(migrations = false)]
async fn migration_0106_reads_the_history_of_subscriptions(db: PgPool) {
    migrate(&db, 1..=105).await;
    run(&db, "DO $$ BEGIN PERFORM set_config('crm.user_id', crm.system_user_id(), true);
              INSERT INTO crm.account (name) VALUES ('Acme');
              SET LOCAL crm.system_update = 'on';
              INSERT INTO crm.subscription (account_id, currency, quantity, unit_price, period_total, start_date, changed_on, cancelled_on, version, billing_period, status, usage_period)
              SELECT a.id, 'EUR', q, 10, 10 * q, d - 9, d + n, CASE WHEN q = 0 THEN d + n END, 3, 'Month', 'Active', what
                FROM crm.account a, (SELECT crm.local_date(now()) AS d) t,
                     (VALUES ('cancelled', 0, 5), ('grown', 9, 6), ('unknown', 4, 7), ('past', 8, -1)) AS x (what, q, n);
              INSERT INTO crm.subscription_change (subscription_id, version, changed_on, quantity, unit_price, period_total, amount)
              SELECT s.id, v, CASE v WHEN 1 THEN s.start_date WHEN 2 THEN crm.local_date(now()) ELSE s.changed_on END, v, v + 0.5, v * (v + 0.5) + 0.004, 0
                FROM crm.subscription s, generate_series(1, 3) v WHERE s.usage_period <> 'unknown'; END $$").await;
    run(&db, "DO $$ BEGIN PERFORM set_config('crm.user_id', crm.system_user_id(), true);
              INSERT INTO crm.role (name) VALUES ('Prices'), ('No dates'); END $$").await;
    run(&db, "INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
              SELECT r.id, 'crm.subscription'::regclass, f, false FROM crm.role r, unnest('{quantity,unit_price,start_date,end_date,cancelled_on,changed_on}'::text[]) f
               WHERE r.name = 'Prices' OR (r.name = 'No dates' AND f <> 'changed_on')").await;
    let untouched = "SELECT concat_ws('|', (SELECT string_agg(s::text, ',' ORDER BY id) FROM crm.subscription s), (SELECT count(*) FROM crm.flow_delivery),
                                      (SELECT string_agg(q::text, ',' ORDER BY q::text) FROM crm.billing_queue q), (SELECT count(*) FROM crm.invoice))";
    let before: String = sqlx::query_scalar(untouched).fetch_one(&db).await.unwrap();
    migrate(&db, 106..=106).await;
    assert_eq!(sqlx::query_scalar::<_, String>(untouched).fetch_one(&db).await.unwrap(), before);
    let today: Vec<String> = sqlx::query_scalar(
        "SELECT concat_ws(' ', usage_period, quantity_today, unit_price_today, period_total_today) FROM crm.v_subscription ORDER BY usage_period")
        .fetch_all(&db).await.unwrap();
    assert_eq!(today, ["cancelled 2.00 2.500000 5.00", "grown 2.00 2.500000 5.00", "past 8.00 10.000000 80.00", "unknown 4.00 10.000000 40.00"]);
    let shown = |role: &str| format!(
        "SELECT coalesce(string_agg(column_name, ' ' ORDER BY column_name), '') FROM crm.field_permission p JOIN crm.role r ON r.id = p.role_id
          WHERE r.name = '{role}' AND p.object_rel = 'crm.subscription'::regclass AND column_name LIKE '%_today' AND NOT can_edit");
    for (role, fields) in [("Prices", "quantity_today unit_price_today"), ("No dates", ""), ("Standard User", "period_total_today quantity_today unit_price_today")] {
        assert_eq!(sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(shown(role))).fetch_one(&db).await.unwrap(), fields, "{role}");
    }
    // Счета и квоты читают таблицу, где этих полей нет, и сами их не называют.
    let readers: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM pg_attribute WHERE attrelid = 'crm.subscription'::regclass AND attname LIKE '%\\_today')
              + (SELECT count(*) FROM pg_proc WHERE pronamespace = 'crm'::regnamespace AND prosrc ~ '(quantity|price|total)_today|v_subscription')")
        .fetch_one(&db).await.unwrap();
    assert_eq!(readers, 0);
}

/// Доля срока: целые периоды от даты начала и дни остатка, делённые на длину неполного периода.
#[sqlx::test(migrations = "../migrations")]
async fn periods_are_counted_from_the_start_date(db: PgPool) {
    for (start, end, period, expected) in [
        ("2027-01-01", "2027-12-31", "Year", "1"),
        ("2027-01-01", "2027-04-10", "Year", "100/365"),
        // В неполном году с 29 февраля внутри — 366 дней.
        ("2027-06-01", "2027-08-31", "Year", "92/366"),
        ("2028-02-29", "2029-02-28", "Year", "1"),
        ("2028-02-29", "2032-02-28", "Year", "4"),
        ("2027-01-31", "2027-02-28", "Month", "1"),
        ("2027-01-31", "2027-03-30", "Month", "2"),
        ("2027-01-15", "2027-03-14", "Month", "2"),
        ("2027-01-15", "2027-02-20", "Month", "1 + 6/28"),
        ("2027-11-30", "2028-02-29", "Quarter", "1"),
        ("2027-05-05", "2027-05-05", "Month", "1/31"),
        ("2027-05-05", "2027-05-04", "Month", "0"),
    ] {
        let sql = format!(
            "SELECT crm.periods_between('{start}', '{end}', '{period}')::text, round({}, 18)::text,
                    crm.periods_between('{start}', '{end}', '{period}') = round({0}, 18)",
            expected.replace('/', "::numeric/")
        );
        let (found, wanted, same): (String, String, bool) =
            sqlx::query_as(sqlx::AssertSqlSafe(sql)).fetch_one(&db).await.unwrap();
        assert!(same, "{start}..{end} by {period}: {found}, expected {wanted}");
    }
    // С каждым днём срок растёт, а целое число периодов кончается накануне следующего.
    let broken: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM generate_series('2027-01-01'::date, '2028-03-05', '1 day') s,
                              unnest(ARRAY['Month', 'Quarter', 'Year']) p, generate_series(1, 13) n
          WHERE crm.periods_between(s::date, crm.add_periods(s::date, n, p) - 1, p) <> n
             OR crm.periods_between(s::date, crm.add_periods(s::date, n, p) - 2, p) >= n
             OR crm.periods_between(s::date, crm.add_periods(s::date, n, p), p) <= n",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(broken, 0);
}

/// 0064: обычный шаблон один, а «Hide in Documents» видят и меняют те же роли, что «Included in Price».
#[sqlx::test(migrations = false)]
async fn migration_0064_adds_the_standard_template(db: PgPool) {
    migrate(&db, 1..=63).await;
    run(&db, "INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
              SELECT id, 'crm.bundle_component'::regclass, 'is_included', false FROM crm.role WHERE name = 'Standard User'
              ON CONFLICT (role_id, object_rel, column_name) DO UPDATE SET can_edit = false").await;
    migrate(&db, 64..=64).await;
    let templates: Vec<(String, bool)> =
        sqlx::query_as("SELECT label, is_default AND body IS NULL FROM crm.quote_template").fetch_all(&db).await.unwrap();
    assert_eq!(templates, [("Standard".to_string(), true)]);
    let rights: Vec<bool> = sqlx::query_scalar(
        "SELECT p.can_edit FROM crm.field_permission p JOIN crm.role r ON r.id = p.role_id
          WHERE r.name = 'Standard User' AND p.object_rel = 'crm.bundle_component'::regclass AND p.column_name = 'is_hidden_in_documents'",
    ).fetch_all(&db).await.unwrap();
    assert_eq!(rights, [false]);
}

/// Заказы видит роль, которая видит квоты, а суммы — только та, что видит их в строке квоты; прежним квотам заказ не заводят.
#[sqlx::test(migrations = false)]
async fn migration_0074_follows_the_rights_on_quotes(db: PgPool) {
    migrate(&db, 1..=73).await;
    run(&db, "DELETE FROM crm.field_permission p USING crm.role r
               WHERE r.id = p.role_id AND r.name = 'Standard User' AND p.object_rel = 'crm.quote_line'::regclass AND p.column_name = 'total_price'").await;
    migrate(&db, 74..=74).await;
    let rights: Vec<(String, bool, bool, bool, bool)> = sqlx::query_as(
        "SELECT p.object_rel::regclass::text, can_read, can_create, can_edit, can_delete FROM crm.object_permission p JOIN crm.role r ON r.id = p.role_id
          WHERE r.name = 'Standard User' AND p.object_rel IN ('crm.sales_order'::regclass, 'crm.order_line'::regclass) ORDER BY 1",
    ).fetch_all(&db).await.unwrap();
    assert_eq!(rights, [("crm.order_line".into(), true, false, true, false), ("crm.sales_order".into(), true, false, true, false)]);
    let shown: Vec<String> = sqlx::query_scalar(
        "SELECT p.column_name FROM crm.field_permission p JOIN crm.role r ON r.id = p.role_id
          WHERE r.name = 'Standard User' AND p.object_rel IN ('crm.sales_order'::regclass, 'crm.order_line'::regclass)
            AND p.column_name IN ('total', 'total_price', 'fulfilled_quantity') ORDER BY 1",
    ).fetch_all(&db).await.unwrap();
    assert_eq!(shown, ["fulfilled_quantity"]);
}

/// Роль, которой закрыли строки квот, не получает ни строк заказа, ни его суммы — хотя право на поле у неё осталось.
#[sqlx::test(migrations = false)]
async fn migration_0074_does_not_open_hidden_lines(db: PgPool) {
    migrate(&db, 1..=73).await;
    run(&db, "DELETE FROM crm.object_permission p USING crm.role r
               WHERE r.id = p.role_id AND r.name = 'Standard User' AND p.object_rel = 'crm.quote_line'::regclass").await;
    migrate(&db, 74..=74).await;
    let opened: Vec<String> = sqlx::query_scalar(
        "SELECT object_rel::regclass::text FROM crm.object_permission p JOIN crm.role r ON r.id = p.role_id
          WHERE r.name = 'Standard User' AND object_rel IN ('crm.sales_order'::regclass, 'crm.order_line'::regclass)
         UNION ALL
         SELECT column_name FROM crm.field_permission p JOIN crm.role r ON r.id = p.role_id
          WHERE r.name = 'Standard User' AND object_rel IN ('crm.sales_order'::regclass, 'crm.order_line'::regclass)
            AND column_name IN ('total', 'total_price')",
    ).fetch_all(&db).await.unwrap();
    assert_eq!(opened, ["crm.sales_order"]);
}

/// 0076 на базе с проданным: прежние подписки не выставляются, у счёта свой шаблон с прежним продавцом, а суммы видит только
/// роль, которая видит их в строке квоты.
#[sqlx::test(migrations = false)]
async fn migration_0076_keeps_what_was_sold_before(db: PgPool) {
    migrate(&db, 1..=75).await;
    run(&db, "DO $$ BEGIN PERFORM set_config('crm.user_id', crm.system_user_id(), true);
              INSERT INTO crm.account (name) VALUES ('Acme');
              SET LOCAL crm.system_update = 'on';
              INSERT INTO crm.subscription (account_id, currency, quantity, unit_price, period_total, start_date, billing_period, status)
              SELECT id, 'EUR', 1, 10, 10, '2020-01-01', 'Month', 'Active' FROM crm.account; END $$").await;
    run(&db, "UPDATE crm.quote_template SET seller = 'Us Ltd'").await;
    run(&db, "DELETE FROM crm.field_permission p USING crm.role r
               WHERE r.id = p.role_id AND r.name = 'Standard User' AND p.object_rel = 'crm.quote_line'::regclass AND p.column_name = 'total_price'").await;
    migrate(&db, 76..=76).await;
    let due: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.account a CROSS JOIN LATERAL crm.invoice_due(a.id, '2030-01-01')").fetch_one(&db).await.unwrap();
    assert_eq!(due, 0);
    let templates: Vec<(String, String, bool)> =
        sqlx::query_as("SELECT document, seller, is_default FROM crm.quote_template ORDER BY 1").fetch_all(&db).await.unwrap();
    assert_eq!(templates, [("invoice".into(), "Us Ltd".into(), true), ("quote".into(), "Us Ltd".into(), true)]);
    let shown: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT p.column_name FROM crm.field_permission p JOIN crm.role r ON r.id = p.role_id
          WHERE r.name = 'Standard User' AND p.object_rel IN ('crm.invoice'::regclass, 'crm.invoice_line'::regclass, 'crm.payment'::regclass)
            AND p.column_name IN ('status', 'total', 'paid', 'balance', 'is_overdue', 'amount', 'unit_price') ORDER BY 1",
    ).fetch_all(&db).await.unwrap();
    assert_eq!(shown, ["status"]);
    let rights: Vec<(bool, bool, bool, bool)> = sqlx::query_as(
        "SELECT can_read, can_create, can_edit, can_delete FROM crm.object_permission p JOIN crm.role r ON r.id = p.role_id
          WHERE r.name = 'Standard User' AND p.object_rel IN ('crm.invoice'::regclass, 'crm.payment'::regclass)",
    ).fetch_all(&db).await.unwrap();
    assert_eq!(rights, [(true, false, false, false); 2]);
}

/// 0079: разошедшиеся списки валют снова один; валюта, которая из списка пропала, а в записях осталась, возвращается выключенной.
#[sqlx::test(migrations = false)]
async fn migration_0079_makes_one_list_of_currencies(db: PgPool) {
    migrate(&db, 1..=78).await;
    run(&db, "DO $$ BEGIN PERFORM set_config('crm.user_id', crm.system_user_id(), true);
              INSERT INTO crm.pricebook (name, currency) VALUES ('Old', 'PLN');
              DELETE FROM crm.picklist_value WHERE object_rel = 'crm.pricebook'::regclass AND value IN ('PLN', 'CHF');
              UPDATE crm.picklist_value SET label = 'Euro' WHERE object_rel = 'crm.pricebook'::regclass AND value = 'EUR';
              INSERT INTO crm.picklist_value (object_rel, column_name, value, label) VALUES ('crm.product', 'cost_currency', 'JPY', 'Yen'); END $$").await;
    migrate(&db, 79..=79).await;
    let lists: Vec<String> = sqlx::query_scalar(
        "SELECT string_agg(value || CASE WHEN is_active THEN '' ELSE ' off' END || CASE WHEN label <> value THEN ' ' || label ELSE '' END, ', ' ORDER BY sort_order, value)
           FROM crm.picklist_value WHERE column_name IN ('currency', 'cost_currency') GROUP BY object_rel, column_name")
        .fetch_all(&db).await.unwrap();
    assert_eq!(lists, ["USD, EUR Euro, GBP, UAH, PLN off"; 3]);
}

/// 0082: валюта компании — та, в которой больше прайс-листов; вкладка достаётся приложению Setup, которое не переделали.
#[sqlx::test(migrations = false)]
async fn migration_0082_takes_the_company_currency_from_price_books(db: PgPool) {
    migrate(&db, 1..=81).await;
    run(&db, "DO $$ BEGIN PERFORM set_config('crm.user_id', crm.system_user_id(), true);
              INSERT INTO crm.pricebook (name, currency) VALUES ('A', 'UAH'), ('B', 'UAH'), ('C', 'EUR'), ('D', 'PLN'), ('E', 'PLN'), ('F', 'PLN');
              UPDATE crm.picklist_value SET is_active = false WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency' AND value = 'PLN';
              END $$").await;
    migrate(&db, 82..=82).await;
    let company: String = sqlx::query_scalar("SELECT company_currency FROM crm.currency_settings").fetch_one(&db).await.unwrap();
    assert_eq!(company, "UAH");
    let apps: Vec<String> = sqlx::query_scalar("SELECT label FROM crm.app WHERE tabs @> '[{\"type\": \"page\", \"name\": \"currencies\"}]'").fetch_all(&db).await.unwrap();
    assert_eq!(apps, ["Setup"]);
}

/// 0083 на заполненной базе: у каждой сделки — валюта её цен, время правки прежнее, сделка в корзине не тронута.
#[sqlx::test(migrations = false)]
async fn migration_0083_gives_deals_their_currency(db: PgPool) {
    migrate(&db, 1..=82).await;
    run(&db, "DO $$ DECLARE v_user text := crm.system_user_id(); v_usd text; v_eur text; v_product text; v_entry text; v_deal text; v_role text; BEGIN
              PERFORM set_config('crm.user_id', v_user, true);
              INSERT INTO crm.pricebook (name, currency) VALUES ('Dollars', 'USD') RETURNING id INTO v_usd;
              INSERT INTO crm.pricebook (name, currency) VALUES ('Euros', 'EUR') RETURNING id INTO v_eur;
              INSERT INTO crm.product (name) VALUES ('P') RETURNING id INTO v_product;
              INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (v_eur, v_product, 1) RETURNING id INTO v_entry;
              INSERT INTO crm.opportunity (name, close_date, stage, owner_id) VALUES ('nothing', '2027-01-01', 'Prospecting', v_user);
              INSERT INTO crm.opportunity (name, close_date, stage, owner_id, pricebook_id) VALUES ('book', '2027-01-01', 'Prospecting', v_user, v_usd), ('bin', '2027-01-01', 'Prospecting', v_user, v_usd);
              INSERT INTO crm.opportunity (name, close_date, stage, owner_id) VALUES ('product', '2027-01-01', 'Prospecting', v_user) RETURNING id INTO v_deal;
              INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity) VALUES (v_deal, v_entry, 7);
              INSERT INTO crm.opportunity (name, close_date, stage, owner_id, pricebook_id) VALUES ('quote', '2027-01-01', 'Prospecting', v_user, v_usd) RETURNING id INTO v_deal;
              INSERT INTO crm.quote (opportunity_id, pricebook_id, is_primary) VALUES (v_deal, v_eur, true);
              UPDATE crm.opportunity SET is_deleted = true WHERE name = 'bin';
              INSERT INTO crm.opportunity (name, close_date, stage, owner_id) VALUES ('mixed', '2027-01-01', 'Prospecting', v_user) RETURNING id INTO v_deal;
              INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity) VALUES (v_deal, v_entry, 2), (v_deal, v_entry, 3);
              INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (v_usd, v_product, 1) RETURNING id INTO v_entry;
              INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity) VALUES (v_deal, v_entry, 4), (v_deal, v_entry, 5); END $$").await;
    let stamps = "SELECT string_agg(name || last_modified_date::text, ',' ORDER BY name) FROM crm.opportunity";
    let before: String = sqlx::query_scalar(stamps).fetch_one(&db).await.unwrap();
    migrate(&db, 83..=83).await;
    assert_eq!(sqlx::query_scalar::<_, String>(stamps).fetch_one(&db).await.unwrap(), before);
    let deals: Vec<(String, Option<String>)> = sqlx::query_as("SELECT name, currency FROM crm.opportunity ORDER BY name").fetch_all(&db).await.unwrap();
    let deals: Vec<String> = deals.iter().map(|(name, currency)| format!("{name} {}", currency.as_deref().unwrap_or("-"))).collect();
    assert_eq!(deals, ["bin -", "book USD", "mixed EUR", "nothing -", "product EUR", "quote EUR"]);

    // Валюты смешали раньше: сделку приводят в порядок по одному продукту, третью валюту не добавить.
    let mixed = "opportunity_id = (SELECT id FROM crm.opportunity WHERE name = 'mixed')";
    let one = |text: &str| format!("DO $$ BEGIN PERFORM set_config('crm.user_id', crm.system_user_id(), true); {text} END $$");
    let apply = async |text: &str| drop(sqlx::raw_sql(sqlx::AssertSqlSafe(one(text))).execute(&db).await.unwrap());
    apply(&format!("UPDATE crm.opportunity_product SET is_deleted = true WHERE {mixed} AND quantity = 4;")).await;
    apply(&format!("UPDATE crm.opportunity_product SET pricebook_entry_id = (SELECT pricebook_entry_id FROM crm.opportunity_product WHERE {mixed} AND quantity = 5) WHERE {mixed} AND quantity = 3;")).await;
    let pounds = one(&format!("INSERT INTO crm.pricebook (name, currency) VALUES ('Pounds', 'GBP');
        INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) SELECT b.id, p.id, 1 FROM crm.pricebook b, crm.product p WHERE b.name = 'Pounds';
        UPDATE crm.opportunity_product SET pricebook_entry_id = (SELECT e.id FROM crm.pricebook_entry e JOIN crm.pricebook b ON b.id = e.pricebook_id WHERE b.name = 'Pounds') WHERE {mixed} AND quantity = 3;"));
    let refusal = sqlx::raw_sql(sqlx::AssertSqlSafe(pounds)).execute(&db).await.unwrap_err().to_string();
    assert!(refusal.contains("this is GBP, and the others are"), "{refusal}");
    apply("UPDATE crm.opportunity SET is_deleted = true WHERE name = 'mixed';").await;
    apply("UPDATE crm.opportunity SET is_deleted = false WHERE name = 'mixed';").await;
    apply(&format!("UPDATE crm.opportunity_product SET is_deleted = true WHERE {mixed} AND quantity = 2;")).await;
    let currency: Option<String> = sqlx::query_scalar("SELECT currency FROM crm.opportunity WHERE name = 'mixed'").fetch_one(&db).await.unwrap();
    assert_eq!(currency.as_deref(), Some("USD"));
}

/// Своё поле «currency» у сделки: обновление останавливается сразу и говорит, что делать.
#[sqlx::test(migrations = false)]
async fn migration_0082_names_a_custom_currency_field(db: PgPool) {
    migrate(&db, 1..=81).await;
    run(&db, "SELECT crm.add_field('crm.opportunity', 'currency', 'text', 'Currency', p_length => 3)").await;
    let sql = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../migrations/0082_exchange_rates.sql")).unwrap();
    let error = sqlx::raw_sql(sqlx::AssertSqlSafe(sql)).execute(&db).await.unwrap_err().to_string();
    assert!(error.contains("Opportunity already has a custom one"), "{error}");
}

/// 0078 на базе с домашней страницей: она становится общей, вторая общая невозможна. Свои объекты остаются в меню.
#[sqlx::test(migrations = false)]
async fn migration_0078_keeps_the_home_page(db: PgPool) {
    migrate(&db, 1..=77).await;
    run(&db, r#"INSERT INTO crm.home_page (page, last_modified_by_id) SELECT '{"template": "one_column", "regions": {}}', crm.system_user_id()"#).await;
    run(&db, "UPDATE crm.object_type SET is_custom = true WHERE rel = 'crm.payment'::regclass").await;
    migrate(&db, 78..=78).await;
    let with_payments: Vec<String> =
        sqlx::query_scalar("SELECT label FROM crm.app WHERE tabs @> '[{\"type\": \"object\", \"name\": \"payment\"}]' ORDER BY position").fetch_all(&db).await.unwrap();
    assert_eq!(with_payments, ["Sales", "Revenue"]);
    let common: Vec<bool> = sqlx::query_scalar("SELECT app_id IS NULL AND page ->> 'template' = 'one_column' FROM crm.home_page").fetch_all(&db).await.unwrap();
    assert_eq!(common, [true]);
    let second = sqlx::query("INSERT INTO crm.home_page (page) SELECT page FROM crm.home_page").execute(&db).await.unwrap_err();
    assert_eq!(second.as_database_error().unwrap().constraint(), Some("home_page_app_key"));
}

/// 0077 на базе с проданным: у прежних подписок использования нет, условия видит роль, которая видит цены.
#[sqlx::test(migrations = false)]
async fn migration_0077_keeps_what_was_sold_before(db: PgPool) {
    migrate(&db, 1..=76).await;
    run(&db, "DO $$ BEGIN PERFORM set_config('crm.user_id', crm.system_user_id(), true);
              INSERT INTO crm.account (name) VALUES ('Acme');
              INSERT INTO crm.product (name) VALUES ('Seat');
              SET LOCAL crm.system_update = 'on';
              INSERT INTO crm.subscription (account_id, product_id, currency, quantity, unit_price, period_total, start_date, billing_period, status)
              SELECT a.id, p.id, 'EUR', 1, 10, 10, '2020-01-01', 'Month', 'Active' FROM crm.account a, crm.product p; END $$").await;
    run(&db, "DELETE FROM crm.field_permission p USING crm.role r
               WHERE r.id = p.role_id AND r.name = 'Standard User' AND p.object_rel = 'crm.quote_line'::regclass AND p.column_name = 'unit_price'").await;
    migrate(&db, 77..=77).await;
    let used: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.account a CROSS JOIN LATERAL crm.account_usage(a.id, '2030-01-01')").fetch_one(&db).await.unwrap();
    assert_eq!(used, 0);
    let shown: Vec<String> = sqlx::query_scalar(
        "SELECT p.column_name::text FROM crm.field_permission p JOIN crm.role r ON r.id = p.role_id AND r.name = 'Standard User'
          WHERE p.object_rel = 'crm.quote_line'::regclass AND p.column_name IN ('included_usage', 'usage_price', 'usage_minimum')")
        .fetch_all(&db).await.unwrap();
    assert_eq!(shown, ["included_usage"]);
    // Продукт стал измеряться позже: у купленного раньше условий нет — и расхода тоже.
    run(&db, "DO $$ BEGIN PERFORM set_config('crm.user_id', crm.system_user_id(), true);
              INSERT INTO crm.usage_type (name) VALUES ('API calls');
              UPDATE crm.product SET usage_type_id = (SELECT id FROM crm.usage_type); END $$").await;
    let used: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.account a CROSS JOIN LATERAL crm.account_usage(a.id, '2030-01-01')").fetch_one(&db).await.unwrap();
    assert_eq!(used, 0);
}

/// 0075 на базе со сделками: закрытые закрываются, своя вероятность остаётся, ожидаемую сумму видит роль, которой открыты
/// сумма и вероятность; автор и время последней правки прежние.
#[sqlx::test(migrations = false)]
async fn migration_0075_fills_the_deals_that_are_there(db: PgPool) {
    migrate(&db, 1..=74).await;
    run(&db, "BEGIN;
        SELECT set_config('crm.user_id', crm.system_user_id(), true);
        INSERT INTO crm.product (name) VALUES ('Seat');
        INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) SELECT b.id, p.id, 100 FROM crm.pricebook b, crm.product p;
        INSERT INTO crm.opportunity (name, close_date, stage, probability)
        VALUES ('Own', '2027-01-01', 'Prospecting', 33), ('Empty', '2027-01-01', 'Perception Analysis', NULL),
               ('Won', '2027-01-01', 'Closed Won', 40), ('Lost', '2027-01-01', 'Closed Lost', NULL), ('Odd', '2027-01-01', 'Removed', 60), ('Bin', '2027-01-01', 'Closed Won', NULL);
        INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity) SELECT o.id, e.id, 1 FROM crm.opportunity o, crm.pricebook_entry e;
        SELECT crm.delete_record(id) FROM crm.opportunity WHERE name = 'Bin';
        INSERT INTO crm.role (name) VALUES ('All'), ('No amount'), ('No probability');
        INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
        SELECT r.id, 'crm.opportunity', c.name, c.name = 'probability' FROM crm.role r, (VALUES ('amount'), ('probability')) AS c (name)
         WHERE r.name = 'All' OR (r.name = 'No amount' AND c.name = 'probability') OR (r.name = 'No probability' AND c.name = 'amount')
            ON CONFLICT DO NOTHING;
        DELETE FROM crm.field_permission p USING crm.role r
         WHERE r.id = p.role_id AND p.object_rel = 'crm.opportunity'::regclass AND (r.name, p.column_name) IN (('No amount', 'amount'), ('No probability', 'probability'));
        CREATE TABLE before AS SELECT id::text, last_modified_date, last_modified_by_id::text FROM crm.opportunity;
        COMMIT;").await;
    migrate(&db, 75..=75).await;
    let deals: Vec<(String, String)> = sqlx::query_as(
        "SELECT name, concat_ws(' ', probability, forecast_category, is_closed, is_won, expected_revenue::numeric(18, 2)) FROM crm.opportunity ORDER BY name",
    ).fetch_all(&db).await.unwrap();
    let deals: Vec<(&str, &str)> = deals.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
    assert_eq!(deals, [
        ("Bin", "f f"), ("Empty", "70 Best Case f f 70.00"), ("Lost", "0 Omitted t f 0.00"), ("Odd", "60 Pipeline f f 60.00"), ("Own", "33 Pipeline f f 33.00"), ("Won", "100 Closed t t 100.00"),
    ]);
    let changed: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM before b JOIN crm.opportunity o ON o.id::text = b.id
          WHERE (o.last_modified_date, o.last_modified_by_id::text) IS DISTINCT FROM (b.last_modified_date, b.last_modified_by_id)",
    ).fetch_one(&db).await.unwrap();
    assert_eq!(changed, 0);
    let open: Vec<(String, String)> = sqlx::query_as(
        "SELECT r.name, string_agg(p.column_name || CASE WHEN p.can_edit THEN '+' ELSE '' END, ' ' ORDER BY p.column_name)
           FROM crm.role r JOIN crm.field_permission p ON p.role_id = r.id AND p.object_rel = 'crm.opportunity'::regclass
          WHERE r.name IN ('All', 'No amount', 'No probability') AND p.column_name IN ('expected_revenue', 'forecast_category', 'is_closed', 'is_won')
          GROUP BY r.name ORDER BY r.name",
    ).fetch_all(&db).await.unwrap();
    let open: Vec<(&str, &str)> = open.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
    assert_eq!(open, [
        ("All", "expected_revenue forecast_category+ is_closed is_won"), ("No amount", "forecast_category+ is_closed is_won"), ("No probability", "is_closed is_won"),
    ]);
}

/// Тестовые данные (`docs/demo-data.md`) заливаются на нынешнюю схему и убираются без следа; чужое уборку останавливает.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn demo_data_comes_and_goes(db: PgPool) {
    const COUNTS: &str = "SELECT concat_ws(' ', (SELECT count(*) FROM crm.app_user), (SELECT count(*) FROM crm.opportunity), (SELECT count(*) FROM crm.opportunity_product),
        (SELECT count(*) FROM crm.account), (SELECT count(*) FROM crm.contact), (SELECT count(*) FROM crm.product), (SELECT count(*) FROM crm.pricebook), (SELECT count(*) FROM crm.task),
        (SELECT count(*) FROM crm.pricebook_entry), (SELECT count(*) FROM crm.sales_plan), (SELECT count(*) FROM crm.report), (SELECT count(*) FROM crm.dashboard))";
    const REMOVE: &str = include_str!("../../demo/sales_remove.sql");
    // Всё — на одном соединении: отказ скрипта оставляет в нём незакрытую транзакцию.
    let mut conn = db.acquire().await.unwrap();
    let mut sql = async |text: &str| sqlx::raw_sql(sqlx::AssertSqlSafe(text.to_string())).execute(&mut *conn).await.map(|_| ()).map_err(|e| e.to_string());
    let by = |who: &str, text: &str| format!("BEGIN; SELECT set_config('crm.user_id', (SELECT id::text FROM crm.app_user WHERE username = '{who}'), true); {text}; COMMIT");
    let one = async |text: &str| sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(text.to_string())).fetch_one(&db).await.unwrap();
    let load = include_str!("../../demo/sales.sql");
    sql("BEGIN; SELECT set_config('crm.user_id', crm.system_user_id(), true);
         INSERT INTO crm.app_user (name, username, role_id) SELECT 'Me', 'me', id FROM crm.role WHERE name = 'Standard User'; COMMIT").await.unwrap();
    let before = one(COUNTS).await;

    sql(load).await.unwrap();
    let sales = one("SELECT concat_ws(' ', count(*), count(*) FILTER (WHERE is_won) > 100, count(*) FILTER (WHERE NOT is_closed) > 100, bool_and(amount > 0)) FROM crm.opportunity").await;
    assert_eq!(sales, "520 t t t");
    sql(REMOVE).await.unwrap();
    assert_eq!(one(COUNTS).await, before);

    // Своё, привязанное к тестовому, и переделанное тестовое: названо всё, сколько бы его ни было.
    let me = "(SELECT id FROM crm.app_user WHERE username = 'me')";
    let demo = |name: &str| format!("(SELECT id FROM crm.app_user WHERE username = 'demo.{name}')");
    let account = "(SELECT min(id) FROM crm.account WHERE name <> 'Mine')";
    sql(load).await.unwrap();
    sql(&by("me", &format!(
        "UPDATE crm.account SET phone = '1'; INSERT INTO crm.contact (last_name, account_id) VALUES ('Mine', {account});
         INSERT INTO crm.task (name, account_id, owner_id) VALUES ('Mine', {account}, {me});
         UPDATE crm.app_user SET manager_id = {} WHERE username = 'me';
         INSERT INTO crm.dashboard (label) VALUES ('Mine'); INSERT INTO crm.dashboard_item (dashboard_id, position, report_id, width)
         SELECT d.id, 1, r.id, 1 FROM crm.dashboard d, crm.report r WHERE d.label = 'Mine' AND r.label LIKE '%by industry';
         UPDATE crm.report SET label = 'My funnel', last_modified_date = now() WHERE label LIKE '%sales funnel%';
         UPDATE crm.dashboard SET label = 'My board', last_modified_date = now() WHERE label LIKE 'Demo:%';
         INSERT INTO crm.report (label, object_rel, definition, owner_id) SELECT 'Private', object_rel, definition, {martin} FROM crm.report WHERE label = 'My funnel';
         UPDATE crm.sales_plan SET amount = 1, last_modified_by_id = {me} WHERE user_id = {ivy}", demo("martin"), martin = demo("martin"), ivy = demo("ivy")))).await.unwrap();
    const ME: &str = "SELECT concat_ws(' ', last_modified_by_id, last_modified_date) FROM crm.app_user WHERE username = 'me'";
    let (loaded, edited) = (one(COUNTS).await, one(ME).await);
    let refused = sql(REMOVE).await.unwrap_err();
    for said in [
        "crm.contact Mine: its account_id is test data", "crm.app_user Me: its manager_id is test data", "crm.task Mine: goes with the test data", "crm.account: 72 changed",
        "dashboard Mine: shows a test report", "report My funnel: changed", "dashboard My board: changed", "report Private: belongs to a test user", "sales plan of Ivy Chen: 36 months",
    ] {
        assert!(refused.contains(said), "{said}: {refused}");
    }
    sql("ROLLBACK").await.unwrap();
    assert_eq!(one(COUNTS).await, loaded, "a refusal changes nothing");
    sql(&format!("SET demo.everything = 'on'; {REMOVE}")).await.unwrap();
    assert_eq!(one("SELECT concat_ws(' ', (SELECT count(*) FROM crm.contact WHERE last_name = 'Mine' AND account_id IS NULL), (SELECT count(*) FROM crm.dashboard WHERE label = 'Mine'),
        (SELECT count(*) FROM crm.task), (SELECT count(*) FROM crm.report), (SELECT count(*) FROM crm.sales_plan), (SELECT count(*) FROM crm.app_user))").await,
        format!("1 1 0 0 0 {}", before.split(' ').next().unwrap()));
    assert_eq!(one(ME).await, edited, "a manager that is gone is not an edit");

    // Без владельца, товара строки и товара договорной цены вашей записи не обойтись: держат в любом режиме.
    sql(load).await.unwrap();
    let ivy = demo("ivy");
    sql(&by("me", &format!(
        "INSERT INTO crm.account (name, owner_id) VALUES ('Mine', {ivy});
         INSERT INTO crm.contracted_price (account_id, product_id, unit_price) SELECT a.id, min(p.id), 5 FROM crm.account a, crm.product p WHERE a.name = 'Mine' GROUP BY a.id;
         INSERT INTO crm.opportunity (name, stage, close_date, pricebook_id) SELECT 'Mine', 'Prospecting', current_date, id FROM crm.pricebook WHERE name = 'Demo Price Book';
         INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity) SELECT o.id, min(e.id), 1 FROM crm.opportunity o, crm.pricebook_entry e WHERE o.name = 'Mine' GROUP BY o.id"
    ))).await.unwrap();
    let refused = sql(REMOVE).await.unwrap_err();
    for said in ["change or delete them first", "crm.account Mine: its owner_id", ": its pricebook_entry_id", ": its product_id"] {
        assert!(refused.contains(said), "{said}: {refused}");
    }
    sql("ROLLBACK; RESET demo.everything").await.unwrap();
    sql(&by("me", &format!(
        "UPDATE crm.account SET owner_id = {me} WHERE name = 'Mine'; SELECT crm.delete_record(id) FROM crm.contracted_price; SELECT crm.purge_record(id) FROM crm.contracted_price;
         SELECT crm.delete_record(id) FROM crm.opportunity WHERE name = 'Mine'; SELECT crm.purge_record(id) FROM crm.opportunity WHERE name = 'Mine'"
    ))).await.unwrap();

    // Тестовые люди работали с вашим: оно остаётся, а они отключаются. Данные после этого заливаются снова.
    sql(&by("demo.ivy", "UPDATE crm.account SET phone = '2' WHERE name = 'Mine'")).await.unwrap();
    sql(&by("demo.martin", &format!("INSERT INTO crm.contact (last_name, owner_id) VALUES ('Theirs', {me})"))).await.unwrap();
    sql(REMOVE).await.unwrap();
    assert_eq!(one("SELECT concat_ws(' ', (SELECT count(*) FROM crm.account), (SELECT count(*) FROM crm.contact WHERE last_name = 'Theirs'),
        (SELECT string_agg(name || is_active || (username LIKE 'demo.%.%'), ' ' ORDER BY name) FROM crm.app_user WHERE username LIKE 'demo.%'))").await,
        "1 1 Ivy Chenfalsetrue Martin Halefalsetrue");
    sql(load).await.unwrap();
}

/// 0085 нумерует и прежние задачи: по порядку создания, с теми, что в корзине, и без следа правки.
#[sqlx::test(migrations = false)]
async fn migration_0085_numbers_the_tasks_that_were_there(db: PgPool) {
    migrate(&db, 1..=84).await;
    let run = async |sql: &'static str| {
        let mut tx = db.begin().await.unwrap();
        sqlx::raw_sql("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
        sqlx::raw_sql(sql).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
    };
    run("SELECT set_config('crm.set_audit_fields', 'on', true);
         INSERT INTO crm.task (name, created_date) VALUES ('second', '2026-02-01'), ('first', '2026-01-01'), ('third', '2026-03-01');").await;
    run("UPDATE crm.task SET is_deleted = true WHERE name = 'second'").await;
    let stamps = async || -> Vec<String> {
        sqlx::query_scalar("SELECT last_modified_date::text || system_modstamp FROM crm.task ORDER BY id").fetch_all(&db).await.unwrap()
    };
    let before = stamps().await;
    migrate(&db, 85..=85).await;
    assert_eq!(stamps().await, before);
    run("INSERT INTO crm.task (name) VALUES ('new')").await;
    run("UPDATE crm.task SET number = 'T-9', name = 'newest' WHERE name = 'new'").await;
    let numbers: Vec<(String, String)> = sqlx::query_as("SELECT name, number FROM crm.task ORDER BY number").fetch_all(&db).await.unwrap();
    let expected = [("first", "T-000001"), ("second", "T-000002"), ("third", "T-000003"), ("newest", "T-000004")];
    assert_eq!(numbers, expected.map(|(name, number)| (name.to_string(), number.to_string())));
}

/// 0086: своё сводное поле, заведённое раньше, пересчитывается, стандартные остаются как были.
#[sqlx::test(migrations = false)]
async fn migration_0086_converts_the_rollups_that_were_there(db: PgPool) {
    migrate(&db, 1..=85).await;
    let run = async |sql: &'static str| {
        let mut tx = db.begin().await.unwrap();
        sqlx::raw_sql("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
        sqlx::raw_sql(sql).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
    };
    run("INSERT INTO crm.exchange_rate (currency, valid_from, rate) VALUES ('EUR', '2026-01-01', 2);
         INSERT INTO crm.account (name) VALUES ('A');
         INSERT INTO crm.product (name) VALUES ('P');
         INSERT INTO crm.pricebook (name, currency) VALUES ('USD', 'USD'), ('EUR', 'EUR');
         INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) SELECT b.id, p.id, 1 FROM crm.pricebook b, crm.product p;
         INSERT INTO crm.opportunity (name, account_id, stage, close_date, pricebook_id)
         SELECT b.name, a.id, 'Prospecting', '2026-02-01', b.id FROM crm.account a, crm.pricebook b WHERE b.name IN ('USD', 'EUR');
         INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity)
         SELECT o.id, e.id, 100 FROM crm.opportunity o JOIN crm.pricebook_entry e ON e.pricebook_id = o.pricebook_id;").await;
    run("SELECT crm.add_rollup('crm.account', 'deals', 'Deals', 'crm.opportunity', 'sum', 'amount', 'account_id', true),
                crm.add_rollup('crm.account', 'plain', 'Plain', 'crm.opportunity', 'sum', 'amount', 'account_id', true),
                crm.set_field_money('crm.account', 'deals', true)").await;
    let sums = async || -> (String, String, String) {
        sqlx::query_as("SELECT deals::text, plain::text, (SELECT string_agg(amount::text, ' ') FROM crm.opportunity) FROM crm.account").fetch_one(&db).await.unwrap()
    };
    let (deals, plain, amounts) = sums().await;
    assert_eq!((deals.as_str(), plain.as_str()), ("200.00", "200.00"));
    migrate(&db, 86..=86).await;
    assert_eq!(sums().await, ("300.00".to_string(), plain, amounts));
}

/// 0096: индекс названий получают все объекты, свои тоже, и самое длинное название в него помещается.
#[sqlx::test(migrations = false)]
async fn migration_0096_indexes_the_names_that_were_there(db: PgPool) {
    migrate(&db, 1..=95).await;
    run(&db, "SELECT crm.create_object('gizmo', 'Gizmo')").await;
    // 255 разных знаков по четыре байта: сжать их нельзя.
    run(&db, "SELECT set_config('crm.user_id', crm.system_user_id(), true);
              INSERT INTO crm.gizmo (name) VALUES ('Short'), ((SELECT string_agg(chr(131072 + n * 97), '') FROM generate_series(1, 255) n))").await;
    migrate(&db, 96..=96).await;
    run(&db, "SELECT crm.create_object('widget', 'Widget')").await;
    let without: Vec<String> = sqlx::query_scalar(
        "SELECT o.rel::text FROM crm.object_type o
          WHERE NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = o.rel AND i.indisvalid AND i.indpred IS NULL
                               AND pg_get_indexdef(i.indexrelid) LIKE '%(lower(name), name, id)')",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(without, Vec::<String>::new());
    // Без статистики выражения поиск по названию обходил бы таблицу по Id.
    let known: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_stats WHERE tablename = 'gizmo_2_lower' AND attname = 'lower')").fetch_one(&db).await.unwrap();
    assert!(known);
}

/// 0100: вкладка встаёт перед Overdue; из приложения, где Overdue убрали, — не навязывается. Прежние счета ждут отправки.
#[sqlx::test(migrations = false)]
async fn migration_0100_adds_the_tab_next_to_overdue(db: PgPool) {
    migrate(&db, 1..=99).await;
    run(&db, r#"UPDATE crm.app SET tabs = '[{"type": "page", "name": "home"}, {"type": "page", "name": "overdue"}, {"type": "object", "name": "invoice"}]' WHERE label = 'Revenue';
                INSERT INTO crm.app (label, position, audience, tabs) VALUES ('Mine', 9, 'everyone', '[{"type": "page", "name": "overdue"}]')"#).await;
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(include_str!("../../migrations/0100_send_many.sql")).execute(&mut *tx).await.unwrap();
    let tabs = "SELECT string_agg(tab ->> 'name', ' ' ORDER BY n) FROM crm.app, jsonb_array_elements(tabs) WITH ORDINALITY AS e (tab, n) WHERE label = $1";
    for (app, wanted) in [("Revenue", "home unsent overdue invoice"), ("Mine", "overdue")] {
        assert_eq!(sqlx::query_scalar::<_, String>(tabs).bind(app).fetch_one(&mut *tx).await.unwrap(), wanted);
    }
    // Право — как у срока оплаты.
    let differ: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM (SELECT role_id, can_edit FROM crm.field_permission WHERE object_rel = 'crm.invoice'::regclass AND column_name = 'due_date') a
           FULL JOIN (SELECT role_id, can_edit FROM crm.field_permission WHERE object_rel = 'crm.invoice'::regclass AND column_name = 'skip_email') b USING (role_id, can_edit)
          WHERE a IS NULL OR b IS NULL",
    ).fetch_one(&mut *tx).await.unwrap();
    assert_eq!(differ, 0);
    tx.rollback().await.unwrap();

    run(&db, r#"UPDATE crm.app SET tabs = '[{"type": "object", "name": "invoice"}]' WHERE label = 'Revenue'"#).await;
    migrate(&db, 100..=100).await;
    let shown: bool = sqlx::query_scalar(r#"SELECT bool_or(tabs @> '[{"type": "page", "name": "unsent"}]') FROM crm.app"#).fetch_one(&db).await.unwrap();
    assert!(!shown);
}

/// Каждое название из поставки есть в `locale/setup.json`: оттуда его берут переводчики (docs/translations.md). Названия новой миграции
/// добавить в файл и перевести.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn every_standard_name_is_in_the_catalog(db: PgPool) {
    let sql = format!("SELECT DISTINCT source FROM ({}) x", mycrm_server::translations::SETUP_ITEMS);
    let names: BTreeSet<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql)).fetch_all(&db).await.unwrap().into_iter().collect();
    let catalog: BTreeSet<String> = serde_json::from_str(include_str!("../../locale/setup.json")).unwrap();
    let differ = |a: &BTreeSet<String>, b: &BTreeSet<String>| a.difference(b).cloned().collect::<Vec<_>>();
    assert_eq!((differ(&names, &catalog), differ(&catalog, &names)), (vec![], vec![]), "(not in the catalog, no longer in CRM)");

    // Разные поля объекта и значения списка по-разному и называются: иначе их не различить в форме, а импорт — в файле.
    let sql = format!("SELECT kind, owner, part, source FROM ({}) x WHERE kind IN ('object', 'field', 'value')", mycrm_server::translations::SETUP_ITEMS);
    let items: Vec<(String, String, String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(sql)).fetch_all(&db).await.unwrap();
    for code in ["uk", "ru", "da", "nb", "pl", "tr"] {
        let mut named: std::collections::BTreeMap<(&str, &str, String), &str> = Default::default();
        for (kind, owner, part, source) in &items {
            let text = mycrm_server::language::shipped_text(code, kind, owner, part, source).unwrap_or_else(|| panic!("{code}: {owner} {source}"));
            let group = match kind.as_str() { "field" => owner.split('.').next().unwrap(), "value" => owner, _ => "" };
            let other = named.insert((kind, group, text.to_lowercase()), source).unwrap_or(source);
            assert_eq!(other, source, "{code}: both are {text} in {owner}");
        }
    }
}

/// 0095: у отправляемой доставки есть номер вызова, даже если попыток ей ещё не насчитали.
#[sqlx::test(migrations = false)]
async fn migration_0095_keeps_a_delivery_that_is_being_sent(db: PgPool) {
    migrate(&db, 1..=94).await;
    let load = "SELECT set_config('crm.user_id', crm.system_user_id(), true);
                INSERT INTO crm.flow_subscription (object_rel, label, kind, is_active, events, watched_fields, sent_fields, url, secret)
                VALUES ('crm.account', 'x', 'events', true, '{created}', '{}', '{}', 'http://127.0.0.1/webhook/x', 'made-up secret for the test');
                SELECT crm.set_flow_trigger('crm.account');
                INSERT INTO crm.account (name) VALUES ('sent'), ('leased'), ('waits');
                UPDATE crm.flow_delivery d SET status = 'sending', leased_until = now(), attempts = CASE a.name WHEN 'sent' THEN 1 ELSE 0 END
                  FROM crm.account a WHERE a.id = d.record_id AND a.name <> 'waits';";
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(load).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    migrate(&db, 95..=95).await;
    let numbered: Vec<(String, Option<bool>)> =
        sqlx::query_as("SELECT a.name, d.call_id = d.id FROM crm.flow_delivery d JOIN crm.account a ON a.id = d.record_id ORDER BY 1").fetch_all(&db).await.unwrap();
    assert_eq!(numbered, [("leased".to_string(), Some(true)), ("sent".to_string(), Some(true)), ("waits".to_string(), None)]);
}

/// 0112: подписка на флоу отдельного Flowman остаётся, но выключенной и без флоу — номер совпал бы с чужим своим. Своих она не
/// касается.
#[sqlx::test(migrations = false)]
async fn migration_0112_retires_flows_of_another_flowman(db: PgPool) {
    migrate(&db, 1..=111).await;
    let load = "SELECT set_config('crm.user_id', crm.system_user_id(), true);
                INSERT INTO crm.flowman_connection (url, token) VALUES ('http://127.0.0.1/', 'made-up token for the test');
                INSERT INTO crm.flow_subscription (object_rel, label, kind, is_active, events, watched_fields, sent_fields, url, secret)
                VALUES ('crm.account', 'address', 'events', true, '{created}', '{}', '{name}', 'http://127.0.0.1/webhook/x', 'made-up secret for the test');
                INSERT INTO crm.flow_subscription (object_rel, label, kind, is_active, events, watched_fields, sent_fields, flow_id, flow_name, is_own, on_failure)
                VALUES ('crm.account', 'before', 'before', true, '{created}', '{}', '{name}', 3, 'Check', false, 'refuse'),
                       ('crm.contact', 'chosen', 'events', true, '{created}', '{}', '{name}', 3, 'Chosen', false, NULL),
                       ('crm.contact', 'own', 'events', true, '{created}', '{}', '{name}', 3, 'Own', true, NULL);
                INSERT INTO crm.app (label, position, audience, tabs) VALUES ('Link', 90, 'admins', jsonb_build_array(jsonb_build_object('type', 'page', 'name', 'flowman')));
                SELECT crm.set_flow_trigger('crm.account'), crm.set_flow_trigger('crm.contact');
                INSERT INTO crm.account (name) VALUES ('done'), ('gone'), ('leased'), ('waits');
                INSERT INTO crm.contact (last_name) VALUES ('Ann');
                UPDATE crm.flow_delivery d
                   SET status = a.status, call_id = gen_random_uuid(), leased_until = CASE a.status WHEN 'sending' THEN now() END, finished_date = CASE a.status WHEN 'done' THEN now() END,
                       record_gone = a.name = 'gone'
                  FROM (SELECT id, name, CASE name WHEN 'done' THEN 'done' WHEN 'leased' THEN 'sending' ELSE 'pending' END AS status FROM crm.account) a WHERE a.id = d.record_id;
                UPDATE crm.flow_delivery SET run_id = 4711";
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(load).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    let tabs = "SELECT a.label, array_agg(t ->> 'name' ORDER BY n) FROM crm.app a, jsonb_array_elements(a.tabs) WITH ORDINALITY e (t, n)
                 WHERE a.label IN ('Setup', 'Link') GROUP BY a.label ORDER BY 1";
    let was: Vec<(String, Vec<String>)> = sqlx::query_as(tabs).fetch_all(&db).await.unwrap();
    assert!(was[1].1.contains(&"flowman".to_string()), "{was:?}");
    migrate(&db, 112..=112).await;

    let now: Vec<(String, Vec<String>)> = sqlx::query_as(tabs).fetch_all(&db).await.unwrap();
    let setup = was[1].1.iter().filter(|name| *name != "flowman").cloned().collect();
    assert_eq!(now, [("Link".to_string(), vec!["flows".to_string()]), ("Setup".to_string(), setup)]);

    let flows: Vec<(String, bool, Option<i64>, Option<String>)> =
        sqlx::query_as("SELECT label, is_active, flow_id, flow_name FROM crm.flow_subscription ORDER BY 1").fetch_all(&db).await.unwrap();
    let flow = |label: &str, is_active, id, name: Option<&str>| (label.to_string(), is_active, id, name.map(str::to_string));
    assert_eq!(flows, [flow("address", false, None, None), flow("before", false, None, Some("Check")), flow("chosen", false, None, Some("Chosen")), flow("own", true, Some(3), Some("Own"))]);
    let stands: Vec<String> = sqlx::query_scalar("SELECT tgrelid::regclass::text FROM pg_trigger WHERE tgname = '_a_flow_event'").fetch_all(&db).await.unwrap();
    assert_eq!(stands, ["crm.contact"]);
    let deliveries: Vec<(String, String, Option<String>, serde_json::Value)> = sqlx::query_as(
        "SELECT s.label || ' ' || coalesce(a.name, 'Ann'), d.status, d.error, d.payload
           FROM crm.flow_delivery d JOIN crm.flow_subscription s ON s.id = d.subscription_id LEFT JOIN crm.account a ON a.id = d.record_id ORDER BY 1",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    let delivery = |label: &str, status: &str, name: &str| {
        let error = (status == "failed").then(|| "no flow is chosen: choose one and retry".to_string());
        (label.to_string(), status.to_string(), error, if name.is_empty() { serde_json::json!({}) } else { serde_json::json!({ "name": name }) })
    };
    assert_eq!(
        deliveries,
        [
            delivery("address done", "done", "done"),
            delivery("address gone", "failed", ""),
            delivery("address leased", "failed", "leased"),
            delivery("address waits", "failed", "waits"),
            delivery("chosen Ann", "failed", "Ann"),
            delivery("own Ann", "pending", "Ann"),
        ]
    );

    let numbered: Vec<String> = sqlx::query_scalar("SELECT s.label FROM crm.flow_delivery d JOIN crm.flow_subscription s ON s.id = d.subscription_id WHERE d.run_id IS NOT NULL")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(numbered, ["own"]);

    // Записи сохраняются, событие получает только свой флоу; включить подписку без флоу нельзя.
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql("SELECT set_config('crm.user_id', crm.system_user_id(), true); INSERT INTO crm.account (name) VALUES ('new'); INSERT INTO crm.contact (last_name) VALUES ('Bob')")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let pending: Vec<String> = sqlx::query_scalar("SELECT s.label FROM crm.flow_delivery d JOIN crm.flow_subscription s ON s.id = d.subscription_id WHERE d.status = 'pending'")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(pending, ["own", "own"]);
    let on = sqlx::query("UPDATE crm.flow_subscription SET is_active = true WHERE label = 'address'").execute(&db).await.unwrap_err();
    assert!(on.to_string().contains("flow_subscription_flow_check"), "{on}");
}
