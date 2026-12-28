//! Флоу встроенного Flowman на записях (`docs/flows.md`): вызов функцией, шаги внутри сохранения, цепочка флоу.

use mycrm_server::flow_worker::{LEASE, keep_going};

use super::*;

/// CRM с работником доставок и администратором `root`.
struct Within {
    crm: Crm,
    root: String,
    worker: tokio::task::JoinHandle<()>,
}

impl Drop for Within {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

impl Within {
    async fn start(db: &PgPool) -> Self {
        let crm = start(db, Some(KEY), USUAL).await;
        let worker = tokio::spawn(keep_going(db.clone(), crm.flowman.clone(), LEASE, std::future::pending()));
        let root = crm.person("root").await;
        Self { crm, root, worker }
    }

    async fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Answer {
        self.crm.send(method, path, &[("cookie", &self.root)], body).await
    }

    async fn made(&self, path: &str, body: Value) -> Value {
        let made = self.ask("POST", path, Some(body)).await;
        assert!(made.status < 300, "{} {}", made.status, made.text);
        made.json()
    }

    /// Флоу, который вправе звать записи.
    async fn flow(&self, name: &str, steps: Value) -> i64 {
        let mut body = flow(name);
        body["definition"]["do"] = steps;
        body["definition"]["schedule"] = json!({"mycrm": {}});
        self.made("/flowman/api/flows", body).await["id"].as_i64().unwrap()
    }

    /// Подписка на записи `object`; `more` — что в ней не обычное.
    async fn subscribe(&self, object: &str, flow: i64, more: Value) -> String {
        let mut body = json!({"label": format!("flow {flow}"), "is_active": true, "events": ["created", "changed"], "watched_fields": [],
                              "sent_fields": ["name", "phone"], "ignored_user_id": null, "flow_id": flow, "flow_name": "any", "is_own": true});
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.made(&format!("/api/objects/{object}/flows"), body).await["id"].as_str().unwrap().to_owned()
    }

    async fn before(&self, flow: i64, more: Value) -> String {
        let mut body = json!({"kind": "before"});
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.subscribe("account", flow, body).await
    }

    async fn account(&self, values: Value) -> String {
        self.made("/api/records/account", values).await["id"].as_str().unwrap().to_owned()
    }

    /// Флоу, начатые записями, кончились, и доставлять больше нечего. Конец пишется до того, как запуск назван конченным.
    async fn settled(&self) {
        let open = "SELECT count(*) FROM crm.flow_delivery WHERE status IN ('pending', 'sending') OR status = 'done' AND run_status IS NULL";
        let wait = async {
            while self.crm.number(open).await > 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(60), wait).await.expect("the flows do not settle");
    }

