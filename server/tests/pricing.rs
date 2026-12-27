//! Ядро расчёта цен (`src/pricing.rs`) на настоящем PostgreSQL: строки в расчёт приходят из JSON,
//! шапка и продукты — из базы. Квоты ещё нет, поэтому шапка здесь — сделка, строка —
//! `opportunity_product`.

use std::time::Instant;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use mycrm_server::auth::{self, CurrentUser};
use mycrm_server::filter::Filter;
use mycrm_server::meta::load_object;
use mycrm_server::error::ApiError;
use mycrm_server::pricing::*;
use mycrm_server::triggers::Run;
use mycrm_server::{AppState, app};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use tower::ServiceExt;

const LINE: &str = "opportunity_product";
const FIELDS: LineFields = LineFields {
    document: "g.opportunity_id",
    product: "g.product_id",
    quantity: "g.quantity",
    amount: "g.quantity * g.unit_price",
    months: "g.discount",
};

/// Id правила по его имени в тесте.
fn rule_id(name: &str) -> String {
    let mut id = String::new();
    for n in 0..16 {
        id.push_str(&format!("{:02x}", name.as_bytes().get(n).copied().unwrap_or(0)));
    }
    format!("{}-{}-{}-{}-{}", &id[..8], &id[8..12], &id[12..16], &id[16..20], &id[20..])
}

fn d(text: &str) -> Decimal {
    text.parse().unwrap()
}

fn discount(id: &str, condition: Value, value: RuleValue) -> Rule {
    Rule {
        id: rule_id(id),
        label: id.into(),
        condition: Filter::conditions_from_json(condition).unwrap(),
        counts: Vec::new(),
        effect: Effect::DiscountPercent,
        base: Base::Current,
        value,
        group: None,
        last: false,
    }
}

fn always() -> Value {
    json!({ "logic": "and", "conditions": [] })
}

fn when(field: &str, op: &str, value: Value) -> Value {
    json!({ "logic": "and", "conditions": [{ "field": field, "op": op, "value": value }] })
}

fn table(keys: &[&str], scope: Scope, tiers: Tiers) -> RuleValue {
    measured(keys, Measure::Quantity, scope, tiers)
}

fn measured(keys: &[&str], measure: Measure, scope: Scope, tiers: Tiers) -> RuleValue {
    RuleValue::Table(Table { keys: keys.iter().map(|k| k.to_string()).collect(), measure, scope, tiers })
}

async fn setup(conn: &mut PgConnection) {
    sqlx::raw_sql("SELECT set_config('crm.user_id', crm.system_user_id(), false)").execute(conn).await.unwrap();
}

