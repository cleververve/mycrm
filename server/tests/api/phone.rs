//! Звонки и поиск записей по номеру телефона (MC-100, `docs/phone-calls.md`).

use super::*;

/// Что нашлось по номеру: `объект:название:поле`, по порядку ответа.
async fn matched(u: &Users, who: &str, number: &str) -> Vec<String> {
    let found = u.ok(who, "GET", &format!("phone-matches?number={}", percent_encode(number)), None).await;
    assert_eq!(found["number"], number);
    let text = |m: &Value, key: &str| m[key].as_str().unwrap().to_string();
    found["matches"].as_array().unwrap().iter().map(|m| format!("{}:{}:{}", text(m, "object"), text(m, "name"), text(m, "field"))).collect()
}

async fn person(u: &Users, who: &str, object: &str, last_name: &str, more: Value) -> String {
    let mut body = json!({ "last_name": last_name });
    if object == "lead" {
        body["company"] = json!("Co");
    }
    body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    u.create(who, object, body).await
}

/// Связи звонка: `[contact_id, lead_id, account_id]`.
fn links(call: &Value) -> [Value; 3] {
    ["contact_id", "lead_id", "account_id"].map(|key| call[key].clone())
}

async fn rang(u: &Users, who: &str, body: Value) -> Value {
    let id = u.create(who, "voice_call", body).await;
    u.ok(who, "GET", &format!("records/voice_call/{id}"), None).await
}

/// Номера сравниваются цифрами с конца: код страны, скобки и пробелы не мешают; короткий номер — только целиком.
/// Совпавшие целиком идут первыми, остальные — недавно изменённые сверху.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_number_finds_the_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme", "phone": "(044) 123-45-67" })).await;
    person(&u, "dana", "contact", "Ann", json!({ "phone": "+380 (44) 123-45-67", "account_id": acme })).await;
    person(&u, "dana", "contact", "Bob", json!({ "mobile_phone": "044 123 45 67" })).await;
    person(&u, "dana", "lead", "Lee", json!({ "phone": "555-0100 x12", "mobile_phone": "0044\u{a0}20 7946\u{2013}0958" })).await;
    u.create("dana", "account", json!({ "name": "Desk", "phone": "101" })).await;
    u.create("dana", "account", json!({ "name": "No phone" })).await;
    u.create("dana", "account", json!({ "name": "Words", "phone": "ask the reception" })).await;

    // Номер у Ann, Bob и Acme один, записан по-разному. Первым — тот, у кого он совпал целиком.
    let ann_first = ["contact:Ann:phone", "contact:Bob:mobile_phone", "account:Acme:phone"];
    let bob_first = ["contact:Bob:mobile_phone", "contact:Ann:phone", "account:Acme:phone"];
    assert_eq!(matched(&u, "dana", "+380441234567").await, ann_first);
    assert_eq!(matched(&u, "dana", "380 44 123-45-67").await, ann_first);
    // Нули впереди — выход на город или за границу, а не часть номера.
    assert_eq!(matched(&u, "dana", "0441234567").await, bob_first);
    assert_eq!(matched(&u, "dana", "00380441234567").await, ann_first);
    // Хвост из семи цифр — уже номер, из шести — ещё нет.
    assert_eq!(matched(&u, "dana", "123-45-67").await, bob_first);
    assert_eq!(matched(&u, "dana", "23-45-67").await, [] as [&str; 0]);
    // Длиннее записанного: записанный — его хвост.
    assert_eq!(matched(&u, "dana", "+1 380 44 123 45 67").await, bob_first);
    // Другой номер с теми же последними шестью цифрами.
    assert_eq!(matched(&u, "dana", "+380449234567").await, [] as [&str; 0]);
    // «8» перед кодом города и код страны — одно и то же место номера: равны десять цифр с конца.
    person(&u, "dana", "contact", "Zoe", json!({ "phone": "8 (800) 555-35-35" })).await;
    assert_eq!(matched(&u, "dana", "+7 800 555 35 35").await, ["contact:Zoe:phone"]);
    assert_eq!(matched(&u, "dana", "88005553535").await, ["contact:Zoe:phone"]);
    assert_eq!(matched(&u, "dana", "800 555 35 35").await, ["contact:Zoe:phone"]);
    assert_eq!(matched(&u, "dana", "+7 801 555 35 35").await, [] as [&str; 0]);
    // Девять цифр из десяти — уже не тот номер, хотя общих больше семи.
    assert_eq!(matched(&u, "dana", "+7 900 555 35 35").await, [] as [&str; 0]);

    // «(0)» набирают только внутри страны; второй номер после косой черты — другой номер, а код города перед ней — нет.
    person(&u, "dana", "contact", "Fay", json!({ "phone": "+33 (0)1 23 45 67 89", "mobile_phone": "044 765 43 21 / 044 765 43 22" })).await;
    person(&u, "dana", "contact", "Gus", json!({ "phone": "030/7654321" })).await;
    assert_eq!(matched(&u, "dana", "+33123456789").await, ["contact:Fay:phone"]);
    assert_eq!(matched(&u, "dana", "01 23 45 67 89").await, ["contact:Fay:phone"]);
    assert_eq!(matched(&u, "dana", "+380447654321").await, ["contact:Fay:mobile_phone"]);
    assert_eq!(matched(&u, "dana", "+380447654322").await, [] as [&str; 0]);
    assert_eq!(matched(&u, "dana", "+49 30 7654321").await, ["contact:Gus:phone"]);
    // «+38 (0)44 …»: здесь ноль в скобках — часть кода страны. Нули выхода за границу в счёт цифр до черты не идут.
    person(&u, "dana", "contact", "Hal", json!({ "phone": "+38 (0)44 555-66-77", "mobile_phone": "0049 2152 / 12345" })).await;
    assert_eq!(matched(&u, "dana", "+380445556677").await, ["contact:Hal:phone"]);
    assert_eq!(matched(&u, "dana", "044 555 66 77").await, ["contact:Hal:phone"]);
    assert_eq!(matched(&u, "dana", "+49 2152 12345").await, ["contact:Hal:mobile_phone"]);
    // Невидимые знаки из адресной книги телефона и типографские тире номера не меняют.
    assert_eq!(matched(&u, "dana", "\u{202a}+33\u{2009}1\u{2212}23\u{2011}45\u{200b}67\u{2003}89\u{202c}").await, ["contact:Fay:phone"]);

    // Добавочный в номер не входит, как бы его ни записали.
    assert_eq!(matched(&u, "dana", "5550100").await, ["lead:Lee:phone"]);
    assert_eq!(matched(&u, "dana", "555 0100 ext. 7").await, ["lead:Lee:phone"]);
    assert_eq!(matched(&u, "dana", "555010012").await, [] as [&str; 0]);
    assert_eq!(matched(&u, "dana", "+44 (20) 7946.0958").await, ["lead:Lee:mobile_phone"]);

    // Короткий номер находит только себя и хвостом длинного не считается.
    assert_eq!(matched(&u, "dana", "101").await, ["account:Desk:phone"]);
    assert_eq!(matched(&u, "dana", "0101").await, ["account:Desk:phone"]);
    assert_eq!(matched(&u, "dana", "5550101").await, [] as [&str; 0]);
    assert_eq!(matched(&u, "dana", "1").await, [] as [&str; 0]);

    // Цифр нет — искать нечего.
    for nothing in ["", "anonymous", "+", "000"] {
        assert_eq!(matched(&u, "dana", nothing).await, [] as [&str; 0], "{nothing:?}");
    }
    let found = u.ok("dana", "GET", "phone-matches", None).await;
    assert_eq!(found, json!({ "number": "", "matches": [], "more": false }));
    let long = "1".repeat(81);
    assert_eq!(u.refused("dana", "GET", &format!("phone-matches?number={long}"), None, "invalid_value").await, "number");
    assert_eq!(matched(&u, "dana", &"1".repeat(80)).await, [] as [&str; 0]);
}