    async fn text(&self, sql: &'static str) -> String {
        sqlx::query_scalar::<_, Option<String>>(sql).fetch_one(&self.crm.db).await.unwrap().unwrap_or_default()
    }
}

fn step(name: &str, fields: Value) -> Value {
    json!({ name: { "mycrm": fields } })
}

/// Ответ флоу до сохранения: запись сохраняется как есть.
fn agree() -> Value {
    json!({"agree": {"set": "${ {changes: []} }"}})
}

fn create(name: &str) -> Value {
    step("make", json!({"operation": "create", "object": "account", "record": {"name": name}}))
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_saved_record_starts_a_flow_without_a_network(db: PgPool) {
    let crm = Within::start(&db).await;
    let writes = crm.flow("writes", json!([step("make", json!({
        "operation": "create", "object": "contact", "record": {"last_name": "${ .payload.records[0].record.name }", "account_id": "${ .payload.records[0].record_id }"}}))])).await;
    let fails = crm.flow("fails", json!([{"a": {"raise": {"error": {"type": "https://x.test/lost", "status": 500, "title": "Lost", "detail": "no luck"}}}}])).await;
    let silent = crm.crm.send("POST", "/flowman/api/flows", &[("cookie", &crm.root)], Some(flow("silent"))).await.json();

    // Подключения нет, а список есть: в нём те, что позволили записям себя звать.
    let listed = crm.ask("GET", "/api/flowman/flows", None).await.json();
    let ids: Vec<i64> = listed["flows"].as_array().unwrap().iter().map(|flow| flow["id"].as_i64().unwrap()).collect();
    assert_eq!((&listed["is_own"], ids), (&json!(true), vec![fails, writes]), "{listed}");
    assert_eq!(crm.ask("GET", "/api/flowman/flows?connected=true", None).await.json()["error"]["code"], "not_connected");
    let body = json!({"label": "x", "is_active": true, "events": ["created"], "watched_fields": [], "sent_fields": [], "ignored_user_id": null,
                      "flow_id": writes, "flow_name": "writes"});
    assert_eq!(crm.ask("POST", "/api/objects/account/flows", Some(body)).await.json()["error"]["code"], "not_connected");

    let first = crm.subscribe("account", writes, json!({})).await;
    crm.subscribe("account", fails, json!({})).await;
    crm.subscribe("account", silent["id"].as_i64().unwrap(), json!({"events": ["deleted"]})).await;
    let shown = crm.ask("GET", "/api/objects/account/flows", None).await.json();
    let shown = shown["flows"].as_array().unwrap().iter().find(|flow| flow["id"] == first.as_str()).unwrap().clone();
    assert_eq!((&shown["is_own"], &shown["host"], &shown["flow_id"]), (&json!(true), &Value::Null, &json!(writes)));

    let account = crm.account(json!({"name": "Acme"})).await;
    crm.settled().await;
    // Правит тот, кто сохранил запись, — хотя флоу начат не им.
    assert_eq!(crm.text("SELECT c.last_name || ' ' || u.username FROM crm.contact c JOIN crm.app_user u ON u.id = c.created_by_id").await, "Acme root");
    let runs = crm.ask("GET", &format!("/api/records/account/{account}/flows"), None).await.json()["runs"].clone();
    let run = |label: String| runs.as_array().unwrap().iter().find(|run| run["flow"]["label"] == label.as_str()).unwrap_or_else(|| panic!("{runs}")).clone();
    let (good, bad) = (run(format!("flow {writes}")), run(format!("flow {fails}")));
    assert_eq!((&good["run_status"], &good["error"], &good["flowman_url"]), (&json!("completed"), &Value::Null, &json!("/flowman/executions")));
    assert_eq!((&bad["run_status"], &bad["run_error"]), (&json!("failed"), &json!("Lost: no luck")));
    let run: i64 = sqlx::query_scalar("SELECT id FROM flowman.executions WHERE flow_id = $1").bind(writes).fetch_one(&db).await.unwrap();
    assert_eq!(good["run_id"], run);

    // Флоу перестал быть для записей — причина в журнале доставок.
    crm.ask("DELETE", &format!("/api/records/account/{account}"), None).await;
    crm.settled().await;
    let error = crm.text("SELECT error FROM crm.flow_delivery WHERE event = 'deleted' AND status = 'failed'").await;
    assert!(error.contains("no schedule.mycrm"), "{error}");

    // Кнопка — тот же путь.
    let role = crm.made("/api/records/role", json!({"name": "Sellers"})).await["id"].clone();
    let button = crm.subscribe("account", writes, json!({"kind": "button", "events": [], "roles": [role]})).await;
    let account = crm.account(json!({"name": "Other"})).await;
    crm.settled().await;
    let before = crm.crm.number("SELECT count(*) FROM crm.contact").await;
    assert_eq!(crm.ask("POST", &format!("/api/records/account/{account}/flows/{button}"), None).await.status, 202);
    crm.settled().await;
    assert_eq!(crm.crm.number("SELECT count(*) FROM crm.contact").await, before + 1);
    crm.crm.flows.stop().await;
}

/// Доставка ждёт встроенного Flowman, а не теряется, и второй раз с тем же номером флоу не начинает.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn events_wait_for_the_flows_to_work(db: PgPool) {
    let crm = Within::start(&db).await;
    let writes = crm.flow("writes", json!([create("Made")])).await;
    crm.subscribe("account", writes, json!({"events": ["created"]})).await;
    crm.crm.flows.stop().await;
    let (root, id) = (crm.root.clone(), writes);
    drop(crm);

    let off = start(&db, None, USUAL).await;
    let worker = tokio::spawn(keep_going(db.clone(), off.flowman.clone(), LEASE, std::future::pending()));
    let saved = off.send("POST", "/api/records/account", &[("cookie", &root)], Some(json!({"name": "Acme"}))).await;
    assert_eq!(saved.status, 201, "{}", saved.text);
    off.more("SELECT count(*) FROM crm.flow_delivery WHERE status = 'pending' AND attempts = 1", 0).await;
    let error: String = sqlx::query_scalar("SELECT error FROM crm.flow_delivery").fetch_one(&db).await.unwrap();
    assert_eq!(error, "flows do not work on this server");
    worker.abort();

    sqlx::query("UPDATE crm.flow_delivery SET next_try_at = now()").execute(&db).await.unwrap();
    let crm = start(&db, Some(KEY), USUAL).await;
    let worker = tokio::spawn(keep_going(db.clone(), crm.flowman.clone(), LEASE, std::future::pending()));
    crm.more("SELECT count(*) FROM crm.flow_delivery WHERE run_status = 'completed'", 0).await;
    // Ответа о начале CRM не записала (её убили), и вызов уходит снова.
    let runs = "SELECT count(*) FROM flowman.executions";
    assert_eq!(crm.number(runs).await, 1);
    let again = "UPDATE crm.flow_delivery SET status = 'pending', finished_date = NULL, next_try_at = now()";
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!("{again}; SELECT pg_notify('crm_flows', '')"))).execute(&db).await.unwrap();
    crm.more("SELECT count(*) FROM crm.flow_delivery WHERE status = 'done' AND attempts = 3", 0).await;
    assert_eq!((crm.number(runs).await, id), (1, writes));
    worker.abort();
    crm.flows.stop().await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_before_a_save_works_inside_it(db: PgPool) {
    let crm = Within::start(&db).await;
    let parent = crm.account(json!({"name": "Parent"})).await;
    // Пишет другую запись, читает её — ещё не записанную — и отвечает; одну из сделок отклоняет.
    let steps = json!([
        step("touch", json!({"operation": "update", "object": "account", "id": parent, "record": {"phone": "from the flow"}})),
        step("see", json!({"operation": "get", "object": "account", "id": parent})),
        {"decide": {"set": "${ .phone as $phone | {changes: [$workflow.input.payload.records[] | if .record.name == \"Bad\" then {index, reject: \"No\"} else {index, set: {phone: $phone}} end]} }"}}
    ]);
    let flow = crm.flow("inside", steps).await;
    let id = crm.before(flow, json!({"events": ["created"], "watched_fields": []})).await;
    let phones = "SELECT string_agg(name || '=' || coalesce(phone, ''), ', ' ORDER BY name) FROM crm.account";

    // Запись отклонена — не осталось ничего.
    let refused = crm.ask("POST", "/api/records/account", Some(json!({"name": "Bad"}))).await;
    assert_eq!((refused.status, &refused.json()["error"]["message"]), (400, &json!("No")), "{}", refused.text);
    assert_eq!(crm.text(phones).await, "Parent=");
    // И когда отказало само сохранение, уже после флоу.
    let refused = crm.ask("POST", "/api/records/account", Some(json!({"name": "Good", "parent_id": "nobody"}))).await;
    assert_eq!(refused.status, 400, "{}", refused.text);
    assert_eq!(crm.text(phones).await, "Parent=");

    crm.account(json!({"name": "Good", "parent_id": parent})).await;
    assert_eq!(crm.text(phones).await, "Good=from the flow, Parent=from the flow");

    // Пачка: негодная запись не мешает остальным, а сделанное флоу остаётся один раз.
    let batch = json!({"records": [{"name": "Bad"}, {"name": "Second"}]});
    let results = crm.made("/api/records/account/batch", batch).await["results"].clone();
    assert_eq!((&results[0]["error"]["message"], &results[1]["action"]), (&json!("No"), &json!("created")), "{results}");

    // Свою запись шагом не правят: её поля — в ответе.
    let own = crm.flow("own", json!([step("mine", json!({"operation": "update", "object": "account", "id": "${ .payload.records[0].record_id }", "record": {"phone": "1"}}))])).await;
    crm.ask("DELETE", &format!("/api/objects/account/flows/{id}"), None).await;
    let own = crm.before(own, json!({"events": ["changed"]})).await;
    let failed = crm.ask("PATCH", &format!("/api/records/account/{parent}"), Some(json!({"name": "Renamed"}))).await;
    assert_eq!(failed.json()["error"]["code"], "trigger_failed", "{}", failed.text);
    let why = crm.text("SELECT error::text FROM flowman.executions ORDER BY id DESC LIMIT 1").await;
    assert!(why.contains("this record is being saved right now: answer with") && why.contains("HTTP 400"), "{why}");
    crm.ask("DELETE", &format!("/api/objects/account/flows/{own}"), None).await;

    // Флоу сделал часть и упал, а запись сохраняют без него: от него ничего не остаётся.
    let half = crm.flow("half", json!([create("Half"), {"stop": {"raise": {"error": {"type": "https://x.test/lost", "status": 500}}}}])).await;
    let half = crm.before(half, json!({"events": ["changed"], "on_failure": "skip"})).await;
    let saved = crm.ask("PATCH", &format!("/api/records/account/{parent}"), Some(json!({"name": "Renamed"}))).await;
    assert_eq!(saved.status, 200, "{}", saved.text);
    assert_eq!(crm.crm.number("SELECT count(*) FROM crm.account WHERE name = 'Half'").await, 0);
    crm.ask("DELETE", &format!("/api/objects/account/flows/{half}"), None).await;

    // Так же — с ответом, которого не понять: забытым и о чужой записи.
    for (name, answer) in [("forgot", create("Half")), ("alien", json!({"a": {"set": "${ {changes: [{index: 7, reject: \"No\"}]} }"}}))] {
        let flow = crm.flow(name, json!([create("Half"), answer])).await;
        let id = crm.before(flow, json!({"events": ["changed"], "on_failure": "skip"})).await;
        let saved = crm.ask("PATCH", &format!("/api/records/account/{parent}"), Some(json!({"name": name}))).await;
        assert_eq!((saved.status, &saved.json()["name"]), (200, &json!(name)), "{}", saved.text);
        assert_eq!(crm.crm.number("SELECT count(*) FROM crm.account WHERE name = 'Half'").await, 0, "{name}");
        crm.ask("DELETE", &format!("/api/objects/account/flows/{id}"), None).await;
    }

    // Флоу, который остановился ждать, решения не даст.
    let slow = crm.flow("slow", json!([create("Slow"), {"nap": {"wait": {"hours": 1}}}])).await;
    crm.before(slow, json!({"events": ["changed"]})).await;
    let failed = crm.ask("PATCH", &format!("/api/records/account/{parent}"), Some(json!({"name": "Again"}))).await;
    assert!(failed.status == 400 && failed.text.contains("before a save must finish at once"), "{}", failed.text);
    assert_eq!(crm.crm.number("SELECT count(*) FROM crm.account WHERE name IN ('Slow', 'Again')").await, 0);
    crm.crm.flows.stop().await;
}

