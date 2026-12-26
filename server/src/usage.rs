//! Использование (MC-51, контракт — `docs/usage.md`). Считает его база (`crm.account_usage`); здесь — что из этого показать.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, State};
use serde_json::{Map, Value, json};
use sqlx::PgConnection;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::ApiError;
use crate::meta::load_object;
use crate::records::require_record;
use crate::{AppState, begin_as};

const TYPE_OBJECT: &str = "usage_type";
const RECORD_OBJECT: &str = "usage_record";
const ACCOUNT_OBJECT: &str = "account";
const SUBSCRIPTION_OBJECT: &str = "subscription";
const ORDER_OBJECT: &str = "sales_order";

/// Условия использования и поля, которые их открывают.
pub const TERMS: [(&str, &[&str]); 5] = [
    ("included_usage", &["included"]),
    ("usage_price", &["price", "tiers", "tiering"]),
    ("usage_minimum", &["minimum"]),
    ("usage_rollover", &["rollover"]),
    ("usage_months", &["months"]),
];

/// Условия строк квоты: `{Id строки: {"name", "unit", "terms", "offered"}}`; `offered` — какими они были бы без правок. Числа — текстом.
pub async fn of_quote(conn: &mut PgConnection, access: &Access, quote: &str) -> Result<Value, ApiError> {
    if access.field_hidden(crate::quotes::LINE_OBJECT, "usage_type_id") || !access.can(TYPE_OBJECT, Action::Read) {
        return Ok(json!({}));
    }
    let rows: Vec<(String, String, Option<String>, Value, Value)> = sqlx::query_as(
        "SELECT l.id::text, y.name::text, y.unit, crm.usage_terms(l), coalesce(u.offered, '{}')
           FROM crm.quote_line l JOIN crm.usage_type y ON y.id = l.usage_type_id
           LEFT JOIN crm.quote_line_usage u ON u.line_id = l.id
          WHERE l.quote_id = $1 AND NOT l.is_deleted",
    )
    .bind(quote)
    .fetch_all(conn)
    .await?;
    let shown = |mut terms: Value| {
        if let Some(terms) = terms.as_object_mut() {
            for (_, names) in TERMS.iter().filter(|(field, _)| access.field_hidden(crate::quotes::LINE_OBJECT, field)) {
                terms.retain(|name, _| !names.contains(&name.as_str()));
            }
        }
        terms
    };
    let lines: Map<String, Value> = rows
        .into_iter()
        .map(|(id, name, unit, terms, offered)| (id, json!({ "name": name, "unit": unit, "terms": shown(terms), "offered": shown(offered) })))
        .collect();
    Ok(Value::Object(lines))
}

/// Права на использование: записи о нём и сами подписки.
async fn open(state: &AppState, user: &CurrentUser, object: &str, id: &str) -> Result<(sqlx::Transaction<'static, sqlx::Postgres>, Access), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, user).await?;
    let meta = load_object(&mut tx, object).await?;
    require_record(&mut tx, &access, &meta, id, Action::Read, false).await?;
    access.require(RECORD_OBJECT, Action::Read)?;
    access.require(SUBSCRIPTION_OBJECT, Action::Read)?;
    Ok((tx, access))
}

/// Что из расхода открыто: `$2` — виды использования вообще, `$3` — объёмы, `$4` — суммы. Сумму закрывает любое закрытое
/// условие: по ней его легко узнать.
fn shown(access: &Access) -> [bool; 3] {
    let open = |field: &str| !access.field_hidden(SUBSCRIPTION_OBJECT, field);
    let volumes = open("included_usage");
    [access.can(TYPE_OBJECT, Action::Read) && open("usage_type_id"), volumes, volumes && open("usage_price") && open("usage_minimum")]
}

const PERIOD_JSON: &str = "jsonb_build_object('period_start', u.period_start, 'period_end', u.period_end, 'is_closed', u.is_closed,
    'used', u.used::text, 'included', CASE WHEN $3 THEN u.included::text END, 'carried', CASE WHEN $3 THEN u.carried::text END,
    'from_carried', CASE WHEN $3 THEN u.from_carried::text END, 'from_packs', CASE WHEN $3 THEN u.from_packs::text END,
    'billed', CASE WHEN $3 THEN u.billed::text END, 'by_minimum', $4 AND u.by_minimum, 'amount', CASE WHEN $4 THEN u.amount::text END)";

