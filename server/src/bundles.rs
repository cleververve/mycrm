//! Бандлы (MC-35, контракт — `docs/bundles.md`): дерево строк квоты. Место строки в нём, количество и даты компонента считает
//! база (`crm.settle_component` — одной строке до записи, `crm.settle_bundles` — всей квоте после), вызывает её путь записи
//! ([`crate::batch`]). Он же добавляет бандлу обязательные и выбранные сразу компоненты ([`expand`]).

use std::collections::{HashMap, HashSet};
use std::pin::Pin;

use axum::Json;
use axum::extract::{Path, Query, State};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::batch::{self, Done, Entry, Options};
use crate::error::ApiError;
use crate::meta::{ObjectMeta, load_object};
use crate::records::require_record;
use crate::triggers::Run;
use crate::{AppState, begin_as, quotes};

/// Строка, частью которой стоит эта.
pub const PARENT: &str = "parent_line_id";
/// Позиция состава.
pub const COMPONENT: &str = "bundle_component_id";
/// Количество по правилу позиции; итоговое считает сервер.
pub const QUANTITY: &str = "component_quantity";
/// Продуктов класса, из которых выбирают в одной позиции.
const MAX_OFFERED: i32 = 200;

/// Какие компоненты добавить новой строке самим.
#[derive(Clone, Copy)]
pub enum Expand<'a> {
    /// Обязательные и выбранные сразу.
    Defaults,
    /// По записи пачки: `Some` — состав перечислен, и добавить надо лишь обязательные, которых в нём нет.
    Listed(&'a [Option<Vec<String>>]),
    /// Никаких: состав уже есть у исходной строки или подписки.
    Nothing,
}

/// Правит ли пользователь у компонента то, что считает сервер. Прежнее значение — не правка: его присылает импорт.
pub async fn check_sent(conn: &mut PgConnection, current: Option<&Value>, body: &Value) -> Result<(), ApiError> {
    let refused = |field: &str, message: &str| Err(ApiError::bad_request("validation_failed", message).with_field(field));
    let given = |name: &str| body.get(name).filter(|value| !value.is_null());
    const BY_BUNDLE: &str = "the quantity of a component follows its bundle: change the component quantity";
    let Some(current) = current else {
        let own = given(PARENT).is_some() && given("quantity").is_some() && given(QUANTITY).is_none();
        return if own { refused("quantity", BY_BUNDLE) } else { Ok(()) };
    };
    let Some(parent) = current[PARENT].as_str() else { return Ok(()) };
    let changed = |name: &str| body.get(name).is_some_and(|value| !same(value, &current[name]));
    if changed("quantity") && given(QUANTITY).is_none() {
        return refused("quantity", BY_BUNDLE);
    }
    if let Some(field) = ["term", "start_date", "end_date"].into_iter().find(|name| changed(name)) {
        let own: Option<bool> = sqlx::query_scalar(
            "SELECT selling_model = 'One-time' OR selling_model IS DISTINCT FROM $2 FROM crm.quote_line WHERE id = $1",
        )
        .bind(parent)
        .bind(current["selling_model"].as_str())
        .fetch_optional(conn)
        .await?;
        if own != Some(true) {
            return refused(field, "the dates of a component are those of its bundle: change them there");
        }
    }
    Ok(())
}

/// Одно ли это значение: число бывает и текстом.
fn same(a: &Value, b: &Value) -> bool {
    let text = |value: &Value| match value {
        Value::Null => String::new(),
        Value::String(text) => text.trim().to_string(),
        value => value.to_string(),
    };
    let (a, b) = (text(a), text(b));
    a == b || matches!((a.parse::<Decimal>(), b.parse::<Decimal>()), (Ok(a), Ok(b)) if a == b)
}

/// Строка перед записью.
pub struct Draft<'a> {
    pub id: Option<&'a str>,
    pub values: &'a Value,
    /// Строка, с которой снята копия.
    pub copy_of: Option<&'a str>,
}