/// Запись в ответе — с Id; показано не больше пяти на объект, недавно изменённые первыми.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_shared_number_shows_the_latest_five(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let mut ids = Vec::new();
    for n in 1..=6 {
        ids.push(person(&u, "root", "contact", &format!("C{n}"), json!({ "phone": "+1 415 555 0100" })).await);
    }
    let found = u.ok("root", "GET", "phone-matches?number=4155550100", None).await;
    assert_eq!(found["more"], true);
    assert_eq!(found["matches"].as_array().unwrap().len(), 5);
    assert_eq!(found["matches"][0], json!({ "object": "contact", "id": ids[5], "name": "C6", "field": "phone" }));
    // Правка поднимает запись наверх.
    u.ok("root", "PATCH", &format!("records/contact/{}", ids[0]), Some(json!({ "title": "CEO" }))).await;
    assert_eq!(matched(&u, "root", "4155550100").await, ["C1", "C6", "C5", "C4", "C3"].map(|name| format!("contact:{name}:phone")));

    u.ok("root", "DELETE", &format!("records/contact/{}", ids[5]), None).await;
    let found = u.ok("root", "GET", "phone-matches?number=4155550100", None).await;
    assert_eq!((found["more"].clone(), found["matches"].as_array().unwrap().len()), (json!(false), 5));
    assert_eq!(matched(&u, "root", "4155550100").await[4], "contact:C2:phone");
}

/// Чужую запись, скрытое поле и объект без права чтения номер не выдаёт.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_number_finds_only_what_the_user_sees(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    person(&u, "dana", "contact", "Hers", json!({ "phone": "555 123 4567" })).await;
    person(&u, "eve", "contact", "Own", json!({ "mobile_phone": "555 123 4567" })).await;
    person(&u, "dana", "lead", "Lead", json!({ "phone": "555 123 4567" })).await;
    let all = ["contact:Own:mobile_phone", "contact:Hers:phone", "lead:Lead:phone"];
    assert_eq!(matched(&u, "eve", "5551234567").await, all);

    u.share("contact", "private").await;
    assert_eq!(matched(&u, "eve", "5551234567").await, ["contact:Own:mobile_phone", "lead:Lead:phone"]);
    assert_eq!(matched(&u, "root", "5551234567").await, all);
    u.share("contact", "read").await;

    // Поле скрыто — по нему запись не находится, хотя сама видна.
    let role = u.give_role("eve", "Narrow", json!({ "contact": full(), "lead": full() })).await;
    assert_eq!(matched(&u, "eve", "5551234567").await, all);
    set_fields(&u, &role, "contact", json!({ "mobile_phone": "none" })).await;
    assert_eq!(matched(&u, "eve", "5551234567").await, ["contact:Hers:phone", "lead:Lead:phone"]);
    set_fields(&u, &role, "contact", json!({ "mobile_phone": "read" })).await;
    set_rights(&u, &role, json!({ "contact": full() })).await;
    assert_eq!(matched(&u, "eve", "5551234567").await, ["contact:Own:mobile_phone", "contact:Hers:phone"]);
    assert_eq!(matched(&u, "dana", "5551234567").await, all);

    // Лид, ставший контактом, не находится, даже когда номера у контакта уже нет.
    let lead = person(&u, "dana", "lead", "Gone", json!({ "phone": "555 987 6543" })).await;
    assert_eq!(matched(&u, "dana", "5559876543").await, ["lead:Gone:phone"]);
    let converted = u.ok("dana", "POST", &format!("leads/{lead}/convert"), Some(json!({ "create_opportunity": false }))).await;
    assert_eq!(matched(&u, "dana", "5559876543").await, ["contact:Gone:phone", "account:Co:phone"]);
    for object in ["contact", "account"] {
        let path = format!("records/{object}/{}", converted[format!("{object}_id")].as_str().unwrap());
        u.ok("dana", "PATCH", &path, Some(json!({ "phone": null }))).await;
    }
    assert_eq!(matched(&u, "dana", "5559876543").await, [] as [&str; 0]);
}