/// Строки таблиц держит внешний ключ: правило должно быть.
async fn stored(conn: &mut PgConnection, rule: &str) {
    sqlx::query("INSERT INTO crm.price_rule (id, label, position, condition, effect, value)
                 VALUES ($1::uuid, $2, 1, '{\"conditions\": []}', 'discount_percent', '{\"kind\": \"table\"}') ON CONFLICT DO NOTHING")
        .bind(rule_id(rule))
        .bind(rule)
        .execute(conn)
        .await
        .unwrap();
}

async fn insert(conn: &mut PgConnection, sql: &str) -> String {
    sqlx::query_scalar(AssertSqlSafe(format!("{sql} RETURNING id::text"))).fetch_one(conn).await.unwrap()
}

async fn row(conn: &mut PgConnection, rule: &str, keys: [&str; 2], from: i32, value: i32) {
    stored(conn, rule).await;
    sqlx::query("INSERT INTO crm.price_rule_row (rule_id, key1, key2, quantity_from, value) VALUES ($1::uuid, $2, $3, $4, $5)")
        .bind(rule_id(rule))
        .bind(keys[0])
        .bind(keys[1])
        .bind(from)
        .bind(value)
        .execute(conn)
        .await
        .unwrap();
}

/// Расчёт от имени обычного пользователя без единой роли: цену это не меняет.
async fn attempt(conn: &mut PgConnection, lines: &Value, rules: &[Rule]) -> Result<Vec<Vec<Applied>>, ApiError> {
    let id = sqlx::query_scalar("SELECT crm.system_user_id()::text").fetch_one(&mut *conn).await.unwrap();
    let mut run = Run::new(&CurrentUser { id, is_admin: false });
    let obj = load_object(conn, LINE).await.unwrap();
    applicable(conn, &mut run, &obj, &FIELDS, &lines.to_string(), rules).await
}

async fn run(conn: &mut PgConnection, lines: &Value, rules: &[Rule]) -> Vec<Vec<Applied>> {
    attempt(conn, lines, rules).await.unwrap()
}

fn fired(found: &[Vec<Applied>]) -> Vec<Vec<usize>> {
    found.iter().map(|line| line.iter().map(|a| a.rule).collect()).collect()
}

fn values(found: &[Vec<Applied>]) -> Vec<Option<String>> {
    found
        .iter()
        .map(|line| {
            line.first().map(|a| match &a.amount {
                Amount::Single(value) => value.normalize().to_string(),
                Amount::Steps { quantity, steps } => format!("{}: {steps:?}", quantity.normalize()),
            })
        })
        .collect()
}

async fn opportunity(conn: &mut PgConnection) -> String {
    insert(conn, "INSERT INTO crm.opportunity (name, close_date, stage) VALUES ('Deal', '2027-01-31', 'Prospecting')").await
}

async fn product(conn: &mut PgConnection, name: &str, family: &str) -> String {
    insert(conn, &format!("INSERT INTO crm.product (name, family) VALUES ('{name}', '{family}')")).await
}

#[sqlx::test(migrations = "../migrations")]
async fn conditions_read_unsaved_lines_and_the_header_of_this_transaction(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let deal = opportunity(&mut conn).await;
    let laptop = product(&mut conn, "Laptop", "Hardware").await;
    let app_license = product(&mut conn, "License", "Software").await;
    let ten = || RuleValue::Constant(d("10"));
    let rules = [
        discount("own", when("quantity", "gte", json!(5)), ten()),
        discount("product", when("product_id.family", "eq", json!("Hardware")), ten()),
        discount("header", when("opportunity_id.stage", "eq", json!("Closed Won")), ten()),
        discount("always", always(), ten()),
    ];
    let line = |product: &str, quantity: i32| json!({ "opportunity_id": deal, "product_id": product, "quantity": quantity });
    let lines = json!([line(&laptop, 1), line(&app_license, 5), line(&laptop, 7)]);
    assert_eq!(fired(&run(&mut conn, &lines, &rules).await), [vec![1, 3], vec![0, 3], vec![0, 1, 3]]);

    // Несохранённая шапка — запись в точке сохранения; после отката от неё ничего не остаётся.
    sqlx::raw_sql("BEGIN; SAVEPOINT preview; UPDATE crm.opportunity SET stage = 'Closed Won'").execute(&mut *conn).await.unwrap();
    assert_eq!(fired(&run(&mut conn, &lines, &rules).await), [vec![1, 2, 3], vec![0, 2, 3], vec![0, 1, 2, 3]]);
    sqlx::raw_sql("ROLLBACK TO preview; COMMIT").execute(&mut *conn).await.unwrap();
    assert_eq!(fired(&run(&mut conn, &lines, &rules).await)[0], [1, 3]);
    let saved: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.opportunity_product").fetch_one(&mut *conn).await.unwrap();
    assert_eq!(saved, 0, "nothing is written");
    assert_eq!(run(&mut conn, &json!([]), &rules).await, Vec::<Vec<Applied>>::new());
}

#[sqlx::test(migrations = "../migrations")]
async fn conditions_read_formula_fields_of_unsaved_lines(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let system: String = sqlx::query_scalar("SELECT crm.system_user_id()::text").fetch_one(&mut *conn).await.unwrap();
    sqlx::query("UPDATE crm.app_user SET is_admin = true WHERE id = $1").bind(&system).execute(&mut *conn).await.unwrap();
    let token = auth::create_session(&db, &system).await.unwrap();
    let (status, answer) = post(&db, &token, "/api/objects/opportunity_product/fields", json!({
        "name": "size", "label": "Size", "type": "formula", "scale": 0,
        "formula": { "expression": "IF(product_id.family = \"Hardware\", quantity * 2, 0)", "result": "decimal" }
    }))
    .await;
    assert!(status.is_success(), "{answer}");
    let deal = opportunity(&mut conn).await;
    let laptop = product(&mut conn, "Laptop", "Hardware").await;
    let license = product(&mut conn, "License", "Software").await;
    row(&mut conn, "by size", ["12", ""], 0, 30).await;
    let rules = [
        discount("size", when("size", "gte", json!(10)), RuleValue::Constant(d("10"))),
        discount("by size", always(), table(&["size"], Scope::Line, Tiers::Whole)),
    ];
    // Присланное значение формулы ничего не решает: она считается заново.
    let lines = json!([
        { "opportunity_id": deal, "product_id": laptop, "quantity": 4, "size": 99 },
        { "opportunity_id": deal, "product_id": laptop, "quantity": "6.00" },
        { "opportunity_id": deal, "product_id": license, "quantity": 6 },
    ]);
    assert_eq!(fired(&run(&mut conn, &lines, &rules).await), [vec![], vec![0, 1], vec![]]);
}

#[sqlx::test(migrations = "../migrations")]
async fn a_table_prefers_the_most_specific_row(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let deal = opportunity(&mut conn).await;
    let laptop = product(&mut conn, "Laptop", "Hardware").await;
    let mouse = product(&mut conn, "Mouse", "Hardware").await;
    let license = product(&mut conn, "License", "Software").await;
    for (keys, from, value) in [
        (["", ""], 5, 1),
        (["", "Hardware"], 0, 2),
        ([&laptop, ""], 10, 3),
        ([&laptop, "Hardware"], 100, 4),
    ] {
        row(&mut conn, "r", keys, from, value).await;
        row(&mut conn, "other", keys, from, 77).await;
    }
    let rules = [discount("r", always(), table(&["product_id", "product_id.family"], Scope::Line, Tiers::Whole))];
    let line = |product: &Value, quantity: i32| json!({ "opportunity_id": deal, "product_id": product, "quantity": quantity });
    let (laptop, mouse, license) = (json!(laptop), json!(mouse), json!(license));
    let lines = json!([
        line(&laptop, 100), // обе колонки
        line(&laptop, 99),  // одна и одна: важнее левая
        line(&laptop, 9),   // своя строка только от 10, ниже — общая
        line(&mouse, 500),
        line(&license, 5),
        line(&license, 4), // ничего не подошло
        line(&Value::Null, 5),
    ]);
    let expected = [Some("4"), Some("3"), Some("2"), Some("2"), Some("1"), None, Some("1")];
    assert_eq!(values(&run(&mut conn, &lines, &rules).await), expected.map(|v| v.map(str::to_string)));
}

#[sqlx::test(migrations = "../migrations")]
async fn a_threshold_counts_the_line_or_the_product_in_the_document(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let deal = opportunity(&mut conn).await;
    let laptop = product(&mut conn, "Laptop", "Hardware").await;
    let mouse = product(&mut conn, "Mouse", "Hardware").await;
    for (from, value) in [(1, 0), (5, 10), (10, 20)] {
        row(&mut conn, "r", [&laptop, ""], from, value).await;
        row(&mut conn, "r", ["", ""], from, value + 1).await;
    }
    let line = |product: &str, quantity: i32| json!({ "opportunity_id": deal, "product_id": product, "quantity": quantity });
    let lines = json!([line(&laptop, 4), line(&mouse, 1), line(&laptop, 8)]);
    let by = |scope, tiers| [discount("r", always(), table(&["product_id"], scope, tiers))];
    let text = |list: [&str; 3]| list.map(|v| Some(v.to_string()));
    assert_eq!(values(&run(&mut conn, &lines, &by(Scope::Line, Tiers::Whole)).await), text(["0", "1", "10"]));
    assert_eq!(values(&run(&mut conn, &lines, &by(Scope::Product, Tiers::Whole)).await), text(["20", "1", "20"]));
    // По частям: ступени только тех же ключей и только достигнутые.
    let rules = by(Scope::Product, Tiers::Steps);
    let found = run(&mut conn, &lines, &rules).await;
    assert_eq!(values(&found)[0], Some("12: [(1, 0), (5, 10), (10, 20)]".to_string()));
    // 4 штуки по 100, с пятой по девятую — по 90, ещё 3 по 80 — на 12 штук двух строк.
    let priced = price(d("100"), &rules, &found[0]).unwrap();
    assert_eq!(total(priced.unit_price, d("12"), 2), Some(d("1090.00")));
}

/// Контрольные примеры (`docs/cpq-design.md`, раздел 11): прайс 1000, шкала мест
/// 0 / −10 / −20 / −30 %.
#[sqlx::test(migrations = "../migrations")]
async fn reference_prices(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let deal = opportunity(&mut conn).await;
    let data = product(&mut conn, "Data", "Software").await;
    for (from, value) in [(1, 0), (5, 10), (10, 20), (20, 30)] {
        row(&mut conn, "seats", ["", ""], from, value).await;
    }
    let seats = || discount("seats", always(), table(&[], Scope::Line, Tiers::Whole));
    let constant = |value: &str| RuleValue::Constant(d(value));
    let mut markup = discount("markup", always(), constant("10"));
    markup.effect = Effect::MarkupPercent;
    let cases = [
        ("1000", 5, vec![seats(), discount("manual", always(), constant("10"))], "810"),
        ("1000", 12, vec![seats(), discount("manual", always(), constant("10"))], "720"),
        ("1100", 20, vec![seats(), discount("manual", always(), constant("10"))], "693"),
        ("1100", 12, vec![seats(), discount("manual", always(), constant("15"))], "748"),
        ("1000", 5, vec![seats(), discount("region", always(), constant("40")), markup], "594"),
    ];
    for (list, quantity, rules, expected) in cases {
        let lines = json!([{ "opportunity_id": deal, "product_id": data, "quantity": quantity }]);
        let found = run(&mut conn, &lines, &rules).await;
        let priced = price(d(list), &rules, &found[0]).unwrap();
        assert_eq!(priced.unit_price, d(expected), "{quantity} seats at {list}");
        assert_eq!(priced.steps.last().unwrap().after, priced.unit_price);
    }
}

#[sqlx::test(migrations = "../migrations")]
async fn an_error_names_the_rule(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    for rule in [
        discount("Broken", when("missing", "eq", json!(1)), RuleValue::Constant(d("1"))),
        discount("Broken", always(), table(&["missing"], Scope::Line, Tiers::Whole)),
    ] {
        let error = attempt(&mut conn, &json!([]), &[rule]).await.unwrap_err();
        assert_eq!(error.code, "unknown_field");
        assert!(error.message.contains("Broken"), "{}", error.message);
    }
}

/// Поля, созданные администратором, и строка, вложенная в другую несохранённую.
#[sqlx::test(migrations = "../migrations")]
async fn unsaved_lines_may_have_any_fields_and_unsaved_parents(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let system: String = sqlx::query_scalar("SELECT crm.system_user_id()::text").fetch_one(&mut *conn).await.unwrap();
    sqlx::query("UPDATE crm.app_user SET is_admin = true WHERE id = $1").bind(&system).execute(&mut *conn).await.unwrap();
    let token = auth::create_session(&db, &system).await.unwrap();
    for field in [
        json!({ "name": "n", "label": "N", "type": "integer" }),
        json!({ "name": "gift", "label": "Gift", "type": "checkbox" }),
        json!({ "name": "parent_id", "label": "Parent", "type": "lookup", "references": LINE }),
    ] {
        let (status, answer) = post(&db, &token, "/api/objects/opportunity_product/fields", field).await;
        assert!(status.is_success(), "{answer}");
    }
    let deal = opportunity(&mut conn).await;
    let laptop = product(&mut conn, "Laptop", "Hardware").await;
    let mut id = async || -> String {
        sqlx::query_scalar("SELECT crm.new_id(key_prefix)::text FROM crm.object_type WHERE rel = 'crm.opportunity_product'::regclass")
            .fetch_one(&mut *conn)
            .await
            .unwrap()
    };
    let (parent, child) = (id().await, id().await);
    let ten = || RuleValue::Constant(d("10"));
    let rules = [
        discount("n", when("n", "eq", json!(7)), ten()),
        discount("not a gift", when("gift", "eq", json!(false)), ten()),
        discount("in a big one", when("parent_id.quantity", "gte", json!(5)), ten()),
    ];
    let line = |id: &str, parent: Value, more: Value| {
        let mut line = json!({ "id": id, "opportunity_id": deal, "product_id": laptop, "quantity": 1, "parent_id": parent });
        line.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        line
    };
    let lines = json!([
        line(&child, json!(parent), json!({ "n": 7 })),
        line(&parent, Value::Null, json!({ "quantity": 5, "gift": true })),
    ]);
    // Умолчание флажка — как у сохранённой записи: `false`, а не пусто.
    assert_eq!(fired(&run(&mut conn, &lines, &rules).await), [vec![0, 1, 2], vec![]]);
    let twice = json!([line(&child, Value::Null, json!({})), line(&child, Value::Null, json!({}))]);
    assert_eq!(attempt(&mut conn, &twice, &rules).await.unwrap_err().code, "duplicate_id");
}

/// Строки без продукта не складываются; негодное количество — ошибка строки, а не таблицы.
#[sqlx::test(migrations = "../migrations")]
async fn quantities_of_lines_without_a_product_stand_alone(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let deal = opportunity(&mut conn).await;
    row(&mut conn, "r", ["", ""], 1, 1).await;
    row(&mut conn, "r", ["", ""], 10, 10).await;
    let rules = [discount("r", always(), table(&[], Scope::Product, Tiers::Whole))];
    let lines = json!([{ "opportunity_id": deal, "quantity": 4 }, { "opportunity_id": deal, "quantity": 6 }]);
    assert_eq!(values(&run(&mut conn, &lines, &rules).await), [Some("1".to_string()), Some("1".to_string())]);
    let error = attempt(&mut conn, &json!([{ "opportunity_id": deal, "quantity": "NaN" }]), &rules).await.unwrap_err();
    assert!(error.code == "invalid_value" && error.message.contains("quantity"), "{}", error.message);
    let broken = [discount("b", when("quantity", "gte", json!("abc")), RuleValue::Constant(d("1")))];
    let error = attempt(&mut conn, &lines, &broken).await.unwrap_err();
    assert!(error.message.starts_with("price rules: "), "{}", error.message);
}

async fn post(db: &PgPool, token: &str, uri: &str, body: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("POST")
        .uri(uri)
        .header("content-type", "application/json")
        .header("cookie", format!("{}={token}", auth::SESSION_COOKIE))
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app(AppState { db: db.clone(), secure_cookies: true, trigger_time: mycrm_server::triggers::TIME_LIMIT, printer: env!("CARGO_BIN_EXE_mycrm-server").into(), backups: None, mail: Default::default(), flowman: Default::default(), seats: Default::default(), limits: Default::default(), health: Default::default() }).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// Замер: `cargo test --release --test pricing -- --ignored --nocapture`.
/// 50 правил, пять из них с таблицами: на 10 000 строк по продуктам и четыре поменьше.
#[sqlx::test(migrations = "../migrations")]
#[ignore = "a measurement, not a check"]
async fn how_long_a_document_takes(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let deal = opportunity(&mut conn).await;
    for n in 0..5 {
        stored(&mut conn, &format!("table {n}")).await;
    }
    let table_id = rule_id("table 0");
    let small = |n: usize| rule_id(&format!("table {n}"));
    sqlx::raw_sql(AssertSqlSafe(format!(
        "INSERT INTO crm.product (name, family) SELECT 'P' || g, (ARRAY['Hardware','Software','Services','Other'])[1 + g % 4]
           FROM generate_series(1, 2500) g;
         INSERT INTO crm.pricebook (name) VALUES ('Standard');
         INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price)
              SELECT b.id, p.id, 1000 FROM crm.product p, crm.pricebook b;
         INSERT INTO crm.price_rule_row (rule_id, key1, quantity_from, value)
              SELECT '{table_id}'::uuid, p.id, q, q / 10 FROM crm.product p, unnest(ARRAY[1, 10, 50, 100]) q;
         INSERT INTO crm.price_rule_row (rule_id, key1, key2, quantity_from, value)
              SELECT n::uuid, f, '', q, 1 FROM unnest(ARRAY['{}', '{}', '{}', '{}']) n,
                     unnest(ARRAY['Hardware','Software','Services','Other','']) f, generate_series(1, 200) q;
         ANALYZE",
        small(1), small(2), small(3), small(4)
    )))
    .execute(&mut *conn)
    .await
    .unwrap();
    let mut rules: Vec<Rule> = (0..45)
        .map(|n| {
            let condition = json!({ "expression": "1 AND (2 OR 3)", "conditions": [
                { "field": "quantity", "op": "gte", "value": n },
                { "field": "product_id.family", "op": "eq", "value": "Hardware" },
                { "field": "opportunity_id.stage", "op": "eq", "value": "Prospecting" }] });
            discount(&format!("rule {n}"), condition, RuleValue::Constant(d("0.5")))
        })
        .collect();
    rules.push(discount("table 0", always(), table(&["product_id"], Scope::Product, Tiers::Whole)));
    for n in 1..5 {
        let keys = ["product_id.family", "opportunity_id.stage"];
        rules.push(discount(&format!("table {n}"), always(), table(&keys, Scope::Line, Tiers::Steps)));
    }
    let entries: Vec<(String, String)> =
        sqlx::query_as("SELECT id::text, product_id::text FROM crm.pricebook_entry ORDER BY id").fetch_all(&mut *conn).await.unwrap();
    let obj = load_object(&mut conn, LINE).await.unwrap();
    let id = sqlx::query_scalar("SELECT crm.system_user_id()::text").fetch_one(&mut *conn).await.unwrap();
    let user = CurrentUser { id, is_admin: false };
    for size in [10, 100, 1000] {
        let lines: Vec<Value> = (0..size)
            .map(|n| {
                let (entry, product) = &entries[n * 7 % entries.len()];
                json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "product_id": product, "quantity": n % 120 + 1 })
            })
            .collect();
        let text = Value::from(lines.clone()).to_string();
        let mut times = Vec::new();
        for _ in 0..3 {
            let start = Instant::now();
            let found = applicable(&mut conn, &mut Run::new(&user), &obj, &FIELDS, &text, &rules).await.unwrap();
            let queried = start.elapsed();
            let steps: usize = found.iter().map(|a| price(d("1000"), &rules, a).unwrap().steps.len()).sum();
            assert!(steps >= size);
            times.push((start.elapsed(), queried));
        }
        times.sort();
        println!("{size} lines: {:?} (query {:?}), worst {:?}", times[1].0, times[1].1, times[2].0);
    }
    // Запись строк существующим путём пачек — вторая половина сохранения.
    let system: String = sqlx::query_scalar("SELECT crm.system_user_id()::text").fetch_one(&mut *conn).await.unwrap();
    sqlx::query("UPDATE crm.app_user SET is_admin = true WHERE id = $1").bind(&system).execute(&mut *conn).await.unwrap();
    let token = auth::create_session(&db, &system).await.unwrap();
    for size in [10, 100, 1000] {
        let start = Instant::now();
        for chunk in (0..size).collect::<Vec<_>>().chunks(200) {
            let records: Vec<Value> = chunk
                .iter()
                .map(|n| json!({ "opportunity_id": deal, "pricebook_entry_id": entries[n * 7 % entries.len()].0, "quantity": n % 120 + 1 }))
                .collect();
            let (status, answer) =
                post(&db, &token, "/api/records/opportunity_product/batch", json!({ "all_or_none": true, "records": records })).await;
            assert!(status.is_success() && answer["results"][0]["id"].is_string(), "{status} {}", answer["results"][0]);
        }
        println!("{size} lines written: {:?}", start.elapsed());
    }
}

