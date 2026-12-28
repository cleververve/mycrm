//! Форма ответов сервера (MC-90): настоящий ответ сверяется с образцом `tests/answers/<имя>.ts`.
//!
//! Тот же образец проверяет клиент: `tsc` — что он подходит типу из `web/src/api.ts`, `web/src/answers.test.tsx` — что страница по нему
//! рисуется. Ответ изменился намеренно — образцы переписывает `server_tests.py --answers`, а правки в них смотрят как код.

use std::collections::BTreeSet;
use std::path::PathBuf;

use super::*;

/// К этому дню сдвинуты даты, близкие к сегодняшней.
const DAY: &str = "2026-01-15";
const MOMENT: &str = "2026-01-15T10:20:30";

/// Id записей в строке: места, где они начинаются. Вид — `crm.new_id`: три знака объекта, `000`, номер и контрольные буквы.
fn ids_in(text: &str) -> Vec<usize> {
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut start = 0;
    while start < bytes.len() {
        let end = bytes[start..].iter().position(|b| !b.is_ascii_alphanumeric()).map_or(bytes.len(), |n| start + n);
        if end - start == 18 && &text[start + 3..start + 6] == "000" {
            found.push(start);
        }
        start = end + 1;
    }
    found
}

fn each_text(value: &Value, see: &mut impl FnMut(&str)) {
    match value {
        Value::String(text) => see(text),
        Value::Array(items) => items.iter().for_each(|item| each_text(item, see)),
        Value::Object(map) => map.iter().for_each(|(key, item)| {
            see(key);
            each_text(item, see);
        }),
        _ => {}
    }
}

fn is_shaped(text: &str, shape: &str) -> bool {
    text.len() >= shape.len() && text.bytes().zip(shape.bytes()).all(|(b, s)| if s == b'0' { b.is_ascii_digit() } else { b == s })
}

fn is_uuid(text: &str) -> bool {
    text.len() == 36 && text.bytes().enumerate().all(|(n, b)| if [8, 13, 18, 23].contains(&n) { b == b'-' } else { b.is_ascii_hexdigit() })
}

/// Меняющееся от прогона к прогону — постоянным: Id — порядковыми номерами (одинаковые остаются одинаковыми, порядок прежний), время —
/// одним мгновением в том же виде, даты не дальше года от сегодняшней — сдвинутыми. Поэтому постоянные даты в этих тестах — 2020 или 2040 год. Даты внутри фраз не узнаются.
struct Settled {
    ids: Vec<String>,
    /// Id настроек (шаблонов, отчётов) случайны: их номер — по первому появлению в ответе.
    uuids: Vec<String>,
    /// Дата → она же после сдвига.
    days: std::collections::HashMap<String, String>,
}

impl Settled {
    async fn new(db: &PgPool, answer: &Value) -> Self {
        let mut ids = BTreeSet::new();
        // Номер записи впереди знаков объекта: порядок — как создавали.
        each_text(answer, &mut |text| ids.extend(ids_in(text).into_iter().map(|at| (text[at + 6..at + 15].to_string(), text[at..at + 18].to_string()))));
        let mut uuids: Vec<String> = Vec::new();
        each_text(answer, &mut |text| {
            if is_uuid(text) && !uuids.iter().any(|known| known == text) {
                uuids.push(text.to_string());
            }
        });
        let days: Vec<(String, String)> = sqlx::query_as(
            "SELECT (crm.local_date(now()) + n)::text, ($1::date + n)::text FROM generate_series(-400, 400) n",
        )
        .bind(DAY)
        .fetch_all(db)
        .await
        .unwrap();
        Settled { ids: ids.into_iter().map(|(_, id)| id).collect(), uuids, days: days.into_iter().collect() }
    }

    fn text(&self, text: &str) -> String {
        if is_shaped(text, "0000-00-00T00:00:00") {
            let rest = text[MOMENT.len()..].trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
            return format!("{MOMENT}{rest}");
        }
        if let Some(day) = self.days.get(text) {
            return day.clone();
        }
        if let Some(number) = self.uuids.iter().position(|id| id == text) {
            return format!("00000000-0000-0000-0000-{:012}", number + 1);
        }
        let mut text = text.to_string();
        for at in ids_in(&text) {
            let number = self.ids.iter().position(|id| *id == text[at..at + 18]).unwrap() + 1;
            text.replace_range(at + 3..at + 18, &format!("{number:012}AAA"));
        }
        text
    }

    fn value(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => json!(self.text(text)),
            Value::Array(items) => items.iter().map(|item| self.value(item)).collect(),
            Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (self.text(key), self.value(item))).collect()),
            other => other.clone(),
        }
    }
}