/// Отметка «телефон» ставится текстовому полю любого объекта, и по нему ищут сразу; звонки сами в поиск не попадают.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn any_text_field_may_hold_a_phone_number(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let described = u.ok("root", "GET", "objects/contact", None).await;
    assert_eq!((&field(&described, "phone")["text_format"], &field(&described, "mobile_phone")["text_format"]), (&json!("phone"), &json!("phone")));
    assert_eq!(field(&described, "title")["text_format"], Value::Null);
    let described = u.ok("root", "GET", "objects/voice_call", None).await;
    assert_eq!((&field(&described, "from_number")["text_format"], &field(&described, "to_number")["text_format"]), (&json!("phone"), &json!("phone")));

    u.ok("root", "POST", "objects", Some(json!({ "name": "site", "label": "Site" }))).await;
    u.ok("root", "POST", "objects/site/fields", Some(json!({ "name": "desk", "type": "text", "label": "Desk" }))).await;
    u.ok("root", "POST", "objects/site/fields", Some(json!({ "name": "floor", "type": "integer", "label": "Floor" }))).await;
    u.create("root", "site", json!({ "name": "Kyiv", "desk": "+380 44 765 43 21" })).await;
    u.create("root", "voice_call", json!({ "from_number": "+380447654321", "to_number": "+380447654321" })).await;
    assert_eq!(matched(&u, "root", "+380447654321").await, [] as [&str; 0]);

    let index = async || -> Vec<String> {
        sqlx::query_scalar("SELECT indexdef FROM pg_indexes WHERE schemaname = 'crm' AND tablename = 'site' AND indexname LIKE '%\\_phone'")
            .fetch_all(&db)
            .await
            .unwrap()
    };
    let path = "objects/site/fields/desk";
    let described = u.ok("root", "PATCH", path, Some(json!({ "text_format": "phone" }))).await;
    assert_eq!(field(&described, "desk")["text_format"], "phone");
    assert_eq!(matched(&u, "root", "+380447654321").await, ["site:Kyiv:desk"]);
    let made = index().await;
    assert!(made.len() == 1 && made[0].contains("crm.phone_tail(desk) text_pattern_ops"), "{made:?}");
    // Повтор и правка других свойств отметки не трогают.
    u.ok("root", "PATCH", path, Some(json!({ "text_format": "phone", "label": "Front desk" }))).await;
    let described = u.ok("root", "PATCH", path, Some(json!({ "label": "Desk" }))).await;
    assert_eq!((field(&described, "desk")["text_format"].clone(), index().await.len()), (json!("phone"), 1));
    // Правка длины перестраивает колонку: отметка, индекс и поиск остаются.
    let described = u.ok("root", "PATCH", path, Some(json!({ "length": 40 }))).await;
    assert_eq!((field(&described, "desk")["text_format"].clone(), index().await.len()), (json!("phone"), 1));
    assert_eq!(matched(&u, "root", "+380447654321").await, ["site:Kyiv:desk"]);

    let described = u.ok("root", "PATCH", path, Some(json!({ "text_format": null }))).await;
    assert_eq!(field(&described, "desk")["text_format"], Value::Null);
    assert_eq!((matched(&u, "root", "+380447654321").await.len(), index().await.len()), (0, 0));

    // Не текст, название и формула номером не бывают; настраивает поля администратор.
    let formula = json!({ "name": "shout", "type": "formula", "label": "Shout", "formula": { "expression": "UPPER(name)", "result": "text" } });
    u.ok("root", "POST", "objects/site/fields", Some(formula)).await;
    for (path, body) in [
        ("objects/site/fields/floor", json!({ "text_format": "phone" })),
        ("objects/site/fields/name", json!({ "text_format": "phone" })),
        ("objects/site/fields/shout", json!({ "text_format": "phone" })),
        ("objects/contact/fields/description", json!({ "text_format": "phone" })),
    ] {
        assert_eq!(u.refused("root", "PATCH", path, Some(body), "not_a_phone").await, "text_format", "{path}");
    }
    let (status, _) = u.call("root", "PATCH", path, Some(json!({ "text_format": "email" }))).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    u.refused("dana", "PATCH", path, Some(json!({ "text_format": "phone" })), "forbidden").await;
    u.ok("root", "PATCH", path, Some(json!({ "text_format": "phone" }))).await;
    // С полем уходит и его индекс.
    u.ok("root", "DELETE", path, None).await;
    assert_eq!((matched(&u, "root", "+380447654321").await.len(), index().await.len()), (0, 0));
}