/// Порог по сумме, сроку и по всем строкам, подходящим условию; каждый документ считается отдельно.
#[sqlx::test(migrations = "../migrations")]
async fn a_threshold_may_count_money_months_and_matching_lines(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let (deal, other) = (opportunity(&mut conn).await, opportunity(&mut conn).await);
    let laptop = product(&mut conn, "Laptop", "Hardware").await;
    let mouse = product(&mut conn, "Mouse", "Hardware").await;
    let license = product(&mut conn, "License", "Software").await;
    for (from, value) in [(0, 0), (10, 10), (1000, 20)] {
        row(&mut conn, "r", ["", ""], from, value).await;
    }
    let hardware = || when("product_id.family", "eq", json!("Hardware"));
    let line = |deal: &str, product: &str, quantity: i32, price: i32, months: i32| {
        json!({ "opportunity_id": deal, "product_id": product, "quantity": quantity, "unit_price": price, "discount": months })
    };
    let lines = json!([
        line(&deal, &laptop, 6, 100, 0), line(&deal, &laptop, 4, 100, 12), line(&deal, &mouse, 1, 1, 9),
        line(&deal, &license, 500, 1, 0), line(&other, &laptop, 9, 100, 0),
    ]);
    let cases = [
        (Measure::Quantity, Scope::Matching, ["10", "10", "10", "-", "0"]),
        (Measure::Quantity, Scope::Product, ["10", "10", "0", "-", "0"]),
        (Measure::Amount, Scope::Line, ["10", "10", "0", "-", "10"]),
        (Measure::Amount, Scope::Product, ["20", "20", "0", "-", "10"]),
        (Measure::Amount, Scope::Matching, ["20", "20", "20", "-", "10"]),
        (Measure::Months, Scope::Line, ["0", "10", "0", "-", "0"]),
    ];
    for (measure, scope, expected) in cases {
        let rules = [discount("other", always(), RuleValue::Constant(d("1"))), discount("r", hardware(), measured(&[], measure, scope, Tiers::Whole))];
        let found = run(&mut conn, &lines, &rules).await;
        let second: Vec<Vec<Applied>> = found.into_iter().map(|line| line.into_iter().filter(|a| a.rule == 1).collect()).collect();
        let text: Vec<String> = values(&second).into_iter().map(|v| v.unwrap_or("-".into())).collect();
        assert_eq!(text, expected, "{measure:?} {scope:?}");
    }
}