/// Откатанное за упавшим флоу изменением не считается: пачку из-за него не повторяют, и флоу зовут один раз.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn what_a_failed_flow_wrote_does_not_repeat_a_batch(db: PgPool) {
    let crm = Within::start(&db).await;
    let half = crm.flow("half", json!([create("Half"), {"stop": {"raise": {"error": {"type": "https://x.test/lost", "status": 500}}}}])).await;
    crm.before(half, json!({"events": ["created"], "on_failure": "skip"})).await;
    let picky = json!({"a": {"set": "${ {changes: [.payload.records[] | select(.record.name == \"Bad\") | {index, reject: \"No\"}]} }"}});
    let picky = crm.flow("picky", json!([picky])).await;
    crm.before(picky, json!({"events": ["created"]})).await;
    let batch = json!({"records": [{"name": "Bad"}, {"name": "Good"}]});
    let results = crm.made("/api/records/account/batch", batch).await["results"].clone();
    assert_eq!((&results[0]["error"]["message"], &results[1]["action"]), (&json!("No"), &json!("created")), "{results}");
    assert_eq!(crm.text("SELECT string_agg(name, ' ') FROM crm.account").await, "Good");
    let runs = "SELECT count(*) FROM flowman.executions e JOIN flowman.flows f ON f.id = e.flow_id WHERE f.api_name = 'half'";
    assert_eq!(crm.crm.number(runs).await, 1);
    crm.crm.flows.stop().await;
}

