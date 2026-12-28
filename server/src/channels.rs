//! Каналы (MC-101, `docs/softphone.md`): чем сотрудник пользуется в CRM для звонков. Включает и называет их администратор;
//! завести или удалить канал нельзя — новые приходят миграцией вместе со своими адаптерами.
//!
//! Название канала страница пишет в поле Channel звонка, поэтому оно отдаётся исходным, а не переводом: иначе один канал
//! назывался бы в записях по-разному — на языке того, кто говорил.

use axum::Json;
use axum::extract::{Path, Query, State};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::phone::CALL_OBJECT;
use crate::{AppState, begin_as};

/// Столько вмещает поле Channel звонка.
const MAX_LABEL_CHARS: usize = 80;

#[derive(sqlx::FromRow)]
struct Channel {
    key: String,
    kind: String,
    label: String,
    adapter: String,
    settings: Value,
    is_active: bool,
}

impl Channel {
    fn shown(&self) -> Value {
        json!({ "key": self.key, "kind": self.kind, "label": self.label, "adapter": self.adapter, "settings": self.settings })
    }

    /// Для настройки: ещё и включён ли.
    fn with_state(&self) -> Value {
        let mut shown = self.shown();
        shown["is_active"] = json!(self.is_active);
        shown
    }
}

#[derive(Deserialize)]
pub struct ListParams {
    #[serde(default)]
    all: bool,
}

/// `GET /api/channels` — каналы, которыми пользователь может пользоваться сейчас: включённые, а телефонные — только тому, кто
/// вправе создавать звонки. `?all=true` — администратору: все, с `is_active`.
pub async fn list(State(state): State<AppState>, user: CurrentUser, Query(params): Query<ListParams>) -> Result<Json<Value>, ApiError> {
    if params.all {
        user.require_admin()?;
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    // Имена — латиница, цифры и «_»: порядок не должен зависеть от правил сравнения базы.
    let channels: Vec<Channel> =
        sqlx::query_as("SELECT key, kind, label, adapter, settings, is_active FROM crm.channel ORDER BY key COLLATE \"C\"")
            .fetch_all(&mut *tx)
            .await?;
    tx.commit().await?;
    let channels: Vec<Value> = if params.all {
        channels.iter().map(Channel::with_state).collect()
    } else {
        let calls = access.can(CALL_OBJECT, Action::Create);
        channels.iter().filter(|channel| channel.is_active && (channel.kind != "phone" || calls)).map(Channel::shown).collect()
    };
    Ok(Json(json!({ "channels": channels })))
}

/// Чего в запросе нет, то остаётся прежним.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChannelChanges {
    label: Option<String>,
    is_active: Option<bool>,
}

/// `PUT /api/channels/{key}` — название и включён ли; ответ — канал.
pub async fn change(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(key): Path<String>,
    ApiJson(body): ApiJson<ChannelChanges>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let label = body.label.as_deref().map(str::trim);
    if label.is_some_and(|label| !(1..=MAX_LABEL_CHARS).contains(&label.chars().count())) {
        return Err(ApiError::bad_request("invalid_value", "the name must have 1 to 80 characters").with_field("label"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let channel: Option<Channel> = sqlx::query_as(
        "UPDATE crm.channel SET label = coalesce($2, label), is_active = coalesce($3, is_active)
          WHERE key = $1 RETURNING key, kind, label, adapter, settings, is_active",
    )
    .bind(&key)
    .bind(label)
    .bind(body.is_active)
    .fetch_optional(&mut *tx)
    .await?;
    let channel = channel.ok_or_else(|| ApiError::not_found(format!("channel \"{key}\" not found")))?;
    tx.commit().await?;
    Ok(Json(channel.with_state()))
}