/// Значение-формула и поле через две ссылки.
#[sqlx::test(migrations = "../migrations")]
async fn a_value_may_be_a_formula(db: PgPool) {
    let mut conn = db.acquire().await.unwrap();
    setup(&mut conn).await;
    let account = insert(&mut conn, "INSERT INTO crm.account (name, industry) VALUES ('Acme', 'Energy')").await;
    let deal = opportunity(&mut conn).await;
    sqlx::query("UPDATE crm.opportunity SET account_id = $1").bind(&account).execute(&mut *conn).await.unwrap();
    let laptop = product(&mut conn, "Laptop", "Hardware").await;
    let formula = |text: &str| RuleValue::Formula(text.to_string());
    let rules = [
        discount("f", always(), formula("IF(opportunity_id.account_id.industry = \"Energy\", MIN(quantity * 2, 30), 0)")),
        discount("blank", always(), formula("IF(quantity > 5, 1 / 3, NULL)")),
        discount("deep", when("opportunity_id.account_id.industry", "eq", json!("Energy")), RuleValue::Constant(d("1"))),
    ];
    let line = |quantity: i32| json!({ "opportunity_id": deal, "product_id": laptop, "quantity": quantity });
    let found = run(&mut conn, &json!([line(4), line(100)]), &rules).await;
    assert_eq!(fired(&found), [vec![0, 2], vec![0, 1, 2]]);
    assert_eq!(values(&found), [Some("8".to_string()), Some("30".to_string())]);
    assert_eq!(found[1][1].amount, Amount::Single(d("0.3333333333")));
    let error = attempt(&mut conn, &json!([]), &[discount("Broken", always(), formula("quantity +"))]).await.unwrap_err();
    assert!(error.code == "invalid_formula" && error.message.contains("Broken"), "{}", error.message);
}