/// Тысяча обращений — на всё сохранение: что сделали триггеры, того флоу уже не сделает.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn triggers_and_flows_share_the_calls_of_a_save(db: PgPool) {
    let crm = Within::start(&db).await;
    let parent = crm.account(json!({"name": "Parent"})).await;
    let read = step("read", json!({"operation": "get", "object": "account", "id": parent}));
    let reads = json!({"reads": {"for": {"each": "i", "in": "${ [range(5)] }"}, "do": [read]}});
    let flow = crm.flow("reads", json!([reads, agree()])).await;
    let condition = json!({"logic": "and", "conditions": [{"field": "name", "op": "eq", "value": "Inner"}]});
    crm.before(flow, json!({"events": ["created"], "condition": condition})).await;
    // Вставка — тоже обращение: у «Many» их до флоу 998, у «Few» — 11.
    let source = "const count = {Many: 997, Few: 10}[record.name] ?? 0;
                  for (let i = 0; i < count; i++) db.get('account', record.id);
                  if (count) db.insert('account', {name: 'Inner'});";
    crm.made("/api/objects/account/triggers", json!({"label": "Reads", "timing": "after", "events": ["insert"], "source": source})).await;
    let refused = crm.ask("POST", "/api/records/account", Some(json!({"name": "Many"}))).await;
    assert_eq!(refused.status, 400, "{}", refused.text);
    let why = crm.text("SELECT error::text FROM flowman.executions ORDER BY id DESC LIMIT 1").await;
    assert!(why.contains("at most 1000 db calls"), "{why}");
    crm.account(json!({"name": "Few"})).await;
    assert_eq!(crm.text("SELECT string_agg(name, ' ' ORDER BY name) FROM crm.account").await, "Few Inner Parent");
    crm.crm.flows.stop().await;
}

