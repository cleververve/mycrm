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
    /// По записи пачки: `None` — как [`Expand::Defaults`].
    Listed(&'a [Option<Listed>]),
    /// Никаких: состав уже есть у исходной строки или подписки.
    Nothing,
}

/// Состав, перечисленный в запросе. Обязательные, которых в нём нет, добавляются всегда.
#[derive(Clone, Default)]
pub struct Listed {
    /// Названные позиции.
    pub components: Vec<String>,
    /// Добавить и обычные из неназванных — сколько ещё помещается в их группы.
    pub defaults: bool,
}

/// Правит ли пользователь у компонента то, что считает сервер. Прежнее и верное значение — не правка: их присылает импорт.
/// Верно ли количество, видно лишь после записи всей пачки, поэтому оно возвращается: сверит [`check_quantities`].
pub async fn check_sent(conn: &mut PgConnection, current: Option<&Value>, body: &Value) -> Result<Option<Value>, ApiError> {
    let refused = |field: &str, message: &str| Err(ApiError::bad_request("validation_failed", message).with_field(field));
    let given = |name: &str| body.get(name).filter(|value| !value.is_null());
    let changed = |name: &str| given(name).is_some() && current.is_none_or(|current| !same(&body[name], &current[name]))
        || current.is_some_and(|current| body.get(name).is_some_and(Value::is_null) && !current[name].is_null());
    let Some(parent) = (match current {
        Some(current) => current[PARENT].as_str(),
        None => given(PARENT).and_then(Value::as_str),
    }) else {
        return Ok(None);
    };
    let discount = ["discount_percent", "discount_amount"]
        .into_iter()
        .find(|name| changed(name) && given(name).is_some_and(|value| !same(value, &json!(0))));
    if let Some(field) = discount {
        let included = match current {
            Some(current) => current["is_included"] == true,
            // Условия купленного — от подписки, а не от нынешнего состава.
            None => sqlx::query_scalar(
                "SELECT coalesce((SELECT is_included FROM crm.subscription WHERE id = $2),
                                 (SELECT is_included FROM crm.bundle_component WHERE id = $1), false)",
            )
            .bind(given(COMPONENT).and_then(Value::as_str))
            .bind(given("subscription_id").and_then(Value::as_str))
            .fetch_one(&mut *conn)
            .await?,
        };
        if included {
            return refused(field, "this component is included in the price of the bundle: there is nothing to discount");
        }
    }
    let quantity = changed("quantity").then(|| body["quantity"].clone());
    let Some(current) = current else { return Ok(quantity) };
    if let Some(field) = ["term", "start_date", "end_date"].into_iter().find(|name| changed(name)) {
        // Вместе с датами могли выбрать и цену другой модели.
        let own: Option<bool> = sqlx::query_scalar(
            "SELECT m.model = 'One-time' OR p.selling_model IS DISTINCT FROM m.model
               FROM crm.quote_line p
              CROSS JOIN LATERAL (SELECT coalesce((SELECT selling_model::text FROM crm.pricebook_entry WHERE id = $3), $2)) AS m (model)
              WHERE p.id = $1",
        )
        .bind(parent)
        .bind(current["selling_model"].as_str())
        .bind(given("pricebook_entry_id").and_then(Value::as_str))
        .fetch_optional(conn)
        .await?;
        if own != Some(true) {
            return refused(field, "the dates of a component are those of its bundle: change them there");
        }
    }
    Ok(quantity)
}

