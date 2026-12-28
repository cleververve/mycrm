//! Каналы и значения списков, которые ставит панель Phone (MC-101, `docs/softphone.md`).

use super::*;

/// Каналы, которыми пользователь может пользоваться.
async fn usable(u: &Users, who: &str) -> Vec<String> {
    let answer = u.ok(who, "GET", "channels", None).await;
    answer["channels"].as_array().unwrap().iter().map(|c| c["key"].as_str().unwrap().to_string()).collect()
}

async fn set(u: &Users, key: &str, changes: Value) -> Value {
    u.ok("root", "PUT", &format!("channels/{key}"), Some(changes)).await
}

/// Канал виден, когда он включён, и только тому, кто вправе создавать звонки. Все каналы видит администратор.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_channel_is_for_those_who_may_make_calls(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    // С поставкой канал один и выключен: его нет ни у кого, и у администратора тоже.
    let practice = json!({ "key": "practice", "kind": "phone", "label": "Practice phone", "adapter": "practice", "settings": {} });
    let mut stored = practice.clone();
    stored["is_active"] = json!(false);
    assert_eq!(u.ok("root", "GET", "channels?all=true", None).await, json!({ "channels": [stored] }));
    for who in ["root", "dana"] {
        assert_eq!(u.ok(who, "GET", "channels", None).await, json!({ "channels": [] }), "{who}");
    }

    set(&u, "practice", json!({ "is_active": true })).await;
    for who in ["root", "dana"] {
        assert_eq!(u.ok(who, "GET", "channels", None).await, json!({ "channels": [practice] }), "{who}");
    }
    assert_eq!(u.ok("root", "GET", "channels?all=false", None).await, json!({ "channels": [practice] }));

    // Читать и править звонки — мало: панель их создаёт.
    let rights = json!({ "read": true, "create": false, "edit": true, "delete": true });
    let role = u.give_role("eve", "No calls", json!({ "voice_call": rights })).await;
    assert_eq!(usable(&u, "eve").await, [] as [&str; 0]);
    set_rights(&u, &role, json!({ "voice_call": full() })).await;
    assert_eq!(usable(&u, "eve").await, ["practice"]);

    // Порядок — по имени, а не по времени появления и не по названию.
    sqlx::raw_sql(
        "INSERT INTO crm.channel (key, kind, label, adapter, is_active)
         VALUES ('z_desk', 'phone', 'A', 'practice', true), ('desk', 'phone', 'Z', 'practice', true), ('off', 'phone', 'Off', 'practice', false)",
    )
    .execute(&db)
    .await
    .unwrap();
    assert_eq!(usable(&u, "dana").await, ["desk", "practice", "z_desk"]);
    let all = u.ok("root", "GET", "channels?all=true", None).await;
    let all: Vec<(&str, bool)> =
        all["channels"].as_array().unwrap().iter().map(|c| (c["key"].as_str().unwrap(), c["is_active"].as_bool().unwrap())).collect();
    assert_eq!(all, [("desk", true), ("off", false), ("practice", true), ("z_desk", true)]);

    let (status, answer) = u.call("dana", "GET", "channels?all=true", None).await;
    assert_eq!((status, error_code(&answer)), (StatusCode::FORBIDDEN, "forbidden"));
    let (status, _) = call(&anonymous_app(&db), "GET", "/api/channels", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// Администратор включает и переименовывает канал; чего не прислал, то остаётся.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_administrator_changes_a_channel(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let channel = |label: &str, active: bool| {
        json!({ "key": "practice", "kind": "phone", "label": label, "adapter": "practice", "settings": {}, "is_active": active })
    };
    assert_eq!(set(&u, "practice", json!({ "is_active": true })).await, channel("Practice phone", true));
    assert_eq!(set(&u, "practice", json!({ "label": "  Training  " })).await, channel("Training", true));
    // Название — данные звонка: переводов у него нет, и язык запроса его не меняет.
    assert_eq!(u.ok("dana", "GET", "channels", None).await["channels"][0]["label"], "Training");
    // Знаки, а не байты.
    let long = "я".repeat(80);
    assert_eq!(set(&u, "practice", json!({ "label": long, "is_active": false })).await, channel(&long, false));
    assert_eq!(set(&u, "practice", json!({})).await, channel(&long, false));

    let path = "channels/practice";
    for label in ["", "  \t", &"я".repeat(81)] {
        let body = json!({ "label": label, "is_active": true });
        let (status, answer) = u.call("root", "PUT", path, Some(body)).await;
        let error = (status, error_code(&answer), &answer["error"]["field"]);
        assert_eq!(error, (StatusCode::BAD_REQUEST, "invalid_value", &json!("label")), "{label:?}");
    }
    // Адаптер и настройки приходят с поставкой.
    for body in [json!({ "adapter": "practice" }), json!({ "settings": {} }), json!({ "key": "other", "is_active": true })] {
        u.refused("root", "PUT", path, Some(body), "invalid_body").await;
    }
    let (status, answer) = u.call("root", "PUT", "channels/pbx", Some(json!({ "is_active": true }))).await;
    assert_eq!((status, error_code(&answer)), (StatusCode::NOT_FOUND, "not_found"));
    let (status, answer) = u.call("dana", "PUT", path, Some(json!({ "is_active": true }))).await;
    assert_eq!((status, error_code(&answer)), (StatusCode::FORBIDDEN, "forbidden"));
    // Ни один отказ ничего не изменил и канала не завёл.
    assert_eq!(u.ok("root", "GET", "channels?all=true", None).await, json!({ "channels": [channel(&long, false)] }));
}

