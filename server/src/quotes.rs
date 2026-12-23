//! Квота (MC-30, контракт — `docs/quotes.md`): цена строк и расчёт квоты одной операцией.
//!
//! Цену строки ставит путь записи ([`price_lines`]) между before-триггерами и записью в базу —
//! откуда бы строка ни пришла: форма, импорт, `db.insert`, расчёт квоты. Поэтому правила проверки
//! и after-триггеры видят готовую цену, а строка пишется один раз.
//!
//! [`calculate`] сохраняет правки шапки и строк в одной транзакции. Предпросмотр — то же самое с
//! откатом в конце, поэтому показанная и сохранённая цены не расходятся.

use axum::Json;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use rust_decimal::{Decimal, RoundingStrategy};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::batch::{self, Entry, Options};
use crate::error::{ApiError, ApiJson};
use crate::filter::Filter;
use crate::meta::{ObjectMeta, load_object};
use crate::pricing::{self, Amount, Applied, Base, Effect, Rule, RuleValue};
use crate::records::require_record;
use crate::rules::ClientTimeZone;
use crate::triggers::Run;
use crate::{AppState, begin_as};

pub const QUOTE_OBJECT: &str = "quote";
pub const LINE_OBJECT: &str = "quote_line";

/// Строк в одной квоте; столько же принимает один расчёт.
const MAX_LINES: usize = 1000;
/// Знаков у цены за единицу (`quote_line.unit_price`): округляется хранимая цена, но не сумма.
const PRICE_PLACES: u32 = 6;
/// Поля, от которых зависит цена. Правка остальных её не трогает: прайс мог с тех пор измениться.
const PRICED_BY: [&str; 5] = ["pricebook_entry_id", "quantity", "term", "discount_percent", "discount_amount"];

/// Цена строки: колонки для записи и шаги объяснения.
pub struct LinePrice {
    pub columns: Map<String, Value>,
    pub steps: Value,
}

/// Строка перед записью: значения запроса и триггеров, у правки — и Id.
pub struct Draft<'a> {
    pub id: Option<&'a str>,
    pub values: &'a Value,
}

impl Draft<'_> {
    fn needs_price(&self) -> bool {
        self.id.is_none() || PRICED_BY.iter().any(|name| self.values.get(name).is_some())
    }
}

/// То, из чего складывается цена: прайсовая цена, модель продажи, количество, периоды, скидки.
type Inputs = (i32, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>);