/// Звонок называется по направлению и сам находит контакт, лид или клиента — если тот один.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_call_finds_whom_it_is_with(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme", "phone": "+1 415 555 0100" })).await;
    let ann = person(&u, "dana", "contact", "Ann", json!({ "phone": "+1 415 555 0111", "account_id": acme })).await;
    let lee = person(&u, "dana", "lead", "Lee", json!({ "mobile_phone": "+1 415 555 0122" })).await;
    let null = Value::Null;
    let nobody = [null.clone(), null.clone(), null.clone()];

    // Входящий: собеседник — тот, кто звонит.
    let call = rang(&u, "dana", json!({ "from_number": "+14155550111", "to_number": "+14155550100" })).await;
    assert_eq!(links(&call), [json!(ann), null.clone(), json!(acme)]);
    assert_eq!((&call["name"], &call["direction"], &call["status"]), (&json!("Inbound call"), &json!("Inbound"), &json!("Completed")));
    assert_eq!(call["owner_id"], u.ids["dana"]);
    assert!(call["started_at"].is_string());
    // Исходящий: тот, кому звонят.
    let call = rang(&u, "dana", json!({ "direction": "Outbound", "from_number": "+14155550111", "to_number": "(415) 555-0122" })).await;
    assert_eq!((links(&call), &call["name"]), ([null.clone(), json!(lee), null.clone()], &json!("Outbound call")));
    // Общий номер компании: контакта нет — нашёлся клиент.
    let call = rang(&u, "dana", json!({ "from_number": "4155550100" })).await;
    assert_eq!(links(&call), [null.clone(), null.clone(), json!(acme)]);
    // Программа прислала номер числом: в базе он — текст, и находит так же.
    let call = rang(&u, "dana", json!({ "from_number": 14155550111_i64 })).await;
    assert_eq!((links(&call), &call["from_number"]), ([json!(ann), null.clone(), json!(acme)], &json!("14155550111")));
    // Внутренний звонок, незнакомый номер, звонок без номера и своё направление ни к кому не привязаны.
    for (body, name) in [
        (json!({ "direction": "Internal", "from_number": "+14155550111", "to_number": "+14155550111" }), "Internal call"),
        (json!({ "from_number": "+14155559999" }), "Inbound call"),
        (json!({ "from_number": "  " }), "Inbound call"),
        (json!({}), "Inbound call"),
        (json!({ "direction": "Outbound", "from_number": "+14155550111" }), "Outbound call"),
        (json!({ "from_number": "anonymous" }), "Inbound call"),
        (json!({ "direction": "Incoming", "from_number": "+14155550111" }), "Call"),
    ] {
        let call = rang(&u, "dana", body.clone()).await;
        assert_eq!((links(&call), &call["name"]), (nobody.clone(), &json!(name)), "{body}");
    }
    // Местного номера из семи цифр привязке мало — им кончаются и чужие номера; поиск его показывает.
    assert_eq!(links(&rang(&u, "dana", json!({ "from_number": "555-0111" })).await), nobody);
    assert_eq!(matched(&u, "dana", "555-0111").await, ["contact:Ann:phone"]);
    // Своё название и своя связь остаются: человек знает лучше.
    let call = rang(&u, "dana", json!({ "name": "About the invoice", "from_number": "+14155550111", "lead_id": lee })).await;
    assert_eq!((links(&call), &call["name"]), ([null.clone(), json!(lee), null.clone()], &json!("About the invoice")));
    let call = rang(&u, "dana", json!({ "from_number": "+14155550111", "account_id": acme })).await;
    assert_eq!(links(&call), [null.clone(), null.clone(), json!(acme)]);
    assert_eq!(rang(&u, "dana", json!({ "name": 42 })).await["name"], "42");
    // Связь, названная пустой, — не связь.
    let call = rang(&u, "dana", json!({ "from_number": "+14155550111", "contact_id": null, "lead_id": null })).await;
    assert_eq!(links(&call), [json!(ann), null.clone(), json!(acme)]);

    // Правка номера уже записанный звонок не перепривязывает и не переименовывает.
    let id = call["id"].as_str().unwrap();
    let call = u.ok("dana", "PATCH", &format!("records/voice_call/{id}"), Some(json!({ "direction": "Outbound", "to_number": "+14155550122" }))).await;
    assert_eq!((links(&call), &call["name"]), ([json!(ann), null.clone(), json!(acme)], &json!("Inbound call")));
    let call = u.ok("dana", "PATCH", &format!("records/voice_call/{id}"), Some(json!({ "contact_id": null, "account_id": null }))).await;
    assert_eq!(links(&call), nobody);

    // Пачкой — то же, что по одной.
    let both = json!({ "records": [{ "from_number": "+14155550111" }, { "direction": "Outbound", "to_number": "+14155550122" }] });
    let made = u.ok("dana", "POST", "records/voice_call/batch", Some(both)).await;
    let ids: Vec<&str> = made["results"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap_or_else(|| panic!("{made}"))).collect();
    let first = u.ok("dana", "GET", &format!("records/voice_call/{}", ids[0]), None).await;
    let second = u.ok("dana", "GET", &format!("records/voice_call/{}", ids[1]), None).await;
    assert_eq!((links(&first), links(&second)), ([json!(ann), null.clone(), json!(acme)], [null.clone(), json!(lee), null.clone()]));

    // Лид, ставший контактом, звонившего уже не представляет: звонок находит контакт.
    let converted = u.ok("dana", "POST", &format!("leads/{lee}/convert"), Some(json!({ "create_opportunity": false }))).await;
    let call = rang(&u, "dana", json!({ "from_number": "+14155550122" })).await;
    assert_eq!(links(&call), [json!(converted["contact_id"]), null.clone(), json!(converted["account_id"])]);
    // У контакта номер стёрли — сам лид не находится всё равно.
    let contact = format!("records/contact/{}", converted["contact_id"].as_str().unwrap());
    u.ok("dana", "PATCH", &contact, Some(json!({ "mobile_phone": null, "phone": null }))).await;
    assert_eq!(links(&rang(&u, "dana", json!({ "from_number": "+14155550122" })).await), nobody);
    // В корзине — тоже.
    u.ok("dana", "DELETE", &format!("records/contact/{ann}"), None).await;
    assert_eq!(links(&rang(&u, "dana", json!({ "from_number": "+14155550111" })).await), nobody);
}