fn kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// Чем ответ разошёлся с образцом: пропавшие и лишние ключи, другой вид значения, другое значение.
fn differences(sample: &Value, answer: &Value, path: &str, found: &mut Vec<String>) {
    match (sample, answer) {
        (Value::Object(old), Value::Object(new)) => {
            for (key, value) in old {
                match new.get(key) {
                    Some(answer) => differences(value, answer, &format!("{path}.{key}"), found),
                    None => found.push(format!("{path}.{key}: the key is gone")),
                }
            }
            found.extend(new.keys().filter(|key| !old.contains_key(*key)).map(|key| format!("{path}.{key}: a new key")));
        }
        (Value::Array(old), Value::Array(new)) => {
            if old.len() != new.len() {
                found.push(format!("{path}: {} items instead of {}", new.len(), old.len()));
            }
            for (n, (sample, answer)) in old.iter().zip(new).enumerate() {
                differences(sample, answer, &format!("{path}[{n}]"), found);
            }
        }
        _ if kind(sample) != kind(answer) => found.push(format!("{path}: {} instead of {}: {answer} / {sample}", kind(answer), kind(sample))),
        _ if sample != answer => found.push(format!("{path}: {answer} instead of {sample}")),
        _ => {}
    }
}

/// Сверяет ответ с образцом `tests/answers/<name>.ts`; `shape` — его тип в `web/src/api.ts`. С `CRM_ANSWERS=write` — переписывает образец.
async fn check(db: &PgPool, name: &str, shape: &str, answer: &Value) {
    let answer = Settled::new(db, answer).await.value(answer);
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("../tests/answers/{name}.ts"));
    let (head, tail) = (
        format!("// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs\nimport type {{ {shape} }} from '../../web/src/api';\n\nexport default "),
        format!(" satisfies {shape};\n"),
    );
    if std::env::var("CRM_ANSWERS").is_ok_and(|mode| mode == "write") {
        std::fs::write(&path, format!("{head}{}{tail}", serde_json::to_string_pretty(&answer).unwrap())).unwrap();
        return;
    }
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}; write it with server_tests.py --answers", path.display()));
    let sample = text.strip_prefix(&head).and_then(|rest| rest.strip_suffix(&tail)).unwrap_or_else(|| panic!("{name}.ts is not a sample of {shape}"));
    let mut found = Vec::new();
    differences(&serde_json::from_str(sample).unwrap(), &answer, name, &mut found);
    assert!(found.is_empty(), "the answer has changed; the client reads it as {shape} (web/src/api.ts). If it was meant: server_tests.py --answers\n{}", found.join("\n"));
}

#[test]
fn a_difference_is_named() {
    let sample = json!({ "gone": 1, "kind": "1.00", "empty": null, "list": [{ "a": 1 }], "same": true });
    let answer = json!({ "new": 1, "kind": 1.0, "empty": "", "list": [{ "a": 2 }, {}], "same": true });
    let mut found = Vec::new();
    differences(&sample, &answer, "x", &mut found);
    assert_eq!(found, [
        "x.empty: string instead of null: \"\" / null",
        "x.gone: the key is gone",
        "x.kind: number instead of string: 1.0 / \"1.00\"",
        "x.list: 2 items instead of 1",
        "x.list[0].a: 2 instead of 1",
        "x.new: a new key",
    ]);
}

