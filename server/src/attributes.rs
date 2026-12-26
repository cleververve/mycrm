//! Атрибуты продуктов (MC-34, контракт — `docs/attributes.md`). Значения строки квоты лежат одним JSON; проверяет их и
//! подставляет умолчания база (`crm.settle_attributes`), вызывает её путь записи ([`crate::batch`]) перед расчётом цены.
//!
//! Путь `attr.<code>` подключается как запись за ссылкой: [`ATTR`] ведёт на [`values_object`] — объект, которого нет в базе,
//! с полем на каждый атрибут. Поэтому атрибуты видят условия, таблицы, согласование и списки ([`crate::source`]).

use axum::Json;
use axum::extract::{Path, State};
use serde_json::{Map, Value, json};
use sqlx::PgConnection;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::ApiError;
use crate::meta::{FieldMeta, ObjectMeta, load_object};
use crate::records::require_record;
use crate::{AppState, begin_as};

/// Поле с набором значений.
pub const FIELD: &str = "attributes";
/// Тип таких полей.
pub const FIELD_TYPE: &str = "attributes";
/// Первая ступень пути к одному атрибуту.
pub const ATTR: &str = "attr";

/// Есть ли у объекта атрибуты, то есть путь `attr.*`.
pub fn has(obj: &ObjectMeta) -> bool {
    obj.field(FIELD).is_some_and(|f| f.field_type == FIELD_TYPE)
}

fn field_type(attribute: &str) -> &'static str {
    match attribute {
        "Number" => "decimal",
        "Checkbox" => "checkbox",
        "Date" => "date",
        "List" => "picklist",
        _ => "text",
    }
}

/// Выражение SQL: значение атрибута `code` типа `field_type` из колонки `values`. `code` — из реестра атрибутов.
pub fn value_sql(values: &str, code: &str, field_type: &str) -> String {
    let function = match field_type {
        "decimal" => "attr_number",
        "checkbox" => "attr_flag",
        "date" => "attr_date",
        _ => "attr_text",
    };
    format!("crm.{function}({values}, '{code}')")
}

/// Все атрибуты — полями одного объекта.
pub async fn values_object(conn: &mut PgConnection) -> Result<ObjectMeta, ApiError> {
    let rows: Vec<(String, String, String)> =
        sqlx::query_as("SELECT code, name, type FROM crm.attribute WHERE NOT is_deleted ORDER BY lower(name), code").fetch_all(conn).await?;
    let fields = rows
        .into_iter()
        .map(|(name, label, kind)| FieldMeta {
            name,
            label,
            field_type: field_type(&kind).to_string(),
            read_only: false,
            system: false,
            references: None,
            external_id: false,
            money: false,
            scale: None,
        })
        .collect();
    Ok(ObjectMeta { name: ATTR.to_string(), fields })
}

/// Поля `attr.*` для описания объекта — в том же виде, что его собственные.
pub async fn described(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let rows: Vec<(String, String, String, String, Vec<String>)> = sqlx::query_as(
        "SELECT id::text, code, name, type, crm.text_lines(options) FROM crm.attribute WHERE NOT is_deleted ORDER BY lower(name), code",
    )
    .fetch_all(&mut *conn)
    .await?;
    let ids: Vec<String> = rows.iter().map(|(id, ..)| id.clone()).collect();
    let texts = crate::language::Records::load(conn, crate::language::code().as_deref(), &ids).await?;
    Ok(rows
        .into_iter()
        .map(|(id, code, label, kind, options)| {
            let label = texts.text(&id, "name", &label);
            let values: Vec<Value> = options
                .iter()
                .map(|v| json!({ "value": v, "label": texts.option(&id, v), "active": true, "default": false }))
                .collect();
            json!({
                "name": format!("{ATTR}.{code}"), "label": label, "type": field_type(&kind), "required": false, "read_only": true,
                "system": false, "custom": false, "track_history": false, "searchable": false, "external_id": false, "money": false,
                "length": null, "precision": null, "scale": null, "references": null, "controlling_field": null,
                "default_checked": null, "formula": null, "rollup": null, "dependencies": null,
                "picklist_values": if kind == "List" { json!(values) } else { Value::Null },
            })
        })
        .collect())
}