/// Колонки, которые компоненту ставит сервер: цена по умолчанию, количество, даты, правило. У обычных строк — пусто.
pub async fn place(conn: &mut PgConnection, drafts: &[Draft<'_>]) -> Result<Vec<Result<Map<String, Value>, ApiError>>, ApiError> {
    const READ: [&str; 10] = [
        PARENT, COMPONENT, QUANTITY, "quantity", "pricebook_entry_id", "term", "start_date", "end_date", "discount_percent",
        "discount_amount",
    ];
    let mut placed: Vec<Result<Map<String, Value>, ApiError>> = drafts.iter().map(|_| Ok(Map::new())).collect();
    let items: Vec<Value> = drafts
        .iter()
        .enumerate()
        .filter(|(_, draft)| {
            let names: &[&str] = if draft.id.is_some() { &READ } else { &READ[..3] };
            names.iter().any(|name| draft.values.get(name).is_some())
        })
        .map(|(n, draft)| json!({ "n": n, "id": draft.id, "values": draft.values, "copy_of": draft.copy_of }))
        .collect();
    if items.is_empty() {
        return Ok(placed);
    }
    let rows: Vec<(i32, Value, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT (x ->> 'n')::int, s.columns, s.field, s.message FROM jsonb_array_elements($1::jsonb) x
          CROSS JOIN LATERAL crm.settle_component(x ->> 'id', x -> 'values', x ->> 'copy_of') s",
    )
    .bind(json!(items))
    .fetch_all(conn)
    .await?;
    for (n, columns, field, message) in rows {
        placed[n as usize] = match (message, columns) {
            (Some(message), _) => {
                let error = ApiError::bad_request("validation_failed", message);
                Err(match field { Some(field) => error.with_field(&field), None => error })
            }
            (None, Value::Object(columns)) => Ok(columns),
            _ => Ok(Map::new()),
        };
    }
    Ok(placed)
}

type Saving<'x> = Pin<Box<dyn Future<Output = Result<Vec<Result<Done, ApiError>>, ApiError>> + Send + 'x>>;

/// Пачка внутри пачки: компоненты бандла, у которых могут быть свои.
fn save_parts<'x>(
    conn: &'x mut PgConnection,
    run: &'x mut Run,
    obj: &'x ObjectMeta,
    options: &'x Options<'x>,
    entries: &'x [Entry],
) -> Saving<'x> {
    Box::pin(batch::save(conn, run, obj, options, entries))
}

/// Добавляет только что записанным строкам компоненты, которых у них нет. `lines` — номер записи в пачке, Id строки и её прежний
/// продукт: бандлом строка становится, когда её создают или меняют ей продукт. Ответ — отказы по Id строки: чего не смог
/// добавить, того не продать.
pub async fn expand(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    options: &Options<'_>,
    lines: &[(usize, &str, Option<&str>)],
) -> Result<HashMap<String, ApiError>, ApiError> {
    if lines.is_empty() || matches!(options.expand, Expand::Nothing) {
        return Ok(HashMap::new());
    }
    let ids: Vec<&str> = lines.iter().map(|(_, id, _)| *id).collect();
    let olds: Vec<Option<&str>> = lines.iter().map(|(.., old)| *old).collect();
    let missing: Vec<(i32, String, String, bool)> = sqlx::query_as(
        "SELECT u.n::int, l.quote_id::text, c.id::text, c.is_required
           FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS u (id, old, n)
           JOIN crm.quote_line l ON l.id = u.id AND l.subscription_id IS NULL AND l.product_id IS DISTINCT FROM u.old
           JOIN crm.bundle_component c ON c.product_id = l.product_id AND NOT c.is_deleted AND (c.is_required OR c.is_default)
          ORDER BY u.n, c.sort_order NULLS LAST, c.name",
    )
    .bind(ids)
    .bind(olds)
    .fetch_all(&mut *conn)
    .await?;
    let mut parents = Vec::new();
    let mut entries = Vec::new();
    for (n, quote, component, required) in missing {
        let (index, line, _) = lines[n as usize - 1];
        let listed = match options.expand {
            Expand::Listed(listed) => listed.get(index).and_then(Option::as_ref),
            _ => None,
        };
        if listed.is_none_or(|listed| required && !listed.contains(&component)) {
            entries.push(Entry { id: None, body: json!({ "quote_id": quote, PARENT: line, COMPONENT: component }) });
            parents.push(line);
        }
    }
    if entries.is_empty() {
        return Ok(HashMap::new());
    }
    let given = ["quote_id", PARENT, COMPONENT];
    let nested = Options { user: options.user, given: &given, ..Options::all_or_none(options.access) };
    let results = save_parts(conn, run, obj, &nested, &entries).await?;
    Ok(match quotes::first_error(results) {
        Ok(_) => HashMap::new(),
        Err((index, error)) => HashMap::from([(parents[index].to_string(), error.without_fields())]),
    })
}