/// Квота со всем, что бывает в ответе: бандл, группа, атрибуты, правило состава, использование, скидки, отозванная цена.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn quote_calculation(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = station(&u).await;
    let class = u.ok("root", "GET", &format!("records/product/{}", s.products["M24"]), None).await["product_class_id"].clone();
    for (order, (code, kind, options)) in [("color", "List", "Red\nBlue\nGreen"), ("size", "List", "24\n27"), ("ports", "Number", "")].into_iter().enumerate() {
        let attribute = u.create("root", "attribute", json!({ "name": code.to_uppercase(), "code": code, "type": kind, "options": options })).await;
        u.create("root", "class_attribute", json!({ "product_class_id": class, "attribute_id": attribute, "sort_order": order + 1, "is_required": code == "color" })).await;
    }
    let red = json!({ "condition": { "conditions": [{ "field": "attr.color", "op": "eq", "value": "Red" }] } });
    add_config_rule(&u, "No green", "line", json!({ "kind": "limit", "attribute": "attr.color", "values": ["Green"], "except": true }), json!({})).await;
    add_config_rule(&u, "Red has one size", "line", json!({ "kind": "hide", "attribute": "attr.size" }), red).await;
    let dock = json!({ "kind": "require", "product_id": s.products["Dock"], "add": false });
    add_config_rule(&u, "Dock for M24", "line", dock, of_product(&s.products["M24"])).await;
    let calls = usage_type(&u, "API calls", json!({ "unit": "calls" })).await;
    u.ok("root", "PATCH", &format!("records/product/{}", s.products["Support"]), Some(json!({ "usage_type_id": calls }))).await;
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.entries["Support"]), Some(json!({ "included_usage": 1000, "usage_price": 0.1 }))).await;

    u.ok("root", "PATCH", &format!("records/opportunity/{}", s.deal), Some(json!({ "close_date": "2040-01-31" }))).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let line = |name: &str, more: Value| {
        let mut line = s.line(name, 2);
        line.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        line
    };
    let body = json!({
        "groups": [{ "key": "first", "name": "Year 1", "start_date": "2040-01-01", "end_date": "2040-12-31", "discount_percent": 5 }],
        "lines": [
            line("Station", json!({ "group": "first", "discount_percent": 10 })),
            line("Support", json!({ "group": "first" })),
            line("M24", json!({ "attributes": { "color": "Red" } })),
            line("Keyboard", json!({})),
        ],
        "quote": { "discount_percent": 1 },
    });
    let made = calculated(&u, &quote, body).await;
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.entries["Keyboard"]), Some(json!({ "is_active": false }))).await;
    let edit = json!({ "groups": [{ "id": made["group_ids"][0], "discount_percent": 6 }], "lines": [{ "id": made["line_ids"][3], "quantity": 3 }] });
    let mut answer = calculated(&u, &quote, edit).await;
    check(&db, "quote_calculation", "QuoteCalculation", &answer).await;
    // Страница открывается чтением, а считает расчётом: ответы — один и тот же, кроме Id присланного.
    for key in ["line_ids", "group_ids", "keys"] {
        answer.as_object_mut().unwrap().remove(key);
    }
    let mut found = Vec::new();
    differences(&answer, &read_lines(&u, &quote).await, "lines", &mut found);
    assert_eq!(found, [String::new(); 0]);
}

