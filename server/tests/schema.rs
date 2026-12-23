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
    fields_test,
    condition_logic_test,
    formula_fields_test,
    lead_conversion_test,
    list_views_test,
    lookup_relationships_test,
    master_detail_test,
    record_layouts_test,
    record_share_test,
    recycle_bin_test,
    related_lists_test,
    rollup_summary_test,
    sales_objects_test,
    schema_changes_test,
    system_fields_test,
    triggers_test,
    user_role_test,
);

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