/// Несколько записей с одним номером: привязывается только то, что у них общее.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_shared_number_links_only_what_is_common(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme", "phone": "+44 20 7946 0000" })).await;
    let other = u.create("dana", "account", json!({ "name": "Other" })).await;
    person(&u, "dana", "contact", "Ann", json!({ "phone": "+44 20 7946 0958", "account_id": acme })).await;
    person(&u, "dana", "contact", "Bob", json!({ "mobile_phone": "020 7946 0958", "account_id": acme })).await;
    person(&u, "dana", "lead", "Lee", json!({ "phone": "+44 20 7946 0958" })).await;
    let null = Value::Null;
    let from = |number: &str| json!({ "from_number": number });

    // Номер у двух коллег один, как бы его ни записали: общий у них клиент. Лид с тем же номером уже не рассматривается.
    for number in ["+442079460958", "020 7946 0958", "79460958"] {
        assert_eq!(links(&rang(&u, "dana", from(number)).await), [null.clone(), null.clone(), json!(acme)], "{number}");
    }
    // Семь цифр — местный номер: таким никто не записан, а хвостом он не служит.
    assert_eq!(links(&rang(&u, "dana", from("946 0958")).await), [null.clone(), null.clone(), null.clone()]);
    // Коллега из другой компании или без неё — общего нет.
    let cy = person(&u, "dana", "contact", "Cy", json!({ "phone": "7946 0958", "account_id": other })).await;
    assert_eq!(links(&rang(&u, "dana", from("0079460958")).await), [null.clone(), null.clone(), null.clone()]);
    assert_eq!(links(&rang(&u, "dana", from("+1 20 7946 0958")).await), [null.clone(), null.clone(), null.clone()]);
    u.ok("dana", "PATCH", &format!("records/contact/{cy}"), Some(json!({ "account_id": null, "phone": "+44 20 7946 0958" }))).await;
    assert_eq!(links(&rang(&u, "dana", from("+442079460958")).await), [null.clone(), null.clone(), null.clone()]);
    u.ok("dana", "DELETE", &format!("records/contact/{cy}"), None).await;

    // Два лида с одним номером — выбирает человек; клиента с тем же номером за них не подставляют.
    person(&u, "dana", "lead", "L1", json!({ "phone": "+44 20 7946 0000" })).await;
    assert_eq!(links(&rang(&u, "dana", from("+442079460000")).await)[1], json!(u.ok("dana", "GET", "records/lead?q=L1", None).await["records"][0]["id"]));
    person(&u, "dana", "lead", "L2", json!({ "mobile_phone": "+44 20 7946 0000" })).await;
    assert_eq!(links(&rang(&u, "dana", from("+442079460000")).await), [null.clone(), null.clone(), null.clone()]);

    // Сохраняющий находит только то, что видит сам: чужой контакт звонок не выдаёт.
    u.share("contact", "private").await;
    u.share("account", "private").await;
    assert_eq!(links(&rang(&u, "eve", from("+442079460958")).await), [null.clone(), json!(u.ok("eve", "GET", "records/lead?q=Lee", None).await["records"][0]["id"]), null.clone()]);
    // Свой контакт у чужого клиента: клиента звонок за собой не открывает.
    let own = person(&u, "root", "contact", "Own", json!({ "phone": "+44 20 7946 0777", "account_id": acme, "owner_id": u.ids["eve"] })).await;
    assert_eq!(links(&rang(&u, "eve", from("+442079460777")).await), [json!(own), null.clone(), null.clone()]);
    assert_eq!(links(&rang(&u, "root", from("+442079460777")).await), [json!(own), null.clone(), json!(acme)]);
    // Роль не видит поля — по нему и не привяжет.
    u.share("contact", "read").await;
    let role = u.give_role("eve", "Narrow", json!({ "contact": full(), "voice_call": full(), "account": full() })).await;
    assert_eq!(links(&rang(&u, "eve", from("+442079460777")).await)[0], json!(own));
    set_fields(&u, &role, "contact", json!({ "phone": "none" })).await;
    assert_eq!(links(&rang(&u, "eve", from("+442079460777")).await), [null.clone(), null.clone(), null.clone()]);
    // Клиент контакта скрыт — общий клиент неизвестен, а сам контакт привязан.
    set_fields(&u, &role, "contact", json!({ "phone": "read", "account_id": "none" })).await;
    u.share("account", "read").await;
    assert_eq!(links(&rang(&u, "eve", from("+442079460777")).await), [json!(own), null.clone(), null.clone()]);
    // Связь звонка только для чтения — её ставит CRM, а не пользователь.
    set_fields(&u, &role, "contact", json!({ "account_id": "read" })).await;
    set_fields(&u, &role, "voice_call", json!({ "contact_id": "read", "account_id": "read" })).await;
    assert_eq!(links(&rang(&u, "eve", from("+442079460777")).await), [json!(own), null.clone(), json!(acme)]);
    // Роль не читает клиентов вовсе — клиента контакта звонок не ставит.
    set_rights(&u, &role, json!({ "contact": full(), "voice_call": full() })).await;
    assert_eq!(links(&rang(&u, "eve", from("+442079460777")).await), [json!(own), null.clone(), null.clone()]);
}

