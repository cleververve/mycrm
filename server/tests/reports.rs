//! Отчёты (MC-43, `docs/reports.md`) на настоящем PostgreSQL.

use std::collections::HashMap;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use mycrm_server::{AppState, app, auth};
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;

mod common;
use common::wait_for_lock;

/// `root` — администратор, остальные — с ролью «Standard User».
struct Crm {
    app: Router,
    cookies: HashMap<&'static str, String>,
    ids: HashMap<&'static str, String>,
}

impl Crm {
    async fn new(db: &PgPool, names: &[&'static str]) -> Self {
        let app = app(AppState { db: db.clone(), secure_cookies: true, trigger_time: mycrm_server::triggers::TIME_LIMIT, printer: env!("CARGO_BIN_EXE_mycrm-server").into(), backups: None, mail: Default::default(), flowman: Default::default(), seats: Default::default(), limits: Default::default(), health: Default::default() });
        let (mut cookies, mut ids) = (HashMap::new(), HashMap::new());
        for name in names {
            let mut tx = db.begin().await.unwrap();
            sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
            let id: String = sqlx::query_scalar(
                "INSERT INTO crm.app_user (name, username, is_admin, role_id)
                 SELECT $1, $1, $1 = 'root', id FROM crm.role WHERE name = 'Standard User' RETURNING id::text",
            )
            .bind(name)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            tx.commit().await.unwrap();
            let token = auth::create_session(db, &id).await.unwrap();
            cookies.insert(*name, format!("{}={token}", auth::SESSION_COOKIE));
            ids.insert(*name, id);
        }
        Crm { app, cookies, ids }
    }

    async fn call_in(&self, zone: &str, who: &str, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(format!("/api/{path}"))
            .header("cookie", &self.cookies[who])
            .header("x-time-zone", zone)
            .header("content-type", "application/json")
            .body(Body::from(body.map(|b| b.to_string()).unwrap_or_default()))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap() })
    }

    async fn ok(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> Value {
        let (status, answer) = self.call_in("UTC", who, method, path, body).await;
        assert!(status.is_success(), "{who} {method} {path}: {status} {answer}");
        answer
    }

    /// Код и поле отказа.
    async fn refused(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> (String, Value) {
        let (status, answer) = self.call_in("UTC", who, method, path, body).await;
        assert!(!status.is_success(), "{who} {method} {path}: {answer}");
        (answer["error"]["code"].as_str().unwrap().to_string(), answer["error"]["field"].clone())
    }

    async fn create(&self, who: &str, object: &str, body: Value) -> String {
        let record = self.ok(who, "POST", &format!("records/{object}"), Some(body)).await;
        record["id"].as_str().unwrap().to_string()
    }

    async fn run(&self, who: &str, definition: Value) -> Value {
        self.ok(who, "POST", "reports/run", Some(definition)).await
    }

    /// Роль с правами на объекты и на поля, назначенная пользователю основной.
    async fn role(&self, who: &str, permissions: Value, fields: Value) {
        let role = self.create("root", "role", json!({ "name": format!("Role of {who}") })).await;
        let body = json!({ "permissions": permissions, "fields": fields });
        self.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(body)).await;
        let user = format!("records/app_user/{}", self.ids[who]);
        self.ok("root", "PATCH", &user, Some(json!({ "role_id": role }))).await;
    }
}

/// Объект со всеми видами полей.
async fn gizmo(u: &Crm) {
    u.ok("root", "POST", "objects", Some(json!({ "name": "gizmo", "label": "Gizmo" }))).await;
    let fields = [
        json!({ "name": "qty", "type": "integer", "label": "Quantity" }),
        json!({ "name": "price", "type": "decimal", "label": "Price", "precision": 18, "scale": 2 }),
        json!({ "name": "active", "type": "checkbox", "label": "Active" }),
        json!({ "name": "made", "type": "date", "label": "Made" }),
        json!({ "name": "seen", "type": "datetime", "label": "Seen" }),
        json!({ "name": "kind", "type": "picklist", "label": "Kind" }),
        json!({ "name": "tags", "type": "multipicklist", "label": "Tags" }),
        json!({ "name": "account_id", "type": "lookup", "label": "Account", "references": "account" }),
        json!({ "name": "code", "type": "text", "label": "Code", "length": 20 }),
    ];
    for body in fields {
        u.ok("root", "POST", "objects/gizmo/fields", Some(body)).await;
    }
    // Порядок значений — не алфавитный.
    let values = json!([{ "value": "z", "label": "First" }, { "value": "a", "label": "Second" }, { "value": "m", "label": "Third" }]);
    u.ok("root", "PUT", "objects/gizmo/fields/kind/picklist-values", Some(values.clone())).await;
    u.ok("root", "PUT", "objects/gizmo/fields/tags/picklist-values", Some(values)).await;
}

fn report(group: Value, measure: Value) -> Value {
    json!({ "object": "gizmo", "chart": "bar", "group": group, "measure": measure })
}

fn count() -> Value {
    json!({ "function": "count" })
}

fn with(mut definition: Value, more: Value) -> Value {
    definition.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    definition
}

