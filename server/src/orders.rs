//! Заказы (MC-48, контракт — `docs/orders.md`): какой план действий начать у строки заказа с этим продуктом. Сам заказ
//! заводит принятая квота (`crm.accept_with_order`), состояния строк и заказа ведёт база, задачи — [`crate::action_plans`].

use axum::Json;
use axum::extract::{Path, State};
use serde::Deserialize;
use serde_json::Value;
use sqlx::PgConnection;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::meta::load_object;
use crate::records::require_record;
use crate::{AppState, begin_as};

pub const LINE_OBJECT: &str = "order_line";
const PRODUCT_OBJECT: &str = "product";

/// Шаблон для каждой работы; `null` — задач не заводить.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlansBody {
    add: Option<String>,
    change: Option<String>,
    remove: Option<String>,
}

async fn read(conn: &mut PgConnection, product: &str) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'templates', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'label', label, 'active', is_active) ORDER BY lower(label)), '[]')
                            FROM crm.action_plan_template WHERE object_rel = 'crm.order_line'::regclass),
            'plans', jsonb_build_object('add', NULL, 'change', NULL, 'remove', NULL)
                     || (SELECT coalesce(jsonb_object_agg(lower(action), template_id), '{}') FROM crm.product_plan WHERE product_id = $1))",
    )
    .bind(product)
    .fetch_one(conn)
    .await?)
}

/// `GET /api/products/{id}/order-plans`.
pub async fn plans(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let obj = load_object(&mut tx, PRODUCT_OBJECT).await?;
    require_record(&mut tx, &access, &obj, &id, Action::Read, false).await?;
    Ok(Json(read(&mut tx, &id).await?))
}

/// `PUT /api/products/{id}/order-plans` — заменяет все три; начатых планов не трогает. Право — менять продукт.
pub async fn set_plans(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<PlansBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let obj = load_object(&mut tx, PRODUCT_OBJECT).await?;
    require_record(&mut tx, &access, &obj, &id, Action::Edit, false).await?;
    sqlx::query("DELETE FROM crm.product_plan WHERE product_id = $1").bind(&id).execute(&mut *tx).await?;
    for (field, action, template) in [("add", "Add", body.add), ("change", "Change", body.change), ("remove", "Remove", body.remove)] {
        let Some(template) = template else { continue };
        let saved = sqlx::query(
            "INSERT INTO crm.product_plan (product_id, action, template_id)
             SELECT $1, $2, x.id FROM crm.action_plan_template x WHERE x.object_rel = 'crm.order_line'::regclass AND x.id::text = $3",
        )
        .bind(&id)
        .bind(action)
        .bind(&template)
        .execute(&mut *tx)
        .await?;
        if saved.rows_affected() == 0 {
            let text = "this action plan template is no longer available: choose another one";
            return Err(ApiError::bad_request("template_unavailable", text).with_field(field));
        }
    }
    let saved = read(&mut tx, &id).await?;
    tx.commit().await?;
    Ok(Json(saved))
}
