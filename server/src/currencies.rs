//! Валюты и курсы (MC-61, контракт — `docs/currencies.md`). Пересчёт — в базе (`crm.convert_currency`); здесь — валюта компании,
//! валюта вошедшего и ввод курсов.

use std::collections::HashMap;
use std::sync::LazyLock;

use axum::Json;
use axum::extract::{Query, State};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection, PgPool};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::filter::is_date;
use crate::meta::ObjectMeta;
use crate::{AppState, begin_as};

/// Сколько знаков после точки у валют, где их не два (ISO 4217). Перечень общий: его же читают клиент (`web/src/lib/currencies.ts`) и
/// шаблон документа (`print/crm.typ`).
pub(crate) const DIGITS: &str = include_str!("../../locale/currency_digits.json");

pub(crate) fn digits(currency: &str) -> u32 {
    static KNOWN: LazyLock<HashMap<String, u32>> = LazyLock::new(|| serde_json::from_str(DIGITS).expect("the list of currency digits is valid"));
    KNOWN.get(currency).copied().unwrap_or(2)
}

const MAX_ROWS: usize = 200;
const PAGE: i64 = 1000;

fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message).with_field(field)
}

/// `GET /api/currencies` — `{"company", "currencies": [{"code", "label", "active", "rate", "inverse_rate", "date"}], "own"}`:
/// список валют и курс каждой на сегодня (нет курса — `null`), своя валюта вошедшего.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let mut answer = currencies(&mut tx).await?;
    answer["own"] = sqlx::query_scalar::<_, Option<String>>("SELECT currency FROM crm.app_user WHERE id = $1").bind(&user.id).fetch_one(&mut *tx).await?.into();
    tx.commit().await?;
    Ok(Json(answer))
}

/// Обратный курс — с десятью значащими цифрами: введённое «46.5» возвращается им же, а не «46.49999999999».
const RATE_COLUMNS: &str = "trim_scale(r.rate)::text AS rate, trim_scale(round(1 / r.rate, 10 - ceil(log(1 / r.rate))::int))::text AS inverse_rate";

async fn currencies(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT jsonb_build_object('company', s.company_currency, 'currencies', (
            SELECT coalesce(jsonb_agg(jsonb_build_object('code', v.value, 'label', v.label, 'active', v.is_active, 'rate', c.rate,
                                                         'inverse_rate', c.inverse_rate, 'date', c.valid_from) ORDER BY v.sort_order, v.value), '[]')
              FROM crm.picklist_value v
              LEFT JOIN LATERAL (SELECT {RATE_COLUMNS}, r.valid_from FROM crm.exchange_rate r
                                  WHERE r.currency = v.value AND r.valid_from <= crm.local_date(now()) AND v.value <> s.company_currency
                                  ORDER BY r.valid_from DESC LIMIT 1) c ON true
             WHERE v.object_rel = 'crm.pricebook'::regclass AND v.column_name = 'currency'))
           FROM crm.currency_settings s"
    );
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(sql)).fetch_one(conn).await?)
}

/// Валюта из списка, пусть и неактивная: в ней ещё смотрят прежнее, и курсы ей нужны. Ответ — действует ли она. Строка списка
/// держится до конца транзакции: тем временем её не уберут.
pub(crate) async fn check_known(conn: &mut PgConnection, currency: &str) -> Result<bool, ApiError> {
    let active: Option<bool> = sqlx::query_scalar(
        "SELECT is_active FROM crm.picklist_value
          WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency' AND value = $1 FOR SHARE",
    )
    .bind(currency)
    .fetch_optional(conn)
    .await?;
    active.ok_or_else(|| invalid(format!("there is no currency \"{currency}\" on the list of currencies"), "currency"))
}

/// В чём смотрящему показывают итоги.
pub(crate) struct Shown {
    pub company: String,
    /// Своя валюта смотрящего; `None` — не выбрана, и это валюта компании.
    pub own: Option<String>,
    pub currency: String,
}