/// Приводит компоненты этих квот к их бандлам и отмечает неполный состав. Ответ — квоты, где изменилось то, от чего зависит
/// цена, и отказы по Id квоты.
pub async fn settle(conn: &mut PgConnection, quotes: &[String]) -> Result<(Vec<String>, HashMap<String, ApiError>), ApiError> {
    let mut changed = Vec::new();
    let mut refused = HashMap::new();
    for quote in quotes {
        let mut savepoint = conn.begin().await?;
        match sqlx::query_scalar::<_, bool>("SELECT crm.settle_bundles($1)").bind(quote).fetch_one(&mut *savepoint).await {
            Ok(moved) => {
                savepoint.commit().await?;
                if moved {
                    changed.push(quote.clone());
                }
            }
            Err(error) => {
                savepoint.rollback().await?;
                let error = ApiError::from(error);
                if quotes::is_everyones(&error) {
                    return Err(error);
                }
                refused.insert(quote.clone(), error.without_fields());
            }
        }
    }
    Ok((changed, refused))
}

/// Строки, которые нельзя удалить отдельно от их бандла: обязательный компонент и компонент купленного бандла.
pub async fn undeletable(conn: &mut PgConnection, ids: &[&str]) -> Result<HashMap<String, ApiError>, ApiError> {
    let rows: Vec<(String, String, bool)> = sqlx::query_as(
        "WITH RECURSIVE up AS (
             SELECT id AS line, parent_line_id AS above FROM crm.quote_line WHERE id = ANY ($1) AND parent_line_id IS NOT NULL
             UNION ALL
             SELECT up.line, l.parent_line_id FROM up JOIN crm.quote_line l ON l.id = up.above WHERE l.parent_line_id IS NOT NULL)
         SELECT l.id::text, p.name, l.subscription_id IS NOT NULL AND NOT l.is_renewal
           FROM crm.quote_line l
           JOIN crm.quote_line w ON w.id = l.parent_line_id AND NOT w.is_deleted
           JOIN crm.product p ON p.id = l.product_id
           LEFT JOIN crm.bundle_component c ON c.id = l.bundle_component_id AND NOT c.is_deleted AND c.is_required
          WHERE l.id = ANY ($1) AND (c.id IS NOT NULL OR (l.subscription_id IS NOT NULL AND NOT l.is_renewal))
            AND NOT EXISTS (SELECT 1 FROM up WHERE up.line = l.id AND up.above = ANY ($1))",
    )
    .bind(ids)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, product, bought)| {
            let message = if bought {
                format!("\"{product}\" is a part of a subscription: set its component quantity to 0 to cancel it")
            } else {
                format!("\"{product}\" is required in its bundle: delete the whole bundle")
            };
            (id, ApiError::bad_request("validation_failed", message))
        })
        .collect())
}

/// Строка, которую сохраняют вместе с другими строками её бандла.
pub struct Node {
    pub entry: Entry,
    /// Номер строки, частью которой она станет: у той ещё нет Id.
    pub parent: Option<usize>,
    /// Состав перечислен: какие позиции уже есть среди сохраняемых ([`Expand::Listed`]). Пусто — добавить обычный.
    pub listed: Option<Vec<String>>,
}