/// `GET /api/subscriptions/{id}/usage` — периоды подписки, последний — первым; `null` — её использование не измеряют.
pub async fn of_subscription(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let (mut tx, access) = open(&state, &user, SUBSCRIPTION_OBJECT, &id).await?;
    let sql = format!(
        "SELECT jsonb_build_object('name', crm.record_text(y.id, 'name', y.name), 'unit', crm.record_text(y.id, 'unit', y.unit), 'measure', y.measure, 'periods',
                    (SELECT coalesce(jsonb_agg({PERIOD_JSON} ORDER BY u.period_start DESC), '[]')
                       FROM crm.account_usage(s.account_id, crm.local_date(now())) u WHERE u.subscription_id = s.id))
           FROM crm.subscription s JOIN crm.usage_type y ON y.id = s.usage_type_id WHERE s.id = $1 AND $2"
    );
    let [types, volumes, sums] = shown(&access);
    let answer: Option<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .bind(&id)
        .bind(types)
        .bind(volumes)
        .bind(sums)
        .fetch_optional(&mut *tx)
        .await?;
    Ok(Json(answer.unwrap_or_default()))
}

/// `GET /api/accounts/{id}/usage` — нынешние периоды подписок клиента и остатки предоплаченных пакетов: тех, чей заказ виден.
pub async fn of_account(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let (mut tx, access) = open(&state, &user, ACCOUNT_OBJECT, &id).await?;
    let sql = format!(
        "WITH usage AS MATERIALIZED (SELECT * FROM crm.account_usage($1, crm.local_date(now())))
         SELECT jsonb_build_object(
            'subscriptions', (SELECT coalesce(jsonb_agg({PERIOD_JSON} || jsonb_build_object(
                    'subscription_id', t.id, 'subscription', coalesce(crm.record_text(p.id, 'name', p.name), t.name), 'name', crm.record_text(y.id, 'name', y.name), 'unit', crm.record_text(y.id, 'unit', y.unit), 'currency', t.currency)
                    ORDER BY u.period_end, t.name), '[]')
                FROM usage u JOIN crm.subscription t ON t.id = u.subscription_id JOIN crm.usage_type y ON y.id = t.usage_type_id
                LEFT JOIN crm.product p ON p.id = t.product_id
               WHERE $2 AND NOT u.is_closed AND {}),
            'packs', (SELECT coalesce(jsonb_agg(jsonb_build_object('order_line_id', k.order_line_id, 'name', crm.record_text(y.id, 'name', y.name), 'unit', crm.record_text(y.id, 'unit', y.unit),
                    'quantity', k.quantity::text, 'valid_until', k.valid_until,
                    'starts_on', CASE WHEN $6 AND k.valid_from > crm.local_date(now()) THEN k.valid_from END, 'left', (k.quantity - n.taken)::text)
                    ORDER BY k.valid_until, k.valid_from, k.order_line_id), '[]')
                FROM crm.usage_packs($1) k JOIN crm.usage_type y ON y.id = k.usage_type_id
                JOIN crm.order_line l ON l.id = k.order_line_id JOIN crm.sales_order t ON t.id = l.sales_order_id
               CROSS JOIN LATERAL (SELECT coalesce(sum((u.packs ->> k.order_line_id)::numeric), 0) FROM usage u) AS n (taken)
               WHERE $2 AND $5 AND {} AND k.quantity > 0 AND coalesce(k.valid_until >= crm.local_date(now()), true)))",
        access.row_condition(SUBSCRIPTION_OBJECT, Action::Read),
        access.row_condition(ORDER_OBJECT, Action::Read)
    );
    let line = crate::orders::LINE_OBJECT;
    let packs = access.can(line, Action::Read) && !["included_usage", "usage_type_id", "usage_until"].iter().any(|f| access.field_hidden(line, f));
    let [types, volumes, sums] = shown(&access);
    let answer: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(types)
        .bind(volumes)
        .bind(sums)
        .bind(packs)
        .bind(!access.field_hidden(line, "usage_from"))
        .fetch_one(&mut *tx)
        .await?;
    Ok(Json(answer))
}

/// Условия строки для документа: включённое — на всё её количество. Числа — текстом.
pub fn for_document(usage: &Value, line: &mut Value, totals: &HashMap<String, String>) {
    let id = line["id"].as_str().unwrap_or_default().to_string();
    let Some(known) = usage.get(&id) else { return };
    let mut shown = known["terms"].clone();
    shown["name"] = known["name"].clone();
    shown["unit"] = known["unit"].clone();
    if shown.get("included").is_some() {
        shown["included"] = json!(totals.get(&id));
    }
    crate::quote_templates::as_text(&mut shown);
    for tier in shown["tiers"].as_array_mut().into_iter().flatten() {
        crate::quote_templates::as_text(tier);
    }
    line["usage"] = shown;
}

/// Включённый объём на всё количество строки.
pub async fn included_totals(conn: &mut PgConnection, quote: &str) -> Result<HashMap<String, String>, ApiError> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT id::text, trim_scale(included_usage * quantity)::text FROM crm.quote_line
          WHERE quote_id = $1 AND NOT is_deleted AND usage_type_id IS NOT NULL AND included_usage IS NOT NULL AND quantity IS NOT NULL",
    )
    .bind(quote)
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().collect())
}