/// Номер, записанный у сотен контактов, никого не выбирает: что у них общего, по части судить нельзя.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_number_of_hundreds_links_nothing(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let people = |from: usize, to: usize| -> Value {
        (from..to).map(|n| json!({ "last_name": format!("P{n}"), "phone": "+1 415 555 0100", "account_id": acme })).collect::<Vec<_>>().into()
    };
    u.ok("root", "POST", "records/contact/batch", Some(json!({ "all_or_none": true, "records": people(0, 200) }))).await;
    let call = rang(&u, "root", json!({ "from_number": "+14155550100" })).await;
    assert_eq!(links(&call), [Value::Null, Value::Null, json!(acme)]);
    u.ok("root", "POST", "records/contact/batch", Some(json!({ "all_or_none": true, "records": people(200, 201) }))).await;
    let call = rang(&u, "root", json!({ "from_number": "+14155550100" })).await;
    assert_eq!(links(&call), [Value::Null, Value::Null, Value::Null]);
}

/// Время по часам базы со сдвигом в секундах — каким его прислала бы телефония.
async fn in_seconds(db: &PgPool, seconds: i32) -> String {
    sqlx::query_scalar("SELECT to_jsonb(now() + make_interval(secs => $1)) #>> '{}'").bind(f64::from(seconds)).fetch_one(db).await.unwrap()
}