/// Сохраняет строки: сначала верхние, затем их компоненты, уровень за уровнем. Ответ — Id в порядке `nodes`; отказ — с номером
/// строки. `options.copy_of` — по строке на `nodes`.
pub async fn save_tree(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    options: &Options<'_>,
    nodes: Vec<Node>,
) -> Result<Vec<String>, (Option<usize>, ApiError)> {
    let mut ids: Vec<Option<String>> = nodes.iter().map(|_| None).collect();
    let mut left: Vec<(usize, Node)> = nodes.into_iter().enumerate().collect();
    while !left.is_empty() {
        let (mut ready, waiting): (Vec<_>, Vec<_>) =
            left.into_iter().partition(|(_, node)| node.parent.is_none_or(|parent| ids[parent].is_some()));
        if ready.is_empty() {
            let index = waiting.first().map(|(index, _)| *index);
            return Err((index, ApiError::bad_request("invalid_body", "a line cannot be a part of itself")));
        }
        for (_, node) in &mut ready {
            if let Some(parent) = node.parent {
                node.entry.body[PARENT] = json!(ids[parent]);
            }
        }
        let copy_of: Vec<String> = ready.iter().filter_map(|(index, _)| options.copy_of.get(*index).cloned()).collect();
        let listed: Vec<Option<Vec<String>>> = ready.iter_mut().map(|(_, node)| node.listed.take()).collect();
        let expand = match options.expand {
            Expand::Nothing => Expand::Nothing,
            _ => Expand::Listed(&listed),
        };
        let indices: Vec<usize> = ready.iter().map(|(index, _)| *index).collect();
        let entries: Vec<Entry> = ready.into_iter().map(|(_, node)| node.entry).collect();
        let options = Options { copy_of: &copy_of, expand, ..*options };
        let results = batch::save(conn, run, obj, &options, &entries).await.map_err(|error| (None, error))?;
        let saved = quotes::first_error(results).map_err(|(n, error)| (Some(indices[n]), error))?;
        for (index, id) in indices.into_iter().zip(saved) {
            ids[index] = Some(id);
        }
        left = waiting;
    }
    Ok(ids.into_iter().flatten().collect())
}

/// Строки деревом: за бандлом — его компоненты. `line` — Id и Id родителя; порядок соседей прежний.
pub fn in_tree_order<T>(rows: Vec<T>, line: impl Fn(&T) -> (String, Option<String>)) -> Vec<T> {
    let keys: Vec<(String, Option<String>)> = rows.iter().map(&line).collect();
    let known: HashSet<&str> = keys.iter().map(|(id, _)| id.as_str()).collect();
    let mut parts: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut stack = Vec::new();
    for (index, (_, parent)) in keys.iter().enumerate().rev() {
        match parent.as_deref().filter(|parent| known.contains(parent)) {
            Some(parent) => parts.entry(parent).or_default().push(index),
            None => stack.push(index),
        }
    }
    let mut rows: Vec<Option<T>> = rows.into_iter().map(Some).collect();
    let mut ordered = Vec::with_capacity(rows.len());
    while let Some(index) = stack.pop() {
        ordered.extend(rows[index].take());
        stack.extend(parts.remove(keys[index].0.as_str()).unwrap_or_default());
    }
    ordered
}