/// Просьбу, от которой шаг отказался, пока она ждала очереди, сохранение не исполняет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_abandoned_request_is_not_done(db: PgPool) {
    let crm = Within::start(&db).await;
    let source = "const end = Date.now() + 1500; while (record.name === 'Slow' && Date.now() < end) {}";
    crm.made("/api/objects/account/triggers", json!({"label": "Slow", "timing": "before", "events": ["insert"], "source": source})).await;
    let mut late = create("Late");
    late["make"]["timeout"] = json!({"after": {"milliseconds": 300}});
    let given_up = json!({"given_up": {"try": [late], "catch": {"do": [{"x": {"set": {"x": 1}}}]}}});
    let late = json!({"late": {"do": [{"nap": {"wait": {"milliseconds": 200}}}, given_up]}});
    let flow = crm.flow("both", json!([{"both": {"fork": {"branches": [create("Slow"), late]}}}, agree()])).await;
    let condition = json!({"logic": "and", "conditions": [{"field": "name", "op": "eq", "value": "Acme"}]});
    crm.before(flow, json!({"events": ["created"], "condition": condition})).await;
    crm.account(json!({"name": "Acme"})).await;
    assert_eq!(crm.text("SELECT string_agg(name, ' ' ORDER BY name) FROM crm.account").await, "Acme Slow");
    crm.crm.flows.stop().await;
}