/// Присланный набор `{код: значение}`; текст — JSON целиком, так его несёт CSV. `field` — имя поля для отказа.
pub fn parse(sent: &Value, field: &str) -> Result<Map<String, Value>, ApiError> {
    let parsed: Option<Value> = match sent {
        Value::String(text) if text.trim().is_empty() => return Ok(Map::new()),
        Value::String(text) => serde_json::from_str(text).ok(),
        sent => Some(sent.clone()),
    };
    match parsed {
        Some(Value::Object(values)) => Ok(values),
        _ => Err(ApiError::bad_request("invalid_value", format!("{field} must be an object: {{\"code\": value}}")).with_field(field)),
    }
}

/// Накладывает присланные атрибуты на прежние: `null` у атрибута убирает значение.
pub fn merge(old: Option<&Value>, sent: &Map<String, Value>) -> Value {
    let mut merged = old.and_then(Value::as_object).cloned().unwrap_or_default();
    merged.extend(sent.clone());
    Value::Object(merged)
}

/// Строка квоты перед записью.
pub struct Draft<'a> {
    pub id: Option<&'a str>,
    pub values: &'a Value,
    /// Что прислал пользователь; у триггеров и копии — пусто.
    pub sent: Option<&'a Map<String, Value>>,
    /// Строка, с которой снята копия: её значения переносятся дословно.
    pub copy_of: Option<&'a str>,
    /// Цена, для продукта которой закрытые значения уже убраны ([`leave_behind`]).
    pub cleared: Option<&'a str>,
}

/// Строке меняют продукт: прежние значения атрибутов, которые у нового закрыты, уходят из `body` до триггеров — иначе
/// такое же значение, поставленное триггером, было бы не отличить от прежнего. `None` — убирать нечего.
pub async fn leave_behind(conn: &mut PgConnection, current: &Value, body: &mut Value) -> Result<Option<Cleared>, ApiError> {
    let entry = body.get("pricebook_entry_id").and_then(Value::as_str).filter(|entry| current["pricebook_entry_id"] != *entry);
    let Some(entry) = entry.map(str::to_string) else { return Ok(None) };
    let closed: Vec<String> = sqlx::query_scalar(
        "SELECT a.code FROM crm.pricebook_entry e CROSS JOIN LATERAL crm.product_attributes(e.product_id, $3) a
          WHERE e.id = $1 AND e.product_id::text IS DISTINCT FROM $2 AND (a.read_only OR a.hidden)",
    )
    .bind(&entry)
    .bind(current["product_id"].as_str())
    .bind(current["bundle_component_id"].as_str())
    .fetch_all(conn)
    .await?;
    if closed.is_empty() {
        return Ok(None);
    }
    let old = &current[FIELD];
    let mut values = body.get(FIELD).unwrap_or(old).as_object().cloned().unwrap_or_default();
    let mut left = Map::new();
    values.retain(|code, value| {
        let stays = !closed.contains(code) || old.get(code) != Some(value);
        if !stays {
            left.insert(code.clone(), value.clone());
        }
        stays
    });
    body[FIELD] = Value::Object(values);
    Ok(Some(Cleared { entry, values: left }))
}

impl Cleared {
    /// После триггеров: продукт в итоге не тот, ради которого значения убирали, — они возвращаются. Иначе возвращаются
    /// лишь те, что назвала сама система (`sent`): это не остаток, а её значение. Триггер мог поставить своё — оно главнее.
    pub fn settle<'a>(&'a self, body: &mut Value, sent: Option<&Map<String, Value>>) -> Option<&'a str> {
        let kept = body["pricebook_entry_id"] == self.entry.as_str();
        if let Some(values) = body.get_mut(FIELD).and_then(Value::as_object_mut) {
            for (code, value) in &self.values {
                if (!kept || sent.is_some_and(|sent| sent.contains_key(code))) && !values.contains_key(code) {
                    values.insert(code.clone(), value.clone());
                }
            }
        }
        kept.then_some(self.entry.as_str())
    }
}