/// Отказы компонентам, чьё присланное количество (`sent` — Id строки и оно) не вышло у их бандлов.
pub async fn check_quantities(
    conn: &mut PgConnection,
    sent: &[(&str, &Value)],
) -> Result<HashMap<String, ApiError>, ApiError> {
    if sent.is_empty() {
        return Ok(HashMap::new());
    }
    let ids: Vec<&str> = sent.iter().map(|(id, _)| *id).collect();
    let made: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT id::text, quantity::text FROM crm.quote_line WHERE id = ANY ($1)")
            .bind(ids)
            .fetch_all(conn)
            .await?;
    let made: HashMap<String, Option<String>> = made.into_iter().collect();
    Ok(sent
        .iter()
        .filter(|(id, sent)| made.get(*id).is_some_and(|made| !same(sent, &json!(made))))
        .map(|(id, _)| {
            let message = "the quantity of a component follows its bundle: change the component quantity";
            (id.to_string(), ApiError::bad_request("validation_failed", message).with_field("quantity"))
        })
        .collect())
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

pub(crate) type Saving<'x> = Pin<Box<dyn Future<Output = Result<Vec<Result<Done, ApiError>>, ApiError>> + Send + 'x>>;

/// Пачка внутри пачки: компоненты бандла, у которых могут быть свои, и правки правил состава.
pub(crate) fn save_parts<'x>(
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
    let missing: Vec<(i32, String, String, bool, Option<String>, Option<i64>)> = sqlx::query_as(
        "SELECT u.n::int, l.quote_id::text, c.id::text, c.is_required, g.id::text, g.max_count::bigint
           FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS u (id, old, n)
           JOIN crm.quote_line l ON l.id = u.id AND l.subscription_id IS NULL AND l.product_id IS DISTINCT FROM u.old
           JOIN crm.bundle_component c ON c.product_id = l.product_id AND NOT c.is_deleted AND (c.is_required OR c.is_default)
           LEFT JOIN crm.bundle_group g ON g.id = c.group_id AND NOT g.is_deleted
          ORDER BY u.n, c.sort_order NULLS LAST, c.name",
    )
    .bind(ids)
    .bind(olds)
    .fetch_all(&mut *conn)
    .await?;
    let listed = |index: usize| match options.expand {
        Expand::Listed(listed) => listed.get(index).and_then(Option::as_ref),
        _ => None,
    };
    // Сколько мест в группах уже занято названными.
    let named: Vec<&str> = lines
        .iter()
        .filter_map(|(index, ..)| listed(*index).filter(|listed| listed.defaults))
        .flat_map(|listed| listed.components.iter().map(String::as_str))
        .collect();
    let groups: HashMap<String, String> = if named.is_empty() {
        HashMap::new()
    } else {
        let rows: Vec<(String, String)> =
            sqlx::query_as("SELECT id::text, group_id::text FROM crm.bundle_component WHERE id = ANY ($1) AND group_id IS NOT NULL")
                .bind(named)
                .fetch_all(&mut *conn)
                .await?;
        rows.into_iter().collect()
    };
    // Обязательные займут свои места в группах, где бы ни стояли в составе.
    let mut taken: HashMap<(i32, &str), i64> = HashMap::new();
    for (n, _, component, required, group, _) in &missing {
        if let (Some(listed), Some(group)) = (listed(lines[*n as usize - 1].0), group) {
            let taken = taken
                .entry((*n, group))
                .or_insert_with(|| listed.components.iter().filter(|c| groups.get(*c) == Some(group)).count() as i64);
            *taken += i64::from(*required && !listed.components.contains(component));
        }
    }
    let mut parents = Vec::new();
    let mut entries = Vec::new();
    for (n, quote, component, required, group, most) in &missing {
        let (index, line, _) = lines[*n as usize - 1];
        if let Some(listed) = listed(index) {
            if listed.components.contains(component) || !(*required || listed.defaults) {
                continue;
            }
            if let Some(taken) = group.as_deref().and_then(|group| taken.get_mut(&(*n, group))).filter(|_| !required) {
                if most.is_some_and(|most| *taken >= most) {
                    continue;
                }
                *taken += 1;
            }
        }
        entries.push(Entry { id: None, body: json!({ "quote_id": quote, PARENT: line, COMPONENT: component }) });
        parents.push(line);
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

/// Что вышло с бандлами квот.
#[derive(Default)]
pub struct Settled {
    /// Квоты, где изменилось то, от чего зависит цена.
    pub changed: Vec<String>,
    /// Квоты, бандлы которых остались как были: с ними что-то не так.
    pub failed: Vec<String>,
    /// Отказы: по Id сохранённой строки, чей это бандл, а если такой среди них нет — по Id квоты.
    pub refused: HashMap<String, ApiError>,
}

/// Приводит компоненты этих квот к их бандлам и отмечает неполный состав. `lines` — только что сохранённые строки.
pub async fn settle(conn: &mut PgConnection, quotes: &[String], lines: &[&str]) -> Result<Settled, ApiError> {
    let mut settled = Settled::default();
    for quote in quotes {
        let mut savepoint = conn.begin().await?;
        let result: Result<(bool, Option<Value>), sqlx::Error> =
            sqlx::query_as("SELECT changed, refused FROM crm.settle_bundles($1)").bind(quote).fetch_one(&mut *savepoint).await;
        let wrong = match result {
            Ok((moved, None)) => {
                savepoint.commit().await?;
                if moved {
                    settled.changed.push(quote.clone());
                }
                continue;
            }
            Ok((_, Some(wrong))) => {
                savepoint.rollback().await?;
                wrong
            }
            Err(error) => {
                savepoint.rollback().await?;
                let error = ApiError::from(error);
                if quotes::is_everyones(&error) {
                    return Err(error);
                }
                settled.failed.push(quote.clone());
                settled.refused.insert(quote.clone(), error.without_fields());
                continue;
            }
        };
        settled.failed.push(quote.clone());
        let blamed: Vec<(String, String)> = sqlx::query_as(
            "SELECT id::text, $2::jsonb ->> coalesce(root_line_id, id) FROM crm.quote_line
              WHERE id = ANY ($1) AND quote_id = $3 AND $2::jsonb ? coalesce(root_line_id, id)",
        )
        .bind(lines)
        .bind(&wrong)
        .bind(quote)
        .fetch_all(&mut *conn)
        .await?;
        let refusal = |message: &str| ApiError::bad_request("validation_failed", message);
        if blamed.is_empty() {
            let message = wrong.as_object().and_then(|wrong| wrong.values().next()).and_then(Value::as_str);
            settled.refused.insert(quote.clone(), refusal(message.unwrap_or_default()));
        }
        settled.refused.extend(blamed.into_iter().map(|(line, message)| (line, refusal(&message))));
    }
    Ok(settled)
}

/// Глубина каждой строки в её бандле.
pub async fn levels(conn: &mut PgConnection, ids: &[&str]) -> Result<HashMap<String, i32>, ApiError> {
    let rows: Vec<(String, i32)> = sqlx::query_as("SELECT id::text, crm.line_level(l) FROM crm.quote_line l WHERE id = ANY ($1)")
        .bind(ids)
        .fetch_all(conn)
        .await?;
    Ok(rows.into_iter().collect())
}

/// Строки, которые нельзя удалить отдельно от их бандла: обязательный компонент и компонент купленного бандла. Бандл из того же
/// списка их отпускает; откажут ему самому — спросить надо снова.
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

/// Какие из удаляемых `ids` унесли бы с собой строку, удалять которую отказались: `{Id: продукт той строки}`.
pub async fn holding(conn: &mut PgConnection, ids: &[&str], refused: &[&str]) -> Result<HashMap<String, String>, ApiError> {
    if refused.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(String, String)> = sqlx::query_as(
        "WITH RECURSIVE up AS (
             SELECT product_id, parent_line_id AS above FROM crm.quote_line
              WHERE id = ANY ($2) AND NOT is_deleted AND parent_line_id IS NOT NULL
             UNION ALL
             SELECT up.product_id, l.parent_line_id FROM up JOIN crm.quote_line l ON l.id = up.above WHERE l.parent_line_id IS NOT NULL)
         SELECT DISTINCT ON (up.above) up.above::text, p.name FROM up JOIN crm.product p ON p.id = up.product_id
          WHERE up.above = ANY ($1) ORDER BY up.above, p.name",
    )
    .bind(ids)
    .bind(refused)
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// Строка, которую сохраняют вместе с другими строками её бандла.
pub struct Node {
    pub entry: Entry,
    /// Номер строки, частью которой она станет: у той ещё нет Id.
    pub parent: Option<usize>,
    /// Состав, если он перечислен; нет — добавить обычный.
    pub listed: Option<Listed>,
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
        let listed: Vec<Option<Listed>> = ready.iter_mut().map(|(_, node)| node.listed.take()).collect();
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
    const COMPONENTS: &str = "bundle_component";
    const GROUPS: &str = "bundle_group";
    // Без этих полей состава не показать.
    if ["component_id", "component_class_id", "product_id"].iter().any(|field| access.field_hidden(COMPONENTS, field)) {
        return Ok(json!({}));
    }
    // Чего пользователь не видит в самой записи, того нет и здесь.
    let shown = |object: &str, alias: &str, fields: &[&str]| -> String {
        let pairs = fields.iter().map(|field| match access.field_hidden(object, field) {
            true => format!("'{field}', NULL"),
            false if *field == "description" => format!("'{field}', crm.record_text({alias}.id, '{field}', {alias}.{field})"),
            false => format!("'{field}', {alias}.{field}"),
        });
        pairs.collect::<Vec<_>>().join(", ")
    };
    let visible = |object: &str, id: &str| -> String {
        format!("EXISTS (SELECT 1 FROM crm.{object} t WHERE t.id = {id} AND {})", access.row_condition(object, Action::Read))
    };
    let priced = !["unit_price", "derived_percent"].iter().any(|field| access.field_hidden("pricebook_entry", field));
    let grouped = if access.field_hidden(COMPONENTS, "group_id") { "false".to_string() } else { visible(GROUPS, "g.id") };
    let sql = format!(
        "SELECT coalesce(jsonb_object_agg(b.id, jsonb_build_object('name', crm.record_text(b.id, 'name', b.name),
                    'groups', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'name', crm.record_text(g.id, 'name', g.name), {group_fields})
                                          ORDER BY g.sort_order NULLS LAST, g.name, g.id), '[]')
                                 FROM crm.bundle_group g WHERE g.product_id = b.id AND NOT g.is_deleted AND {grouped}),
                    'components', x.list)), '{{}}')
           FROM crm.product b
          CROSS JOIN LATERAL (
                SELECT jsonb_agg(jsonb_build_object('id', c.id, 'group_id', g.id,
                           'name', coalesce(CASE WHEN {product_seen} THEN crm.record_text(w.id, 'name', w.name) END,
                                            CASE WHEN {class_seen} THEN crm.record_text(k.id, 'name', k.name) END, 'Component'),
                           'product_id', c.component_id, {component_fields}, 'products', coalesce(o.list, '[]'))
                           ORDER BY c.sort_order NULLS LAST, c.name) AS list
                  FROM crm.bundle_component c
                  LEFT JOIN crm.bundle_group g ON g.id = c.group_id AND NOT g.is_deleted AND {grouped}
                  LEFT JOIN crm.product w ON w.id = c.component_id
                  LEFT JOIN crm.product_class k ON k.id = c.component_class_id
                 CROSS JOIN LATERAL (
                       SELECT jsonb_agg(jsonb_build_object('id', p.id, 'name', crm.record_text(p.id, 'name', p.name), 'entries', p.entries, 'is_bundle',
                                  EXISTS (SELECT 1 FROM crm.bundle_component n WHERE n.product_id = p.id AND NOT n.is_deleted))
                                  ORDER BY lower(p.name), p.id) AS list
                         FROM (SELECT t.id, t.name, e.list AS entries
                                 FROM crm.product t
                                CROSS JOIN LATERAL (
                                      SELECT jsonb_agg(jsonb_build_object('id', e.id, 'selling_model', e.selling_model,
                                                 'billing_period', e.billing_period, 'unit_price', CASE WHEN $4 THEN e.unit_price END,
                                                 'derived_percent', CASE WHEN $4 THEN e.derived_percent END)
                                                 ORDER BY e.selling_model, crm.period_months(e.billing_period), e.id) AS list
                                        FROM crm.pricebook_entry e
                                       WHERE e.product_id = t.id AND e.pricebook_id = $2 AND crm.is_on_sale(e) AND {entry_seen}) e
                                WHERE (t.id = c.component_id OR t.product_class_id = c.component_class_id) AND NOT t.is_deleted
                                  AND e.list IS NOT NULL AND {product_condition}
                                ORDER BY lower(t.name), t.id LIMIT $3) p) o
                 WHERE c.product_id = b.id AND NOT c.is_deleted AND {component_seen}) x
          WHERE b.id = ANY ($1) AND x.list IS NOT NULL AND {bundle_seen}",
        group_fields = shown(GROUPS, "g", &["description", "min_count", "max_count"]),
        component_fields = shown(COMPONENTS, "c", &[
            "quantity", "quantity_rule", "is_quantity_editable", "min_quantity", "max_quantity", "is_required", "is_default", "is_included",
        ]),
        product_seen = visible("product", "w.id"),
        class_seen = visible("product_class", "k.id"),
        entry_seen = visible("pricebook_entry", "e.id"),
        component_seen = visible(COMPONENTS, "c.id"),
        bundle_seen = visible("product", "b.id"),
        product_condition = access.row_condition("product", Action::Read),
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