/// Объект, у которого есть поле каждого вида, его запись — после сохранения и в списке, и отказ с ошибками полей.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn object_and_its_records(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    add_formula(&u, "gizmo", "cost", "decimal", "qty * price").await;
    let part = json!({ "name": "part", "label": "Part" });
    u.ok("root", "POST", "objects", Some(part)).await;
    u.ok("root", "POST", "objects/part/fields", Some(json!({ "name": "gizmo_id", "type": "masterdetail", "label": "Gizmo", "references": "gizmo" }))).await;
    let rollup = json!({ "name": "parts", "type": "rollup", "label": "Parts", "rollup": { "object": "part", "relationship": "gizmo_id", "function": "count" } });
    u.ok("root", "POST", "objects/gizmo/fields", Some(rollup)).await;
    sqlx::query("UPDATE crm.field SET controlling_field = 'active' WHERE object_rel = 'crm.gizmo'::regclass AND column_name = 'kind'").execute(&db).await.unwrap();
    check(&db, "object_describe", "ObjectDescribe", &u.ok("root", "GET", "objects/gizmo", None).await).await;

    let account = u.create("root", "account", json!({ "name": "Acme" })).await;
    let body = json!({ "name": "First", "qty": 2, "price": 10.5, "made": "2020-02-03", "seen": "2020-02-03T04:05:06Z", "tags": ["a", "b"], "account_id": account, "code": "x1" });
    let saved = u.ok("root", "POST", "records/gizmo", Some(body)).await;
    check(&db, "record_saved", "RecordData", &saved).await;
    u.create("root", "gizmo", json!({ "name": "Second" })).await;
    let page = u.ok("root", "GET", "records/gizmo?sort=name&limit=1&access=true&after=", None).await;
    assert!(page["next"].is_string(), "{page}");
    check(&db, "record_list", "RecordList", &page).await;

    add_rule(&u, "gizmo", "Not too many", json!([{ "field": "qty", "op": "gt", "value": 5 }]), "Five at most", Some("qty")).await;
    add_rule(&u, "gizmo", "Not too dear", json!([{ "field": "price", "op": "gt", "value": 100 }]), "Too dear", Some("price")).await;
    let (status, refused) = u.call("root", "POST", "records/gizmo", Some(json!({ "name": "Third", "qty": 6, "price": 101 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    check(&db, "record_refused", "ErrorAnswer", &refused).await;
}

/// Биллинг: клиент, должники, неотправленные счета и письмо со счётом.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn billing(db: PgPool) {
    let mut u = Users::new(&db, &["root"]).await;
    let (s, account) = subscriber(&u).await;
    u.ok("root", "PATCH", &format!("records/account/{account}"), Some(json!({ "invoice_email": "pay@acme.test" }))).await;
    u.create("root", "contact", json!({ "last_name": "Ann", "email": "ann@acme.test", "account_id": account })).await;
    // Просроченный счёт, непросроченный, кредит-нота и отправленный; плата впереди и разовое по исполнении. Срок отправленного
    // постоянный: он назван и в тексте письма.
    let mut ids = Vec::new();
    for (amount, due) in [(100.0, "crm.local_date(now()) - 10"), (50.0, "crm.local_date(now()) + 20"), (-30.0, "crm.local_date(now()) + 20"), (20.0, "date '2040-02-01'")] {
        let id = u.create("root", "invoice", json!({ "account_id": account, "currency": "EUR" })).await;
        u.create("root", "invoice_line", json!({ "invoice_id": id, "description": "Work", "quantity": 1, "unit_price": amount })).await;
        issue(&u, &id).await;
        let due = sql_text(&db, &format!("SELECT ({due})::text")).await;
        u.ok("root", "PATCH", &format!("records/invoice/{id}"), Some(json!({ "due_date": due }))).await;
        ids.push(id);
    }
    u.ok("root", "PATCH", &format!("records/product/{}", product_of(&u, &s.setup).await), Some(json!({ "invoice_on": "Fulfilment" }))).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let start = day(&db, 30).await;
    accept_with(&u, &quote, json!([{ "pricebook_entry_id": s.seat, "quantity": 1, "start_date": start, "term": 1 }, { "pricebook_entry_id": s.setup, "quantity": 3 }])).await;

    let (port, _) = fake_mail_server().await;
    u.app = with_mail(&db, port, "pass");
    let letter = json!({ "to": "pay@acme.test", "subject": "Invoice", "body": "Text", "after": null });
    u.ok("root", "POST", &format!("invoices/{}/email", ids[3]), Some(letter)).await;
    let path = format!("accounts/{account}/reminder");
    let draft = u.ok("root", "GET", &path, None).await;
    let letter = json!({ "to": "pay@acme.test", "subject": "Reminder", "body": "Text", "step": draft["step"], "after": null,
        "invoices": draft["invoices"].as_array().unwrap().iter().map(|i| json!({ "id": i["id"], "balance": i["balance"] })).collect::<Vec<_>>() });
    u.ok("root", "POST", &path, Some(letter)).await;

    check(&db, "account_billing", "AccountBilling", &u.ok("root", "GET", &format!("accounts/{account}/billing"), None).await).await;
    check(&db, "overdue_list", "OverdueList", &u.ok("root", "GET", "overdue", None).await).await;
    check(&db, "unsent_list", "UnsentList", &u.ok("root", "GET", "unsent-invoices", None).await).await;
    check(&db, "invoice_email", "InvoiceEmailDraft", &u.ok("root", "GET", &format!("invoices/{}/email", ids[3]), None).await).await;
}

/// Отчёт о деньгах: ряды и записи в валюте без курса; воронка — со вторым числом.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn report(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (_, deals, ..) = deals_in_three_currencies(&u).await;
    for (deal, day) in deals.iter().zip(["2040-03-01", "2041-03-01", "2040-04-01"]) {
        u.ok("root", "PATCH", &format!("records/opportunity/{deal}"), Some(json!({ "close_date": day }))).await;
    }
    let rates = |action: &str, day: &str| json!({ "action": action, "rates": [{ "currency": "EUR", "date": day, "rate": "2" }] });
    u.ok("root", "POST", "exchange-rates", Some(rates("delete", "2026-01-01"))).await;
    u.ok("root", "POST", "exchange-rates", Some(rates("set", "2040-06-01"))).await;
    let mut definition = json!({
        "object": "opportunity", "chart": "bar", "measure": { "function": "sum", "field": "amount" },
        "group": { "field": "stage" }, "split": { "field": "close_date", "by": "year" }, "filter": { "conditions": [] }, "order": "natural",
    });
    check(&db, "report_result", "ReportResult", &u.ok("root", "POST", "reports/run", Some(definition.clone())).await).await;
    definition["chart"] = json!("funnel");
    definition["split"] = Value::Null;
    definition["compare"] = json!({ "function": "count" });
    check(&db, "report_funnel", "ReportResult", &u.ok("root", "POST", "reports/run", Some(definition)).await).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn sign_in(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let body = json!({ "username": "root", "password": "correct horse" });
    let (status, answer) = call(&u.app, "POST", "/api/auth/login", Some(body)).await;
    assert_eq!(status, StatusCode::OK);
    check(&db, "current_user", "CurrentUser", &answer).await;
    assert_eq!(u.ok("root", "GET", "me", None).await, answer);
    let (_, refused) = call(&u.app, "POST", "/api/auth/login", Some(json!({ "username": "root", "password": "wrong" }))).await;
    check(&db, "login_refused", "ErrorAnswer", &refused).await;
}