/// Значения списка поля звонка, по порядку.
async fn values(u: &Users, field_name: &str) -> Vec<String> {
    let described = u.ok("root", "GET", "objects/voice_call", None).await;
    field(&described, field_name)["picklist_values"].as_array().unwrap().iter().map(|v| v["value"].as_str().unwrap().to_string()).collect()
}

fn listed(values: &[&str]) -> Value {
    values.iter().map(|value| json!({ "value": value })).collect()
}

/// Статусы и направления, которые ставит панель, из списков не удалить; дополнить и переставить списки можно.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn values_the_phone_panel_sets_stay_in_the_lists(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let statuses = ["Ringing", "In Progress", "Completed", "Missed", "No Answer", "Failed"];
    let directions = ["Inbound", "Outbound", "Internal"];
    for (name, kept) in [("status", &statuses[..]), ("direction", &directions[..])] {
        let path = format!("objects/voice_call/fields/{name}/picklist-values");
        let refused = async |sent: &[&str], missing: &str| {
            let (status, answer) = u.call("root", "PUT", &path, Some(listed(sent))).await;
            let error = (status, error_code(&answer), &answer["error"]["field"], answer["error"]["message"].as_str().unwrap());
            let message = format!("the Phone panel sets these values, so they cannot be removed from the list or turned off: {missing}");
            assert_eq!(error, (StatusCode::BAD_REQUEST, "validation_failed", &json!(name), message.as_str()), "{sent:?}");
        };
        for gone in kept {
            let rest: Vec<&str> = kept.iter().copied().filter(|value| value != gone).collect();
            refused(&rest, gone).await;
        }
        // Названы все недостающие; похожее значение — другое.
        refused(&[], &kept.join(", ")).await;
        let respelled: Vec<String> = kept.iter().map(|value| value.to_lowercase()).collect();
        refused(&respelled.iter().map(String::as_str).collect::<Vec<_>>(), &kept.join(", ")).await;
        // Выключенное значение из списков уходит так же, как удалённое.
        let mut off = listed(kept);
        off[0]["active"] = json!(false);
        let (status, answer) = u.call("root", "PUT", &path, Some(off)).await;
        assert_eq!((status, error_code(&answer)), (StatusCode::BAD_REQUEST, "validation_failed"), "{answer}");
        assert!(answer["error"]["message"].as_str().unwrap().ends_with(&format!("turned off: {}", kept[0])), "{answer}");
        assert_eq!(values(&u, name).await, kept, "a refusal changes nothing");

        let mut more = vec!["Voicemail"];
        more.extend(kept.iter().rev());
        u.ok("root", "PUT", &path, Some(listed(&more))).await;
        assert_eq!(values(&u, name).await, more);
        // Своё значение удаляется, как и прежде.
        u.ok("root", "PUT", &path, Some(listed(kept))).await;
        assert_eq!(values(&u, name).await, kept);
    }
    // Отказ переведён целой фразой, а значения в нём — какими их надо вернуть в список.
    let headers = [("cookie", u.cookies["root"].as_str()), ("x-language", "uk")];
    let (_, _, answer) =
        call_with(&u.app, "PUT", "/api/objects/voice_call/fields/direction/picklist-values", Some(listed(&["Inbound"])), &headers).await;
    let message = "ці значення ставить панель «Телефон», тому вилучити їх зі списку чи вимкнути не можна: Outbound, Internal";
    assert_eq!(answer["error"]["message"], message, "{answer}");
    // Итог звонка ставит человек, а статус задачи — не статус звонка: их списки ничем не связаны.
    u.ok("root", "PUT", "objects/voice_call/fields/outcome/picklist-values", Some(listed(&["Sold"]))).await;
    assert_eq!(values(&u, "outcome").await, ["Sold"]);
    u.ok("root", "PUT", "objects/task/fields/status/picklist-values", Some(listed(&["Open", "Completed"]))).await;
}
