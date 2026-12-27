//! Подписки (MC-32, контракт — `docs/subscriptions.md`): квота на их изменение, отмену или продление и история.
//! Создаёт и меняет подписки принятая квота (`crm.accept_quote`), цены её строк считает [`crate::quotes`].

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::AssertSqlSafe;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::batch::{self, Entry, Options};
use crate::bundles::{self, Expand, Node};
use crate::error::{ApiError, ApiJson};
use crate::filter::is_date;
use crate::meta::load_object;
use crate::price_rules::invalid;
use crate::quotes::{self, LINE_OBJECT, MAX_LINES, QUOTE_OBJECT};
use crate::records::{require_record, require_visible};
use crate::rules::ClientTimeZone;
use crate::triggers::Run;
use crate::{AppState, begin_as};

pub const SUBSCRIPTION_OBJECT: &str = "subscription";
const DEAL_OBJECT: &str = "opportunity";

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Change,
    Cancel,
    Renew,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuoteRequest {
    subscriptions: Vec<String>,
    kind: Kind,
    /// С какого дня; нет — с сегодняшнего, а продление — сразу после конца подписки.
    #[serde(default)]
    start_date: Option<String>,
    /// Сделка, в которой создать квоту; нет — новая.
    #[serde(default)]
    opportunity_id: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Bought {
    id: String,
    name: String,
    account_id: String,
    account_name: Option<String>,
    quantity: String,
    discount_percent: Option<String>,
    discount_amount: Option<String>,
    /// Цена той же модели, что продаётся сегодня, а нет такой — прежняя.
    entry_id: Option<String>,
    pricebook_id: Option<String>,
    /// Продление на тот же срок: целое число периодов либо дата конца.
    term: Option<i64>,
    until: Option<String>,
    /// Подписка-бандл, частью которой она стоит, и её количество в нём.
    parent_id: Option<String>,
    component_quantity: Option<String>,
    bundle_component_id: Option<String>,
    /// С какого дня её ещё можно менять.
    changed_on: Option<String>,
    /// Следующий день после её конца: с него идёт продление.
    next_day: Option<String>,
    /// Как часто ей выставляют счёт, если не каждый период цены.
    invoice_frequency: Option<String>,
}

/// `POST /api/subscriptions/quote` — квота со строками о выбранных подписках. Изменение начинается со строк «без
/// изменений»: количество и скидку правят уже в квоте.
pub async fn quote(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    ApiJson(body): ApiJson<QuoteRequest>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let ids: HashSet<&str> = body.subscriptions.iter().map(String::as_str).collect();
    if ids.is_empty() || ids.len() > MAX_LINES {
        return Err(invalid(format!("choose 1 to {MAX_LINES} subscriptions"), "subscriptions"));
    }
    if body.start_date.as_deref().is_some_and(|date| !is_date(date)) {
        return Err(invalid("use a date: YYYY-MM-DD", "start_date"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(SUBSCRIPTION_OBJECT, Action::Read)?;
    // Бандл меняют целиком: к выбранному добавляются его компоненты, кроме отменённых раньше.
    let whole: Vec<String> = sqlx::query_scalar(
        "WITH RECURSIVE tree AS (
             SELECT id FROM crm.subscription WHERE id = ANY ($1)
             UNION
             SELECT s.id FROM tree JOIN crm.subscription s ON s.parent_subscription_id = tree.id
              WHERE NOT s.is_deleted AND s.status = 'Active')
         SELECT id::text FROM tree",
    )
    .bind(ids.iter().copied().collect::<Vec<_>>())
    .fetch_all(&mut *tx)
    .await?;
    if whole.len() > MAX_LINES {
        return Err(invalid(format!("these subscriptions have more than {MAX_LINES} parts: choose fewer"), "subscriptions"));
    }
    let sql = format!(
        "SELECT t.id::text, t.name, t.account_id::text, a.name AS account_name, t.quantity::text, t.discount_percent::text,
                t.discount_amount::text, coalesce(n.id, e.id)::text AS entry_id, e.pricebook_id::text,
                CASE WHEN p.periods = trunc(p.periods) THEN p.periods::bigint END AS term,
                (coalesce($2::date, t.end_date + 1) + (t.end_date - t.start_date))::text AS until,
                crm.whole_subscription(t) AS parent_id, t.component_quantity::text, t.bundle_component_id::text,
                greatest(t.changed_on, crm.local_date(now()))::text AS changed_on,
                (t.end_date + 1)::text AS next_day,
                CASE WHEN t.invoice_frequency <> t.billing_period THEN t.invoice_frequency END AS invoice_frequency
           FROM crm.subscription t
           JOIN crm.account a ON a.id = t.account_id
           LEFT JOIN crm.pricebook_entry e ON e.id = t.pricebook_entry_id
           LEFT JOIN crm.pricebook_entry n
                  ON NOT crm.is_on_sale(e) AND crm.is_on_sale(n) AND n.pricebook_id = e.pricebook_id
                 AND n.product_id = e.product_id AND n.selling_model = e.selling_model
                 AND n.billing_period IS NOT DISTINCT FROM e.billing_period
          CROSS JOIN LATERAL (SELECT crm.periods_between(t.start_date, t.end_date, t.billing_period)) AS p (periods)
          WHERE t.id = ANY ($1) AND NOT t.is_deleted AND {}
          ORDER BY t.name, t.id",
        access.row_condition(SUBSCRIPTION_OBJECT, Action::Read)
    );
    let bought: Vec<Bought> = sqlx::query_as(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&whole)
        .bind(&body.start_date)
        .fetch_all(&mut *tx)
        .await?;
    if let Some(lost) = ids.iter().find(|id| !bought.iter().any(|b| b.id == **id)) {
        return Err(ApiError::not_found(format!("subscription \"{lost}\" not found")));
    }
    // Подписки бандла видны вместе с клиентом, но согласующий видит одну — ту, что ждёт его решения.
    if bought.len() < whole.len() {
        let text = "a part of this bundle is not available to you: ask its owner or an administrator to make this quote";
        return Err(ApiError::forbidden(text).with_field("subscriptions"));
    }
    if let Some(part) = bought.iter().find(|b| b.parent_id.as_ref().is_some_and(|id| !whole.contains(id))) {
        let name: Option<String> = sqlx::query_scalar("SELECT name FROM crm.subscription WHERE id = $1")
            .bind(&part.parent_id)
            .fetch_optional(&mut *tx)
            .await?;
        let text = format!("subscription {} is a part of {}: choose the whole bundle", part.name, name.unwrap_or_default());
        return Err(invalid(text, "subscriptions"));
    }
    let first = &bought[0];
    if let Some(other) = bought.iter().find(|b| b.account_id != first.account_id) {
        let text = format!("subscriptions {} and {} belong to different accounts", first.name, other.name);
        return Err(invalid(text, "subscriptions"));
    }
    if let Some(lost) = bought.iter().find(|b| b.entry_id.is_none()) {
        let text = format!("the price of subscription {} was deleted from the price book", lost.name);
        return Err(ApiError::conflict("price_deleted", text));
    }
    if let Some(other) = bought.iter().find(|b| b.pricebook_id != first.pricebook_id) {
        let text = format!("subscriptions {} and {} are from different price books: make a quote for each", first.name, other.name);
        return Err(invalid(text, "subscriptions"));
    }

    let mut run = Run::new(&user).in_time_zone(&zone);
    let (deal_object, quote_object, line_object) = (
        load_object(&mut tx, DEAL_OBJECT).await?,
        load_object(&mut tx, QUOTE_OBJECT).await?,
        load_object(&mut tx, LINE_OBJECT).await?,
    );
    let own = Options { user: Some(&user), ..Options::all_or_none(&access) };
    let deal = match &body.opportunity_id {
        Some(deal) => {
            let this = Entry { id: Some(deal.clone()), body: json!({}) };
            quotes::lock_deals(&mut tx, &access, DEAL_OBJECT, std::iter::once(&this)).await?;
            require_record(&mut tx, &access, &deal_object, deal, Action::Edit, false).await?;
            deal.clone()
        }
        None => {
            let what = match body.kind {
                Kind::Change => "change",
                Kind::Cancel => "cancellation",
                Kind::Renew => "renewal",
            };
            let account = first.account_name.as_deref().unwrap_or("Account");
            let name: String = format!("{account} — {what}").chars().take(120).collect();
            let (close, stage): (String, Option<String>) = sqlx::query_as(
                "SELECT coalesce($1::date, crm.local_date(now()))::text,
                        (SELECT value FROM crm.picklist_value
                          WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'stage' AND is_active
                          ORDER BY is_default DESC, sort_order LIMIT 1)",
            )
            .bind(&body.start_date)
            .fetch_one(&mut *tx)
            .await?;
            let record = json!({
                "name": name, "account_id": first.account_id, "close_date": close, "stage": stage,
                "pricebook_id": first.pricebook_id,
            });
            let given = ["name", "account_id", "close_date", "stage", "pricebook_id"];
            let options = Options { given: &given, ..own };
            let made = batch::save(&mut tx, &mut run, &deal_object, &options, &[Entry { id: None, body: record }]).await?;
            quotes::first_error(made).map_err(|(_, error)| error)?.swap_remove(0)
        }
    };
    let places: HashMap<&str, usize> = bought.iter().enumerate().map(|(n, b)| (b.id.as_str(), n)).collect();
    let above = |n: usize| bought[n].parent_id.as_deref().and_then(|id| places.get(id).copied());
    // Без даты всё дерево меняют с одного дня: самого позднего, с которого это можно для каждой его части.
    let mut from: HashMap<usize, &str> = HashMap::new();
    for (n, part) in bought.iter().enumerate() {
        let mut top = n;
        while let Some(parent) = above(top) {
            top = parent;
        }
        let day = part.changed_on.as_deref().unwrap_or_default();
        from.entry(top).and_modify(|latest| *latest = day.max(latest)).or_insert(day);
    }
    // Услуги квоты начинаются в названный день, а не названный — с первой из её строк.
    let starts = match (&body.start_date, body.kind) {
        (Some(day), _) => Some(day.as_str()),
        (None, Kind::Renew) => bought.iter().filter(|b| b.parent_id.is_none()).filter_map(|b| b.next_day.as_deref()).min(),
        (None, _) => from.values().copied().min(),
    };
    // Продлённому счета идут как прежде; у подписок по-разному — решает человек.
    let every = first.invoice_frequency.as_ref().filter(|every| body.kind == Kind::Renew && bought.iter().all(|b| b.invoice_frequency.as_ref() == Some(*every)));
    let header = json!({ "opportunity_id": deal, "account_id": first.account_id, "pricebook_id": first.pricebook_id, "invoice_frequency": every,
                         "effective_date": starts });
    let options = Options { given: &["account_id", "pricebook_id", "invoice_frequency", "effective_date"], ..own };
    let made = batch::save(&mut tx, &mut run, &quote_object, &options, &[Entry { id: None, body: header }]).await?;
    let quote = quotes::first_error(made).map_err(|(_, error)| error)?.swap_remove(0);
    let nodes: Vec<Node> = bought
        .iter()
        .enumerate()
        .map(|(n, b)| {
            let parent = above(n);
            let mut line = Map::new();
            let mut set = |name: &str, value: Value| line.insert(name.to_string(), value);
            set("quote_id", json!(quote));
            set("subscription_id", json!(b.id));
            set("pricebook_entry_id", json!(b.entry_id));
            set("is_renewal", json!(body.kind == Kind::Renew));
            set("discount_percent", json!(b.discount_percent));
            set("discount_amount", json!(b.discount_amount));
            if parent.is_some() {
                // Количество и даты — от бандла: отменили его — отменится и компонент.
                set(bundles::COMPONENT, json!(b.bundle_component_id));
                set(bundles::QUANTITY, json!(b.component_quantity));
            } else {
                set("quantity", if body.kind == Kind::Cancel { json!("0") } else { json!(b.quantity) });
                let start = body.start_date.as_deref().or_else(|| from.get(&n).copied().filter(|_| body.kind != Kind::Renew));
                set("start_date", json!(start));
                if body.kind == Kind::Renew {
                    match b.term {
                        Some(term) => set("term", json!(term)),
                        None => set("end_date", json!(b.until)),
                    };
                }
            }
            Node { entry: Entry { id: None, body: Value::Object(line) }, parent, listed: None }
        })
        .collect();
    // Чьи это значения, решила сама подписка, а не пользователь: закрытые ему поля заполняются тоже.
    let mut given = quotes::PRICED_BY.to_vec();
    given.extend([bundles::PARENT, bundles::COMPONENT]);
    let options = Options { given: &given, expand: Expand::Nothing, ..own };
    run.held_rules += 1;
    bundles::save_tree(&mut tx, &mut run, &line_object, &options, nodes).await.map_err(|(index, error)| {
        let name = index.and_then(|n| bought.get(n)).map_or("", |b| b.name.as_str());
        ApiError { message: format!("subscription {name}: {}", error.message), ..error }
    })?;
    run.held_rules -= 1;
    quotes::rule(&mut tx, &mut run).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(json!({ "id": quote, "opportunity_id": deal }))))
}

/// `GET /api/subscriptions/{id}/changes` — чем подписка была после каждой квоты. Цены закрыты тому, кому закрыты
/// они в самой подписке.
pub async fn changes(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let subscription = load_object(&mut tx, SUBSCRIPTION_OBJECT).await?;
    require_visible(&mut tx, &access, &subscription, &id, Action::Read).await?;
    let open = |field: &str| !access.field_hidden(SUBSCRIPTION_OBJECT, field);
    let quotes = access.can(QUOTE_OBJECT, Action::Read);
    let sql = format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'version', c.version, 'changed_on', c.changed_on, 'quantity', CASE WHEN $2 THEN c.quantity::text END,
                    'unit_price', CASE WHEN $3 THEN c.unit_price::text END,
                    'period_total', CASE WHEN $4 THEN round(c.period_total, 2)::text END,
                    'amount', CASE WHEN $4 THEN c.amount::text END, 'quote_id', q.id, 'quote', q.name)
                    ORDER BY c.version DESC), '[]')
           FROM crm.subscription_change c
           LEFT JOIN crm.quote_line l ON l.id = c.quote_line_id
           LEFT JOIN (SELECT t.id, t.name FROM crm.quote t WHERE {} AND NOT t.is_deleted) q ON q.id = l.quote_id
          WHERE c.subscription_id = $1",
        if quotes { access.row_condition(QUOTE_OBJECT, Action::Read) } else { "false".to_string() }
    );
    let changes: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(open("quantity"))
        .bind(open("unit_price"))
        .bind(open("period_total"))
        .fetch_one(&mut *tx)
        .await?;
    Ok(Json(json!({ "changes": changes })))
}
