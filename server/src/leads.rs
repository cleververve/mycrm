//! Конвертация Lead в Account, Contact и Opportunity.
//!
//! Записи создаются обычными операциями, поэтому их триггеры срабатывают. Стандартные
//! поля переносятся по списку [`CARRIED`], остальные — в поле новой записи с тем же
//! именем и типом ([`carried_by_name`]). Менять конвертированный лид не даёт триггер базы
//! (миграция 0011).

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, State};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::meta::{ObjectMeta, load_object};
use crate::picklists::Picklists;
use crate::records::{check_reference, insert_record, mark_converted, raw_record, require_record, require_visible};
use crate::rules::ClientTimeZone;
use crate::triggers::Run;
use crate::{AppState, begin_as};

/// Чем становится лид.
const TARGETS: [&str; 3] = ["account", "contact", "opportunity"];

/// Что переносится всегда: поле лида → объект и поле новой записи.
const CARRIED: &[(&str, &str, &str)] = &[
    ("company", "account", "name"),
    ("owner_id", "account", "owner_id"),
    ("phone", "account", "phone"),
    ("website", "account", "website"),
    ("industry", "account", "industry"),
    ("annual_revenue", "account", "annual_revenue"),
    ("number_of_employees", "account", "number_of_employees"),
    ("street", "account", "billing_street"),
    ("city", "account", "billing_city"),
    ("state", "account", "billing_state"),
    ("postal_code", "account", "billing_postal_code"),
    ("country", "account", "billing_country"),
    ("owner_id", "contact", "owner_id"),
    ("salutation", "contact", "salutation"),
    ("first_name", "contact", "first_name"),
    ("last_name", "contact", "last_name"),
    ("title", "contact", "title"),
    ("email", "contact", "email"),
    ("phone", "contact", "phone"),
    ("mobile_phone", "contact", "mobile_phone"),
    ("description", "contact", "description"),
    ("street", "contact", "mailing_street"),
    ("city", "contact", "mailing_city"),
    ("state", "contact", "mailing_state"),
    ("postal_code", "contact", "mailing_postal_code"),
    ("country", "contact", "mailing_country"),
    ("owner_id", "opportunity", "owner_id"),
    ("lead_source", "opportunity", "lead_source"),
];

/// Поля самого лида: в новые записи не идут, и о них не предупреждают.
const OWN: [&str; 3] = ["owner_id", "status", "visibility"];
/// Кто этот лид: у новых записей это название, а существующие пользователь выбрал сам.
const IDENTITY: [&str; 4] = ["company", "salutation", "first_name", "last_name"];

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct ConvertLead {
    /// Существующий Account; без него создаётся новый по полю Company.
    account_id: Option<String>,
    /// Существующий Contact; без него создаётся новый.
    contact_id: Option<String>,
    /// Создавать ли Opportunity; по умолчанию — да.
    create_opportunity: Option<bool>,
    /// Название Opportunity; по умолчанию «<Company>-».
    opportunity_name: Option<String>,
    /// Статус лида после конвертации; по умолчанию `Closed - Converted`.
    status: Option<String>,
}

/// Пустая строка из формы — то же, что отсутствие значения.
fn given(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|v| !v.is_empty())
}

/// Поле новой записи, на которое указал её триггер или правило, — не поле формы конвертации.
///
/// Записи сохраняются системным доступом, у которого скрытых полей нет, поэтому текст
/// ошибки сперва очищается от полей, скрытых от самого пользователя.
fn without_field(access: &Access, object: &str, error: ApiError) -> ApiError {
    access.without_hidden_fields(object, error).without_fields()
}

async fn create(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    user: &Access,
    object: &str,
    values: &Value,
) -> Result<String, ApiError> {
    let obj = load_object(conn, object).await?;
    let record =
        insert_record(conn, run, access, &obj, values).await.map_err(|e| without_field(user, object, e))?;
    Ok(record["id"].as_str().unwrap_or_default().to_string())
}

