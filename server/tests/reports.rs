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

/// `root` — администратор, остальные — с ролью «Standard User».
struct Crm {
    app: Router,
    cookies: HashMap<&'static str, String>,
    ids: HashMap<&'static str, String>,
}

impl Crm {
    async fn new(db: &PgPool, names: &[&'static str]) -> Self {
        let app = app(AppState { db: db.clone(), secure_cookies: true, trigger_time: mycrm_server::triggers::TIME_LIMIT, printer: env!("CARGO_BIN_EXE_mycrm-server").into() });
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
    let delete = async {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        sqlx::query("SELECT crm.drop_field('crm.gizmo'::regclass, 'code')").execute(&mut *deletion).await.unwrap();
        deletion.commit().await.unwrap();
    };
    let (refusal, ()) = tokio::join!(u.refused("root", "POST", "reports", Some(body)), delete);
    assert_eq!(refusal, ("unknown_field".into(), json!("code")));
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
    let delete = async {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        sqlx::query("DELETE FROM crm.report WHERE id::text = $1").bind(id).execute(&mut *deletion).await.unwrap();
        deletion.commit().await.unwrap();
    };
    let (refusal, ()) = tokio::join!(u.refused("root", "PUT", &path, Some(body)), delete);
    assert_eq!(refusal, ("invalid_dashboard".into(), json!("items.0.report_id")));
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

    assert_eq!(u.ok("dana", "GET", "home", None).await, json!({ "page": null }), "nothing is set up yet");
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
    assert_eq!(u.ok("eve", "GET", "home", None).await, json!({ "page": null }));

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
    assert_eq!(u.ok("dana", "GET", "home", None).await, json!({ "page": null }));
    assert!(!u.ok("root", "GET", "home", None).await.to_string().contains("of mine"));
    let kept = home(json!([section("Rest", json!([chart(&open), chart(&money)]))]));
    let saved = u.ok("root", "PUT", "home/setup", kept).await["home"].clone();
    assert_eq!(shown(&saved)[0]["charts"][0]["report"]["shared"], false);

    // Удалённый отчёт уходит со страницы.
    u.ok("root", "DELETE", &format!("reports/{open}"), None).await;
    let left = u.ok("root", "GET", "home/setup", None).await["home"].clone();
    assert_eq!(shown(&left)[0]["charts"].as_array().unwrap().len(), 1);
    u.ok("root", "DELETE", "home/setup", None).await;
    assert_eq!(u.ok("root", "GET", "home", None).await, json!({ "page": null }));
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