/// Значения прежнего продукта, убранные ради цены `entry` ([`leave_behind`]).
pub struct Cleared {
    entry: String,
    values: Map<String, Value>,
}

/// Меняет ли запрос то, от чего зависят атрибуты строки или их полнота.
fn matters(draft: &Draft) -> bool {
    let fields = [FIELD, "pricebook_entry_id", "quantity", "subscription_id", "is_renewal"];
    draft.id.is_none() || fields.iter().any(|name| draft.values.get(name).is_some())
}

/// Колонки, которые нужно записать строкам: проверенные атрибуты и чего строке не хватает. Пусто — менять нечего.
pub async fn settle(conn: &mut PgConnection, drafts: &[Draft<'_>]) -> Result<Vec<Result<Map<String, Value>, ApiError>>, ApiError> {
    let mut settled: Vec<Result<Map<String, Value>, ApiError>> = drafts.iter().map(|_| Ok(Map::new())).collect();
    let items: Vec<Value> = drafts
        .iter()
        .enumerate()
        .filter(|(_, draft)| matters(draft))
        .filter_map(|(n, draft)| {
            let mut values = draft.values.clone();
            // После триггера здесь может быть что угодно.
            match draft.values.get(FIELD) {
                Some(Value::Null) => values[FIELD] = json!({}),
                Some(set) if !set.is_object() => match parse(set, FIELD) {
                    Ok(set) => values[FIELD] = Value::Object(set),
                    Err(error) => {
                        settled[n] = Err(error);
                        return None;
                    }
                },
                _ => {}
            }
            Some(json!({ "n": n, "id": draft.id, "values": values, "sent": draft.sent, "copy_of": draft.copy_of, "cleared": draft.cleared }))
        })
        .collect();
    if items.is_empty() {
        return Ok(settled);
    }
    type Row = (i32, Value, Vec<String>, Option<String>, Option<String>);
    // У новой строки о подписке за основу — атрибуты подписки, и умолчаний она не получает: иначе нетронутая строка уже
    // меняла бы подписку. Не спрашивается недостающее и у отмены, и у строки, которая подписку не меняет.
    let rows: Vec<Row> = sqlx::query_as(
        "WITH x AS MATERIALIZED (
             SELECT (i ->> 'n')::int AS n, t, c.id AS origin, c.attributes AS copied, i ->> 'cleared' AS cleared, i -> 'values' AS v, nullif(i -> 'sent', 'null') AS sent,
                    CASE WHEN i -> 'values' ? 'pricebook_entry_id' THEN i -> 'values' ->> 'pricebook_entry_id'
                         ELSE t.pricebook_entry_id END AS entry,
                    -- Место в бандле не меняется, поэтому у сохранённой строки оно своё.
                    coalesce(t.bundle_component_id, i -> 'values' ->> 'bundle_component_id', '') AS component,
                    CASE WHEN i -> 'values' ? 'subscription_id' THEN i -> 'values' ->> 'subscription_id'
                         ELSE t.subscription_id END AS subscription,
                    coalesce(CASE WHEN pg_input_is_valid(i -> 'values' ->> 'is_renewal', 'boolean')
                                  THEN (i -> 'values' ->> 'is_renewal')::boolean END, t.is_renewal, false) AS renewal,
                    coalesce(CASE WHEN pg_input_is_valid(i -> 'values' ->> 'quantity', 'numeric')
                                  THEN (i -> 'values' ->> 'quantity')::numeric END, t.quantity) AS quantity
               FROM jsonb_array_elements($1::jsonb) i LEFT JOIN crm.quote_line t ON t.id = i ->> 'id'
                    LEFT JOIN crm.quote_line c ON c.id = i ->> 'copy_of'),
         products AS MATERIALIZED (
             SELECT p.id, p.component,
                    (SELECT coalesce(jsonb_agg(a ORDER BY a.sort_order), '[]') FROM crm.product_attributes(p.id, p.component) a) AS list
               FROM (SELECT DISTINCT e.product_id AS id, x.component FROM x JOIN crm.pricebook_entry e ON e.id = x.entry) p)
         SELECT x.n, s.attributes,
                CASE WHEN x.quantity = 0 OR (b.id IS NOT NULL AND NOT x.renewal AND s.attributes = b.attributes)
                     THEN '{}' ELSE s.missing END,
                s.wrong, s.message
           FROM x
           JOIN crm.pricebook_entry e ON e.id = x.entry
           JOIN products p ON p.id = e.product_id AND p.component = x.component
           LEFT JOIN crm.subscription b ON b.id = x.subscription
          CROSS JOIN LATERAL (SELECT CASE WHEN (x.t).id IS NOT NULL THEN (x.t).attributes ELSE coalesce(x.copied, b.attributes, '{}') END) AS o (old)
          CROSS JOIN LATERAL crm.settle_attributes(
                p.list, o.old,
                CASE WHEN (x.t).id IS NULL AND x.origin IS NULL THEN o.old || coalesce(x.v -> 'attributes', '{}') ELSE coalesce(x.v -> 'attributes', o.old) END,
                x.sent, CASE WHEN (x.t).id IS NULL THEN b.id IS NULL AND x.origin IS NULL
                             ELSE (x.t).product_id IS DISTINCT FROM e.product_id END,
                coalesce(x.cleared = x.entry, false)) s",
    )
    .bind(json!(items))
    .fetch_all(conn)
    .await?;
    for (n, attributes, missing, wrong, message) in rows {
        settled[n as usize] = match (wrong, message) {
            (Some(code), message) => Err(ApiError::bad_request("validation_failed", message.unwrap_or_default())
                .with_field(&format!("{ATTR}.{code}"))),
            _ => {
                let error = if missing.is_empty() { Value::Null } else { json!(format!("Enter {}", missing.join(", "))) };
                Ok(Map::from_iter([
                    (FIELD.to_string(), attributes),
                    ("configuration_error".to_string(), error),
                    ("problem_count".to_string(), json!(missing.len())),
                ]))
            }
        };
    }
    Ok(settled)
}