/// Все восемь запросов шага отвечают внутри сохранения так же, как снаружи.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn every_operation_works_inside_a_save(db: PgPool) {
    let crm = Within::start(&db).await;
    let field = json!({"name": "code__c", "label": "Code", "type": "text", "length": 20, "external_id": true});
    let made = crm.ask("POST", "/api/objects/account/fields", Some(field)).await;
    assert!(made.status < 300, "{}", made.text);
    let parent = crm.account(json!({"name": "Parent"})).await;
    let operation = |name: &str, fields: Value| {
        let mut fields = fields;
        fields["object"] = json!("account");
        json!({ name: { "mycrm": fields, "export": {"as": format!("${{ $context + {{{name}: .}} }}")} } })
    };
    let steps = json!([
        operation("made", json!({"operation": "create", "record": {"name": "A / B?"}})),
        operation("got", json!({"operation": "get", "id": "${ $context.made.id }"})),
        operation("changed", json!({"operation": "update", "id": "${ $context.made.id }", "record": {"phone": "5"}})),
        operation("put", json!({"operation": "upsert", "key": "code__c", "value": "a/b c?", "record": {"name": "By key"}})),
        operation("again", json!({"operation": "upsert", "key": "code__c", "value": "a/b c?", "record": {"phone": "6"}})),
        operation("found", json!({"operation": "find", "conditions": [{"field": "name", "op": "eq", "value": "A / B?"}]})),
        operation("many", json!({"operation": "create", "records": [{"name": "One"}, {"name": "Two"}]})),
        operation("gone", json!({"operation": "delete", "id": "${ $context.made.id }"})),
        operation("all_gone", json!({"operation": "delete", "ids": "${ [$context.many.results[].id] }"})),
        {"decide": {"set": "${ {changes: [{index: 0, set: {phone: ([$context.got.name, $context.changed.phone, $context.put.name, $context.again.phone, ($context.found.total | tostring), $context.many.results[0].action] | join(\"|\"))}}]} }"}}
    ]);
    let flow = crm.flow("every", steps).await;
    crm.before(flow, json!({"events": ["changed"]})).await;
    let saved = crm.ask("PATCH", &format!("/api/records/account/{parent}"), Some(json!({"name": "Renamed"}))).await;
    let error = crm.text("SELECT coalesce(error::text, output::text) FROM flowman.executions ORDER BY id DESC LIMIT 1").await;
    assert_eq!(saved.status, 200, "{} {error}", saved.text);
    assert_eq!(saved.json()["phone"], "A / B?|5|By key|6|1|created", "{error}");
    let left = "SELECT string_agg(name || coalesce(phone, ''), ', ' ORDER BY name) FROM crm.account WHERE NOT is_deleted";
    assert_eq!(crm.text(left).await, "By key6, RenamedA / B?|5|By key|6|1|created");
    crm.crm.flows.stop().await;
}

/// Правка флоу снова его не запускает, а прочие — запускает; двое взаимных останавливаются.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_does_not_start_itself(db: PgPool) {
    let crm = Within::start(&db).await;
    let touch = |phone: &str| step("touch", json!({"operation": "update", "object": "account", "id": "${ .payload.records[0].record_id }", "record": {"phone": format!("${{ (.payload.records[0].record.phone // \"\") + \"{phone}\" }}")}}));
    let (a, b) = (crm.flow("a", json!([touch("a")])).await, crm.flow("b", json!([touch("b")])).await);
    let first = crm.subscribe("account", a, json!({"events": ["changed"]})).await;
    let account = crm.account(json!({"name": "Acme"})).await;
    let rename = async |name: &str| {
        let saved = crm.ask("PATCH", &format!("/api/records/account/{account}"), Some(json!({"name": name, "phone": null}))).await;
        assert_eq!(saved.status, 200, "{}", saved.text);
        crm.settled().await;
    };
    let phone = "SELECT phone FROM crm.account WHERE name <> 'x'";
    let runs = "SELECT string_agg(f.api_name, '' ORDER BY f.api_name) FROM flowman.executions e JOIN flowman.flows f ON f.id = e.flow_id";
    rename("One").await;
    assert_eq!((crm.text(phone).await, crm.text(runs).await), ("a".into(), "a".into()));

    // Человека начинают оба, и каждый — ещё раз из-за другого.
    crm.subscribe("account", b, json!({"events": ["changed"]})).await;
    rename("Two").await;
    assert_eq!(crm.text(runs).await, "aaabb");
    let chains = "SELECT string_agg(flow_chain::text, ' ' ORDER BY flow_chain, number) FROM crm.flow_delivery WHERE created_date > (SELECT created_date FROM crm.flow_delivery ORDER BY number LIMIT 1)";
    assert_eq!(crm.text(chains).await, format!("{{}} {{}} {{{a}}} {{{b}}}"));

    // Флоу до сохранения, чей шаг создаёт запись того же объекта, себя не зовёт и на своей же записи.
    crm.ask("DELETE", &format!("/api/objects/account/flows/{first}"), None).await;
    let twin = crm.flow("twin", json!([create("Twin"), agree()])).await;
    crm.before(twin, json!({"events": ["created"]})).await;
    crm.account(json!({"name": "Original"})).await;
    assert_eq!(crm.crm.number("SELECT count(*) FROM crm.account WHERE name = 'Twin'").await, 1);
    crm.crm.flows.stop().await;
}