/// `(ключ, подпись, значение)` групп по порядку.
fn groups(result: &Value) -> Vec<(Option<&str>, Option<&str>, Option<&str>)> {
    result["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| (g["key"].as_str(), g["label"].as_str(), g["value"].as_str()))
        .collect()
}

fn keys(result: &Value) -> Vec<Option<&str>> {
    groups(result).into_iter().map(|(key, ..)| key).collect()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn totals_by_a_picklist_are_exact_and_follow_its_order(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    for (kind, price) in [("a", "9007199254740993.10"), ("a", "0.20"), ("z", "5.00"), ("m", "7")] {
        u.create("root", "gizmo", json!({ "name": "x", "kind": kind, "price": price })).await;
    }
    u.create("root", "gizmo", json!({ "name": "no kind", "price": "1.5" })).await;
    u.create("root", "gizmo", json!({ "name": "no price", "kind": "m" })).await;
    let binned = u.create("root", "gizmo", json!({ "name": "binned", "kind": "a", "price": "100" })).await;
    u.ok("root", "DELETE", &format!("records/gizmo/{binned}"), None).await;

    let by_kind = report(json!({ "field": "kind" }), json!({ "function": "sum", "field": "price" }));
    let result = u.run("root", by_kind.clone()).await;
    assert_eq!(
        groups(&result),
        [
            (Some("z"), Some("First"), Some("5.00")),
            (Some("a"), Some("Second"), Some("9007199254740993.30")),
            (Some("m"), Some("Third"), Some("7.00")),
            (None, None, Some("1.50")),
        ]
    );
    assert_eq!(result["total"], json!({ "value": "9007199254741006.80", "count": 6 }));
    assert_eq!((&result["group_count"], &result["series"]), (&json!(4), &json!([])));
    assert_eq!(result["groups"][2]["count"], 2, "a record without a price is still a record");

    let mut average = by_kind.clone();
    average["measure"]["function"] = json!("avg");
    average["order"] = json!("asc");
    let result = u.run("root", average).await;
    assert_eq!(groups(&result)[0], (None, None, Some("1.5")));
    assert_eq!(groups(&result)[2], (Some("m"), Some("Third"), Some("7")), "an empty value is not a zero");

    let top = u.run("root", with(by_kind, json!({ "order": "desc", "limit": 2 }))).await;
    assert_eq!(keys(&top), [Some("a"), Some("m")]);
    assert_eq!((&top["group_count"], &top["total"]["count"]), (&json!(4), &json!(6)), "the total is of all the records");
    // Остальные: «First» и без значения.
    assert_eq!((&top["rest"], &result["rest"]), (&json!({ "value": "6.50", "count": 2 }), &Value::Null));

    let number = json!({ "object": "gizmo", "chart": "number", "measure": { "function": "max", "field": "price" },
        "filter": { "conditions": [{ "field": "kind", "op": "eq", "value": "m" }] } });
    let result = u.run("root", number).await;
    assert_eq!(result, json!({ "total": { "value": "7.00", "count": 2 }, "rest": null, "group_count": 0, "groups": [], "series": [] }));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn dates_are_grouped_by_the_days_of_the_client(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    for (seen, made) in [("2026-01-31T22:30:00Z", "2025-12-29"), ("2026-02-10T12:00:00Z", "2026-01-04"), ("2026-04-01T00:00:00Z", "2026-01-05")] {
        u.create("root", "gizmo", json!({ "name": "x", "seen": seen, "made": made })).await;
    }
    u.create("root", "gizmo", json!({ "name": "never" })).await;
    let by_month = report(json!({ "field": "seen", "by": "month" }), count());
    let result = u.run("root", by_month.clone()).await;
    assert_eq!(keys(&result), [Some("2026-01-01"), Some("2026-02-01"), Some("2026-04-01"), None]);
    // В Афинах 31 января 22:30 UTC — уже февраль.
    let (_, athens) = u.call_in("Europe/Athens", "root", "POST", "reports/run", Some(by_month.clone())).await;
    assert_eq!(
        groups(&athens),
        [(Some("2026-02-01"), None, Some("2")), (Some("2026-04-01"), None, Some("1")), (None, None, Some("1"))]
    );
    // Не влезло — уходит самое старое, а порядок остаётся по времени; пустая группа — последняя.
    let latest = u.run("root", with(by_month, json!({ "limit": 2 }))).await;
    assert_eq!(keys(&latest), [Some("2026-02-01"), Some("2026-04-01")]);
    // Неделя — с понедельника, как в фильтрах.
    let weeks = u.run("root", report(json!({ "field": "made", "by": "week" }), count())).await;
    assert_eq!(groups(&weeks)[..2], [(Some("2025-12-29"), None, Some("2")), (Some("2026-01-05"), None, Some("1"))]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn every_group_is_the_list_with_its_condition(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Banking" })).await;
    let globex = u.create("root", "account", json!({ "name": "globex" })).await;
    let rows = [
        json!({ "name": "1", "code": "Ab", "active": true, "account_id": globex, "seen": "2026-01-31T22:30:00Z" }),
        json!({ "name": "2", "code": "aB", "account_id": acme, "seen": "2026-02-28T21:59:00Z" }),
        json!({ "name": "3", "code": "c", "account_id": acme, "seen": "2026-02-28T22:00:00Z" }),
        json!({ "name": "4" }),
    ];
    for row in rows {
        u.create("root", "gizmo", row).await;
    }
    let zone = "Europe/Athens";
    for (group, ends) in [
        (json!({ "field": "code" }), None),
        (json!({ "field": "active" }), None),
        (json!({ "field": "account_id" }), None),
        (json!({ "field": "account_id.industry" }), None),
        (json!({ "field": "seen", "by": "month" }), Some(HashMap::from([("2026-02-01", "2026-03-01"), ("2026-03-01", "2026-04-01")]))),
    ] {
        let field = group["field"].as_str().unwrap();
        let (_, result) = u.call_in(zone, "root", "POST", "reports/run", Some(report(group.clone(), count()))).await;
        let mut sum = 0;
        for found in result["groups"].as_array().unwrap() {
            let conditions = match (found["key"].as_str(), &ends) {
                (None, _) => json!([{ "field": field, "op": "empty" }]),
                (Some(start), Some(ends)) => json!([{ "field": field, "op": "gte", "value": start },
                                                    { "field": field, "op": "lt", "value": ends[start] }]),
                (Some(key), None) if field == "active" => json!([{ "field": field, "op": "eq", "value": key == "true" }]),
                (Some(key), None) => json!([{ "field": field, "op": "eq", "value": key }]),
            };
            let filter: String = json!({ "conditions": conditions })
                .to_string()
                .bytes()
                .map(|b| if b.is_ascii_alphanumeric() { char::from(b).to_string() } else { format!("%{b:02X}") })
                .collect();
            let (_, list) = u.call_in(zone, "root", "GET", &format!("records/gizmo?tz=Europe%2FAthens&filter={filter}"), None).await;
            assert_eq!(list["total"], found["count"], "{group} {found}");
            sum += found["count"].as_i64().unwrap();
        }
        assert_eq!(sum, 4, "{group}: every record is in one group");
    }
    let accounts = u.run("root", report(json!({ "field": "account_id" }), count())).await;
    assert_eq!(
        groups(&accounts),
        [(Some(acme.as_str()), Some("Acme"), Some("2")), (Some(globex.as_str()), Some("globex"), Some("1")), (None, None, Some("1"))]
    );
    let codes = u.run("root", report(json!({ "field": "code" }), count())).await;
    assert_eq!(keys(&codes), [Some("ab"), Some("c"), None], "the case of the letters does not matter, as in the list");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_split_keeps_seven_series_and_the_others(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    // Десять кодов: у c0 одна запись, у c9 — десять; цена — номер кода.
    let mut rows = Vec::new();
    for code in 0..10 {
        for n in 0..=code {
            let kind = if n == 0 { "z" } else { "a" };
            rows.push(json!({ "name": "x", "code": format!("c{code}"), "price": code.to_string(), "kind": kind }));
        }
    }
    u.ok("root", "POST", "records/gizmo/batch", Some(json!({ "records": rows }))).await;

    let split = with(report(json!({ "field": "kind" }), json!({ "function": "avg", "field": "price" })), json!({ "split": { "field": "code" } }));
    let result = u.run("root", split.clone()).await;
    let series = result["series"].as_array().unwrap();
    assert_eq!(series.len(), 8);
    assert_eq!(series[7], json!({ "id": "0", "key": null, "label": null, "other": true }));
    // Самые большие по самому итогу — среднему; порядок — по названию.
    let names: Vec<&str> = series[..7].iter().map(|s| s["key"].as_str().unwrap()).collect();
    assert_eq!(names, ["c3", "c4", "c5", "c6", "c7", "c8", "c9"]);
    // В «a» от c0, c1, c2 — ни одной, одна и две записи: среднее (1 + 2 + 2) / 3, а не среднее средних.
    let second = &result["groups"][1];
    assert_eq!((&second["key"], &second["cells"]["0"]), (&json!("a"), &json!({ "value": "1.666667", "count": 3 })));
    let counted: i64 = second["cells"].as_object().unwrap().values().map(|c| c["count"].as_i64().unwrap()).sum();
    assert_eq!(json!(counted), second["count"]);

    // Восемь значений влезают все, «остальных» нет; пустое значение ряда — свой ряд.
    let few = json!({ "conditions": [{ "field": "price", "op": "gte", "value": 3 }] });
    u.create("root", "gizmo", json!({ "name": "x", "price": "3", "kind": "a" })).await;
    let result = u.run("root", with(split, json!({ "filter": few }))).await;
    let series = result["series"].as_array().unwrap();
    assert_eq!(series.len(), 8);
    assert!(series.iter().all(|s| s["other"] == false));
    assert_eq!(series[7]["key"], Value::Null);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_report_counts_only_what_the_user_may_see(db: PgPool) {
    let u = Crm::new(&db, &["root", "dana", "eve"]).await;
    gizmo(&u).await;
    u.ok("root", "POST", "objects/gizmo/owner", Some(json!({}))).await;
    let read = json!({ "read": true, "create": true, "edit": true });
    // Dana не видит цены и отрасли клиента, Eve не читает клиентов вовсе.
    let fields = json!({ "gizmo": { "qty": "edit", "kind": "edit", "account_id": "edit" }, "account": { "industry": "none" } });
    u.role("dana", json!({ "gizmo": read, "account": read }), fields).await;
    u.role("eve", json!({ "gizmo": read }), json!({ "gizmo": { "qty": "edit", "account_id": "edit" } })).await;
    u.ok("root", "PUT", "objects/gizmo/sharing", Some(json!({ "sharing": "private" }))).await;
    u.ok("root", "PUT", "objects/account/sharing", Some(json!({ "sharing": "private" }))).await;
    let hers = u.create("dana", "account", json!({ "name": "Hers" })).await;
    let foreign = u.create("root", "account", json!({ "name": "Secret client", "industry": "Banking" })).await;
    for (owner, account, qty) in [("dana", &hers, 1), ("dana", &foreign, 10), ("root", &hers, 100)] {
        u.create("root", "gizmo", json!({ "name": "x", "qty": qty, "price": "5", "account_id": account, "owner_id": u.ids[owner] })).await;
    }

    let by_account = report(json!({ "field": "account_id" }), json!({ "function": "sum", "field": "qty" }));
    let result = u.run("dana", by_account.clone()).await;
    assert_eq!(result["total"], json!({ "value": "11", "count": 2 }), "the record of another owner is not counted");
    assert_eq!(
        groups(&result),
        [(Some(hers.as_str()), Some("Hers"), Some("1")), (Some(foreign.as_str()), None, Some("10"))],
        "the name of a client she cannot see is not shown"
    );
    assert_eq!(u.run("root", by_account).await["total"]["value"], "111");
    // Поле за ссылкой на запись, которой она не видит, для неё пусто.
    let names = u.run("dana", report(json!({ "field": "account_id.name" }), count())).await;
    assert_eq!(groups(&names), [(Some("hers"), Some("Hers"), Some("1")), (None, None, Some("1"))]);

    // Скрытое поле неизвестно, где бы его ни назвали, — так же, как несуществующее.
    let by_kind = report(json!({ "field": "kind" }), count());
    for (definition, field) in [
        (report(json!({ "field": "kind" }), json!({ "function": "sum", "field": "price" })), "price"),
        (report(json!({ "field": "code" }), count()), "code"),
        (report(json!({ "field": "account_id.industry" }), count()), "account_id.industry"),
        (with(by_kind.clone(), json!({ "split": { "field": "code" } })), "code"),
        (with(by_kind.clone(), json!({ "filter": { "conditions": [{ "field": "price", "op": "gt", "value": 1 }] } })), "price"),
        (report(json!({ "field": "missing" }), count()), "missing"),
    ] {
        assert_eq!(u.refused("dana", "POST", "reports/run", Some(definition)).await, ("unknown_field".into(), json!(field)));
    }
    let through = report(json!({ "field": "account_id.name" }), count());
    assert_eq!(u.refused("eve", "POST", "reports/run", Some(through)).await, ("forbidden".into(), json!("account_id.name")));
    let own = u.create("eve", "gizmo", json!({ "name": "x", "qty": 1 })).await;
    u.ok("root", "PATCH", &format!("records/gizmo/{own}"), Some(json!({ "account_id": hers }))).await;
    let result = u.run("eve", report(json!({ "field": "account_id" }), count())).await;
    assert_eq!(groups(&result), [(Some(hers.as_str()), None, Some("1"))]);
    // Объект, который роль не читает.
    let accounts = json!({ "object": "account", "chart": "number", "measure": count() });
    assert_eq!(u.refused("eve", "POST", "reports/run", Some(accounts)).await.0, "forbidden");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saved_reports_are_personal_or_shared(db: PgPool) {
    let u = Crm::new(&db, &["root", "dana", "eve"]).await;
    gizmo(&u).await;
    let read = json!({ "read": true });
    u.role("dana", json!({ "gizmo": read }), json!({ "gizmo": { "kind": "read" } })).await;
    let by_kind = report(json!({ "field": "kind" }), count());
    let secret = with(by_kind.clone(), json!({ "filter": { "conditions": [{ "field": "price", "op": "gt", "value": 1 }] } }));
    let save = |label: &str, shared: bool, definition: &Value| Some(json!({ "label": label, "shared": shared, "definition": definition }));

    let open = u.ok("root", "POST", "reports", save("  By kind ", true, &by_kind)).await;
    assert_eq!((&open["label"], &open["editable"], &open["available"]), (&json!("By kind"), &json!(true), &json!(true)));
    assert_eq!(open["definition"]["group"], json!({ "field": "kind" }));
    let closed = u.ok("root", "POST", "reports", save("Expensive", true, &secret)).await;
    let own = u.ok("dana", "POST", "reports", save("by kind", false, &by_kind)).await;
    u.ok("root", "POST", "reports", save("Of root", false, &by_kind)).await;
    let id = |report: &Value| format!("reports/{}", report["id"].as_str().unwrap());

    // Eve не читает объекта: общих отчётов по нему для неё нет.
    assert_eq!(u.ok("eve", "GET", "reports", None).await, json!({ "reports": [] }));
    assert_eq!(u.refused("eve", "GET", &id(&open), None).await.0, "not_found");
    assert_eq!(u.refused("eve", "DELETE", &id(&open), None).await.0, "not_found");
    assert_eq!(u.refused("eve", "GET", &id(&own), None).await.0, "not_found");
    assert_eq!(u.refused("root", "GET", &id(&own), None).await.0, "not_found", "a personal report is only of its owner");

    let list = u.ok("dana", "GET", "reports", None).await;
    let seen: Vec<_> = list["reports"].as_array().unwrap().iter().map(|r| (&r["label"], &r["editable"], &r["available"])).collect();
    assert_eq!(
        seen,
        [(&json!("By kind"), &json!(false), &json!(true)), (&json!("Expensive"), &json!(false), &json!(false)), (&json!("by kind"), &json!(true), &json!(true))]
    );
    for answer in [list, u.ok("dana", "GET", &id(&closed), None).await] {
        assert!(!answer.to_string().contains("price"), "a hidden field is not named: {answer}");
    }

    assert_eq!(u.refused("dana", "POST", "reports", save("Mine", true, &by_kind)).await.0, "forbidden");
    assert_eq!(u.refused("dana", "PUT", &id(&open), save("Mine", false, &by_kind)).await.0, "forbidden");
    assert_eq!(u.refused("dana", "DELETE", &id(&open), None).await.0, "forbidden");
    assert_eq!(u.refused("dana", "PUT", &id(&own), save("by kind", true, &by_kind)).await.0, "forbidden");
    assert_eq!(u.refused("dana", "POST", "reports", save("Leak", false, &secret)).await, ("unknown_field".into(), json!("price")));
    assert_eq!(u.refused("dana", "POST", "reports", save("BY KIND", false, &by_kind)).await, ("duplicate_value".into(), json!("label")));
    assert_eq!(u.refused("dana", "POST", "reports", save(" ", false, &by_kind)).await, ("validation_failed".into(), json!("label")));

    let changed = u.ok("dana", "PUT", &id(&own), save("Yes or no", false, &with(by_kind, json!({ "chart": "pie" })))).await;
    assert_eq!((&changed["label"], &changed["definition"]["chart"]), (&json!("Yes or no"), &json!("pie")));
    u.ok("dana", "DELETE", &id(&own), None).await;
    assert_eq!(u.refused("dana", "GET", &id(&own), None).await.0, "not_found");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_field_of_a_shared_report_is_not_deleted(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "tier", "type": "text", "label": "Tier", "length": 10 }))).await;
    let save = |label: &str, shared: bool, definition: Value| Some(json!({ "label": label, "shared": shared, "definition": definition }));
    let filter = json!({ "conditions": [{ "field": "qty", "op": "gt", "value": 1 }] });
    let shared = with(report(json!({ "field": "account_id.tier" }), json!({ "function": "sum", "field": "price" })), json!({ "filter": filter }));
    let saved = u.ok("root", "POST", "reports", save("Shared", true, shared)).await;
    let own = u.ok("root", "POST", "reports", save("Own", false, report(json!({ "field": "code" }), count()))).await;

    for field in ["gizmo/fields/price", "gizmo/fields/qty", "gizmo/fields/account_id", "account/fields/tier"] {
        let usage = u.ok("root", "GET", &format!("objects/{field}/usage"), None).await;
        assert_eq!(usage["blockers"], json!(["report \"Shared\" uses it"]), "{field}");
        assert_eq!(u.refused("root", "DELETE", &format!("objects/{field}"), None).await.0, "rejected", "{field}");
    }
    // Личный отчёт удалению не мешает: он остаётся и говорит, какого поля не нашёл.
    u.ok("root", "DELETE", "objects/gizmo/fields/code", None).await;
    let own = u.ok("root", "GET", &format!("reports/{}", own["id"].as_str().unwrap()), None).await;
    assert_eq!(u.refused("root", "POST", "reports/run", Some(own["definition"].clone())).await, ("unknown_field".into(), json!("code")));

    u.ok("root", "DELETE", "objects/gizmo", None).await;
    assert_eq!(u.refused("root", "GET", &format!("reports/{}", saved["id"].as_str().unwrap()), None).await.0, "not_found");
    u.ok("root", "DELETE", "objects/account/fields/tier", None).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_report_that_makes_no_sense_is_refused(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    let by_kind = report(json!({ "field": "kind" }), count());
    for (definition, field) in [
        (with(by_kind.clone(), json!({ "chart": "number" })), "group"),
        (with(by_kind.clone(), json!({ "group": null })), "group"),
        (with(by_kind.clone(), json!({ "chart": "pie", "split": { "field": "active" } })), "split"),
        (with(by_kind.clone(), json!({ "split": { "field": "kind" } })), "split"),
        (with(by_kind.clone(), json!({ "limit": 0 })), "limit"),
        (with(by_kind.clone(), json!({ "limit": 401 })), "limit"),
        (with(by_kind.clone(), json!({ "chart": "pie", "limit": 9 })), "limit"),
        (with(by_kind.clone(), json!({ "chart": "line" })), "group"),
        (with(report(json!({ "field": "kind" }), json!({ "function": "avg", "field": "qty" })), json!({ "chart": "pie" })), "measure"),
        (report(json!({ "field": "kind" }), json!({ "function": "sum" })), "measure"),
        (report(json!({ "field": "kind" }), json!({ "function": "count", "field": "qty" })), "measure"),
        (report(json!({ "field": "kind" }), json!({ "function": "sum", "field": "made" })), "measure"),
        (report(json!({ "field": "made" }), count()), "group"),
        (report(json!({ "field": "kind", "by": "month" }), count()), "group"),
        (report(json!({ "field": "tags" }), count()), "group"),
        (report(json!({ "field": "price" }), count()), "group"),
        (report(json!({ "field": "id" }), count()), "group"),
        (with(by_kind.clone(), json!({ "split": { "field": "tags" } })), "split"),
    ] {
        assert_eq!(u.refused("root", "POST", "reports/run", Some(definition.clone())).await, ("invalid_report".into(), json!(field)), "{definition}");
        let body = json!({ "label": "x", "definition": definition });
        assert_eq!(u.refused("root", "POST", "reports", Some(body)).await.0, "invalid_report");
    }
    // Операции правил проверки — о сохранении записи, у отчёта его нет; выражение по номерам условий — есть.
    for name in ["Ab", "Bc", "Cd"] {
        u.create("root", "gizmo", json!({ "name": name, "code": name })).await;
    }
    let changed = json!({ "conditions": [{ "field": "qty", "op": "changed" }] });
    assert_eq!(u.refused("root", "POST", "reports/run", Some(with(by_kind.clone(), json!({ "filter": changed })))).await.0, "invalid_filter");
    let either = json!({ "expression": "1 AND (2 OR 3)", "conditions": [{ "field": "code", "op": "contains", "value": "b" },
        { "field": "name", "op": "eq", "value": "Bc" }, { "field": "name", "op": "eq", "value": "Cd" }] });
    assert_eq!(u.run("root", with(by_kind.clone(), json!({ "filter": either }))).await["total"]["count"], 1);
    // Негодное значение условия видно при сохранении, а не при каждом расчёте.
    let bad = with(by_kind, json!({ "filter": { "conditions": [{ "field": "qty", "op": "gt", "value": "many" }] } }));
    let body = json!({ "label": "x", "definition": bad });
    assert_eq!(u.refused("root", "POST", "reports", Some(body)).await, ("invalid_filter".into(), json!("qty")));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_record_number_is_a_group_too(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "part", "label": "Part", "name_format": "P-{00}" }))).await;
    for _ in 0..2 {
        u.create("root", "part", json!({})).await;
    }
    let result = u.run("root", json!({ "object": "part", "chart": "bar", "group": { "field": "name" }, "measure": count() })).await;
    assert_eq!(groups(&result), [(Some("p-01"), Some("P-01"), Some("1")), (Some("p-02"), Some("P-02"), Some("1"))]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_shared_report_waits_for_the_deletion_of_its_field(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    let mut deletion = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *deletion).await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('crm.formula'))").execute(&mut *deletion).await.unwrap();
    let body = json!({ "label": "x", "shared": true, "definition": report(json!({ "field": "code" }), count()) });
    let request = tokio::spawn(async move { u.refused("root", "POST", "reports", Some(body)).await });
    wait_for_lock(&db, &request).await;
    sqlx::query("SELECT crm.drop_field('crm.gizmo'::regclass, 'code')").execute(&mut *deletion).await.unwrap();
    deletion.commit().await.unwrap();
    assert_eq!(request.await.unwrap(), ("unknown_field".into(), json!("code")));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_dashboard_shows_each_report_with_the_rights_of_the_viewer(db: PgPool) {
    let u = Crm::new(&db, &["root", "dana", "eve"]).await;
    gizmo(&u).await;
    u.role("dana", json!({ "gizmo": { "read": true } }), json!({ "gizmo": { "kind": "read" } })).await;
    let by_kind = report(json!({ "field": "kind" }), count());
    let price = json!({ "object": "gizmo", "chart": "number", "measure": { "function": "sum", "field": "price" } });
    let save = |label: &str, shared: bool, definition: &Value| Some(json!({ "label": label, "shared": shared, "definition": definition }));
    let id = |saved: Value| saved["id"].as_str().unwrap().to_string();
    let open = id(u.ok("root", "POST", "reports", save("Kinds", true, &by_kind)).await);
    let money = id(u.ok("root", "POST", "reports", save("Money", true, &price)).await);
    let own = id(u.ok("root", "POST", "reports", save("Secret plan", false, &by_kind)).await);
    let board = |label: &str, shared: bool, items: Value| Some(json!({ "label": label, "shared": shared, "items": items }));
    let items = json!([{ "report_id": money, "width": 1, "goal": "9007199254740993.10" }, { "report_id": open, "width": 2 }]);

    let made = u.ok("root", "POST", "dashboards", board(" Sales ", true, items.clone())).await;
    assert_eq!((&made["label"], &made["editable"]), (&json!("Sales"), &json!(true)));
    let shown = |d: &Value| -> Vec<_> {
        d["items"].as_array().unwrap().iter().map(|i| (i["report"]["label"].clone(), i["report"]["available"].clone(), i["width"].clone(), i["goal"].clone())).collect()
    };
    assert_eq!(shown(&made), [(json!("Money"), json!(true), json!(1), json!("9007199254740993.10")), (json!("Kinds"), json!(true), json!(2), Value::Null)]);
    let path = format!("dashboards/{}", made["id"].as_str().unwrap());

    // Dana не видит цены, Eve — самого объекта: ей об отчётах не сообщается ничего.
    let hers = u.ok("dana", "GET", &path, None).await;
    assert_eq!(hers["editable"], false);
    assert_eq!((&shown(&hers)[0].1, &shown(&hers)[1].1), (&json!(false), &json!(true)));
    assert_eq!(hers["items"][0]["report"]["definition"], Value::Null);
    assert_eq!(shown(&hers)[0].3, Value::Null, "the goal of a hidden measure is hidden too");
    let blind = u.ok("eve", "GET", &path, None).await;
    assert!(blind["items"].as_array().unwrap().iter().all(|i| i["report"].is_null()));
    assert!(!blind.to_string().contains("Money") && !blind.to_string().contains("9007199254740993"));

    // Общий — только из общих отчётов, только администратором; чужой отчёт — как несуществующий.
    let with = |report: &str| json!([{ "report_id": report, "width": 1 }]);
    let place = json!("items.0.report_id");
    assert_eq!(u.refused("root", "POST", "dashboards", board("x", true, with(&own))).await, ("invalid_dashboard".into(), place.clone()));
    for unknown in [own.as_str(), "nonsense", "00000000-0000-0000-0000-000000000000"] {
        assert_eq!(u.refused("dana", "POST", "dashboards", board("x", false, with(unknown))).await, ("invalid_dashboard".into(), place.clone()));
    }
    assert_eq!(u.refused("dana", "POST", "dashboards", board("x", true, with(&open))).await.0, "forbidden");
    assert_eq!(u.refused("dana", "PUT", &path, board("x", false, with(&open))).await.0, "forbidden");
    assert_eq!(u.refused("dana", "DELETE", &path, None).await.0, "forbidden");

    let mine = u.ok("dana", "POST", "dashboards", board("sales", false, with(&open))).await;
    let mine = format!("dashboards/{}", mine["id"].as_str().unwrap());
    assert_eq!(u.refused("root", "GET", &mine, None).await.0, "not_found", "a personal dashboard is only of its owner");
    let labels = |list: Value| -> Vec<Value> { list["dashboards"].as_array().unwrap().iter().map(|d| d["label"].clone()).collect() };
    assert_eq!(labels(u.ok("dana", "GET", "dashboards", None).await), ["Sales", "sales"]);
    assert_eq!(labels(u.ok("root", "GET", "dashboards", None).await), ["Sales"]);
    assert_eq!(u.refused("dana", "POST", "dashboards", board("SALES", false, json!([]))).await, ("duplicate_value".into(), json!("label")));

    // Отчёт перестал быть общим: у других плитка пустеет, имени не видно.
    u.ok("root", "PUT", &format!("reports/{open}"), save("Kinds of mine", false, &by_kind)).await;
    let hers = u.ok("dana", "GET", &mine, None).await;
    assert_eq!((&hers["items"][0]["report"], hers.to_string().contains("of mine")), (&Value::Null, false));
    // Дашборд с такой плиткой меняется дальше, но поставить этот отчёт заново нельзя.
    let kept = json!([{ "report_id": open, "width": 3, "goal": "7" }]);
    let hers = u.ok("dana", "PUT", &mine, board("renamed", false, kept.clone())).await;
    assert_eq!((&hers["label"], &hers["items"][0]["width"], &hers["items"][0]["goal"]), (&json!("renamed"), &json!(3), &json!("7")));
    assert_eq!(u.refused("dana", "POST", "dashboards", board("y", false, kept)).await, ("invalid_dashboard".into(), place.clone()));

    // Порядок и состав заменяются целиком; удалённый отчёт уходит с дашборда.
    let swapped = json!([{ "report_id": own, "width": 3 }, { "report_id": money, "width": 1, "goal": "10" }]);
    let changed = u.ok("root", "PUT", &path, board("Mine now", false, swapped)).await;
    assert_eq!((shown(&changed)[0].0.clone(), shown(&changed)[1].3.clone()), (json!("Secret plan"), json!("10")));
    u.ok("root", "DELETE", &format!("reports/{own}"), None).await;
    assert_eq!(shown(&u.ok("root", "GET", &path, None).await).len(), 1);
    u.ok("root", "DELETE", &path, None).await;
    assert_eq!(u.refused("root", "GET", &path, None).await.0, "not_found");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_dashboard_that_makes_no_sense_is_refused(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    let saved = u.ok("root", "POST", "reports", Some(json!({ "label": "r", "definition": report(json!({ "field": "kind" }), count()) }))).await;
    let item = |width: i32, goal: Value| json!({ "report_id": saved["id"], "width": width, "goal": goal });
    let fine = item(1, Value::Null);
    for (label, items, code, field) in [
        (" ", json!([]), "validation_failed", "label"),
        ("x", json!([fine, item(4, Value::Null)]), "invalid_dashboard", "items.1.width"),
        ("x", json!([item(0, Value::Null)]), "invalid_dashboard", "items.0.width"),
        ("x", json!([item(1, json!("0"))]), "invalid_dashboard", "items.0.goal"),
        ("x", json!([item(1, json!("many"))]), "invalid_dashboard", "items.0.goal"),
        ("x", json!([item(1, json!("1".repeat(40)))]), "invalid_dashboard", "items.0.goal"),
        ("x", json!(vec![fine.clone(); 21]), "invalid_dashboard", "items"),
    ] {
        let body = json!({ "label": label, "items": items });
        assert_eq!(u.refused("root", "POST", "dashboards", Some(body)).await, (code.into(), json!(field)));
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_dashboard_waits_for_the_deletion_of_its_report(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    let saved = u.ok("root", "POST", "reports", Some(json!({ "label": "r", "definition": report(json!({ "field": "kind" }), count()) }))).await;
    let body = json!({ "label": "d", "items": [{ "report_id": saved["id"], "width": 1 }] });
    let made = u.ok("root", "POST", "dashboards", Some(body.clone())).await;
    let path = format!("dashboards/{}", made["id"].as_str().unwrap());
    let id = saved["id"].as_str().unwrap();
    let mut deletion = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.report WHERE id::text = $1 FOR UPDATE").bind(id).execute(&mut *deletion).await.unwrap();
    let request = tokio::spawn(async move { u.refused("root", "PUT", &path, Some(body)).await });
    wait_for_lock(&db, &request).await;
    sqlx::query("DELETE FROM crm.report WHERE id::text = $1").bind(id).execute(&mut *deletion).await.unwrap();
    deletion.commit().await.unwrap();
    assert_eq!(request.await.unwrap(), ("invalid_dashboard".into(), json!("items.0.report_id")));
}

fn section(label: &str, charts: Value) -> Value {
    json!({ "type": "section", "label": label, "columns": 2, "charts": charts })
}

fn tab(id: &str, blocks: Value) -> Value {
    json!({ "id": id, "label": id, "blocks": blocks })
}

fn home(main: Value) -> Option<Value> {
    Some(json!({ "page": { "template": "one_column", "regions": { "main": main } } }))
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_home_page_shows_each_viewer_the_charts_open_to_them(db: PgPool) {
    let u = Crm::new(&db, &["root", "dana", "eve"]).await;
    gizmo(&u).await;
    u.role("dana", json!({ "gizmo": { "read": true } }), json!({ "gizmo": { "kind": "read" } })).await;
    let by_kind = report(json!({ "field": "kind" }), count());
    let price = json!({ "object": "gizmo", "chart": "number", "measure": { "function": "sum", "field": "price" } });
    let save = |label: &str, shared: bool, definition: &Value| Some(json!({ "label": label, "shared": shared, "definition": definition }));
    let id = |saved: Value| saved["id"].as_str().unwrap().to_string();
    let open = id(u.ok("root", "POST", "reports", save("Kinds", true, &by_kind)).await);
    let money = id(u.ok("root", "POST", "reports", save("Money", true, &price)).await);
    let own = id(u.ok("root", "POST", "reports", save("Secret plan", false, &by_kind)).await);
    let chart = |report: &str| json!({ "report_id": report });
    let shown = |answer: &Value| answer["page"]["regions"]["main"].clone();

    assert_eq!(u.ok("dana", "GET", "home", None).await, json!({ "page": null, "common": true }), "nothing is set up yet");
    assert_eq!(u.ok("root", "GET", "home/setup", None).await, json!({ "home": null }));

    let main = json!([
        section(" Numbers ", json!([{ "report_id": money, "goal": "9007199254740993.10" }])),
        { "type": "tabs", "default": "money", "tabs": [
            tab("money", json!([section("Money", json!([]))])),
            tab("kinds", json!([section("Kinds", json!([chart(&open)]))])),
        ] },
    ]);
    let saved = u.ok("root", "PUT", "home/setup", home(main)).await["home"].clone();
    assert_eq!(saved["last_modified_by"], "root");
    assert_eq!(shown(&saved)[0]["label"], "Numbers");
    assert_eq!(shown(&saved)[0]["charts"][0]["report"]["label"], "Money");
    assert_eq!(shown(&saved)[0]["charts"][0]["goal"], "9007199254740993.10");
    assert_eq!(shown(&saved)[1]["tabs"].as_array().unwrap().len(), 2, "the administrator sees an empty tab");
    let stored: Value = sqlx::query_scalar("SELECT page FROM crm.home_page").fetch_one(&db).await.unwrap();
    assert!(!stored.to_string().contains("Kinds\",\"report\"") && !stored.to_string().contains("available"), "{stored}");

    // Dana не видит цены: ни графика, ни его секции, ни вкладки, оставшейся пустой, ни цели.
    let hers = u.ok("dana", "GET", "home", None).await;
    assert_eq!(shown(&hers).as_array().unwrap().len(), 1);
    assert_eq!(shown(&hers)[0]["default"], Value::Null);
    assert_eq!(shown(&hers)[0]["tabs"].as_array().unwrap().len(), 1);
    assert_eq!(shown(&hers)[0]["tabs"][0]["blocks"][0]["charts"][0]["report"]["label"], "Kinds");
    assert!(!hers.to_string().contains("Money") && !hers.to_string().contains("9007199254740993"), "{hers}");
    // Eve не читает и объекта: страницы для неё нет.
    assert_eq!(u.ok("eve", "GET", "home", None).await, json!({ "page": null, "common": true }));

    // Настраивает администратор, и только из общих отчётов.
    for (method, body) in [("GET", None), ("PUT", home(json!([section("x", json!([]))]))), ("DELETE", None)] {
        assert_eq!(u.refused("dana", method, "home/setup", body).await.0, "forbidden");
    }
    for unknown in [own.as_str(), "nonsense"] {
        let body = home(json!([section("x", json!([chart(unknown)]))]));
        assert_eq!(u.refused("root", "PUT", "home/setup", body).await, ("validation_failed".into(), json!(unknown)));
    }

    // Отчёт стал личным: не виден никому, владельцу тоже, но правке страницы не мешает.
    u.ok("root", "PUT", &format!("reports/{open}"), save("Kinds of mine", false, &by_kind)).await;
    assert_eq!(u.ok("dana", "GET", "home", None).await, json!({ "page": null, "common": true }));
    assert!(!u.ok("root", "GET", "home", None).await.to_string().contains("of mine"));
    let kept = home(json!([section("Rest", json!([chart(&open), chart(&money)]))]));
    let saved = u.ok("root", "PUT", "home/setup", kept).await["home"].clone();
    assert_eq!(shown(&saved)[0]["charts"][0]["report"]["shared"], false);

    // Удалённый отчёт уходит со страницы.
    u.ok("root", "DELETE", &format!("reports/{open}"), None).await;
    let left = u.ok("root", "GET", "home/setup", None).await["home"].clone();
    assert_eq!(shown(&left)[0]["charts"].as_array().unwrap().len(), 1);
    u.ok("root", "DELETE", "home/setup", None).await;
    assert_eq!(u.ok("root", "GET", "home", None).await, json!({ "page": null, "common": true }));
}

/// Своя страница приложения — вместо общей; показать на своей нечего или её нет — общая.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_app_has_its_own_home_page_or_shows_the_common_one(db: PgPool) {
    let u = Crm::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    u.role("dana", json!({ "gizmo": { "read": true } }), json!({ "gizmo": { "kind": "read" } })).await;
    let by_kind = report(json!({ "field": "kind" }), count());
    let price = json!({ "object": "gizmo", "chart": "number", "measure": { "function": "sum", "field": "price" } });
    let mut ids = Vec::new();
    for (label, definition) in [("Kinds", &by_kind), ("Again", &by_kind), ("Money", &price)] {
        ids.push(u.ok("root", "POST", "reports", Some(json!({ "label": label, "shared": true, "definition": definition }))).await["id"].clone());
    }
    let page = |n: usize| home(json!([section(&format!("Page {n}"), json!([{ "report_id": ids[n] }]))]));
    let mut apps = Vec::new();
    for (label, audience) in [("Desk", "everyone"), ("Back office", "admins")] {
        let body = json!({ "label": label, "audience": audience, "tabs": [{ "type": "object", "name": "gizmo" }] });
        apps.push(u.ok("root", "POST", "apps", Some(body)).await["id"].as_str().unwrap().to_string());
    }
    let (desk, office) = (format!("?app={}", apps[0]), format!("?app={}", apps[1]));
    let seen = async |who: &str, whose: &str| {
        let answer = u.ok(who, "GET", &format!("home{whose}"), None).await;
        (answer["page"]["regions"]["main"][0]["label"].as_str().unwrap_or("nothing").to_string(), answer["common"] == true)
    };
    let common = |label: &str| (label.to_string(), true);
    let own = |label: &str| (label.to_string(), false);

    u.ok("root", "PUT", &format!("home/setup{desk}"), page(1)).await;
    assert_eq!((seen("dana", &desk).await, seen("dana", "").await), (own("Page 1"), common("nothing")));
    u.ok("root", "PUT", "home/setup", page(0)).await;
    u.ok("root", "PUT", &format!("home/setup{office}"), page(1)).await;
    assert_eq!((seen("dana", &desk).await, seen("dana", "").await), (own("Page 1"), common("Page 0")));
    assert_eq!(seen("root", &office).await, own("Page 1"));
    assert_eq!(seen("dana", &office).await, common("Page 0"), "the app is not hers");
    assert_eq!(seen("dana", "?app=nothing").await, common("Page 0"));
    // Замена меняет только свою; на ней Dana не видит ничего — остаётся общая.
    u.ok("root", "PUT", &format!("home/setup{desk}"), page(2)).await;
    assert_eq!((seen("root", &desk).await, seen("dana", &desk).await), (own("Page 2"), common("Page 0")));
    assert_eq!(u.ok("root", "GET", &format!("apps/{}", apps[0]), None).await["has_home"], true);
    u.ok("root", "DELETE", &format!("home/setup{desk}"), None).await;
    assert_eq!(u.ok("root", "GET", &format!("home/setup{desk}"), None).await, json!({ "home": null }));
    assert_eq!((seen("root", &desk).await, seen("root", &office).await), (common("Page 0"), own("Page 1")));
    // С приложением уходит его страница, общая остаётся.
    u.ok("root", "DELETE", &format!("apps/{}", apps[1]), None).await;
    assert_eq!(seen("root", &office).await, common("Page 0"));
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.home_page").fetch_one(&db).await.unwrap();
    assert_eq!(left, 1);
    for method in ["GET", "PUT", "DELETE"] {
        assert_eq!(u.refused("root", method, &format!("home/setup{office}"), (method == "PUT").then(|| page(0).unwrap())).await.0, "not_found");
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_home_page_that_makes_no_sense_is_refused(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    gizmo(&u).await;
    let mut ids = Vec::new();
    for n in 0..21 {
        let body = json!({ "label": format!("r{n}"), "shared": true, "definition": report(json!({ "field": "kind" }), count()) });
        ids.push(u.ok("root", "POST", "reports", Some(body)).await["id"].clone());
    }
    let goal = |goal: &str| json!([section("s", json!([{ "report_id": ids[0], "goal": goal }]))]);
    let all = |ids: &[Value]| json!([section("s", ids.iter().map(|id| json!({ "report_id": id })).collect())]);
    let tabs = |tabs: Value| json!([{ "type": "tabs", "default": null, "tabs": tabs }]);
    let plain = json!([section("s", json!([]))]);
    let nested = tabs(json!([tab("a", tabs(json!([tab("b", plain.clone())])))]));
    for (main, says, field) in [
        (json!([]), "at least one block", Value::Null),
        (json!([section(" ", json!([]))]), "section 1: the name", Value::Null),
        (json!([{ "type": "section", "label": "s", "columns": 4, "charts": [] }]), "from 1 to 3", Value::Null),
        (goal("0"), "goal", ids[0].clone()),
        (goal("many"), "goal", ids[0].clone()),
        (all(&[ids[0].clone(), ids[0].clone()]), "twice", ids[0].clone()),
        (all(&ids), "at most 20", Value::Null),
        (tabs(json!([])), "1 to 20 tabs", Value::Null),
        (tabs(json!([tab("a", json!([]))])), "no sections", Value::Null),
        (tabs(json!([tab("a", plain.clone()), tab("a", plain.clone())])), "twice", Value::Null),
        (tabs(json!([tab("Not an id", plain.clone())])), "tab id", Value::Null),
        (nested, "cannot be placed on a tab", Value::Null),
        (vec![section("s", json!([])); 51].into(), "at most 50 sections", Value::Null),
        ((0..11).map(|n| tabs(json!([tab(&format!("t{n}"), plain.clone())]))[0].clone()).collect(), "at most 10 sets", Value::Null),
        (json!([{ "type": "tabs", "default": "b", "tabs": [tab("a", plain.clone())] }]), "default tab", Value::Null),
    ] {
        let (status, answer) = u.call_in("UTC", "root", "PUT", "home/setup", home(main.clone())).await;
        assert_eq!((status, &answer["error"]["code"]), (StatusCode::BAD_REQUEST, &json!("validation_failed")), "{main} {answer}");
        assert!(answer["error"]["message"].as_str().unwrap().contains(says), "{says}: {answer}");
        assert_eq!(answer["error"]["field"], field, "{answer}");
    }
    for (template, region) in [("one_column", "side"), ("three_columns", "main")] {
        let body = json!({ "page": { "template": template, "regions": { region: plain } } });
        assert_eq!(u.refused("root", "PUT", "home/setup", Some(body)).await.0, "validation_failed");
    }
    assert_eq!(u.ok("root", "GET", "home/setup", None).await, json!({ "home": null }));
    let full = u.ok("root", "PUT", "home/setup", home(all(&ids[..20]))).await;
    assert_eq!(full["home"]["page"]["regions"]["main"][0]["charts"].as_array().unwrap().len(), 20);
}

// ---------------------------------------------------------------------------
// Прогноз продаж (MC-49, `docs/sales-forecast.md`)
// ---------------------------------------------------------------------------

/// Прайс-лист с ценой 1: сумма сделки — её количество.
async fn price_of_one(u: &Crm) -> (String, String) {
    let book = u.create("root", "pricebook", json!({ "name": "Ones" })).await;
    let product = u.create("root", "product", json!({ "name": "Unit" })).await;
    let entry = u
        .create("root", "pricebook_entry", json!({ "pricebook_id": book, "product_id": product, "unit_price": "1" }))
        .await;
    (book, entry)
}

async fn deal(u: &Crm, prices: &(String, String), owner: &str, date: &str, stage: &str, amount: i64) -> String {
    let body = json!({ "name": format!("{owner} {date} {stage}"), "owner_id": u.ids[owner], "close_date": date, "stage": stage, "pricebook_id": prices.0 });
    let id = u.create("root", "opportunity", body).await;
    u.create("root", "opportunity_product", json!({ "opportunity_id": id, "pricebook_entry_id": prices.1, "quantity": amount })).await;
    id
}

async fn plans(u: &Crm, year: i32, changes: &[(&str, &str, Option<&str>)]) -> Value {
    let changes: Vec<Value> =
        changes.iter().map(|(who, month, amount)| json!({ "user_id": u.ids[*who], "month": month, "amount": amount })).collect();
    u.ok("root", "PUT", "sales-plans", Some(json!({ "year": year, "changes": changes }))).await
}

async fn manager(u: &Crm, who: &str, manager: &str) {
    let user = format!("records/app_user/{}", u.ids[who]);
    u.ok("root", "PATCH", &user, Some(json!({ "manager_id": u.ids[manager] }))).await;
}

/// План, выиграно, commit, best case, pipeline, ожидается.
fn cell(cell: &Value) -> String {
    ["plan", "closed", "commit", "best_case", "pipeline", "expected"]
        .map(|key| cell[key].as_str().map_or("-", |text| text.trim_end_matches(".00")).to_string())
        .join(" ")
}

/// Люди ответа: «имя и глубина: итоги первого отрезка».
fn people(answer: &Value) -> Vec<String> {
    answer["people"].as_array().unwrap().iter()
        .map(|p| format!("{}{}: {}", p["name"].as_str().unwrap(), p["depth"], cell(&p["cells"][0])))
        .collect()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_forecast_adds_up_teams_and_their_plans(db: PgPool) {
    let u = Crm::new(&db, &["root", "max", "ann", "bob", "zoe"]).await;
    manager(&u, "ann", "max").await;
    manager(&u, "bob", "ann").await;
    let prices = price_of_one(&u).await;
    for (owner, date, stage, amount) in [
        ("ann", "2027-01-01", "Closed Won", 100),
        ("ann", "2027-03-31", "Prospecting", 50),
        ("bob", "2027-02-10", "Negotiation/Review", 200),
        ("bob", "2027-02-11", "Proposal/Price Quote", 40),
        ("bob", "2027-02-12", "Closed Lost", 999),
        ("max", "2027-01-05", "Closed Won", 7),
        ("zoe", "2027-01-06", "Closed Won", 1000),
        // Мимо квартала — с обеих сторон.
        ("ann", "2026-12-31", "Closed Won", 5000),
        ("ann", "2027-04-01", "Closed Won", 3000),
    ] {
        deal(&u, &prices, owner, date, stage, amount).await;
    }
    let omitted = deal(&u, &prices, "bob", "2027-02-13", "Prospecting", 777).await;
    u.ok("root", "PATCH", &format!("records/opportunity/{omitted}"), Some(json!({ "forecast_category": "Omitted" }))).await;
    // У Ann план свой только на январь: февраль складывается из плана Bob.
    plans(&u, 2027, &[
        ("ann", "2027-01-01", Some("300")),
        ("bob", "2027-01-01", Some("120")),
        ("bob", "2027-02-01", Some("80.50")),
        ("bob", "2027-04-01", Some("9")),
        ("zoe", "2027-03-01", Some("1000")),
    ]).await;

    let quarter = "forecast?by=quarter&from=2027-02-15&count=2";
    let all = u.ok("root", "GET", quarter, None).await;
    assert_eq!(all["periods"], json!([{ "start": "2027-01-01", "end": "2027-04-01" }, { "start": "2027-04-01", "end": "2027-07-01" }]));
    assert_eq!(people(&all), [
        "max0: 380.50 107 200 40 50 322",
        "ann1: 380.50 100 200 40 50 315",
        "bob2: 200.50 0 200 40 0 210",
        "zoe0: 1000 1000 0 0 0 1000",
    ]);
    assert_eq!(cell(&all["total"][0]), "1380.50 1107 200 40 50 1322");
    assert_eq!(cell(&all["total"][1]), "9 3000 0 0 0 3000");
    let own = |who: usize| cell(&all["people"][who]["own"][0]);
    assert_eq!((own(0), own(1)), ("- 7 0 0 0 7".to_string(), "- 100 0 0 50 105".to_string()));
    assert_eq!(all["people"][2].get("own"), None, "Bob has no team");
    let stages: Vec<String> = all["stages"].as_array().unwrap().iter()
        .map(|s| format!("{} {} {} {} {}", s["period"], s["stage"].as_str().unwrap(), s["type"].as_str().unwrap(), s["amount"].as_str().unwrap(), s["expected"].as_str().unwrap()))
        .collect();
    assert_eq!(stages, [
        "0 Prospecting open 50.00 5.00",
        "0 Proposal/Price Quote open 40.00 30.00",
        "0 Negotiation/Review open 200.00 180.00",
        "0 Closed Won won 1107.00 1107.00",
        "1 Closed Won won 3000.00 3000.00",
    ]);

    // Руководитель видит себя и свою команду, хотя сделки у всех открыты всем; чужого человека для него нет.
    let team = u.ok("ann", "GET", quarter, None).await;
    assert_eq!(people(&team), ["ann0: 380.50 100 200 40 50 315", "bob1: 200.50 0 200 40 0 210"]);
    assert_eq!(cell(&team["total"][0]), "380.50 100 200 40 50 315");
    let of = |who: &str| format!("{quarter}&user={}", u.ids[who]);
    assert_eq!(people(&u.ok("ann", "GET", &of("bob"), None).await), ["bob0: 200.50 0 200 40 0 210"]);
    assert_eq!(u.refused("ann", "GET", &of("max"), None).await.0, "not_found");
    assert_eq!(people(&u.ok("bob", "GET", "forecast?by=month&from=2027-02-01&count=1", None).await), ["bob0: 80.50 0 200 40 0 210"]);
    assert_eq!(people(&u.ok("root", "GET", "forecast?by=year&from=2027-07-07&count=1", None).await)[1], "ann1: 389.50 3100 200 40 50 3315");

    // Закрытую для него сделку подчинённого руководитель не считает и здесь: доступ тот же, что у списка.
    u.role("ann", json!({ "opportunity": { "read": true } }), json!({ "opportunity": { "probability": "read" } })).await;
    let answer = u.call_in("UTC", "ann", "GET", quarter, None).await;
    assert_eq!(answer.0, StatusCode::FORBIDDEN, "the amounts are hidden from the role: {}", answer.1);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn plans_are_set_by_an_administrator(db: PgPool) {
    let u = Crm::new(&db, &["root", "ann", "bob"]).await;
    let saved = plans(&u, 2027, &[("ann", "2027-01-01", Some("10.5")), ("ann", "2027-02-01", Some("0")), ("bob", "2027-12-01", Some("7"))]).await;
    let months = |answer: &Value| -> Vec<(String, Value)> {
        answer["people"].as_array().unwrap().iter().map(|p| (p["name"].as_str().unwrap().to_string(), p["months"].clone())).collect()
    };
    let expected = vec![
        ("ann".to_string(), json!({ "2027-01-01": "10.50", "2027-02-01": "0.00" })),
        ("bob".to_string(), json!({ "2027-12-01": "7.00" })),
        ("root".to_string(), json!({})),
    ];
    assert_eq!(months(&saved), expected);
    let next = plans(&u, 2027, &[("ann", "2027-02-01", None), ("ann", "2027-01-01", Some("11"))]).await;
    assert_eq!(months(&next)[0].1, json!({ "2027-01-01": "11.00" }));
    assert_eq!(months(&next)[1], expected[1], "the plans that are not named stay");
    assert_eq!(months(&u.ok("root", "GET", "sales-plans?year=2028", None).await)[1].1, json!({}));

    // Отключённый руководитель посередине остаётся в ответе: без него планы сложились бы иначе, чем в прогнозе.
    manager(&u, "ann", "bob").await;
    manager(&u, "bob", "root").await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["bob"]), Some(json!({ "is_active": false }))).await;
    let answer = u.ok("root", "GET", "sales-plans?year=2028", None).await;
    let shown: Vec<_> = answer["people"].as_array().unwrap().iter().map(|p| (p["name"].as_str().unwrap(), p["active"].as_bool().unwrap())).collect();
    assert_eq!(shown, [("ann", true), ("bob", false), ("root", true)]);

    let one = |month: &str, amount: &str| Some(json!({ "year": 2027, "changes": [{ "user_id": u.ids["ann"], "month": month, "amount": amount }] }));
    for (body, field) in [
        (one("2027-01-02", "1"), "month"),
        (one("2028-01-01", "1"), "month"),
        (one("2027-01-01", "-1"), "amount"),
        (one("2027-01-01", "1.001"), "amount"),
        (one("2027-01-01", "10000000000000000"), "amount"),
        (one("2027-01-01", "much"), "amount"),
        (Some(json!({ "year": 1999, "changes": [] })), "year"),
        (Some(json!({ "year": 2027, "changes": [{ "user_id": "nobody", "month": "2027-01-01", "amount": "1" }] })), "user_id"),
        (Some(json!({ "year": 2027, "changes": [{ "user_id": u.ids["ann"], "month": "2027-01-01", "amount": "1" }, { "user_id": u.ids["ann"], "month": "2027-01-01", "amount": null }] })), "changes"),
    ] {
        assert_eq!(u.refused("root", "PUT", "sales-plans", body.clone()).await, ("validation_failed".into(), json!(field)), "{body:?}");
    }
    for query in ["by=month&from=2027-02-30&count=1", "by=month&from=2027-01-01&count=25", "by=month&from=2027-01-01&count=0"] {
        let (status, _) = u.call_in("UTC", "root", "GET", &format!("forecast?{query}"), None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{query}");
    }
    assert_eq!(u.refused("ann", "GET", "sales-plans?year=2027", None).await.0, "forbidden");
    assert_eq!(u.refused("ann", "PUT", "sales-plans", one("2027-01-01", "1")).await.0, "forbidden");
}

/// Месяц без курса убирает план только у того, у кого он на этот месяц есть, и у тех, в чью сумму он входит. План рядом с числом не о
/// деньгах — в валюте компании, и она названа.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_plan_without_a_rate_hides_no_other(db: PgPool) {
    let u = Crm::new(&db, &["root", "max", "ann", "bob", "eve"]).await;
    for who in ["ann", "bob"] {
        manager(&u, who, "max").await;
    }
    let rates = json!([{ "currency": "EUR", "date": "2027-02-01", "rate": "2" }]);
    u.ok("root", "POST", "exchange-rates", Some(json!({ "action": "set", "rates": rates }))).await;
    plans(&u, 2027, &[("ann", "2027-01-01", Some("10")), ("ann", "2027-02-01", Some("20")), ("bob", "2027-02-01", Some("30"))]).await;
    let asked = async |by: &str| u.ok("root", "GET", &format!("forecast?by={by}&from=2027-01-01&count=2&currency=EUR"), None).await;
    let seen = |answer: &Value| -> Vec<String> {
        let row = |name: &Value, cells: &Value| {
            let cells = cells.as_array().unwrap().iter().map(|c| format!("{}{}", c["plan"].as_str().unwrap_or("-"), if c["plan_without_rate"] == true { "!" } else { "" }));
            format!("{} {}", name.as_str().unwrap(), cells.collect::<Vec<_>>().join(" "))
        };
        let people = answer["people"].as_array().unwrap().iter().map(|p| row(&p["name"], &p["cells"]));
        people.chain([row(&json!("total"), &answer["total"])]).collect()
    };
    // Кварталы: второй — пустой, планов на него нет. Eve не продаёт.
    assert_eq!(seen(&asked("quarter").await), ["max -! -", "ann -! -", "bob 15.00 -", "total -! -"]);
    let months = asked("month").await;
    assert_eq!(seen(&months), ["max -! 25.00", "ann -! 10.00", "bob - 15.00", "total -! 25.00"]);
    assert_eq!(months["plans_without_rate"], json!(["2027-01-01"]));
    // Свой план руководителя важнее планов команды — и там, где курса нет только на них.
    plans(&u, 2027, &[("max", "2027-02-01", Some("100"))]).await;
    assert_eq!(seen(&asked("month").await)[0], "max -! 50.00");

    let field = json!({ "name": "hours", "type": "decimal", "label": "Hours", "precision": 10, "scale": 2 });
    u.ok("root", "POST", "objects/opportunity/fields", Some(field)).await;
    for (field, currency, plan) in [("hours", "USD", json!({ "2027-01-01": "10.00", "2027-02-01": "100.00" })), ("amount", "EUR", json!({ "2027-02-01": "50.00" }))] {
        let report = json!({
            "object": "opportunity", "chart": "bar", "measure": { "function": "sum", "field": field }, "group": { "field": "close_date", "by": "month" }, "plan": true,
            "filter": { "conditions": [] },
        });
        let deal = json!({ "name": field, "owner_id": u.ids["ann"], "close_date": "2027-01-05", "stage": "Prospecting" });
        u.create("root", "opportunity", deal).await;
        let late = json!({ "name": field, "owner_id": u.ids["ann"], "close_date": "2027-02-05", "stage": "Prospecting" });
        u.create("root", "opportunity", late).await;
        let answer = u.ok("root", "POST", "reports/run?currency=EUR", Some(report)).await;
        assert_eq!((&answer["plan_currency"], &answer["plan"]), (&json!(currency), &plan), "{field}");
    }
}

/// Сделки — по курсу дня закрытия, планы — по курсу последнего дня месяца; без курса сумма в итог не входит, и об этом сказано.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_forecast_is_in_one_currency(db: PgPool) {
    let u = Crm::new(&db, &["root", "ann"]).await;
    let dollars = price_of_one(&u).await;
    let in_currency = async |code: &str| {
        let prices = price_of_one(&u).await;
        u.ok("root", "PATCH", &format!("records/pricebook/{}", prices.0), Some(json!({ "currency": code }))).await;
        prices
    };
    let (euros, pounds) = (in_currency("EUR").await, in_currency("GBP").await);
    let rates = json!([{ "currency": "EUR", "date": "2027-01-01", "rate": "1.1" }, { "currency": "EUR", "date": "2027-02-01", "rate": "1.25" }]);
    u.ok("root", "POST", "exchange-rates", Some(json!({ "action": "set", "rates": rates }))).await;
    deal(&u, &euros, "ann", "2027-01-31", "Closed Won", 100).await;
    deal(&u, &euros, "ann", "2027-02-01", "Closed Won", 100).await;
    deal(&u, &dollars, "ann", "2027-02-01", "Closed Won", 10).await;
    let pound = deal(&u, &pounds, "ann", "2027-02-01", "Closed Won", 40).await;
    // Сделке без суммы курс не нужен.
    u.create("root", "opportunity", json!({ "name": "Empty", "owner_id": u.ids["ann"], "close_date": "2027-02-01", "stage": "Prospecting", "pricebook_id": pounds.0 })).await;
    plans(&u, 2027, &[("ann", "2027-01-01", Some("250")), ("ann", "2027-02-01", Some("250"))]).await;
    assert_eq!(u.ok("root", "GET", &format!("records/opportunity/{pound}"), None).await["currency"], "GBP");

    let quarter = "forecast?by=quarter&from=2027-01-01&count=1";
    let seen = |answer: &Value| (cell(&answer["total"][0]), answer["total"][0]["count"].clone(), answer["currency"].clone());
    let all = u.ok("ann", "GET", quarter, None).await;
    assert_eq!(seen(&all), ("500 245 0 0 0 245".into(), json!(4), json!("USD")));
    assert_eq!((&all["left_out"], &all["plans_without_rate"]), (&json!([{ "currency": "GBP", "count": 1, "first_rate": null }]), &json!([])));
    // Своя валюта смотрящего; валюту можно назвать и прямо.
    u.ok("ann", "PUT", "me/currency", Some(json!({ "currency": "EUR" }))).await;
    let own = u.ok("ann", "GET", quarter, None).await;
    // План: 250/1.1 + 250/1.25 — в январе курс ещё прежний; сделки: 100 + 100 + 10/1.25.
    assert_eq!(seen(&own), ("427.27 208 0 0 0 208".into(), json!(4), json!("EUR")));
    assert_eq!(seen(&u.ok("ann", "GET", &format!("{quarter}&currency=USD"), None).await), seen(&all));
    // На фунт курса нет ни на один день: не показать ни планов, ни чужих сделок.
    let blind = u.ok("ann", "GET", &format!("{quarter}&currency=GBP"), None).await;
    assert_eq!(seen(&blind), ("- 40 0 0 0 40".into(), json!(2), json!("GBP")));
    assert_eq!((&blind["left_out"], &blind["plans_without_rate"]), (&json!([{ "currency": "GBP", "count": 3, "first_rate": null }]), &json!(["2027-01-01", "2027-02-01"])));
    assert_eq!(u.refused("ann", "GET", &format!("{quarter}&currency=XXX"), None).await, ("validation_failed".into(), json!("currency")));
}

/// Валюта сделки — основной квоты, без неё — прайс-листа; руками её не поставить.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_deal_has_the_currency_of_its_prices(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    let (first, second) = (price_of_one(&u).await, price_of_one(&u).await);
    let set = async |book: &str, code: &str| drop(u.ok("root", "PATCH", &format!("records/pricebook/{book}"), Some(json!({ "currency": code }))).await);
    set(&second.0, "EUR").await;
    let deal = u.create("root", "opportunity", json!({ "name": "D", "close_date": "2027-01-01", "stage": "Prospecting" })).await;
    let path = format!("records/opportunity/{deal}");
    let currency = async || u.ok("root", "GET", &path, None).await["currency"].clone();
    assert_eq!(currency().await, Value::Null, "nothing is priced yet");
    u.ok("root", "PATCH", &path, Some(json!({ "pricebook_id": first.0 }))).await;
    assert_eq!(currency().await, "USD");
    set(&first.0, "GBP").await;
    assert_eq!(currency().await, "GBP");
    let quote = u.create("root", "quote", json!({ "opportunity_id": deal, "pricebook_id": second.0, "is_primary": true })).await;
    assert_eq!(currency().await, "EUR");
    set(&first.0, "PLN").await;
    assert_eq!(currency().await, "EUR", "the price book of the deal is not the one it is sold by");
    set(&second.0, "UAH").await;
    assert_eq!(currency().await, "UAH");
    let quote = format!("records/quote/{quote}");
    assert!(u.call_in("UTC", "root", "DELETE", &quote, None).await.0.is_success());
    assert_eq!(currency().await, "PLN");
    assert!(u.call_in("UTC", "root", "POST", &format!("{quote}/undelete"), None).await.0.is_success());
    assert_eq!(currency().await, "UAH");
    u.ok("root", "PATCH", &quote, Some(json!({ "is_primary": false }))).await;
    assert_eq!(currency().await, "PLN");
    // Цена продукта бывает и не из прайс-листа сделки: сумма — в её валюте. Вторую валюту рядом не положить.
    let products = async |entry: &str| u.call_in("UTC", "root", "POST", "records/opportunity_product", Some(json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": 5 }))).await;
    let (status, product) = products(&second.1).await;
    assert_eq!((status, currency().await), (StatusCode::CREATED, json!("UAH")));
    let (status, refusal) = products(&first.1).await;
    assert_eq!((status, &refusal["error"]["field"]), (StatusCode::BAD_REQUEST, &json!("pricebook_entry_id")), "{refusal}");
    let third = price_of_one(&u).await;
    u.ok("root", "PATCH", &path, Some(json!({ "pricebook_id": third.0 }))).await;
    assert_eq!(currency().await, "UAH", "the products are still in hryvnias");
    // Неверную валюту прайс-листа исправляют и под продуктами: числа сделок остаются.
    set(&second.0, "EUR").await;
    assert_eq!((currency().await, u.ok("root", "GET", &path, None).await["amount"].clone()), (json!("EUR"), json!(5.0)));
    let fourth = price_of_one(&u).await;
    set(&fourth.0, "EUR").await;
    let (status, other) = products(&fourth.1).await;
    assert_eq!(status, StatusCode::CREATED);
    let change = u.refused("root", "PATCH", &format!("records/pricebook/{}", second.0), Some(json!({ "currency": "UAH" }))).await;
    assert_eq!(change.1, "currency", "the other product is still in euros");
    // И пока сделка в корзине: вернётся она вместе с продуктами.
    assert!(u.call_in("UTC", "root", "DELETE", &path, None).await.0.is_success());
    u.refused("root", "PATCH", &format!("records/pricebook/{}", second.0), Some(json!({ "currency": "UAH" }))).await;
    assert!(u.call_in("UTC", "root", "POST", &format!("{path}/undelete"), None).await.0.is_success());
    assert!(u.call_in("UTC", "root", "DELETE", &format!("records/opportunity_product/{}", other["id"].as_str().unwrap()), None).await.0.is_success());
    set(&second.0, "UAH").await;
    // Из корзины сделка возвращается со своими продуктами и их валютой.
    assert!(u.call_in("UTC", "root", "DELETE", &path, None).await.0.is_success());
    assert!(u.call_in("UTC", "root", "POST", &format!("{path}/undelete"), None).await.0.is_success());
    assert_eq!(currency().await, "UAH");
    let product = format!("records/opportunity_product/{}", product["id"].as_str().unwrap());
    assert!(u.call_in("UTC", "root", "DELETE", &product, None).await.0.is_success());
    assert_eq!(currency().await, "USD", "no products: the price book of the deal");
    let (status, _) = u.call_in("UTC", "root", "PATCH", &path, Some(json!({ "currency": "USD" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_report_shows_the_forecast_and_the_plan(db: PgPool) {
    let u = Crm::new(&db, &["root", "ann", "zoe"]).await;
    let prices = price_of_one(&u).await;
    // Закреплённые даты — в прошлом: «этот» и «прошлый» год до них не дойдут.
    deal(&u, &prices, "ann", "2001-01-10", "Prospecting", 100).await;
    deal(&u, &prices, "ann", "2001-05-10", "Value Proposition", 30).await;
    deal(&u, &prices, "zoe", "2001-05-11", "Closed Won", 8).await;
    plans(&u, 2001, &[("ann", "2001-01-01", Some("50")), ("ann", "2001-03-01", Some("5")), ("zoe", "2001-05-01", Some("20"))]).await;

    let funnel = json!({
        "object": "opportunity", "chart": "funnel", "measure": { "function": "sum", "field": "amount" },
        "compare": { "function": "sum", "field": "expected_revenue" }, "group": { "field": "stage" }, "limit": 2,
    });
    let result = u.run("ann", funnel.clone()).await;
    let pair = |v: &Value| (v["value"].as_str().unwrap().to_string(), v["compare"].as_str().unwrap().to_string());
    assert_eq!(result["groups"].as_array().unwrap().iter().map(pair).collect::<Vec<_>>(), [("100.00".into(), "10.00".into()), ("30.00".into(), "15.00".into())]);
    assert_eq!((pair(&result["total"]), pair(&result["rest"])), (("138.00".into(), "33.00".into()), ("8.00".into(), "8.00".into())));
    assert_eq!(result.get("plan"), None);

    let bars = |more: Value| with(json!({
        "object": "opportunity", "chart": "bar", "measure": { "function": "sum", "field": "amount" },
        "group": { "field": "close_date", "by": "quarter" }, "plan": true,
    }), more);
    // План — смотрящего и его команды, у администратора — всех.
    assert_eq!(u.run("root", bars(json!({}))).await["plan"], json!({ "2001-01-01": "55.00", "2001-04-01": "20.00" }));
    let split = u.run("ann", bars(json!({ "split": { "field": "forecast_category" } }))).await;
    assert_eq!((&split["plan"], split["series"].as_array().unwrap().len()), (&json!({ "2001-01-01": "55.00" }), 2));

    // Одно число — за период из условия.
    let year = |delta: i32| {
        let period = ["last_year", "this_year", "next_year"][(delta + 1) as usize];
        json!({ "chart": "number", "group": null, "filter": { "conditions": [{ "field": "close_date", "op": "eq", "value": period }, { "field": "is_won", "op": "eq", "value": true }] } })
    };
    let now: i32 = sqlx::query_scalar("SELECT extract(year FROM now() AT TIME ZONE 'UTC')::int").fetch_one(&db).await.unwrap();
    plans(&u, now, &[("ann", &format!("{now}-01-01"), Some("1")), ("ann", &format!("{now}-12-01"), Some("2"))]).await;
    plans(&u, now - 1, &[("ann", &format!("{}-12-01", now - 1), Some("4"))]).await;
    assert_eq!(u.run("ann", bars(year(0))).await["plan"], json!("3.00"));
    assert_eq!(u.run("ann", bars(year(-1))).await["plan"], json!("4.00"));
    assert_eq!(u.run("zoe", bars(year(-1))).await["plan"], Value::Null);

    // Период назван — план за весь него, и за месяцы без сделок; не назван — между первой и последней сделкой.
    let this_year = json!({ "group": { "field": "close_date", "by": "year" }, "filter": { "conditions": [{ "field": "close_date", "op": "eq", "value": "last_year" }] } });
    assert_eq!(u.run("ann", bars(this_year)).await["plan"], json!({ format!("{}-01-01", now - 1): "4.00" }));
    plans(&u, 2006, &[("ann", "2006-01-01", Some("9"))]).await;
    assert_eq!(u.run("ann", bars(json!({}))).await["plan"], json!({ "2001-01-01": "55.00" }));

    // Второе число и план хранятся в отчёте; поле второго числа закрывает отчёт, как и поле первого.
    let body = json!({ "label": "Funnel", "shared": true, "definition": funnel });
    let id = u.ok("root", "POST", "reports", Some(body)).await["id"].as_str().unwrap().to_string();
    assert_eq!(u.ok("ann", "GET", &format!("reports/{id}"), None).await["definition"]["compare"]["field"], "expected_revenue");
    u.role("ann", json!({ "opportunity": { "read": true } }), json!({ "opportunity": { "amount": "read" } })).await;
    assert_eq!(u.ok("ann", "GET", &format!("reports/{id}"), None).await["available"], false);

    let period = |by: &str| json!({ "group": { "field": "close_date", "by": by } });
    for (definition, field) in [
        (with(funnel.clone(), json!({ "compare": { "function": "avg", "field": "amount" } })), "compare"),
        (with(funnel.clone(), json!({ "compare": { "function": "sum" } })), "compare"),
        (with(funnel.clone(), json!({ "chart": "pie" })), "compare"),
        (with(funnel.clone(), json!({ "chart": "bar", "split": { "field": "type" } })), "compare"),
        (with(funnel.clone(), json!({ "plan": true })), "plan"),
        (bars(period("week")), "plan"),
        (bars(json!({ "group": { "field": "created_date", "by": "month" } })), "plan"),
        (bars(json!({ "measure": { "function": "avg", "field": "amount" } })), "plan"),
        (bars(json!({ "chart": "number", "group": null })), "plan"),
        (bars(json!({ "chart": "number", "group": null, "filter": { "conditions": [{ "field": "close_date", "op": "eq", "value": "this_week" }] } })), "plan"),
        (bars(json!({ "chart": "number", "group": null, "filter": { "logic": "or", "conditions": [{ "field": "close_date", "op": "eq", "value": "this_year" }, { "field": "is_won", "op": "eq", "value": true }] } })), "plan"),
        (bars(json!({ "object": "quote" })), "plan"),
    ] {
        assert_eq!(u.refused("root", "POST", "reports/run", Some(definition.clone())).await, ("invalid_report".into(), json!(field)), "{definition}");
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_report_is_in_one_currency(db: PgPool) {
    let u = Crm::new(&db, &["root", "ann"]).await;
    let rate = |currency: &str, date: &str, rate: &str| json!({ "currency": currency, "date": date, "rate": rate });
    let rates = [rate("EUR", "2001-01-01", "2"), rate("EUR", "2001-02-01", "4"), rate("UAH", "2001-01-01", "0.03")];
    u.ok("root", "POST", "exchange-rates", Some(json!({ "action": "set", "rates": rates }))).await;
    u.ok("ann", "PUT", "me/currency", Some(json!({ "currency": "EUR" }))).await;

    let mut deals = Vec::new();
    for (currency, date, amount) in [("USD", "2001-01-10", 100), ("EUR", "2001-02-10", 10), ("UAH", "2001-02-11", 50), ("GBP", "2001-02-12", 7), ("EUR", "2000-12-31", 3)] {
        let book = u.create("root", "pricebook", json!({ "name": format!("{currency} {date}"), "currency": currency })).await;
        let product = u.create("root", "product", json!({ "name": "Unit" })).await;
        let price = json!({ "pricebook_id": book, "product_id": product, "unit_price": "1" });
        let entry = u.create("root", "pricebook_entry", price).await;
        deals.push(deal(&u, &(book, entry), "ann", date, "Prospecting", amount).await);
    }
    let asked = async |who: &str, query: &str, definition: Value| u.ok(who, "POST", &format!("reports/run{query}"), Some(definition)).await;
    let one = |object: &str, function: &str, field: &str| json!({ "object": object, "chart": "number", "measure": { "function": function, "field": field } });
    let shown = |result: &Value| format!("{} {}", result["total"]["value"].as_str().unwrap_or("-"), result["currency"].as_str().unwrap_or("-"));
    let left = json!([{ "currency": "EUR", "count": 1, "first_rate": "2001-01-01" }, { "currency": "GBP", "count": 1, "first_rate": null }]);

    // 100 / 2 + 10 + 50 · 0,03 / 4 + 3 = 63,375; фунту пересчитаться не по чему, а евро курс не нужен.
    let sum = one("opportunity", "sum", "amount");
    let own = u.run("ann", sum.clone()).await;
    assert_eq!((shown(&own), &own["left_out"], &own["total"]["count"]), ("63.38 EUR".into(), &json!([{ "currency": "GBP", "count": 1, "first_rate": null }]), &json!(5)));
    assert_eq!((&own["own_currency"], &own["company_currency"]), (&json!("EUR"), &json!("USD")));
    assert_eq!((&own["company_rate"], &own["converted"]), (&json!("0.25"), &json!(true)));
    let company = asked("ann", "?currency=USD", sum.clone()).await;
    assert_eq!((shown(&company), &company["company_rate"], &company["left_out"]), ("141.50 USD".into(), &json!("1"), &left));
    let pounds = asked("root", "?currency=GBP", sum.clone()).await;
    assert_eq!((shown(&pounds), &pounds["company_rate"], &pounds["converted"]), ("7.00 GBP".into(), &Value::Null, &json!(false)));
    assert_eq!(pounds["left_out"], json!([{ "currency": "EUR", "count": 1, "first_rate": "2001-01-01" }, { "currency": "GBP", "count": 3, "first_rate": null }]));
    assert_eq!(shown(&u.run("root", sum.clone()).await), "141.50 USD");
    assert_eq!(u.refused("ann", "POST", "reports/run?currency=XXX", Some(sum.clone())).await, ("validation_failed".into(), json!("currency")));
    let of = async |function: &str| shown(&u.run("root", one("opportunity", function, "amount")).await);
    assert_eq!((of("min").await, of("max").await, of("avg").await), ("1.50 USD".into(), "100.00 USD".into(), "47.166667 USD".into()));

    // Группа, где считать нечего, пуста, а не равна нулю; остальные группы и второе число — по тем же курсам.
    let months = with(sum.clone(), json!({
        "chart": "bar", "group": { "field": "close_date", "by": "month" }, "compare": { "function": "sum", "field": "expected_revenue" }, "plan": true,
    }));
    plans(&u, 2000, &[("ann", "2000-12-01", Some("9"))]).await;
    plans(&u, 2001, &[("ann", "2001-01-01", Some("30")), ("ann", "2001-02-01", Some("80"))]).await;
    let quarters = with(months.clone(), json!({ "group": { "field": "close_date", "by": "year" } }));
    let bars = u.run("ann", months.clone()).await;
    let pairs = |r: &Value| -> Vec<Value> { r["groups"].as_array().unwrap().iter().map(|g| json!([g["key"], g["value"], g["compare"]])).collect() };
    assert_eq!(json!(pairs(&bars)), json!([["2000-12-01", "3.00", "0.30"], ["2001-01-01", "50.00", "5.00"], ["2001-02-01", "10.38", "1.04"]]));
    assert_eq!((&bars["plan"], &bars["plans_without_rate"]), (&json!({ "2001-01-01": "15.00", "2001-02-01": "20.00" }), &json!(["2000-12-01"])));
    // Год, которому не хватило курса на один месяц, плана не показывает: с половиной плана процент был бы неверен.
    plans(&u, 2000, &[("ann", "2000-12-01", None)]).await;
    let early = [rate("PLN", "2001-02-01", "0.25")];
    u.ok("root", "POST", "exchange-rates", Some(json!({ "action": "set", "rates": early }))).await;
    let zlotys = asked("ann", "?currency=PLN", quarters).await;
    assert_eq!((&zlotys["plan"], &zlotys["plans_without_rate"]), (&json!({}), &json!(["2001-01-01"])));
    u.ok("root", "POST", "exchange-rates", Some(json!({ "action": "delete", "rates": [{ "currency": "PLN", "date": "2001-02-01" }] }))).await;
    plans(&u, 2000, &[("ann", "2000-12-01", Some("9"))]).await;
    // Группы, которым не хватило места, и ряды — по тем же курсам.
    let first = asked("ann", "?currency=USD", with(sum.clone(), json!({ "chart": "bar", "group": { "field": "currency" }, "split": { "field": "stage" }, "limit": 1 }))).await;
    assert_eq!(first["groups"][0]["cells"]["1"]["value"], first["groups"][0]["value"]);
    let shown_group: f64 = first["groups"][0]["value"].as_str().unwrap_or("0").parse().unwrap();
    assert_eq!(shown_group + first["rest"]["value"].as_str().unwrap().parse::<f64>().unwrap(), 141.5);

    let dollars = asked("ann", "?currency=USD", months).await;
    assert_eq!(json!(pairs(&dollars)), json!([["2000-12-01", null, null], ["2001-01-01", "100.00", "10.00"], ["2001-02-01", "41.50", "4.15"]]));
    assert_eq!(dollars["left_out"], left, "a deal without a rate counts once");
    assert_eq!(dollars["plan"], json!({ "2000-12-01": "9.00", "2001-01-01": "30.00", "2001-02-01": "80.00" }));

    // Не деньги — без пересчёта и без валюты.
    for definition in [one("opportunity", "max", "probability"), json!({ "object": "opportunity", "chart": "number", "measure": count() })] {
        let result = u.run("ann", definition).await;
        assert_eq!((result.get("currency"), result.get("left_out")), (None, None));
    }
    // Валюта — у главной записи, у записи за ссылкой, либо её нет: тогда это валюта компании по сегодняшнему курсу.
    assert_eq!(shown(&u.run("ann", one("opportunity_product", "sum", "total_price")).await), "63.38 EUR");
    assert_eq!(shown(&u.run("ann", one("opportunity_product", "sum", "opportunity_id.amount")).await), "63.38 EUR");
    assert_eq!(shown(&u.run("ann", one("pricebook_entry", "sum", "unit_price")).await), "2.26 EUR");
    u.create("ann", "account", json!({ "name": "Acme", "annual_revenue": "1000" })).await;
    assert_eq!(shown(&u.run("ann", one("account", "sum", "annual_revenue")).await), "250.00 EUR");

    // Своё число — деньги, если так сказал администратор.
    let field = |more: Value| with(json!({ "name": "fee", "type": "decimal", "label": "Fee", "precision": 10, "scale": 3 }), more);
    u.ok("root", "POST", "objects/opportunity/fields", Some(field(json!({ "money": true })))).await;
    u.ok("root", "PATCH", &format!("records/opportunity/{}", deals[1]), Some(json!({ "fee": "1.5" }))).await;
    let fee = one("opportunity", "sum", "fee");
    assert_eq!(shown(&u.run("root", fee.clone()).await), "6.000 USD");
    u.ok("root", "PATCH", "objects/opportunity/fields/fee", Some(json!({ "money": false }))).await;
    assert_eq!(shown(&u.run("root", fee.clone()).await), "1.500 -");
    // Число, которое не деньги, не пересчитано — и план рядом с ним в валюте компании.
    let planned = with(fee, json!({ "chart": "bar", "group": { "field": "close_date", "by": "month" }, "plan": true }));
    let planned = asked("root", "?currency=EUR", planned).await;
    assert_eq!((&planned["plan"]["2001-02-01"], planned.get("currency")), (&json!("80.00"), None));
    // Нулю курс не нужен.
    let body = json!({ "name": "Free", "close_date": "1999-01-01", "stage": "Prospecting" });
    let free = u.create("root", "opportunity", body).await;
    u.create("root", "opportunity_product", json!({ "opportunity_id": free, "pricebook_entry_id": price_of_one(&u).await.1, "quantity": 1, "unit_price": "0" })).await;
    let zero = with(sum.clone(), json!({ "filter": { "conditions": [{ "field": "name", "op": "eq", "value": "Free" }] } }));
    let zero = asked("root", "?currency=GBP", zero).await;
    assert_eq!((shown(&zero), &zero["left_out"]), ("0.00 GBP".into(), &json!([])));
    // Знаков у валюты больше, чем у поля, — у пересчитанного итога они посчитаны, а не дописаны нулями; без пересчёта всё как у поля.
    let whole = json!({ "name": "budget", "type": "decimal", "label": "Budget", "precision": 10, "scale": 0, "money": true });
    u.ok("root", "POST", "objects/account/fields", Some(whole)).await;
    let yen_and_dinar = "INSERT INTO crm.picklist_value (object_rel, column_name, value, label) VALUES ('crm.pricebook', 'currency', 'JPY', 'JPY'), ('crm.pricebook', 'currency', 'KWD', 'KWD')";
    sqlx::query(yen_and_dinar).execute(&db).await.unwrap();
    let rates = [rate("KWD", "2001-01-01", "3"), rate("JPY", "2001-01-01", "0.007")];
    u.ok("root", "POST", "exchange-rates", Some(json!({ "action": "set", "rates": rates }))).await;
    let rich = u.create("root", "account", json!({ "name": "Rich", "annual_revenue": "1000", "budget": "1000" })).await;
    let of_rich = |function: &str, field: &str, compare: &str| {
        let conditions = json!({ "conditions": [{ "field": "name", "op": "eq", "value": "Rich" }] });
        let measure = json!({ "function": function, "field": field });
        json!({ "object": "account", "chart": "bar", "group": { "field": "name" }, "measure": measure, "compare": { "function": "max", "field": compare }, "filter": conditions })
    };
    for (query, expected) in [("KWD", ["333.333", "333.333"]), ("EUR", ["250.00", "250.00"]), ("JPY", ["142857.14", "142857"]), ("USD", ["1000.00", "1000"])] {
        for function in ["sum", "min", "max"] {
            let result = asked("root", &format!("?currency={query}"), of_rich(function, "annual_revenue", "budget")).await;
            let (total, group) = (&result["total"], &result["groups"][0]);
            assert_eq!([&total["value"], &total["compare"]], expected, "{query} {function}");
            assert_eq!([&group["value"], &group["compare"], &group["cells"]["1"]["value"]], [expected[0], expected[1], expected[0]], "{query} {function}");
        }
    }
    u.ok("root", "PATCH", &format!("records/account/{rich}"), Some(json!({ "budget": "2765" }))).await;
    assert_eq!(asked("root", "?currency=EUR", of_rich("sum", "budget", "budget")).await["total"]["value"], "691.25");

    // И вычисляемое поле — тоже.
    let share = json!({ "name": "share", "type": "formula", "label": "Share", "scale": 2, "money": true, "formula": { "expression": "amount / 2", "result": "decimal" } });
    u.ok("root", "POST", "objects/opportunity/fields", Some(share)).await;
    assert_eq!(shown(&u.run("root", one("opportunity", "sum", "share")).await), "70.75 USD");
    u.ok("root", "PATCH", "objects/opportunity/fields/share", Some(json!({ "money": false }))).await;
    for (method, path, body) in [
        ("PATCH", "objects/opportunity/fields/probability", json!({ "money": true })),
        ("PATCH", "objects/opportunity/fields/amount", json!({ "money": false })),
        ("POST", "objects/opportunity/fields", json!({ "name": "word", "type": "text", "label": "Word", "length": 9, "money": true })),
    ] {
        assert_eq!(u.refused("root", method, path, Some(body)).await, ("not_money".into(), json!("money")));
    }
}

/// У каждого объекта — своя валюта и свой день курса: 1 EUR стоил 2, потом 4, сегодня 8 USD.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn every_object_has_its_currency_and_its_day(db: PgPool) {
    let u = Crm::new(&db, &["root"]).await;
    let rates = [("2001-01-01", "2"), ("2001-02-01", "4"), ("2001-03-01", "8")].map(|(date, rate)| json!({ "currency": "EUR", "date": date, "rate": rate }));
    u.ok("root", "POST", "exchange-rates", Some(json!({ "action": "set", "rates": rates }))).await;
    // Строки — мимо правил: счёт или принятую квоту иначе не завести парой слов.
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(
        r#"SELECT set_config('crm.user_id', crm.system_user_id(), true); SET LOCAL session_replication_role = replica;
         CREATE FUNCTION pg_temp.put(p_object text, p_values jsonb) RETURNS void LANGUAGE plpgsql AS $$
         DECLARE v jsonb := p_values || jsonb_build_object('name', p_object, 'created_by_id', crm.system_user_id(), 'last_modified_by_id', crm.system_user_id(),
                                                          'created_date', now(), 'last_modified_date', now(), 'system_modstamp', now());
         BEGIN
             EXECUTE format('INSERT INTO crm.%1$I (%2$s) SELECT %2$s FROM jsonb_populate_record(NULL::crm.%1$I, $1)', p_object,
                            (SELECT string_agg(quote_ident(k), ', ') FROM jsonb_object_keys(v) k)) USING v;
         END $$;
         SELECT pg_temp.put(o, v::jsonb) FROM (VALUES
             ('quote', '{"id": "0Q0000000000000001", "opportunity_id": "000000000000000001", "pricebook_id": "000000000000000001", "currency": "EUR", "total_cost": 1, "accepted_date": "2001-01-31T23:30:00Z"}'),
             ('quote', '{"id": "0Q0000000000000002", "opportunity_id": "000000000000000001", "pricebook_id": "000000000000000001", "currency": "EUR", "total_cost": 1}'),
             ('quote_line', '{"id": "0QL000000000000001", "quote_id": "0Q0000000000000001", "pricebook_entry_id": "000000000000000001", "quantity": 1, "total_cost": 1}'),
             ('quote_group', '{"id": "0QG000000000000001", "quote_id": "0Q0000000000000001", "discount_given": 1}'),
             ('sales_order', '{"id": "0SO000000000000001", "currency": "EUR", "order_date": "2001-02-02", "total": 1}'),
             ('order_line', '{"id": "0OL000000000000001", "sales_order_id": "0SO000000000000001", "total_price": 1}'),
             ('invoice', '{"id": "0IV000000000000001", "currency": "EUR", "issue_date": "2001-01-02", "total": 1}'),
             ('invoice_line', '{"id": "0IL000000000000001", "invoice_id": "0IV000000000000001", "unit_price": 1}'),
             ('payment', '{"id": "0PM000000000000001", "invoice_id": "0IV000000000000001", "amount": 1, "paid_on": "2001-02-02"}'),
             ('subscription', '{"id": "0SB000000000000001", "account_id": "000000000000000001", "currency": "EUR", "unit_price": 1, "start_date": "2001-01-02"}'),
             ('pricebook', '{"id": "01s000000000000001", "currency": "EUR"}'),
             ('pricebook_entry', '{"id": "01u000000000000001", "pricebook_id": "01s000000000000001", "product_id": "000000000000000001", "unit_price": 1}'),
             ('usage_tier', '{"id": "0UL000000000000001", "pricebook_entry_id": "01u000000000000001", "above_quantity": 5, "unit_price": 1}'),
             ('contracted_price', '{"id": "0CP000000000000001", "account_id": "000000000000000001", "currency": "EUR", "unit_price": 1}'),
             ('product', '{"id": "01t000000000000001", "unit_cost": 1, "cost_currency": "EUR"}')) AS x (o, v);"#,
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    for (object, field, dollars) in [
        // Принята 31 января по Гринвичу: 2; не принята — по сегодняшнему: 8.
        ("quote", "total_cost", 10.0), ("quote_line", "total_cost", 2.0), ("quote_group", "discount_given", 2.0),
        ("sales_order", "total", 4.0), ("order_line", "total_price", 4.0),
        ("invoice", "total", 2.0), ("invoice_line", "unit_price", 2.0), ("payment", "amount", 4.0), ("subscription", "unit_price", 2.0),
        ("pricebook_entry", "unit_price", 8.0), ("usage_tier", "unit_price", 8.0), ("contracted_price", "unit_price", 8.0), ("product", "unit_cost", 8.0),
    ] {
        let result = u.run("root", json!({ "object": object, "chart": "number", "measure": { "function": "sum", "field": field } })).await;
        assert_eq!(result["currency"], "USD", "{object}");
        let value: f64 = result["total"]["value"].as_str().unwrap().parse().unwrap();
        assert_eq!(value, dollars, "{object}");
    }
    // День принятия — в поясе смотрящего: в Киеве это уже 1 февраля.
    let quotes = json!({ "object": "quote", "chart": "number", "measure": { "function": "sum", "field": "total_cost" } });
    let (_, kyiv) = u.call_in("Europe/Kyiv", "root", "POST", "reports/run", Some(quotes)).await;
    assert_eq!(kyiv["total"]["value"], "12.00");
}

/// Все стандартные дробные поля названы: деньги они или нет, решено, а не забыто.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn every_standard_decimal_is_known_to_be_money_or_not(db: PgPool) {
    let others: Vec<String> = sqlx::query_scalar(
        "SELECT object_rel::text || '.' || column_name FROM crm.field
          WHERE type = 'decimal' AND NOT is_money AND column_name !~ '(quantity|quantity_from|quantity_today|percent|usage|probability)$' ORDER BY 1",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    let known = ["crm.opportunity_product.discount", "crm.quote.average_discount", "crm.quote.max_discount", "crm.quote_line.contracted_discount", "crm.quote_line.net_discount"];
    assert_eq!(others, known);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_stage_says_what_it_means_for_the_forecast(db: PgPool) {
    let u = Crm::new(&db, &["root", "ann"]).await;
    let prices = price_of_one(&u).await;
    let id = deal(&u, &prices, "ann", "2027-01-10", "Prospecting", 100).await;
    let path = "objects/opportunity/fields/stage/picklist-values";
    let values = |describe: &Value| describe["fields"].as_array().unwrap().iter().find(|f| f["name"] == "stage").unwrap()["picklist_values"].clone();
    let before = values(&u.ok("root", "GET", "objects/opportunity", None).await);
    assert_eq!(before[0]["stage"], json!({ "type": "open", "probability": 10, "category": "Pipeline" }));
    assert_eq!(before[8]["stage"], json!({ "type": "won", "probability": 100, "category": "Closed" }));

    let stage = |value: &str, stage: Value| json!({ "value": value, "label": value, "stage": stage });
    let open = |probability: i32, category: &str| json!({ "type": "open", "probability": probability, "category": category });
    let saved = u.ok("root", "PUT", path, Some(json!([
        stage("Prospecting", open(35, "Best Case")), { "value": "Qualification" }, { "value": "New one" },
        stage("Agreed", json!({ "type": "won" })), stage("Closed Lost", json!({ "type": "lost" })),
    ]))).await;
    let settings: Vec<Value> = values(&saved).as_array().unwrap().iter().map(|v| v["stage"].clone()).collect();
    assert_eq!(settings, [
        open(35, "Best Case"), open(10, "Pipeline"), open(0, "Pipeline"),
        json!({ "type": "won", "probability": 100, "category": "Closed" }), json!({ "type": "lost", "probability": 0, "category": "Omitted" }),
    ], "settings that are not sent stay");

    // Стадию настроили впервые: её сделкам взять вероятность было неоткуда, своё значение остаётся.
    let fresh = deal(&u, &prices, "ann", "2027-01-11", "New one", 10).await;
    let own = deal(&u, &prices, "ann", "2027-01-12", "New one", 10).await;
    u.ok("root", "PATCH", &format!("records/opportunity/{own}"), Some(json!({ "probability": 25 }))).await;
    let probabilities = async || {
        let mut found = Vec::new();
        for id in [&fresh, &own] {
            found.push(u.ok("root", "GET", &format!("records/opportunity/{id}"), None).await["probability"].clone());
        }
        found
    };
    assert_eq!(probabilities().await, [json!(0), json!(25)]);
    let mut values_now: Vec<Value> = values(&saved).as_array().unwrap().iter().map(|v| stage(v["value"].as_str().unwrap(), match v["stage"]["type"].as_str() {
        Some("open") => v["stage"].clone(),
        kind => json!({ "type": kind }),
    })).collect();
    for (setting, expected) in [(open(0, "Pipeline"), 0), (open(80, "Commit"), 80), (open(60, "Commit"), 80)] {
        values_now[2] = stage("New one", setting);
        u.ok("root", "PUT", path, Some(json!(values_now))).await;
        assert_eq!(probabilities().await, [json!(expected), json!(25)]);
    }
    // Ноль у сделки поставил человек, ноль у стадии — администратор: стадия от этого ненастроенной не становится.
    u.ok("root", "PATCH", &format!("records/opportunity/{own}"), Some(json!({ "probability": 0 }))).await;
    for setting in [open(0, "Pipeline"), open(70, "Commit")] {
        values_now[2] = stage("New one", setting);
        u.ok("root", "PUT", path, Some(json!(values_now))).await;
        assert_eq!(probabilities().await, [json!(80), json!(0)]);
    }

    let record = format!("records/opportunity/{id}");
    let state = |r: &Value| (r["probability"].clone(), r["forecast_category"].clone(), r["is_won"].clone(), r["expected_revenue"].clone());
    let same = u.ok("root", "GET", &record, None).await;
    assert_eq!(state(&same), (json!(10), json!("Pipeline"), json!(false), json!(10.0)), "an open deal keeps its probability");
    let modified = same["last_modified_date"].clone();
    // Стадия стала выигранной — стоящие в ней сделки закрываются; автором правки администратор не становится.
    u.ok("root", "PUT", path, Some(json!([stage("Prospecting", json!({ "type": "won" }))]))).await;
    let won = u.ok("root", "GET", &record, None).await;
    assert_eq!(state(&won), (json!(100), json!("Closed"), json!(true), json!(100.0)));
    assert_eq!(won["last_modified_date"], modified);

    for body in [
        json!([stage("Prospecting", open(101, "Pipeline"))]),
        json!([stage("Prospecting", open(10, "Closed"))]),
    ] {
        assert_eq!(u.refused("root", "PUT", path, Some(body)).await.0, "validation_failed");
    }
    let (status, _) = u.call_in("UTC", "root", "PUT", path, Some(json!([stage("Prospecting", json!({ "type": "won", "probability": 5 }))]))).await;
    assert!(status.is_client_error(), "a won stage has no probability of its own");
    let other = "objects/opportunity/fields/type/picklist-values";
    assert_eq!(u.refused("root", "PUT", other, Some(json!([stage("New", json!({ "type": "won" }))]))).await.0, "validation_failed");
    let categories = "objects/opportunity/fields/forecast_category/picklist-values";
    assert_eq!(u.refused("root", "PUT", categories, Some(json!([{ "value": "Pipeline" }]))).await, ("validation_failed".into(), json!("forecast_category")));
    assert_eq!(u.refused("root", "PATCH", &record, Some(json!({ "expected_revenue": 5 }))).await.0, "read_only_field");
}

/// Действует ли подписка сегодня: продлённая считается один раз, хотя Status у обеих — Active; отмена — со своего дня.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn subscriptions_in_effect_today_are_counted_once(db: PgPool) {
    let u = Crm::new(&db, &["root", "sue"]).await;
    let account = u.create("root", "account", json!({ "name": "Acme" })).await;
    // Количество — своя степень двойки: по сумме видно, что вошло.
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "BEGIN; SELECT set_config('crm.user_id', crm.system_user_id(), true); SET LOCAL crm.system_update = 'on';
         INSERT INTO crm.subscription (account_id, currency, unit_price, period_total, billing_period, quantity, status, start_date, end_date, cancelled_on)
         SELECT '{account}', 'EUR', 1, 1, 'Month', x.quantity, x.status, d + x.a, d + x.b, d + x.c
           FROM (SELECT (now() AT TIME ZONE 'UTC')::date AS d) t,
                (VALUES (1, 'Active', -400, -36, NULL), (2, 'Active', -35, 330, NULL), (4, 'Active', 5, 300, NULL), (8, 'Active', -9, NULL, NULL),
                        (16, 'Active', -9, 0, NULL), (32, 'Active', 0, 9, NULL), (0, 'Cancelled', -9, 90, 0), (0, 'Cancelled', -9, 90, 3)) AS x (quantity, status, a, b, c); COMMIT"
    ))).execute(&db).await.unwrap();
    let seats = |field: &str, value: Value| {
        json!({ "object": "subscription", "chart": "number", "measure": { "function": "sum", "field": "quantity" },
                "filter": { "conditions": [{ "field": field, "op": "eq", "value": value }] } })
    };
    let sum = async |definition: Value| {
        let total = &u.run("root", definition).await["total"];
        (total["value"].as_str().unwrap().parse::<f64>().unwrap(), total["count"].as_i64().unwrap())
    };
    assert_eq!(sum(seats("status", json!("Active"))).await, (63.0, 6));
    assert_eq!(sum(seats("is_in_effect", json!(true))).await, (58.0, 5));

    // Готовой роли поле открыла миграция; закрывают его, как любое другое.
    u.run("sue", seats("is_in_effect", json!(true))).await;
    let see = |fields: Value| u.role("sue", json!({ "account": { "read": true }, "subscription": { "read": true } }), json!({ "subscription": fields }));
    see(json!({ "quantity": "read", "is_in_effect": "read" })).await;
    assert_eq!(u.run("sue", seats("is_in_effect", json!(true))).await["total"]["count"], 5);
    see(json!({ "quantity": "read" })).await;
    assert_eq!(u.refused("sue", "POST", "reports/run", Some(seats("is_in_effect", json!(true)))).await.0, "unknown_field");
}

/// Места и деньги на сегодня складываются по продуктам и пересчитываются по курсам; видит их тот, кому поле открыто.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn seats_and_money_of_today_are_summed(db: PgPool) {
    let u = Crm::new(&db, &["root", "sue"]).await;
    let account = u.create("root", "account", json!({ "name": "Acme" })).await;
    let (seat, disk) = (u.create("root", "product", json!({ "name": "Seat" })).await, u.create("root", "product", json!({ "name": "Disk" })).await);
    let rates = json!([{ "currency": "EUR", "date": "2020-01-01", "rate": "2" }]);
    u.ok("root", "POST", "exchange-rates", Some(json!({ "action": "set", "rates": rates }))).await;
    // Количество сегодня → потом: отмену и прибавку приняли, но они ещё не вступили; последней — смена дня на востоке раньше, чем на западе.
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "BEGIN; SELECT set_config('crm.user_id', crm.system_user_id(), true); SET LOCAL crm.system_update = 'on';
         CREATE TEMP TABLE s ON COMMIT DROP AS
         SELECT x.*, (now() AT TIME ZONE 'UTC')::date AS d, (now() AT TIME ZONE 'Pacific/Kiritimati')::date AS east
           FROM (VALUES (1, '{seat}', 'EUR', 5, 0, 20), (2, '{seat}', 'USD', 7, 9, 20), (3, '{disk}', 'USD', 3, 3, -9), (4, '{disk}', 'USD', 100, 200, 0))
                AS x (n, product, currency, quantity, later, day);
         INSERT INTO crm.subscription (account_id, product_id, currency, unit_price, period_total, billing_period, quantity, status, start_date, changed_on, cancelled_on, version, usage_period)
         SELECT '{account}', product, currency, 10, 10 * later, 'Month', later, CASE WHEN later = 0 THEN 'Cancelled' ELSE 'Active' END, d - 9,
                CASE WHEN n = 4 THEN east ELSE d + day END, CASE WHEN later = 0 THEN d + day END, 2, n::text FROM s;
         INSERT INTO crm.subscription_change (subscription_id, version, changed_on, quantity, unit_price, period_total, amount)
         SELECT o.id, v.version, CASE v.version WHEN 1 THEN o.start_date ELSE o.changed_on END, v.quantity, 10, 10 * v.quantity, 0
           FROM s JOIN crm.subscription o ON o.usage_period = s.n::text CROSS JOIN LATERAL (VALUES (1, s.quantity), (2, s.later)) AS v (version, quantity); COMMIT"
    ))).execute(&db).await.unwrap();
    let sum = |field: &str, less: i32| {
        json!({ "object": "subscription", "chart": "bar", "group": { "field": "product_id" }, "measure": { "function": "sum", "field": field },
                "filter": { "conditions": [{ "field": "quantity_today", "op": "gt", "value": 0 }, { "field": "quantity_today", "op": "lt", "value": less }] } })
    };
    let read = |answer: &Value| {
        let of = |id: &str| answer["groups"].as_array().unwrap().iter().find(|g| g["key"] == *id).map(|g| g["value"].as_str().unwrap().parse::<f64>().unwrap());
        (of(&seat), of(&disk))
    };
    assert_eq!(read(&u.run("root", sum("quantity_today", 50)).await), (Some(12.0), Some(3.0)));
    assert_eq!(read(&u.run("root", sum("quantity", 50)).await), (Some(9.0), Some(3.0)));
    // 5 × 10 EUR по 2 и 7 × 10 USD: деньги складываются в одной валюте.
    let money = u.run("root", sum("period_total_today", 50)).await;
    assert_eq!((read(&money), &money["currency"]), ((Some(170.0), Some(30.0)), &json!("USD")));
    // Сегодня — день того, кто смотрит.
    let all = json!({ "object": "subscription", "chart": "number", "measure": { "function": "sum", "field": "quantity_today" } });
    for (zone, seats) in [("Pacific/Kiritimati", 215.0), ("Pacific/Pago_Pago", 115.0)] {
        let (_, answer) = u.call_in(zone, "root", "POST", "reports/run", Some(all.clone())).await;
        assert_eq!(answer["total"]["value"].as_str().unwrap().parse::<f64>().unwrap(), seats, "{zone}");
    }

    // Готовой роли поля открыла миграция; закрывают их, как любые другие.
    u.run("sue", sum("period_total_today", 50)).await;
    u.role("sue", json!({ "account": { "read": true }, "subscription": { "read": true }, "product": { "read": true } }),
        json!({ "subscription": { "quantity": "read", "product_id": "read", "quantity_today": "read", "period_total": "read" } })).await;
    assert_eq!(read(&u.run("sue", sum("quantity_today", 50)).await), (Some(12.0), Some(3.0)));
    assert_eq!(u.refused("sue", "POST", "reports/run", Some(sum("period_total_today", 50))).await.0, "unknown_field");
}
