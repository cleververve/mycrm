//! История записи (MC-5, `docs/field-history.md`): создание, изменения
//! отмеченных полей, уход в корзину и возвращение. Пишет её база (триггер
//! `_field_history`, миграция `0023`); здесь — только чтение для карточки.

use axum::extract::{Path, Query, State};
use axum::http::header::CONTENT_TYPE;
use axum::response::IntoResponse;
use serde::Deserialize;
use sqlx::AssertSqlSafe;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::ApiError;
use crate::meta::load_object;
use crate::{AppState, begin_as};

const DEFAULT_LIMIT: i64 = 10;
const MAX_LIMIT: i64 = 200;

#[derive(Deserialize)]
pub struct HistoryParams {
    limit: Option<i64>,
    offset: Option<i64>,
}

/// `GET /api/records/{object}/{id}/history?offset&limit` — события записи, новые
/// сверху: `{"total", "rows": [{"id", "date", "event", "field", "old", "new",
/// "by": {"id", "name"}}]}`. Видна тому, кто видит запись (как
/// `GET /api/records/{object}/{id}`). Ответ собирает база и он уходит текстом:
/// через `serde_json::Value` длинные числа потеряли бы точность.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
    Query(params): Query<HistoryParams>,
) -> Result<impl IntoResponse, ApiError> {
    let limit = params.limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(ApiError::bad_request(
            "invalid_parameter",
            format!("limit must be between 1 and {MAX_LIMIT}"),
        ));
    }
    let offset = params.offset.unwrap_or(0);
    if offset < 0 {
        return Err(ApiError::bad_request("invalid_parameter", "offset cannot be negative"));
    }

    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    let sql = format!(
        "SELECT jsonb_build_object(
                    'total', (SELECT count(*) FROM crm.field_history h
                               WHERE h.record_id = t.id AND h.object_rel = $2::regclass),
                    'rows', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                        'id', h.id, 'date', h.created_date, 'event', h.event,
                                        'field', h.column_name, 'old', h.old_value, 'new', h.new_value,
                                        'by', CASE WHEN u.id IS NOT NULL
                                                   THEN jsonb_build_object('id', u.id, 'name', u.name) END)
                                        ORDER BY h.id DESC), '[]'::jsonb)
                               FROM (SELECT * FROM crm.field_history
                                      WHERE record_id = t.id AND object_rel = $2::regclass
                                      ORDER BY id DESC
                                      LIMIT $3 OFFSET $4) h
                               LEFT JOIN crm.app_user u ON u.id = h.created_by_id))::text
           FROM {} t
          WHERE t.id = $1 AND {}",
        obj.view(),
        access.condition(&obj.name, Action::Read)
    );
    let history: Option<String> = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(obj.table())
        .bind(limit)
        .bind(offset)
        .fetch_optional(&mut *tx)
        .await?;
    tx.commit().await?;
    // Невидимая запись и несуществующая неотличимы, как и в карточке.
    let history = history.ok_or_else(|| ApiError::not_found(format!("record \"{id}\" not found")))?;
    Ok(([(CONTENT_TYPE, "application/json")], history))
}