/// Сохранение в шаге флоу ждёт своих флоу на месте внешнего: очередь из пяти вложенных не упирается в четыре места.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saves_inside_saves_share_a_place(db: PgPool) {
    let crm = Within::start(&db).await;
    for n in 0..6 {
        let flow = crm.flow(&format!("nested{n}"), json!([create(&format!("n{}", n + 1)), agree()])).await;
        let condition = json!({"logic": "and", "conditions": [{"field": "name", "op": "eq", "value": format!("n{n}")}]});
        crm.before(flow, json!({"events": ["created"], "condition": condition})).await;
    }
    crm.account(json!({"name": "n0"})).await;
    assert_eq!(crm.text("SELECT string_agg(name, ' ' ORDER BY name) FROM crm.account").await, "n0 n1 n2 n3 n4 n5 n6");
    crm.crm.flows.stop().await;
}

/// Запись, к которой привела цепочка из `length` флоу.
async fn saved_by(db: &PgPool, length: i64, name: &str) {
    let mut tx = db.begin().await.unwrap();
    let chain: Vec<String> = (1001..=1000 + length).map(|flow| flow.to_string()).collect();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true), set_config('crm.flow_chain', $1, true)")
        .bind(format!("{{{}}}", chain.join(",")))
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO crm.account (name) VALUES ($1)").bind(name).execute(&mut *tx).await.unwrap();
    // Вторая правка той же транзакции дела не меняет.
    sqlx::query("UPDATE crm.account SET phone = '1' WHERE name = $1").bind(name).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
}

/// Цепочка из десяти флоу дальше не идёт, и это видно в журнале доставок.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_long_chain_of_flows_stops(db: PgPool) {
    let crm = Within::start(&db).await;
    let flow = crm.flow("last", json!([create("Made")])).await;
    crm.subscribe("account", flow, json!({})).await;
    for (length, name) in [(9, "Nine"), (10, "Ten")] {
        saved_by(&db, length, name).await;
    }
    crm.settled().await;
    let seen = "SELECT string_agg(coalesce(d.error, d.status) || ' ' || d.attempts, ', ' ORDER BY d.number) FROM crm.flow_delivery d";
    assert_eq!(crm.text(seen).await, "done 1, not started: flows started each other ten times in a row 0");
    // Повторить можно: решает человек.
    let id = crm.text("SELECT subscription_id::text FROM crm.flow_delivery LIMIT 1").await;
    assert_eq!(crm.made(&format!("/api/objects/account/flows/{id}/retry-failed"), json!({})).await["retried"], 1);
    crm.settled().await;
    assert_eq!(crm.crm.number("SELECT count(*) FROM crm.flow_delivery WHERE run_status = 'completed'").await, 2);

    // Правка десятого флоу не зовёт и флоу до сохранения.
    let eleventh = crm.flow("eleventh", json!([agree()])).await;
    let condition = json!({"logic": "and", "conditions": [{"field": "name", "op": "eq", "value": "Made"}]});
    crm.before(eleventh, json!({"events": ["created"], "condition": condition})).await;
    saved_by(&db, 9, "Full").await;
    crm.settled().await;
    let why = crm.text("SELECT error::text FROM flowman.executions ORDER BY id DESC LIMIT 1").await;
    assert!(why.contains("was not run: flows started each other ten times in a row"), "{why}");
    crm.crm.flows.stop().await;
}
