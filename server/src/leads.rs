//! Конвертация Lead в Account, Contact и Opportunity.
//!
//! Записи создаются обычными операциями, поэтому их триггеры срабатывают. Что
//! куда переносится, описывает функция базы `crm.lead_conversion_values`; менять
//! конвертированный лид не даёт триггер базы (миграция 0011).

use axum::Json;
use axum::extract::{Path, State};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::meta::load_object;
use crate::records::{check_reference, insert_record, mark_converted, raw_record, require_record};
use crate::rules::ClientTimeZone;
use crate::triggers::Run;
use crate::{AppState, begin_as};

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
    let mut values: Value = sqlx::query_scalar("SELECT crm.lead_conversion_values($1)")
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
    if let Some(visibility) = visibility {
        for object in ["account", "contact", "opportunity"] {
            if access.record_visibility(object) {
                values[object]["visibility"] = visibility.clone().into();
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
            values["contact"]["account_id"] = account_id.clone().into();
            create(&mut tx, &mut run, &system, &access, "contact", &values["contact"]).await?
        }
    };
    let opportunity_id = if create_opportunity {
        values["opportunity"]["account_id"] = account_id.clone().into();
        if let Some(name) = given(&body.opportunity_name) {
            values["opportunity"]["name"] = name.into();
        }
        Some(create(&mut tx, &mut run, &system, &access, "opportunity", &values["opportunity"]).await?)
    } else {
        None
    };
    let today: Value = sqlx::query_scalar("SELECT to_jsonb(current_date)").fetch_one(&mut *tx).await?;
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