/// `asked` — валюта, которую просят; без неё — своя, а без своей — валюта компании.
pub(crate) async fn shown(conn: &mut PgConnection, user: &CurrentUser, asked: Option<&str>) -> Result<Shown, ApiError> {
    let (company, own): (String, Option<String>) = sqlx::query_as(
        "SELECT s.company_currency, u.currency FROM crm.currency_settings s LEFT JOIN crm.app_user u ON u.id = $1",
    )
    .bind(&user.id)
    .fetch_one(&mut *conn)
    .await?;
    if let Some(asked) = asked {
        check_known(conn, asked).await?;
    }
    let currency = asked.map(str::to_string).or_else(|| own.clone()).unwrap_or_else(|| company.clone());
    Ok(Shown { company, own, currency })
}

/// Сводные суммы записи, чьи слагаемые приводят к одной валюте: `{поле: {"currency", "reason", "missing": [{"currency", "date",
/// "records"}]}}` — в какой она валюте и почему пуста (`crm.record_totals`). `None` — у объекта таких полей нет. Кому дочерние записи
/// закрыты — хоть одна или поле, из которого взяты валюта и день, — тому недостающих курсов не называют.
pub(crate) async fn totals(conn: &mut PgConnection, access: &Access, obj: &ObjectMeta, id: &str) -> Result<Option<Value>, ApiError> {
    let sources: Vec<(String, String, Vec<String>, String, Vec<String>)> = sqlx::query_as(
        r"SELECT r.column_name, c.relname::text, ARRAY[r.relationship_column, r.summarized_column] || crm.money_columns(m.day, 'c'),
                 coalesce(p.relname, c.relname)::text, crm.money_columns(m.currency, 'r') || crm.money_columns(m.day, 'r')
            FROM crm.currency_rollup r JOIN pg_class c ON c.oid = r.child_rel
            LEFT JOIN LATERAL crm.money_source(r.child_rel) m ON true LEFT JOIN pg_class p ON p.oid = m.root
           WHERE r.object_rel = $1::regclass",
    )
    .bind(obj.table())
    .fetch_all(&mut *conn)
    .await?;
    if sources.iter().all(|(field, ..)| access.field_hidden(&obj.name, field)) {
        return Ok(None);
    }
    let mut totals: Value =
        sqlx::query_scalar("SELECT crm.record_totals($1::regclass, $2)").bind(obj.table()).bind(id).fetch_one(conn).await?;
    let open = |object: &str, fields: &[String]| access.can(object, Action::Read) && !fields.iter().any(|f| access.field_hidden(object, f));
    for (field, child, columns, root, root_columns) in sources {
        if access.field_hidden(&obj.name, &field) {
            totals.as_object_mut().map(|t| t.remove(&field));
        } else if access.condition(&child, Action::Read) != "true" || !open(&child, &columns) || !open(&root, &root_columns) {
            totals[&field]["missing"] = json!([]);
        }
    }
    Ok(Some(totals))
}