/// Состав бандлов среди этих продуктов: `{Id: {name, groups, components}}`; у позиции — что в ней выбирают, с ценами этого
/// прайс-листа. Продукты и цены — только видимые пользователю.
pub async fn offers(conn: &mut PgConnection, access: &Access, products: &[&str], pricebook: Option<&str>) -> Result<Value, ApiError> {
    if products.is_empty() || !access.can("product", Action::Read) || !access.can("bundle_component", Action::Read) {
        return Ok(json!({}));
    }
    let priced = access.can("pricebook_entry", Action::Read) && !access.field_hidden("pricebook_entry", "unit_price");
    let sql = format!(
        "SELECT coalesce(jsonb_object_agg(b.id, jsonb_build_object('name', b.name,
                    'groups', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', g.name, 'description', g.description,
                                          'min_count', g.min_count, 'max_count', g.max_count) ORDER BY g.sort_order NULLS LAST, g.name, g.id), '[]')
                                 FROM crm.bundle_group g WHERE g.product_id = b.id AND NOT g.is_deleted),
                    'components', x.list)), '{{}}')
           FROM crm.product b
          CROSS JOIN LATERAL (
                SELECT jsonb_agg(jsonb_build_object('id', c.id, 'group_id', g.id, 'name', coalesce(w.name, k.name), 'product_id', c.component_id,
                           'quantity', c.quantity, 'quantity_rule', c.quantity_rule, 'is_quantity_editable', c.is_quantity_editable,
                           'min_quantity', c.min_quantity, 'max_quantity', c.max_quantity, 'is_required', c.is_required,
                           'is_default', c.is_default, 'is_included', c.is_included, 'products', coalesce(o.list, '[]'))
                           ORDER BY c.sort_order NULLS LAST, c.name) AS list
                  FROM crm.bundle_component c
                  LEFT JOIN crm.bundle_group g ON g.id = c.group_id AND NOT g.is_deleted
                  LEFT JOIN crm.product w ON w.id = c.component_id
                  LEFT JOIN crm.product_class k ON k.id = c.component_class_id
                 CROSS JOIN LATERAL (
                       SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'entries', p.entries, 'is_bundle',
                                  EXISTS (SELECT 1 FROM crm.bundle_component n WHERE n.product_id = p.id AND NOT n.is_deleted))
                                  ORDER BY lower(p.name), p.id) AS list
                         FROM (SELECT t.id, t.name, e.list AS entries
                                 FROM crm.product t
                                CROSS JOIN LATERAL (
                                      SELECT jsonb_agg(jsonb_build_object('id', e.id, 'selling_model', e.selling_model,
                                                 'billing_period', e.billing_period, 'unit_price', CASE WHEN $4 THEN e.unit_price END)
                                                 ORDER BY e.selling_model, crm.period_months(e.billing_period), e.id) AS list
                                        FROM crm.pricebook_entry e
                                       WHERE e.product_id = t.id AND e.pricebook_id = $2 AND crm.is_on_sale(e)) e
                                WHERE (t.id = c.component_id OR t.product_class_id = c.component_class_id) AND NOT t.is_deleted
                                  AND e.list IS NOT NULL AND {}
                                ORDER BY lower(t.name), t.id LIMIT $3) p) o
                 WHERE c.product_id = b.id AND NOT c.is_deleted) x
          WHERE b.id = ANY ($1) AND x.list IS NOT NULL",
        access.row_condition("product", Action::Read)
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(products)
        .bind(pricebook)
        .bind(MAX_OFFERED)
        .bind(priced)
        .fetch_one(conn)
        .await?)
}

#[derive(Deserialize)]
pub struct OfferQuery {
    pricebook_id: Option<String>,
}

/// `GET /api/products/{id}/bundle?pricebook_id=…` — состав продукта; у простого — пустой.
pub async fn of_product(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(query): Query<OfferQuery>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let product = load_object(&mut tx, "product").await?;
    require_record(&mut tx, &access, &product, &id, Action::Read, false).await?;
    let mut found = offers(&mut tx, &access, &[&id], query.pricebook_id.as_deref()).await?;
    Ok(Json(match found.get_mut(&id) {
        Some(offer) => offer.take(),
        None => json!({ "groups": [], "components": [] }),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn components_follow_their_bundle() {
        let row = |id: &str, parent: Option<&str>| (id.to_string(), parent.map(str::to_string));
        let rows = vec![row("a2", Some("a")), row("a", None), row("b", None), row("a1x", Some("a1")), row("a1", Some("a")), row("lost", Some("gone"))];
        let ordered = in_tree_order(rows, |(id, parent)| (id.clone(), parent.clone()));
        assert_eq!(ordered.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["a", "a2", "a1", "a1x", "b", "lost"]);
    }

    #[test]
    fn a_number_is_the_same_as_its_text() {
        assert!(same(&json!("2.00"), &json!(2.0)) && same(&json!(""), &Value::Null) && same(&json!("2027-01-01"), &json!("2027-01-01")));
        assert!(!same(&json!(3), &json!(2.0)) && !same(&Value::Null, &json!(0)));
    }
}