/// Цены строк в порядке `drafts`. `None` — цена не меняется, либо строку всё равно не примет база:
/// негодное значение или неизвестную цену прайс-листа назовёт она сама.
pub async fn price_lines(
    conn: &mut PgConnection,
    drafts: &[Draft<'_>],
) -> Result<Vec<Result<Option<LinePrice>, ApiError>>, ApiError> {
    let mut prices: Vec<Result<Option<LinePrice>, ApiError>> = drafts.iter().map(|_| Ok(None)).collect();
    let wanted: Vec<usize> = (0..drafts.len()).filter(|&i| drafts[i].needs_price()).collect();
    if wanted.is_empty() {
        return Ok(prices);
    }
    let mut found = match inputs(conn, drafts, &wanted).await? {
        Some(rows) => rows,
        // Одно негодное значение роняет общий запрос; остальным строкам цена всё равно нужна.
        None => {
            let mut rows = Vec::new();
            for &index in &wanted {
                rows.extend(inputs(conn, drafts, &[index]).await?.unwrap_or_default());
            }
            rows
        }
    };
    for (index, row) in found.drain(..) {
        prices[index] = price(&row);
    }
    Ok(prices)
}

/// `None` — значение одной из строк база не поняла.
async fn inputs(
    conn: &mut PgConnection,
    drafts: &[Draft<'_>],
    wanted: &[usize],
) -> Result<Option<Vec<(usize, Inputs)>>, ApiError> {
    let items: Vec<Value> =
        wanted.iter().map(|&i| json!({ "id": drafts[i].id, "values": drafts[i].values })).collect();
    let mut savepoint = conn.begin().await?;
    let rows = sqlx::query_as::<_, Inputs>(
        "SELECT x.n::int, e.unit_price::text, e.selling_model, r.quantity::text, r.term::text,
                r.discount_percent::text, r.discount_amount::text
           FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x (item, n)
           LEFT JOIN crm.quote_line t ON t.id = x.item ->> 'id'
          CROSS JOIN LATERAL jsonb_populate_record(t, x.item -> 'values') r
           LEFT JOIN crm.pricebook_entry e ON e.id = r.pricebook_entry_id
          ORDER BY x.n",
    )
    .bind(json!(items))
    .fetch_all(&mut *savepoint)
    .await;
    match rows {
        Ok(rows) => {
            savepoint.commit().await?;
            let at = |n: i32| usize::try_from(n - 1).ok().and_then(|n| wanted.get(n)).copied();
            Ok(Some(rows.into_iter().filter_map(|row| Some((at(row.0)?, row))).collect()))
        }
        Err(error) => {
            savepoint.rollback().await?;
            let error = ApiError::from(error);
            if error.status.is_server_error() || matches!(error.code.as_ref(), "trigger_limit" | "conflict") {
                return Err(error);
            }
            Ok(None)
        }
    }
}

fn number(text: &Option<String>) -> Result<Option<Decimal>, ApiError> {
    text.as_deref()
        .map(|text| text.parse().map_err(|_| ApiError::bad_request("price_overflow", "the number is too large to price")))
        .transpose()
}

fn price((_, list, model, quantity, term, percent, amount): &Inputs) -> Result<Option<LinePrice>, ApiError> {
    let (Some(list), Some(quantity)) = (number(list)?, number(quantity)?) else { return Ok(None) };
    // Обе скидки сразу не примет база.
    let manual = match (number(percent)?, number(amount)?) {
        (Some(percent), _) => Some((Effect::DiscountPercent, percent, "discount_percent")),
        (None, Some(amount)) => Some((Effect::DiscountAmount, amount, "discount_amount")),
        (None, None) => None,
    }
    .filter(|(_, value, _)| !value.is_zero());
    let mut rules = Vec::new();
    let mut applied = Vec::new();
    if let Some((effect, value, _)) = manual {
        rules.push(Rule {
            id: String::new(),
            label: "Manual discount".to_string(),
            condition: Filter::default(),
            effect,
            base: Base::Current,
            value: RuleValue::Constant(value),
            group: None,
            last: false,
        });
        applied.push(Applied { rule: 0, amount: Amount::Single(value) });
    }
    let priced = pricing::price(list, &rules, &applied).map_err(|error| match manual {
        Some((_, _, field)) if error.code == "negative_price" => {
            ApiError::bad_request("negative_price", "the discount is larger than the price").with_field(field)
        }
        _ => error,
    })?;
    let periods = match model.as_deref() {
        Some("Term") => number(term)?.unwrap_or(Decimal::ONE),
        _ => Decimal::ONE,
    };
    let total = quantity
        .checked_mul(periods)
        .and_then(|units| pricing::total(priced.unit_price, units, 2))
        .ok_or_else(|| ApiError::bad_request("price_overflow", "the total price is too large"))?;
    let unit_price = priced.unit_price.round_dp_with_strategy(PRICE_PLACES, RoundingStrategy::MidpointAwayFromZero);
    // Числа — текстом: JSON-число потеряло бы знаки после пятнадцатого.
    let columns = json!({
        "list_price": list.to_string(), "unit_price": unit_price.to_string(), "total_price": total.to_string(),
    });
    let mut steps = vec![json!({ "label": "List price", "before": null, "after": list.normalize().to_string() })];
    steps.extend(priced.steps.iter().map(|step| {
        json!({ "label": rules[step.rule].label, "before": step.before.normalize().to_string(),
                "after": step.after.normalize().to_string() })
    }));
    let Value::Object(columns) = columns else { return Ok(None) };
    Ok(Some(LinePrice { columns, steps: Value::Array(steps) }))
}

/// Запоминает, из чего сложились цены: (Id строки, шаги).
pub async fn save_steps(conn: &mut PgConnection, steps: &[(&str, &Value)]) -> Result<(), ApiError> {
    if steps.is_empty() {
        return Ok(());
    }
    let items: Vec<Value> = steps.iter().map(|(id, steps)| json!({ "id": id, "steps": steps })).collect();
    sqlx::query(
        "INSERT INTO crm.quote_line_pricing (line_id, steps)
         SELECT x ->> 'id', x -> 'steps' FROM jsonb_array_elements($1::jsonb) AS x
             ON CONFLICT (line_id) DO UPDATE SET steps = excluded.steps",
    )
    .bind(json!(items))
    .execute(conn)
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// POST /api/quotes/{id}/calculate, GET /api/quotes/{id}/lines
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CalculateRequest {
    /// Правки шапки.
    #[serde(default)]
    quote: Map<String, Value>,
    /// Строки: с `id` — правка, без него — новая.
    #[serde(default)]
    lines: Vec<Map<String, Value>>,
    /// Id удаляемых строк.
    #[serde(default)]
    delete: Vec<String>,
    /// Взять свежие цены из прайс-листа и для строк, которых запрос не меняет.
    #[serde(default)]
    reprice: bool,
    /// Посчитать и ничего не сохранять.
    #[serde(default)]
    preview: bool,
}

/// `POST /api/quotes/{id}/calculate` — правит шапку и строки квоты и считает её; всё или ничего.
///
/// Порядок: удаления, строки, шапка. Шапка последняя, чтобы «дописать строку и отправить» было
/// одним запросом: правило заморозки смотрит на статус, который квота имеет к моменту записи строки.
pub async fn calculate(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<CalculateRequest>,
) -> Result<Response, ApiError> {
    if body.lines.len() > MAX_LINES || body.delete.len() > MAX_LINES {
        return Err(too_many_lines());
    }
    let mut lines = Vec::with_capacity(body.lines.len());
    for (index, mut values) in body.lines.into_iter().enumerate() {
        let line = match values.remove("id") {
            None | Some(Value::Null) => None,
            Some(Value::String(line)) => Some(line),
            Some(_) => return Err(ApiError::bad_request("invalid_body", format!("the id of line {index} must be text"))),
        };
        if values.contains_key("quote_id") {
            return Err(ApiError::bad_request("invalid_body", "the quote of a line is the one being calculated"));
        }
        lines.push(Entry { id: line, body: Value::Object(values) });
    }
    if let Some((first, second)) = batch::repeated_id(&lines) {
        return Err(batch::duplicate_id(first, second));
    }

    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let quote = load_object(&mut tx, QUOTE_OBJECT).await?;
    let line = load_object(&mut tx, LINE_OBJECT).await?;
    access.require(LINE_OBJECT, Action::Read)?;
    // Держит строку квоты: два расчёта одной квоты идут по очереди.
    require_record(&mut tx, &access, &quote, &id, Action::Edit, false).await?;
    let existing: Vec<String> =
        sqlx::query_scalar("SELECT id::text FROM crm.quote_line WHERE quote_id = $1 AND NOT is_deleted ORDER BY sort_order, id")
            .bind(&id)
            .fetch_all(&mut *tx)
            .await?;
    let named = lines.iter().filter_map(|l| l.id.as_ref()).chain(&body.delete);
    if let Some(stranger) = named.into_iter().find(|line| !existing.contains(line)) {
        return Err(ApiError::not_found(format!("line \"{stranger}\" not found in this quote")));
    }
    if let Some(both) = lines.iter().filter_map(|l| l.id.as_ref()).find(|line| body.delete.contains(line)) {
        return Err(ApiError::bad_request("invalid_body", format!("line \"{both}\" is both changed and deleted")));
    }
    let created = lines.iter().filter(|l| l.id.is_none()).count();
    if existing.len() + created > MAX_LINES + body.delete.len() {
        return Err(too_many_lines());
    }
    for entry in lines.iter_mut().filter(|l| l.id.is_none()) {
        entry.body["quote_id"] = json!(id);
    }
    let sent = lines.len();
    if body.reprice {
        let prices: Vec<(String, String)> = sqlx::query_as(
            "SELECT id::text, pricebook_entry_id::text FROM crm.quote_line
              WHERE quote_id = $1 AND NOT is_deleted ORDER BY sort_order, id",
        )
        .bind(&id)
        .fetch_all(&mut *tx)
        .await?;
        for (line, entry) in prices {
            if body.delete.contains(&line) {
                continue;
            }
            match lines.iter_mut().find(|l| l.id.as_deref() == Some(&line)) {
                Some(sent) => {
                    if sent.body.get("pricebook_entry_id").is_none() {
                        sent.body["pricebook_entry_id"] = json!(entry);
                    }
                }
                None => lines.push(Entry { id: Some(line), body: json!({ "pricebook_entry_id": entry }) }),
            }
        }
    }

    let mut run = Run::new(&user).in_time_zone(&zone);
    let options = Options { user: Some(&user), ..Options::all_or_none(&access) };
    if !body.delete.is_empty() {
        let results = batch::delete(&mut tx, &mut run, &line, &options, body.delete).await?;
        if let Some((_, error)) = first_error(results).err() {
            return Err(error);
        }
    }
    let mut ids = Vec::new();
    if !lines.is_empty() {
        let results = batch::save(&mut tx, &mut run, &line, &options, &lines).await?;
        match first_error(results) {
            Ok(saved) => ids = saved.into_iter().take(sent).collect(),
            Err((index, error)) => {
                let mut answer = error.body();
                // Номер строки запроса; строку, добавленную пересчётом, назовёт её Id.
                answer["line"] = if index < sent { json!(index) } else { Value::Null };
                answer["line_id"] = json!(lines[index].id);
                return Ok((error.status, Json(json!({ "error": answer }))).into_response());
            }
        }
    }
    if !body.quote.is_empty() {
        let header = Entry { id: Some(id.clone()), body: Value::Object(body.quote) };
        let results = batch::save(&mut tx, &mut run, &quote, &options, &[header]).await?;
        if let Some((_, error)) = first_error(results).err() {
            return Err(error);
        }
    }
    let mut answer = read_quote(&mut tx, &access, &quote, &id).await?;
    answer["line_ids"] = json!(ids);
    if body.preview {
        tx.rollback().await?;
    } else {
        tx.commit().await?;
    }
    Ok(Json(answer).into_response())
}

fn too_many_lines() -> ApiError {
    ApiError::bad_request("too_many_lines", format!("a quote can have at most {MAX_LINES} lines"))
}

/// Id сохранённых записей либо номер и ошибка той, из-за которой упала пачка.
fn first_error(results: Vec<Result<batch::Done, ApiError>>) -> Result<Vec<String>, (usize, ApiError)> {
    let mut ids = Vec::with_capacity(results.len());
    let mut other = None;
    for (index, result) in results.into_iter().enumerate() {
        match result {
            Ok(done) => ids.push(done.id),
            // Остальные записи пачки отвечают лишь, что их откатила чужая ошибка.
            Err(error) if error.code != batch::ROLLED_BACK => return Err((index, error)),
            Err(error) => other = other.or(Some((index, error))),
        }
    }
    other.map_or(Ok(ids), Err)
}

/// Квота глазами пользователя: шапка, строки по порядку, шаги цен по Id строки.
async fn read_quote(conn: &mut PgConnection, access: &Access, quote: &ObjectMeta, id: &str) -> Result<Value, ApiError> {
    let sql = format!("SELECT {} FROM {} t WHERE t.id = $1", access.record_json(QUOTE_OBJECT), quote.view());
    let header: Option<Value> =
        sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_optional(&mut *conn).await?;
    // Шаги показывают прайсовую цену и скидку: кому закрыто хоть одно из этих полей, тому закрыты и они.
    let open = !["list_price", "unit_price", "discount_percent", "discount_amount"]
        .iter()
        .any(|field| access.field_hidden(LINE_OBJECT, field));
    let sql = format!(
        "SELECT {}, CASE WHEN $2 THEN p.steps END
           FROM crm.v_quote_line t LEFT JOIN crm.quote_line_pricing p ON p.line_id = t.id
          WHERE t.quote_id = $1 ORDER BY t.sort_order, t.id",
        access.record_json(LINE_OBJECT)
    );
    let rows: Vec<(Value, Option<Value>)> =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(id).bind(open).fetch_all(conn).await?;
    let mut lines = Vec::with_capacity(rows.len());
    let mut pricing = Map::new();
    for (line, steps) in rows {
        if let (Some(id), Some(steps)) = (line["id"].as_str(), steps) {
            pricing.insert(id.to_string(), steps);
        }
        lines.push(line);
    }
    Ok(json!({ "quote": header, "lines": lines, "pricing": pricing }))
}

/// `GET /api/quotes/{id}/lines` — квота, её строки и объяснение цен, как в ответе расчёта.
pub async fn lines(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let quote = load_object(&mut tx, QUOTE_OBJECT).await?;
    access.require(LINE_OBJECT, Action::Read)?;
    require_record(&mut tx, &access, &quote, &id, Action::Read, false).await?;
    Ok(Json(read_quote(&mut tx, &access, &quote, &id).await?))
}