/// Атрибуты продуктов, которые выбирают в строке: `{Id продукта: […]}`. У позиции бандла со своими исключениями — отдельный
/// набор, `{"Id продукта:Id позиции": […]}`. `lines` — продукт и позиция каждой строки.
pub async fn classes(conn: &mut PgConnection, lines: &[(&str, Option<&str>)]) -> Result<Value, ApiError> {
    let (products, components): (Vec<&str>, Vec<Option<&str>>) = lines.iter().copied().unzip();
    let mut classes: Value = sqlx::query_scalar(
        "SELECT coalesce(jsonb_object_agg(y.id, y.list), '{}')
           FROM (SELECT concat_ws(':', p.id, p.component) AS id, coalesce(jsonb_agg(jsonb_build_object(
                            'code', a.code, 'label', a.label, 'type', a.type, 'values', a.options, 'default', a.default_value,
                            'required', a.required, 'read_only', a.read_only) ORDER BY a.sort_order) FILTER (WHERE a.code IS NOT NULL), '[]') AS list
                   FROM (SELECT DISTINCT u.id, c.id::text AS component
                           FROM unnest($1::text[], $2::text[]) AS u (id, component)
                           LEFT JOIN crm.bundle_component c ON c.id = u.component AND c.attribute_overrides <> '{}') p
                   LEFT JOIN LATERAL (SELECT * FROM crm.product_attributes(p.id, p.component) WHERE NOT hidden) a ON true
                  GROUP BY p.id, p.component
                  -- Позиция скрыла все атрибуты: пустой набор, иначе её приняли бы за обычную.
                  HAVING count(a.code) > 0 OR p.component IS NOT NULL) y",
    )
    .bind(products)
    .bind(components)
    .fetch_one(&mut *conn)
    .await?;
    crate::language::attributes(conn, classes.as_object_mut().into_iter().flat_map(|classes| classes.values_mut())).await?;
    Ok(classes)
}