/// Поля новых записей с тем же именем и типом, что у заполненного поля лида, — те, что примут его значение: `(объект, поле)`.
/// Хотя бы одно из двух заведено администратором: стандартные пары перечислены в [`CARRIED`]. Ключи записей (External ID) не копируются: второй такой же база не примет.
const CARRIED_BY_NAME: &str = "
    SELECT o.name, t.column_name
      FROM (SELECT ot.rel, c.relname::text AS name FROM crm.object_type ot JOIN pg_class c ON c.oid = ot.rel) AS o
      JOIN crm.field t ON t.object_rel = o.rel
      JOIN crm.field l ON l.object_rel = 'crm.lead'::regclass AND l.column_name = t.column_name AND l.type = t.type
                      AND l.references_rel IS NOT DISTINCT FROM t.references_rel
     CROSS JOIN LATERAL (SELECT $1::jsonb -> l.column_name) AS v (value)
     WHERE o.name = ANY ($2) AND (t.is_custom OR l.is_custom) AND NOT t.is_system AND NOT t.is_read_only AND NOT t.is_external_id
       AND NOT l.is_read_only AND NOT l.is_system AND l.column_name <> ALL ($3)
       AND coalesce(v.value, 'null') <> 'null'
       AND CASE
           WHEN l.type IN ('text', 'textarea') THEN t.length IS NULL OR char_length(v.value #>> '{}') <= t.length
           WHEN l.type = 'decimal' THEN t.scale IS NULL
                OR coalesce(l.scale <= t.scale AND l.precision - l.scale <= t.precision - t.scale, false)
           WHEN l.type IN ('picklist', 'multipicklist') THEN NOT EXISTS (
                SELECT FROM jsonb_array_elements_text(CASE jsonb_typeof(v.value) WHEN 'array' THEN v.value ELSE jsonb_build_array(v.value) END) AS x (item)
                 WHERE NOT EXISTS (SELECT FROM crm.picklist_value p
                                    WHERE p.object_rel = t.object_rel AND p.column_name = t.column_name AND p.value = x.item AND p.is_active))
           ELSE l.type <> 'attributes' END
     ORDER BY t.column_name";

/// Чем станет лид.
struct Future {
    /// Лид, как его видит база.
    record: Value,
    /// Значения будущих записей по объектам. Ссылку на Account в контакте и сделке добавляет `convert`.
    values: HashMap<&'static str, Value>,
    /// Поля, перенесённые по имени: объект и поле.
    by_name: Vec<(&'static str, String)>,
}

async fn future_of(conn: &mut PgConnection, system: &Access, lead: &ObjectMeta, id: &str) -> Result<Future, ApiError> {
    let record = raw_record(conn, lead, id).await?.unwrap_or_default();
    let mut values: HashMap<&'static str, Value> = TARGETS.map(|object| (object, json!({}))).into();
    for (from, object, to) in CARRIED {
        values.get_mut(object).expect("a target")[*to] = record[*from].clone();
    }
    let deal = values.get_mut("opportunity").expect("a target");
    deal["name"] = format!("{}-", record["company"].as_str().unwrap_or_default()).into();
    (deal["close_date"], deal["stage"]) = sqlx::query_as(
        "SELECT to_jsonb((date_trunc('quarter', crm.local_date(now())) + interval '3 months' - interval '1 day')::date),
                to_jsonb(coalesce((SELECT value FROM crm.picklist_value
                                    WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'stage' AND is_active
                                    ORDER BY is_default DESC, sort_order, value LIMIT 1), 'Prospecting'))",
    )
    .fetch_one(&mut *conn)
    .await?;

    let own: Vec<(String, String)> =
        sqlx::query_as(CARRIED_BY_NAME).bind(&record).bind(TARGETS.as_slice()).bind(OWN.as_slice()).fetch_all(&mut *conn).await?;
    let mut by_name = Vec::new();
    for object in TARGETS {
        let target = load_object(conn, object).await?;
        let mut candidates = Vec::new();
        // Стандартное поле, которое конвертация заполняет сама, своим полем лида не подменяется.
        let taken = |field: &str| field == "account_id" || values[object].get(field).is_some();
        for (_, field) in own.iter().filter(|(name, field)| name == object && !taken(field)) {
            let value = &record[field];
            // Запись, на которую лид ссылается, могли удалить.
            if let (Some(to), Some(found)) = (target.field(field).and_then(|f| f.references.as_deref()), value.as_str()) {
                match check_reference(conn, system, to, found, Action::Read, field).await {
                    Err(e) if e.status.is_server_error() => return Err(e),
                    Err(_) => continue,
                    Ok(()) => {}
                }
            }
            candidates.push((field.as_str(), value.clone()));
        }
        if !candidates.is_empty() {
            let picklists = Picklists::load(conn, &target).await?;
            let added = picklists.add_allowed(values.get_mut(object).expect("a target"), candidates);
            by_name.extend(added.into_iter().map(|field| (object, field)));
        }
    }
    Ok(Future { record, values, by_name })
}

/// `GET /api/leads/{id}/conversion` — заполненные поля лида, видимые пользователю, и в какие новые записи каждое
/// перейдёт: `{"fields": [{"name", "to": ["account", …]}]}`. Пустой `to` — поле останется только у лида.
pub async fn conversion(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let lead = load_object(&mut tx, "lead").await?;
    require_visible(&mut tx, &access, &lead, &id, Action::Read).await?;
    let system = Run::new(&user).system_access(&mut tx).await?;
    let Future { record, by_name, .. } = future_of(&mut tx, &system, &lead, &id).await?;
    let fields: Vec<Value> = lead
        .fields
        .iter()
        .filter(|f| !f.read_only && !f.system && !OWN.contains(&f.name.as_str()) && !IDENTITY.contains(&f.name.as_str()))
        .filter(|f| !access.field_hidden("lead", &f.name) && !matches!(record[&f.name], Value::Null | Value::Bool(false)))
        .map(|f| {
            let standard = |object: &str| CARRIED.iter().any(|(from, to, _)| *from == f.name && *to == object);
            let own = |object: &str| by_name.iter().any(|(to, field)| *to == object && *field == f.name);
            let to: Vec<&str> = TARGETS.into_iter().filter(|object| standard(object) || own(object)).collect();
            json!({ "name": f.name, "to": to })
        })
        .collect();
    Ok(Json(json!({ "fields": fields })))
}

/// `POST /api/leads/{id}/convert` — отвечает Id записей, которыми стал лид
/// (`opportunity_id` пуст, если сделку не создавали).
///
/// Нужны права менять этот лид, создавать то, что создаётся, и видеть выбранные записи.
pub async fn convert(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<ConvertLead>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let lead = load_object(&mut tx, "lead").await?;
    require_record(&mut tx, &access, &lead, &id, Action::Edit, false).await?;
    let (account_id, contact_id) = (given(&body.account_id), given(&body.contact_id));
    let create_opportunity = body.create_opportunity.unwrap_or(true);
    match (account_id, contact_id) {
        (Some(account), _) => check_reference(&mut tx, &access, "account", account, Action::Read, "account_id").await?,
        // Account берётся у выбранного контакта.
        (None, Some(_)) => {}
        (None, None) => access.require("account", Action::Create)?,
    }
    match contact_id {
        Some(contact) => check_reference(&mut tx, &access, "contact", contact, Action::Read, "contact_id").await?,
        None => access.require("contact", Action::Create)?,
    }
    if create_opportunity {
        access.require("opportunity", Action::Create)?;
    }
    let current: Option<(bool, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT t.is_converted, t.owner_id::text, to_jsonb(t)->>'visibility' FROM crm.lead t WHERE t.id = $1",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((converted, owner, visibility)) = current else {
        return Err(ApiError::not_found(format!("record \"{id}\" not found")));
    };
    // Данные закрытого лида переходят в новые записи, а те видны по своим правилам: раскрыть их
    // вправе тот же, кто вправе открыть сам лид.
    // Без включённой видимости записи `visibility` — чьё-то своё поле с тем же именем.
    let visibility = visibility.filter(|v| access.record_visibility("lead") && v != "Related");
    if visibility.is_some() && !access.may_change_visibility("lead", owner.as_deref()) {
        return Err(ApiError::forbidden("only the owner of this lead can convert it: the lead is not visible to everyone"));
    }
    match converted {
        true => return Err(ApiError::conflict("already_converted", "this lead is already converted")),
        false => {}
    }
    let status = given(&body.status).unwrap_or("Closed - Converted");

    // Записи создаёт конвертация, а не пользователь: владельцем станет владелец
    // лида, и новый Account самому пользователю может быть не виден.
    let mut run = Run::new(&user).in_time_zone(&zone);
    let system = run.system_access(&mut tx).await?;
    let mut values = future_of(&mut tx, &system, &lead, &id).await?.values;
    if let Some(visibility) = visibility {
        for object in TARGETS {
            if access.record_visibility(object) {
                values.get_mut(object).expect("a target")["visibility"] = visibility.clone().into();
            }
        }
    }

    let contact_account = match contact_id {
        Some(contact) => {
            let obj = load_object(&mut tx, "contact").await?;
            let contact = raw_record(&mut tx, &obj, contact).await?.unwrap_or_default();
            Some(contact["account_id"].as_str().map(str::to_string))
        }
        None => None,
    };
    let account_id = match (account_id.map(str::to_string), contact_account) {
        (Some(account), Some(own)) if own.as_ref() != Some(&account) => {
            return Err(ApiError::bad_request(
                "rejected",
                "the chosen contact does not belong to the chosen account",
            ));
        }
        (None, Some(None)) => {
            return Err(ApiError::bad_request(
                "rejected",
                "the chosen contact has no account and cannot be used",
            ));
        }
        (Some(account), _) | (None, Some(Some(account))) => account,
        (None, None) => create(&mut tx, &mut run, &system, &access, "account", &values["account"]).await?,
    };
    let contact_id = match contact_id {
        Some(contact) => contact.to_string(),
        None => {
            values.get_mut("contact").expect("a target")["account_id"] = account_id.clone().into();
            create(&mut tx, &mut run, &system, &access, "contact", &values["contact"]).await?
        }
    };
    let opportunity_id = if create_opportunity {
        let deal = values.get_mut("opportunity").expect("a target");
        deal["account_id"] = account_id.clone().into();
        if let Some(name) = given(&body.opportunity_name) {
            deal["name"] = name.into();
        }
        Some(create(&mut tx, &mut run, &system, &access, "opportunity", deal).await?)
    } else {
        None
    };
    let today: Value = sqlx::query_scalar("SELECT to_jsonb(crm.local_date(now()))").fetch_one(&mut *tx).await?;
    let converted = json!({
        "is_converted": true,
        "converted_date": today,
        "converted_account_id": account_id,
        "converted_contact_id": contact_id,
        "converted_opportunity_id": opportunity_id,
        "status": status,
    });
    mark_converted(&mut tx, &mut run, &lead, &id, &converted).await.map_err(|e| without_field(&access, "lead", e))?;
    tx.commit().await?;
    Ok(Json(json!({
        "account_id": account_id,
        "contact_id": contact_id,
        "opportunity_id": opportunity_id,
    })))
}