/// Раз в сутки, по UTC: курс, введённый на будущее, вступает в силу сам, а сумма без своей даты считается по сегодняшнему.
pub async fn tick(db: &PgPool) -> Result<(), ApiError> {
    let mut tx = db.begin().await?;
    let due = sqlx::query(
        "UPDATE crm.currency_settings SET rollups_on = (now() AT TIME ZONE 'UTC')::date
          WHERE rollups_on IS DISTINCT FROM (now() AT TIME ZONE 'UTC')::date",
    )
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if due > 0 {
        sqlx::query("SELECT crm.recompute_currency_rollups()").execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

/// Валюта записи объекта и день, на который берут курс её сумм. То же для базы — `crm.money_source` (0086), для страниц — `OWN` и `PARENTS`
/// в `web/src/lib/currencies.ts`: новый объект с валютой добавляют везде, их сверяет тест `both_sides_know_the_same_currencies`.
pub(crate) struct Moneys {
    /// Подключение главной записи, если валюта у неё.
    pub join: String,
    pub currency: String,
    pub day: String,
}

/// `record` — имя записи в запросе, `join` — имя для её главной записи. День без даты в записи — сегодняшний. `None` — своей валюты
/// у объекта нет: его суммы в валюте компании.
pub(crate) fn moneys(object: &str, record: &str, join: &str) -> Option<Moneys> {
    let of = |alias: &str, currency: &str, day: &str| Moneys {
        join: String::new(),
        currency: format!("{alias}.{currency}"),
        day: day.replace("{a}", alias),
    };
    let own = |object: &str, alias: &str| {
        Some(match object {
            "opportunity" => of(alias, "currency", "{a}.close_date"),
            // Пока квоту не приняли, её сумма — по сегодняшнему курсу.
            "quote" => of(alias, "currency", "crm.local_date({a}.accepted_date)"),
            "sales_order" => of(alias, "currency", "{a}.order_date"),
            "invoice" => of(alias, "currency", "{a}.issue_date"),
            "subscription" => of(alias, "currency", "{a}.start_date"),
            "pricebook" | "contracted_price" => of(alias, "currency", "NULL::date"),
            // Как в `crm.product_cost`: стоимость без валюты — в долларах.
            "product" => Moneys { currency: format!("coalesce({alias}.cost_currency, 'USD')"), ..of(alias, "cost_currency", "NULL::date") },
            _ => return None,
        })
    };
    let (parent, link) = match object {
        "opportunity_product" => ("opportunity", "opportunity_id"),
        "quote_line" | "quote_group" => ("quote", "quote_id"),
        "order_line" => ("sales_order", "sales_order_id"),
        "invoice_line" | "payment" => ("invoice", "invoice_id"),
        "pricebook_entry" => ("pricebook", "pricebook_id"),
        "usage_tier" => {
            return Some(Moneys {
                join: format!(
                    " LEFT JOIN (SELECT e.id, b.currency FROM crm.pricebook_entry e JOIN crm.pricebook b ON b.id = e.pricebook_id) {join}
                             ON {join}.id = {record}.pricebook_entry_id"
                ),
                ..of(join, "currency", "NULL::date")
            });
        }
        _ => return own(object, record),
    };
    let mut moneys = own(parent, join)?;
    moneys.join = format!(" LEFT JOIN crm.{parent} {join} ON {join}.id = {record}.{link}");
    if object == "payment" {
        moneys.day = format!("{record}.paid_on");
    }
    Some(moneys)
}

/// Валюта сумм объекта, до которой от записи две ссылки: список отдаёт её вместе с записями (`include`), как валюту за одной.
pub(crate) fn far_currency(object: &str) -> Option<&'static str> {
    (object == "usage_tier").then_some("pricebook_entry_id.pricebook_id.currency")
}

/// Валюта, которую можно выбрать.
async fn check_active(conn: &mut PgConnection, currency: &str) -> Result<(), ApiError> {
    if check_known(conn, currency).await? {
        return Ok(());
    }
    Err(invalid(format!("the currency \"{currency}\" is inactive"), "currency"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CompanyBody {
    currency: String,
}

/// `PUT /api/currencies/company` — валюта компании. Курсы записаны к прежней: пока они есть, её не сменить.
pub async fn set_company(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<CompanyBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let current: String =
        sqlx::query_scalar("SELECT company_currency FROM crm.currency_settings FOR UPDATE").fetch_one(&mut *tx).await?;
    if current != body.currency {
        check_active(&mut tx, &body.currency).await?;
        if sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM crm.exchange_rate)").fetch_one(&mut *tx).await? {
            return Err(ApiError::conflict(
                "rates_exist",
                format!("the exchange rates are given in {current}: delete them first, then change the company currency and enter rates to it"),
            )
            .with_field("currency"));
        }
        sqlx::query("UPDATE crm.currency_settings SET company_currency = $1").bind(&body.currency).execute(&mut *tx).await?;
    }
    let answer = currencies(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnBody {
    /// `null` — валюта компании.
    currency: Option<String>,
}

/// `PUT /api/me/currency` — в какой валюте вошедший видит итоги. Ответ — как у `GET /api/me`.
pub async fn set_own(State(state): State<AppState>, user: CurrentUser, ApiJson(body): ApiJson<OwnBody>) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    if let Some(currency) = &body.currency {
        check_active(&mut tx, currency).await?;
    }
    sqlx::query("UPDATE crm.app_user SET currency = $2 WHERE id = $1 AND currency IS DISTINCT FROM $2")
        .bind(&user.id)
        .bind(&body.currency)
        .execute(&mut *tx)
        .await?;
    let answer = crate::auth::user_json(&mut *tx, &user.id, state.health.flows()).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RatesQuery {
    currency: Option<String>,
    /// `next` прошлой страницы.
    before: Option<String>,
    limit: Option<i64>,
}

/// `GET /api/exchange-rates` — курсы, новые сверху: `{"rates": [{"currency", "date", "rate", "inverse_rate", …}], "next"}`. Одной валюты и
/// администратору — ещё `early_deals`: `{"count", "from"}`, сделки, закрытые до её первого курса, и день самой ранней.
pub async fn rates(State(state): State<AppState>, user: CurrentUser, Query(query): Query<RatesQuery>) -> Result<Json<Value>, ApiError> {
    let limit = query.limit.unwrap_or(PAGE);
    if !(1..=PAGE).contains(&limit) {
        return Err(invalid(format!("limit must be from 1 to {PAGE}"), "limit"));
    }
    let before = match query.before.as_deref().map(|b| b.split_once('|')) {
        None => None,
        Some(Some((date, currency))) if is_date(date) => Some((date.to_string(), currency.to_string())),
        Some(_) => return Err(invalid("\"before\" must be the \"next\" of the previous page", "before")),
    };
    let (date, currency) = before.unzip();
    let mut tx = begin_as(&state.db, &user.id).await?;
    let sql = format!(
        "SELECT to_jsonb(x) FROM (
            SELECT r.currency, r.valid_from AS date, {RATE_COLUMNS}, r.last_modified_date,
                   (SELECT u.name FROM crm.app_user u WHERE u.id = r.last_modified_by_id) AS last_modified_by
              FROM crm.exchange_rate r
             WHERE ($1::text IS NULL OR r.currency = $1)
               AND ($2::text IS NULL OR r.valid_from < $2::date OR (r.valid_from = $2::date AND r.currency > $3))
             ORDER BY r.valid_from DESC, r.currency LIMIT $4) x"
    );
    let mut rows: Vec<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .bind(&query.currency)
        .bind(date)
        .bind(currency)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?;
    let early: Option<Value> = match &query.currency {
        Some(currency) if user.is_admin => Some(
            sqlx::query_scalar(
                "SELECT jsonb_build_object('count', count(*), 'from', min(close_date)) FROM crm.opportunity
                  WHERE NOT is_deleted AND close_date < coalesce((SELECT min(valid_from) FROM crm.exchange_rate WHERE currency = $1), 'infinity')",
            )
            .bind(currency)
            .fetch_one(&mut *tx)
            .await?,
        ),
        _ => None,
    };
    tx.commit().await?;
    let more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let next = rows.last().filter(|_| more).map(|r| format!("{}|{}", r["date"].as_str().unwrap_or(""), r["currency"].as_str().unwrap_or("")));
    let mut answer = json!({ "rates": rows, "next": next });
    if let Some(early) = early {
        answer["early_deals"] = early;
    }
    Ok(Json(answer))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RatesBody {
    action: RateAction,
    rates: Vec<RateRow>,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum RateAction {
    Set,
    Delete,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RateRow {
    currency: String,
    date: String,
    /// Сколько валюты компании стоит единица этой — текстом.
    rate: Option<String>,
    /// Наоборот: сколько этой валюты стоит единица валюты компании.
    inverse_rate: Option<String>,
}

impl RateRow {
    /// Число и то, с какой стороны оно названо.
    fn given(&self) -> Result<(Decimal, bool), ApiError> {
        let (text, inverse, field) = match (&self.rate, &self.inverse_rate) {
            (Some(rate), None) => (rate, false, "rate"),
            (None, Some(rate)) => (rate, true, "inverse_rate"),
            _ => return Err(invalid("give either \"rate\" or \"inverse_rate\"", "rate")),
        };
        // Пределы колонки: с обратной стороны не меньше десяти значащих цифр.
        let (least, most) = (Decimal::new(1, 10), Decimal::from(10_000_000_000_i64));
        match text.trim().parse::<Decimal>() {
            Ok(rate) if (least..=most).contains(&rate) => Ok((rate, inverse)),
            _ => Err(invalid(format!("\"{text}\" is not an exchange rate: enter a number above zero, like 1.0875"), field)),
        }
    }

    fn check_date(&self) -> Result<(), ApiError> {
        let year = self.date.get(..4).and_then(|y| y.parse::<i32>().ok()).unwrap_or(0);
        if is_date(&self.date) && (1990..=2100).contains(&year) {
            return Ok(());
        }
        Err(invalid(format!("\"{}\" is not a date like 2027-01-31", self.date), "date"))
    }
}

/// `POST /api/exchange-rates` — `{"action": "set" | "delete", "rates": [{"currency", "date", "rate" | "inverse_rate"}]}`, до 200 строк.
/// Ответ — `{"results": [{"result": "set" | "unchanged" | "deleted"} | {"error"}]}` в порядке строк: негодная прочим не мешает.
pub async fn change_rates(State(state): State<AppState>, user: CurrentUser, ApiJson(body): ApiJson<RatesBody>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    if body.rates.is_empty() || body.rates.len() > MAX_ROWS {
        return Err(ApiError::bad_request("invalid_body", format!("send from 1 to {MAX_ROWS} rates")));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    // Валюта компании до конца записи не сменится, и встречные записи идут по одной.
    let company: String =
        sqlx::query_scalar("SELECT company_currency FROM crm.currency_settings FOR UPDATE").fetch_one(&mut *tx).await?;
    let mut results = Vec::with_capacity(body.rates.len());
    for row in &body.rates {
        // Своя точка сохранения: после отказа базы прочие строки остались бы в оборванной транзакции.
        let mut own = tx.begin().await?;
        let result = match body.action {
            RateAction::Set => set_rate(&mut own, &company, row).await,
            RateAction::Delete => delete_rate(&mut own, row).await,
        };
        results.push(match result {
            Ok(done) => {
                own.commit().await?;
                json!({ "result": done })
            }
            Err(error) if error.status.is_server_error() => return Err(error),
            Err(error) => {
                own.rollback().await?;
                json!({ "error": error.body() })
            }
        });
    }
    tx.commit().await?;
    Ok(Json(json!({ "results": results })))
}

async fn set_rate(conn: &mut PgConnection, company: &str, row: &RateRow) -> Result<&'static str, ApiError> {
    row.check_date()?;
    let (rate, inverse) = row.given()?;
    if row.currency == company {
        return Err(invalid(format!("{company} is the company currency: its rate is always 1"), "currency"));
    }
    check_known(conn, &row.currency).await?;
    let changed = sqlx::query(
        "INSERT INTO crm.exchange_rate AS r (currency, valid_from, rate, last_modified_by_id)
         SELECT $1, $2::date, round(CASE WHEN $4 THEN 1 / $3::numeric ELSE $3::numeric END, 20), crm.current_user_id()
         ON CONFLICT (currency, valid_from) DO UPDATE
            SET rate = excluded.rate, last_modified_by_id = excluded.last_modified_by_id, last_modified_date = now()
          WHERE r.rate <> excluded.rate",
    )
    .bind(&row.currency)
    .bind(&row.date)
    .bind(rate.to_string())
    .bind(inverse)
    .execute(conn)
    .await?
    .rows_affected();
    Ok(if changed == 0 { "unchanged" } else { "set" })
}

async fn delete_rate(conn: &mut PgConnection, row: &RateRow) -> Result<&'static str, ApiError> {
    row.check_date()?;
    let deleted = sqlx::query("DELETE FROM crm.exchange_rate WHERE currency = $1 AND valid_from = $2::date")
        .bind(&row.currency)
        .bind(&row.date)
        .execute(conn)
        .await?
        .rows_affected();
    Ok(if deleted == 0 { "unchanged" } else { "deleted" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[sqlx::test(migrator = "crate::MIGRATOR")]
    async fn both_sides_know_the_same_currencies(db: PgPool) {
        let objects: Vec<(String, Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT c.relname::text, r.relname::text, m.currency, m.day FROM crm.object_type o JOIN pg_class c ON c.oid = o.rel
               LEFT JOIN LATERAL crm.money_source(o.rel) m ON true LEFT JOIN pg_class r ON r.oid = m.root ORDER BY 1",
        )
        .fetch_all(&db)
        .await
        .unwrap();
        assert!(objects.len() > 20);
        // `  quote: 'currency',` и `  quote_line: { link: 'quote_id', object: 'quote' },` — одна запись на строку.
        let page: HashMap<&str, &str> =
            include_str!("../../web/src/lib/currencies.ts").lines().filter_map(|line| line.strip_prefix("  ")?.strip_suffix(',')?.split_once(": ")).collect();
        // Путь страницы к валюте: своя или через ссылки документов.
        let path = |object: &str| {
            let (mut path, mut at) = (String::new(), object);
            while let Some(parent) = page.get(at).filter(|known| known.starts_with('{')) {
                let mut parts = parent.split('\'').skip(1).step_by(2);
                path += &format!("{}.", parts.next().unwrap());
                at = parts.next().unwrap();
            }
            path + page.get(at).unwrap_or(&"").trim_matches('\'')
        };
        for (object, root, currency, day) in objects {
            assert_eq!(far_currency(&object), Some(path(&object).as_str()).filter(|path| path.matches('.').count() > 1), "{object}");
            let Some(ours) = moneys(&object, "c", "r") else {
                assert_eq!((currency, page.get(object.as_str())), (None, None), "{object}");
                continue;
            };
            let root = root.unwrap_or_else(|| panic!("{object}"));
            // У самой записи второго имени нет: `{r}` — она же.
            let alias = if root == object { "c" } else { "r" };
            let known = page.get(object.as_str()).unwrap_or_else(|| panic!("{object} is not in currencies.ts"));
            if root == object {
                assert!(ours.currency.contains(&format!("c.{}", known.trim_matches('\''))), "{object}: {known}");
            } else {
                let mut parts = known.split('\'').skip(1).step_by(2);
                let (link, parent) = (parts.next().unwrap(), parts.next().unwrap());
                assert!(ours.join.contains(&format!("c.{link}")) && ours.join.contains(&format!("crm.{parent} ")), "{object}: {known}");
            }
            assert_eq!(currency.unwrap().replace("{r}", alias), ours.currency, "{object}");
            assert!(root == object || ours.join.contains(&root), "{object}: {}", ours.join);
            // Пояс у дней разный: здесь — смотрящего, в базе — UTC.
            let day = day.map_or("NULL::date".into(), |d| d.replace("{r}", alias).replace("{c}", "c"));
            let day = day.replace("(c.accepted_date AT TIME ZONE 'UTC')::date", "crm.local_date(c.accepted_date)");
            assert_eq!(day.replace("(r.accepted_date AT TIME ZONE 'UTC')::date", "crm.local_date(r.accepted_date)"), ours.day, "{object}");
        }
    }
}