/// Длительность считает база, начало уступает отставшим часам телефонии; звонок с одним ключом — одна запись, что бы о нём ни
/// сообщали.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_call_is_kept_as_it_goes(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let ann = person(&u, "dana", "contact", "Ann", json!({ "phone": "+1 415 555 0111" })).await;
    let by_key = "records/voice_call/by/call_key/pbx-17";
    let ringing = json!({ "status": "Ringing", "from_number": "+14155550111", "started_at": "2026-03-01T10:00:00Z", "channel": "Practice" });
    let call = u.ok("dana", "PUT", by_key, Some(ringing)).await;
    let id = call["id"].as_str().unwrap().to_string();
    assert_eq!((&call["contact_id"], &call["duration"], &call["call_key"]), (&json!(ann), &Value::Null, &json!("pbx-17")));

    let call = u.ok("dana", "PUT", by_key, Some(json!({ "status": "In Progress", "answered_at": "2026-03-01T10:00:07Z" }))).await;
    assert_eq!((call["id"].as_str().unwrap(), &call["duration"], &call["contact_id"]), (id.as_str(), &Value::Null, &json!(ann)));
    let done = json!({ "status": "Completed", "ended_at": "2026-03-01T10:03:07.4Z", "outcome": "Call Back" });
    let call = u.ok("dana", "PUT", by_key, Some(done)).await;
    assert_eq!((call["id"].as_str().unwrap(), &call["duration"]), (id.as_str(), &json!(181)));
    assert_eq!(u.listed("dana", "voice_call").await, ["Inbound call"]);

    let path = format!("records/voice_call/{id}");
    // Длительность не присылают, а без ответа разговора не было.
    u.refused("dana", "PATCH", &path, Some(json!({ "duration": 5 })), "read_only_field").await;
    assert_eq!(u.ok("dana", "PATCH", &path, Some(json!({ "answered_at": null }))).await["duration"], Value::Null);
    // Часы телефонии и CRM расходятся: ответ «позже» конца — ноль, а не минус.
    assert_eq!(u.ok("dana", "PATCH", &path, Some(json!({ "answered_at": "2026-03-01T10:03:09Z" }))).await["duration"], 0);
    // Часы телефонии отстают от часов CRM: конец или ответ чуть «раньше» начала звонка не останавливает, сдвигается начало.
    let call = u.ok("dana", "PATCH", &path, Some(json!({ "ended_at": "2026-03-01T09:59:59Z" }))).await;
    assert_eq!((&call["started_at"], &call["ended_at"]), (&json!("2026-03-01T09:59:59+00:00"), &json!("2026-03-01T09:59:59+00:00")));
    let call = u.ok("dana", "PATCH", &path, Some(json!({ "answered_at": "2026-03-01T09:59:50Z", "ended_at": "2026-03-01T10:01:00Z" }))).await;
    assert_eq!((&call["started_at"], &call["duration"]), (&json!("2026-03-01T09:59:50+00:00"), &json!(70)));
    // Опечатка в годе и начало, поставленное позже конца, — не часы: молча увезти звонок в прошлое нельзя.
    for (body, field) in [
        (json!({ "ended_at": "2025-03-01T10:01:00Z" }), "ended_at"),
        (json!({ "answered_at": "2026-03-01T09:54:49Z" }), "answered_at"),
        (json!({ "started_at": "2026-03-01T11:00:00Z" }), "ended_at"),
        (json!({ "started_at": "2026-03-01T09:59:55Z" }), "answered_at"),
    ] {
        assert_eq!(u.refused("dana", "PATCH", &path, Some(body.clone()), "validation_failed").await, field, "{body}");
    }
    let kept = u.ok("dana", "GET", &path, None).await;
    assert_eq!((&kept["started_at"], &kept["ended_at"]), (&json!("2026-03-01T09:59:50+00:00"), &json!("2026-03-01T10:01:00+00:00")));
    // Ровно пять минут — ещё часы.
    let call = u.ok("dana", "PATCH", &path, Some(json!({ "answered_at": "2026-03-01T09:54:50Z" }))).await;
    assert_eq!(call["started_at"], "2026-03-01T09:54:50+00:00");
    assert_eq!(u.refused("dana", "PATCH", &path, Some(json!({ "started_at": null })), "required_field").await, "started_at");
    // Статус — обычный список: телефония вправе прислать свой.
    assert_eq!(u.ok("dana", "PATCH", &path, Some(json!({ "status": "Busy" }))).await["status"], "Busy");

    // Начало не прислано — его ставят часы CRM, а конец — часы телефонии, и они отстают на две секунды.
    let late = "records/voice_call/by/call_key/pbx-18";
    let started = u.ok("dana", "PUT", late, Some(json!({ "status": "Ringing", "from_number": "+14155550111" }))).await;
    assert!(started["started_at"].as_str().unwrap() > "2026-12", "{started}");
    let ended = u.ok("dana", "PUT", late, Some(json!({ "status": "Missed", "ended_at": in_seconds(&db, -2).await }))).await;
    assert_eq!((&ended["started_at"], &ended["status"], &ended["duration"]), (&ended["ended_at"], &json!("Missed"), &Value::Null));
    assert!(ended["started_at"].as_str().unwrap() < started["started_at"].as_str().unwrap(), "{ended}");
    // Отстают на год — это уже не часы: телефония узнаёт об ошибке, звонок остаётся как был.
    assert_eq!(u.refused("dana", "PUT", late, Some(json!({ "ended_at": "2025-12-28T08:00:00Z" })), "validation_failed").await, "ended_at");
    // Перенос старых звонков: конец есть, начала нет — его только что поставило умолчание, и оно уступает.
    let old = u.ok("dana", "POST", "records/voice_call", Some(json!({ "answered_at": "2020-05-05T10:00:10Z", "ended_at": "2020-05-05T10:01:10Z" }))).await;
    assert_eq!((&old["started_at"], &old["duration"]), (&json!("2020-05-05T10:00:10+00:00"), &json!(60)));
    // А названное начало позже конца — ошибка того, кто его назвал.
    let wrong = json!({ "started_at": "2020-05-05T11:00:00Z", "ended_at": "2020-05-05T10:01:10Z" });
    assert_eq!(u.refused("dana", "POST", "records/voice_call", Some(wrong), "validation_failed").await, "ended_at");

    // Объект заводит записи сам: обязательное своё поле сломало бы телефонию, и правило проверки — тоже.
    let required = json!({ "name": "must", "type": "text", "label": "Must", "required": true });
    let (_, answer) = u.call("root", "POST", "objects/voice_call/fields", Some(required)).await;
    assert_eq!((error_code(&answer), &answer["error"]["field"]), ("validation_failed", &json!("required")));
    let message = answer["error"]["message"].as_str().unwrap();
    assert!(message.ends_with(": leave it optional"), "{message}");
    u.ok("root", "POST", "objects/voice_call/fields", Some(json!({ "name": "queue", "type": "text", "label": "Queue" }))).await;
}

/// Программа телефонии заводит звонок на сотрудника и ведёт его дальше — с правом Modify All; без него чужой звонок ей закрыт.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_program_keeps_the_call_of_an_employee(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "pbx", "eve"]).await;
    u.share("contact", "private").await;
    let ann = person(&u, "dana", "contact", "Ann", json!({ "phone": "+1 415 555 0111" })).await;
    let all = json!({ "read": true, "create": true, "edit": true, "delete": true, "view_all": true, "modify_all": true });
    let see = json!({ "read": true, "view_all": true });
    u.give_role("pbx", "Telephony", json!({ "voice_call": all, "contact": see, "lead": see, "account": see })).await;
    let by_key = "records/voice_call/by/call_key/pbx-1";
    let ringing = json!({ "status": "Ringing", "from_number": "+14155550111", "owner_id": u.ids["dana"] });
    let call = u.ok("pbx", "PUT", by_key, Some(ringing.clone())).await;
    assert_eq!((&call["owner_id"], &call["contact_id"]), (&json!(u.ids["dana"]), &json!(ann)));
    let call = u.ok("pbx", "PUT", by_key, Some(json!({ "status": "Completed", "ended_at": in_hours(&db, 1).await }))).await;
    assert_eq!(call["status"], "Completed");
    // Сотрудник видит свой звонок и дописывает заметки.
    let path = format!("records/voice_call/{}", call["id"].as_str().unwrap());
    assert_eq!(u.ok("dana", "PATCH", &path, Some(json!({ "description": "Call back" }))).await["contact_id"], json!(ann));

    // Без Modify All: чужой звонок по тому же ключу не правится, а чужой контакт не находится.
    u.refused("eve", "PUT", by_key, Some(json!({ "status": "Failed" })), "forbidden").await;
    let own = u.ok("eve", "PUT", "records/voice_call/by/call_key/pbx-2", Some(ringing)).await;
    assert_eq!((&own["contact_id"], &own["owner_id"]), (&Value::Null, &json!(u.ids["dana"])));
}