/// `GET /api/products/{id}/attributes` — атрибуты продукта, вместе со скрытыми и с тем, что задано классом.
pub async fn of_product(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let product = load_object(&mut tx, "product").await?;
    require_record(&mut tx, &access, &product, &id, Action::Read, false).await?;
    if access.field_hidden("product", "attribute_overrides") {
        return Err(ApiError::forbidden("your roles do not allow you to see the attributes of products"));
    }
    let mut list: Value = sqlx::query_scalar(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'code', a.code, 'label', a.label, 'type', a.type, 'values', a.options, 'default', a.default_value,
                    'required', a.required, 'read_only', a.read_only, 'hidden', a.hidden,
                    'class', jsonb_build_object('values', a.class_options, 'default', a.class_default, 'required', a.class_required,
                                                'read_only', a.class_read_only, 'hidden', a.class_hidden)) ORDER BY a.sort_order), '[]')
           FROM crm.product_attributes($1) a",
    )
    .bind(&id)
    .fetch_one(&mut *tx)
    .await?;
    crate::language::attributes(&mut tx, std::iter::once(&mut list)).await?;
    Ok(Json(json!({ "attributes": list })))
}

/// `GET /api/bundle-components/{id}/attributes` — то же для позиции бандла; под `class` — что задал её продукт, а у позиции
/// «любой продукт класса» — сам класс.
pub async fn of_component(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    const OBJECT: &str = "bundle_component";
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let component = load_object(&mut tx, OBJECT).await?;
    require_record(&mut tx, &access, &component, &id, Action::Read, false).await?;
    if access.field_hidden(OBJECT, "attribute_overrides") {
        return Err(ApiError::forbidden("your roles do not allow you to see the attributes of bundle components"));
    }
    let mut list: Value = sqlx::query_scalar(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'code', a.code, 'label', a.label, 'type', a.type, 'values', a.options, 'default', a.default_value,
                    'required', a.required, 'read_only', a.read_only, 'hidden', a.hidden,
                    'class', jsonb_build_object('values', b.options, 'default', b.default_value, 'required', b.required,
                                                'read_only', b.read_only, 'hidden', b.hidden)) ORDER BY a.sort_order), '[]')
           FROM crm.bundle_component c LEFT JOIN crm.product p ON p.id = c.component_id
          CROSS JOIN LATERAL (SELECT coalesce(c.component_class_id, p.product_class_id), coalesce(p.attribute_overrides, '{}')) AS k (class, own)
          CROSS JOIN LATERAL crm.class_attributes(k.class, crm.merge_overrides(k.own, c.attribute_overrides)) a
           JOIN LATERAL crm.class_attributes(k.class, k.own) b ON b.code = a.code
          WHERE c.id = $1",
    )
    .bind(&id)
    .fetch_one(&mut *tx)
    .await?;
    crate::language::attributes(&mut tx, std::iter::once(&mut list)).await?;
    Ok(Json(json!({ "attributes": list })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sent_attributes_go_over_the_old_ones() {
        let old = json!({ "ram": "16", "color": "Red" });
        let over = |sent: Value| merge(Some(&old), &parse(&sent, FIELD).unwrap());
        assert_eq!(over(json!({ "ram": "32" })), json!({ "ram": "32", "color": "Red" }));
        assert_eq!(over(json!({ "ram": null })), json!({ "ram": null, "color": "Red" }));
        assert_eq!(over(json!("{\"seats\": 5}")), json!({ "ram": "16", "color": "Red", "seats": 5 }));
        assert_eq!(over(json!(" ")), old);
        for wrong in [json!("ram=32"), json!([1]), json!(5), json!(null)] {
            assert_eq!(parse(&wrong, FIELD).unwrap_err().field.as_deref(), Some("attributes"));
        }
    }
}