/// Звонок, который заводит триггер, создаёт система: она видит все записи — и находит контакт, закрытый от пользователя.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_call_made_by_a_trigger_finds_what_the_system_sees(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("contact", "private").await;
    let ann = person(&u, "dana", "contact", "Ann", json!({ "phone": "+1 415 555 0111" })).await;
    assert_eq!(links(&rang(&u, "eve", json!({ "from_number": "+14155550111" })).await), [Value::Null, Value::Null, Value::Null]);
    let source = "const call = db.insert('voice_call', { from_number: record.phone }); record.description = `${call.name}: ${call.contact_id}`;";
    add_trigger(&u, "account", "Rang", "before insert", source).await;
    let acme = u.ok("eve", "POST", "records/account", Some(json!({ "name": "Acme", "phone": "+1 415 555 0111" }))).await;
    assert_eq!(acme["description"], json!(format!("Inbound call: {ann}")));
}

/// Звонок — в ленте контакта и клиента, без кнопки создания; с лидом он переходит к контакту.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_call_is_in_the_timeline(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let ann = person(&u, "dana", "contact", "Ann", json!({ "phone": "+1 415 555 0111", "account_id": acme })).await;
    let lee = person(&u, "dana", "lead", "Lee", json!({ "phone": "+1 415 555 0122" })).await;
    u.create("dana", "voice_call", json!({ "from_number": "+14155550111", "started_at": in_hours(&db, -2).await, "ended_at": in_hours(&db, -1).await })).await;
    u.create("dana", "voice_call", json!({ "name": "Ringing now", "status": "Ringing", "from_number": "+14155550111" })).await;
    u.create("dana", "voice_call", json!({ "name": "From the lead", "from_number": "+14155550122", "started_at": in_hours(&db, -3).await })).await;
    u.create("dana", "task", json!({ "name": "Rang", "type": "Call", "status": "Completed", "contact_id": ann, "completed_at": in_hours(&db, -5).await })).await;

    for path in [format!("contact/{ann}"), format!("account/{acme}")] {
        assert_eq!(timeline(&u, "dana", &path, "section=past").await, ["Ringing now", "Inbound call", "Rang"], "{path}");
        assert_eq!(timeline(&u, "dana", &path, "section=past&kinds=voice_call").await, ["Ringing now", "Inbound call"]);
        assert_eq!(timeline(&u, "dana", &path, "section=upcoming").await, [] as [&str; 0]);
    }
    let page = u.ok("dana", "GET", &format!("records/contact/{ann}/timeline?section=past&kinds=voice_call"), None).await;
    let row = &page["rows"][1];
    assert_eq!((&row["kind"], &row["object"], &row["at"]), (&json!("voice_call"), &json!("voice_call"), &row["record"]["started_at"]));

    // Кнопки нет: звонок заводит телефония. Остальное о виде — как у прочих.
    let kinds = u.ok("dana", "GET", "objects/contact/timeline", None).await["kinds"].clone();
    let kind = kinds.as_array().unwrap().iter().find(|k| k["key"] == "voice_call").unwrap();
    assert_eq!((&kind["create"], &kind["label"], &kind["icon"], &kind["link_field"]), (&json!(false), &json!("Phone Call"), &json!("call"), &json!("contact_id")));
    assert_eq!((&kind["defaults"], &kind["completion"]), (&json!({}), &Value::Null));
    assert_eq!(kinds.as_array().unwrap().iter().find(|k| k["key"] == "call").unwrap()["create"], true);
    // Администратор кнопку включает — тем же запросом, что правит вид.
    let all = u.ok("root", "GET", "activity-kinds", None).await;
    let mut stored = all["kinds"].as_array().unwrap().iter().find(|k| k["key"] == "voice_call").unwrap().clone();
    assert_eq!(stored["quick_create"], false);
    assert!(all["kinds"].as_array().unwrap().iter().filter(|k| k["key"] != "voice_call").all(|k| k["quick_create"] == true));
    stored.as_object_mut().unwrap().remove("key");
    stored["quick_create"] = json!(true);
    assert_eq!(u.ok("root", "PUT", "activity-kinds/voice_call", Some(stored.clone())).await["quick_create"], true);
    let kinds = u.ok("dana", "GET", "objects/contact/timeline", None).await["kinds"].clone();
    assert_eq!(kinds.as_array().unwrap().iter().find(|k| k["key"] == "voice_call").unwrap()["create"], true);
    // Не назван — кнопка есть: так было у всех видов до этого свойства.
    stored.as_object_mut().unwrap().remove("quick_create");
    assert_eq!(u.ok("root", "PUT", "activity-kinds/voice_call", Some(stored)).await["quick_create"], true);

    // Звонок лида после конвертации — в ленте контакта и клиента.
    let converted = u.ok("dana", "POST", &format!("leads/{lee}/convert"), Some(json!({ "create_opportunity": false }))).await;
    let path = format!("contact/{}", converted["contact_id"].as_str().unwrap());
    assert_eq!(timeline(&u, "dana", &path, "section=past").await, ["From the lead"]);
}
