//! Прогноз продаж (MC-49, `docs/sales-forecast.md`): планы пользователей по месяцам и сделки по категориям прогноза —
//! для человека и его команды.
//!
//! Сделки считаются только те, что смотрящий видит в списке ([`Selection`]). Чьи — администратор видит всех, остальные —
//! себя и подчинённых на всех уровнях. Проигранные и исключённые из прогноза (`Omitted`) не считаются.
//!
//! Суммы — в одной валюте: сделки пересчитываются по курсу дня закрытия, планы — из валюты компании (`docs/currencies.md`).
//!
//! План руководителя — на всю его команду. Не задан — складывается из планов подчинённых, месяц за месяцем.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use axum::Json;
use axum::extract::{Query, State};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::currencies::{Shown, shown};
use crate::error::{ApiError, ApiJson};
use crate::language;
use crate::filter::is_date;
use crate::meta::load_object;
use crate::records::Selection;
use crate::{AppState, begin_as};

pub(crate) const DEAL: &str = "opportunity";
/// Отрезков в одном ответе: два года по месяцам.
const MAX_PERIODS: i32 = 24;
/// Планов в одном сохранении.
const MAX_CHANGES: usize = 5000;

/// Отрезок времени, по которому сравнивают с планом: план задают на месяц, мельче его не разделить.
#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Span {
    Month,
    Quarter,
    Year,
}

impl Span {
    fn unit(self) -> &'static str {
        match self {
            Span::Month => "month",
            Span::Quarter => "quarter",
            Span::Year => "year",
        }
    }

    fn months(self) -> u32 {
        match self {
            Span::Month => 1,
            Span::Quarter => 3,
            Span::Year => 12,
        }
    }

    /// Первый день отрезка, в который попал месяц `YYYY-MM-01`.
    pub(crate) fn start(self, month: &str) -> String {
        let (year, number) = (&month[..4], month[5..7].parse::<u32>().unwrap_or(1));
        format!("{year}-{:02}-01", (number - 1) / self.months() * self.months() + 1)
    }
}

/// Планы по месяцам: первый день месяца → сумма.
type Months = BTreeMap<String, Option<Decimal>>;

/// Прибавляет план; с непересчитанным слагаемым нет и суммы: план без части — не план.
fn add_plan(months: &mut Months, start: String, amount: Option<Decimal>) {
    let sum = months.entry(start).or_insert(Some(Decimal::ZERO));
    *sum = sum.zip(amount).map(|(sum, amount)| sum + amount);
}

fn broken(what: &str) -> ApiError {
    ApiError::from(sqlx::Error::Protocol(format!("forecast: unexpected {what}")))
}

fn decimal(text: &str) -> Result<Decimal, ApiError> {
    text.parse().map_err(|_| broken("number"))
}

fn money(value: Decimal) -> String {
    let mut value = value;
    value.rescale(2);
    value.to_string()
}

#[derive(sqlx::FromRow)]
struct Person {
    id: String,
    name: String,
    manager_id: Option<String>,
}

/// Люди, чей прогноз виден, — деревом подчинения.
struct Team {
    people: Vec<Person>,
    /// Подчинённые, по имени.
    reports: Vec<Vec<usize>>,
    /// Люди, чьего руководителя в дереве нет.
    roots: Vec<usize>,
    /// Руководитель раньше подчинённых; второе — глубина.
    order: Vec<(usize, usize)>,
}

impl Team {
    async fn load(conn: &mut PgConnection, user: &CurrentUser) -> Result<Self, ApiError> {
        let people: Vec<Person> = sqlx::query_as(
            "SELECT u.id::text, u.name, u.manager_id::text
               FROM crm.app_user u
              WHERE u.id <> crm.system_user_id()
                AND ($2 OR u.id = $1 OR u.id IN (SELECT crm.subordinate_ids($1)))
              ORDER BY lower(u.name), u.id",
        )
        .bind(&user.id)
        .bind(user.is_admin)
        .fetch_all(conn)
        .await?;
        Ok(Self::of(people))
    }

    fn of(people: Vec<Person>) -> Self {
        let index: HashMap<&str, usize> = people.iter().enumerate().map(|(i, p)| (p.id.as_str(), i)).collect();
        let mut reports = vec![Vec::new(); people.len()];
        let mut roots = Vec::new();
        for (i, person) in people.iter().enumerate() {
            match person.manager_id.as_deref().and_then(|id| index.get(id)) {
                Some(&manager) => reports[manager].push(i),
                None => roots.push(i),
            }
        }
        // Круга в подчинении не бывает: его отвергает база (`manager_cycle`).
        let mut order = Vec::with_capacity(people.len());
        let mut waiting: Vec<(usize, usize)> = roots.iter().rev().map(|&i| (i, 0)).collect();
        while let Some((i, depth)) = waiting.pop() {
            order.push((i, depth));
            waiting.extend(reports[i].iter().rev().map(|&r| (r, depth + 1)));
        }
        Team { people, reports, roots, order }
    }

    /// Человек и его подчинённые.
    fn below(self, id: &str) -> Option<Self> {
        let start = self.people.iter().position(|p| p.id == id)?;
        let mut kept = HashSet::from([start]);
        for &(i, _) in &self.order {
            if kept.contains(&i) {
                kept.extend(&self.reports[i]);
            }
        }
        Some(Self::of(self.people.into_iter().enumerate().filter(|(i, _)| kept.contains(i)).map(|(_, p)| p).collect()))
    }

    fn ids(&self) -> Vec<&str> {
        self.people.iter().map(|p| p.id.as_str()).collect()
    }

    /// Планы людей: свой, а где его нет — сумма планов подчинённых. `from`, `to` — границы месяцев, `to` не входит.
    /// `currency` — в чём их показать: план в валюте компании, пересчитывается по курсу последнего дня месяца; нет курса — месяц
    /// остаётся без суммы (`None`) у тех, у кого на него есть план, и назван во втором ответе.
    async fn plans(
        &self,
        conn: &mut PgConnection,
        bounds: Option<(&str, &str)>,
        currency: Option<&str>,
    ) -> Result<(Vec<Months>, BTreeSet<String>), ApiError> {
        let (from, to) = bounds.unzip();
        let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
            "SELECT user_id::text, to_char(month, 'YYYY-MM-DD'),
                    CASE WHEN $4::text IS NULL THEN amount
                         ELSE round(crm.convert_currency(amount, (SELECT company_currency FROM crm.currency_settings), $4,
                                                         (month + interval '1 month' - interval '1 day')::date), 6) END::text
               FROM crm.sales_plan
              WHERE user_id = ANY ($1) AND ($2::text IS NULL OR month >= $2::date) AND ($3::text IS NULL OR month < $3::date)",
        )
        .bind(self.ids())
        .bind(from)
        .bind(to)
        .bind(currency)
        .fetch_all(conn)
        .await?;
        let mut missing = BTreeSet::new();
        let index: HashMap<&str, usize> = self.people.iter().enumerate().map(|(i, p)| (p.id.as_str(), i)).collect();
        let mut plans = vec![Months::new(); self.people.len()];
        for (id, month, amount) in &rows {
            let amount = amount.as_deref().map(decimal).transpose()?;
            if amount.is_none() {
                missing.insert(month.clone());
            }
            plans[index[id.as_str()]].insert(month.clone(), amount);
        }
        for &(i, _) in self.order.iter().rev() {
            let mut team = Months::new();
            for &report in &self.reports[i] {
                for (month, amount) in &plans[report] {
                    add_plan(&mut team, month.clone(), *amount);
                }
            }
            // Своё значение важнее суммы подчинённых.
            team.append(&mut plans[i]);
            plans[i] = team;
        }
        Ok((plans, missing))
    }

    /// План всех, кого видит пользователь.
    fn total(&self, plans: &[Months]) -> Months {
        let mut total = Months::new();
        for (month, amount) in self.roots.iter().flat_map(|&i| &plans[i]) {
            add_plan(&mut total, month.clone(), *amount);
        }
        total
    }
}

/// Планы по отрезкам; `None` — хоть на один месяц не хватило курса.
fn by_span(months: &Months, span: Span) -> Months {
    let mut spans = Months::new();
    for (month, amount) in months {
        add_plan(&mut spans, span.start(month), *amount);
    }
    spans
}

/// План смотрящего и его команды для отчёта: по отрезкам, `{"2027-01-01": "1500.00"}`, и месяцы, которым не хватило курса.
/// `bounds` — как у [`Team::plans`].
pub(crate) async fn plan_by(
    conn: &mut PgConnection,
    user: &CurrentUser,
    span: Span,
    bounds: Option<(&str, &str)>,
    currency: &str,
) -> Result<(serde_json::Map<String, Value>, BTreeSet<String>), ApiError> {
    let team = Team::load(conn, user).await?;
    let (plans, missing) = team.plans(conn, bounds, Some(currency)).await?;
    let spans = by_span(&team.total(&plans), span);
    Ok((spans.into_iter().filter_map(|(start, amount)| Some((start, Value::from(money(amount?))))).collect(), missing))
}

/// То же одним числом, с месяца `from` до `to`, не считая его; `null` — плана нет или на его месяц нет курса.
pub(crate) async fn plan_within(
    conn: &mut PgConnection,
    user: &CurrentUser,
    from: &str,
    to: &str,
    currency: &str,
) -> Result<(Value, BTreeSet<String>), ApiError> {
    let team = Team::load(conn, user).await?;
    let (plans, missing) = team.plans(conn, Some((from, to)), Some(currency)).await?;
    let total = team.total(&plans);
    let sum: Option<Decimal> = total.values().copied().sum();
    Ok((sum.filter(|_| !total.is_empty()).map(money).into(), missing))
}

/// Итог за отрезок.
#[derive(Default, Clone)]
struct Cell {
    plan: Option<Decimal>,
    /// План есть, но на какой-то его месяц нет курса.
    plan_without_rate: bool,
    closed: Decimal,
    commit: Decimal,
    best_case: Decimal,
    pipeline: Decimal,
    /// Выигранное и ожидаемые суммы открытых сделок.
    expected: Decimal,
    count: i64,
}

impl Cell {
    fn add(&mut self, other: &Cell) {
        self.closed += other.closed;
        self.commit += other.commit;
        self.best_case += other.best_case;
        self.pipeline += other.pipeline;
        self.expected += other.expected;
        self.count += other.count;
    }

    fn to_json(&self) -> Value {
        json!({
            "plan": self.plan.map(money),
            "plan_without_rate": self.plan_without_rate,
            "closed": money(self.closed),
            "commit": money(self.commit),
            "best_case": money(self.best_case),
            "pipeline": money(self.pipeline),
            "expected": money(self.expected),
            "count": self.count,
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForecastQuery {
    by: Span,
    /// Любой день первого отрезка.
    from: String,
    /// Сколько отрезков подряд.
    count: i32,
    /// Чей прогноз, вместе с командой; без него — всех, кого видит смотрящий.
    user: Option<String>,
    /// В какой валюте итоги; без неё — в валюте смотрящего.
    currency: Option<String>,
}

fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message.into()).with_field(field)
}

/// Сделки человека за отрезок в одной стадии.
#[derive(sqlx::FromRow)]
struct Deals {
    owner: String,
    period: i32,
    stage: String,
    category: String,
    amount: String,
    expected: String,
    count: i64,
    /// Валюта, на которую в день закрытия нет курса: сделки не пересчитать.
    without_rate: Option<String>,
}

/// `GET /api/forecast?by=quarter&from=2027-01-01&count=4` — план и сделки по отрезкам, людям и стадиям.
pub async fn get(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<ForecastQuery>,
) -> Result<Json<Value>, ApiError> {
    if !is_date(&query.from) {
        return Err(invalid("\"from\" must be a date: YYYY-MM-DD", "from"));
    }
    if !(1..=MAX_PERIODS).contains(&query.count) {
        return Err(invalid(format!("\"count\" must be between 1 and {MAX_PERIODS}"), "count"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let obj = load_object(&mut tx, DEAL).await?;
    access.require(&obj.name, Action::Read)?;
    let mut team = Team::load(&mut tx, &user).await?;
    if let Some(id) = &query.user {
        team = team.below(id).ok_or_else(|| ApiError::not_found(format!("user \"{id}\" not found")))?;
    }

    let Shown { company, own: own_currency, currency } = shown(&mut tx, &user, query.currency.as_deref()).await?;

    let unit = query.by.unit();
    let periods: Vec<(String, String)> = sqlx::query_as(
        "SELECT to_char(s + n * step, 'YYYY-MM-DD'), to_char(s + (n + 1) * step, 'YYYY-MM-DD')
           FROM (SELECT date_trunc($1, $2::text::date::timestamp), make_interval(months => $3)) AS p (s, step),
                generate_series(0, $4 - 1) AS n
          ORDER BY n",
    )
    .bind(unit)
    .bind(&query.from)
    .bind(query.by.months() as i32)
    .bind(query.count)
    .fetch_all(&mut *tx)
    .await?;
    let (Some(first), Some(last)) = (periods.first(), periods.last()) else { return Err(broken("periods")) };
    let (from, to) = (first.0.clone(), last.1.clone());

    let (source, matches, mut binds) = Selection::new(&obj, &access).into_parts();
    let column = |name: &str| {
        source.column(name).map(|(column, _)| column).ok_or_else(|| {
            ApiError::forbidden(format!("the forecast needs the field \"{name}\", which is closed to you"))
        })
    };
    let (owner, stage, category) = (column("owner_id")?, column("stage")?, column("forecast_category")?);
    let (amount, expected, close) = (column("amount")?, column("expected_revenue")?, column("close_date")?);
    let mut bind = |value: String| {
        binds.push(value);
        binds.len()
    };
    let (from_at, to_at) = (bind(from.clone()), bind(to.clone()));
    let starts = bind(periods.iter().map(|p| p.0.as_str()).collect::<Vec<_>>().join(","));
    let (company_at, currency_at) = (bind(company.clone()), bind(currency.clone()));
    let owners = binds.len() + 1;
    // Сначала — итоги по дням в своей валюте: курс ищут один раз на валюту и день, а не на сделку.
    let sql = format!(
        "WITH deals AS MATERIALIZED (
         SELECT {owner}::text AS owner,
                array_position(string_to_array(${starts}::text, ','), to_char(date_trunc('{unit}', {close}::timestamp), 'YYYY-MM-DD')) - 1 AS period,
                {stage} AS stage, {category} AS category, coalesce(t.currency, ${company_at}::text) AS currency, {close} AS day,
                -- Сделке без суммы курс не нужен.
                coalesce({amount}, 0) = 0 AS is_empty,
                coalesce(sum({amount}), 0) AS amount, coalesce(sum({expected}), 0) AS expected, count(*) AS count
           FROM {}
          WHERE {matches} AND {close} >= ${from_at}::text::date AND {close} < ${to_at}::text::date
            AND {category} <> 'Omitted' AND {owner} = ANY (${owners})
          GROUP BY 1, 2, 3, 4, 5, 6, 7
         ), rates AS MATERIALIZED (
         SELECT currency, day, crm.convert_currency(1, currency, ${currency_at}::text, day) AS rate,
                CASE WHEN currency = ${currency_at}::text THEN NULL
                     WHEN crm.exchange_rate_on(currency, day) IS NULL THEN currency
                     WHEN crm.exchange_rate_on(${currency_at}::text, day) IS NULL THEN ${currency_at}::text END AS without_rate
           FROM (SELECT DISTINCT currency, day FROM deals) x
         )
         SELECT d.owner, d.period, d.stage, d.category, x.without_rate, sum(d.count)::bigint AS count,
                round(coalesce(sum(d.amount * r.rate), 0), 6)::text AS amount, round(coalesce(sum(d.expected * r.rate), 0), 6)::text AS expected
           FROM deals d JOIN rates r USING (currency, day)
          CROSS JOIN LATERAL (SELECT CASE WHEN NOT d.is_empty THEN r.without_rate END) AS x (without_rate)
          GROUP BY 1, 2, 3, 4, 5",
        source.from_sql()
    );
    let mut rows = sqlx::query_as(AssertSqlSafe(sql)).persistent(false);
    for value in &binds {
        rows = rows.bind(value);
    }
    let deals: Vec<Deals> = rows.bind(team.ids()).fetch_all(&mut *tx).await?;

    let stages: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT value, label, coalesce(stage_type, 'open') FROM crm.picklist_value
          WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'stage' ORDER BY sort_order, value",
    )
    .fetch_all(&mut *tx)
    .await?;
    let (plans, months_without_rate) = team.plans(&mut tx, Some((&from, &to)), Some(&currency)).await?;
    // С какого дня курс есть: иначе не понять, чего не хватило.
    let first_rates: Vec<(String, String)> = if deals.iter().any(|d| d.without_rate.is_some()) {
        sqlx::query_as("SELECT currency, min(valid_from)::text FROM crm.exchange_rate GROUP BY currency").fetch_all(&mut *tx).await?
    } else {
        Vec::new()
    };
    tx.commit().await?;

    let index: HashMap<&str, usize> = team.people.iter().enumerate().map(|(i, p)| (p.id.as_str(), i)).collect();
    let mut own = vec![vec![Cell::default(); periods.len()]; team.people.len()];
    let mut by_stage: BTreeMap<(usize, usize, &str), (Decimal, Decimal, i64)> = BTreeMap::new();
    let mut left_out: BTreeMap<&str, i64> = BTreeMap::new();
    for row in &deals {
        if let Some(currency) = &row.without_rate {
            *left_out.entry(currency).or_default() += row.count;
            continue;
        }
        let period = usize::try_from(row.period).map_err(|_| broken("period"))?;
        let (amount, expected) = (decimal(&row.amount)?, decimal(&row.expected)?);
        let cell = &mut own[index[row.owner.as_str()]][period];
        match row.category.as_str() {
            "Closed" => cell.closed += amount,
            "Commit" => cell.commit += amount,
            "Best Case" => cell.best_case += amount,
            _ => cell.pipeline += amount,
        }
        cell.expected += expected;
        cell.count += row.count;
        // Стадия, которой в пиклисте уже нет, — после всех.
        let place = stages.iter().position(|s| s.0 == row.stage).unwrap_or(stages.len());
        let stage = by_stage.entry((period, place, row.stage.as_str())).or_default();
        *stage = (stage.0 + amount, stage.1 + expected, stage.2 + row.count);
    }
    let mut cells = own.clone();
    for &(i, _) in team.order.iter().rev() {
        for &report in &team.reports[i] {
            for period in 0..periods.len() {
                let below = cells[report][period].clone();
                cells[i][period].add(&below);
            }
        }
    }
    let set_plans = |cells: &mut [Cell], months: &Months| {
        let spans = by_span(months, query.by);
        for (cell, (start, _)) in cells.iter_mut().zip(&periods) {
            let plan = spans.get(start).copied();
            cell.plan = plan.flatten();
            cell.plan_without_rate = plan == Some(None);
        }
    };
    for (cells, months) in cells.iter_mut().zip(&plans) {
        set_plans(cells, months);
    }
    let mut total = vec![Cell::default(); periods.len()];
    for &root in &team.roots {
        for (sum, cell) in total.iter_mut().zip(&cells[root]) {
            sum.add(cell);
        }
    }
    set_plans(&mut total, &team.total(&plans));

    let array = |cells: &[Cell]| cells.iter().map(Cell::to_json).collect::<Vec<_>>();
    // Те, у кого и у чьей команды нет ни плана, ни сделок, продажами не занимаются.
    let sells = |i: usize| cells[i].iter().any(|c| c.count > 0 || c.plan.is_some() || c.plan_without_rate);
    let people: Vec<Value> = team
        .order
        .iter()
        .filter(|&&(i, _)| sells(i))
        .map(|&(i, depth)| {
            let person = &team.people[i];
            let mut row = json!({ "id": person.id, "name": person.name, "depth": depth, "cells": array(&cells[i]) });
            // Сделки самого руководителя — отдельно от команды.
            if team.reports[i].iter().any(|&r| sells(r)) {
                row["own"] = array(&own[i]).into();
            }
            row
        })
        .collect();
    let stages: Vec<Value> = by_stage
        .into_iter()
        .map(|((period, place, value), (amount, expected, count))| {
            let (label, kind) = stages.get(place).map_or((value, "open"), |s| (s.1.as_str(), s.2.as_str()));
            json!({ "period": period, "stage": value, "label": language::value("opportunity", "stage", value, label), "type": kind,
                    "amount": money(amount), "expected": money(expected), "count": count })
        })
        .collect();
    let periods: Vec<Value> = periods.iter().map(|(start, end)| json!({ "start": start, "end": end })).collect();
    let first_rate = |currency: &str| first_rates.iter().find(|(code, _)| code == currency).map(|(_, day)| day);
    let left_out: Vec<Value> = left_out
        .into_iter()
        .map(|(currency, count)| json!({ "currency": currency, "count": count, "first_rate": first_rate(currency) }))
        .collect();
    Ok(Json(json!({
        "periods": periods, "total": array(&total), "people": people, "stages": stages, "currency": currency,
        "company_currency": company, "own_currency": own_currency, "left_out": left_out, "plans_without_rate": months_without_rate,
    })))
}

// ---------------------------------------------------------------------------
// Планы
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlansQuery {
    year: i32,
}

fn known_year(year: i32) -> Result<i32, ApiError> {
    if (2000..=2100).contains(&year) { Ok(year) } else { Err(invalid("the year must be between 2000 and 2100", "year")) }
}

/// Планы на год: действующие пользователи, те, у кого план уже есть, и все их руководители — без отключённого посередине
/// дерево распалось бы, и планы сложились бы иначе, чем в прогнозе.
async fn plans_of(conn: &mut PgConnection, year: i32) -> Result<Value, ApiError> {
    let people: Value = sqlx::query_scalar(
        "WITH RECURSIVE shown AS (
             SELECT u.id, u.manager_id FROM crm.app_user u
              WHERE (u.is_active AND NOT u.is_deleted)
                 OR EXISTS (SELECT 1 FROM crm.sales_plan s
                             WHERE s.user_id = u.id AND s.month >= make_date($1, 1, 1) AND s.month < make_date($1 + 1, 1, 1))
             UNION SELECT u.id, u.manager_id FROM crm.app_user u JOIN shown ON shown.manager_id = u.id
         )
         SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'id', u.id, 'name', u.name, 'manager_id', u.manager_id, 'active', u.is_active AND NOT u.is_deleted,
                    'months', coalesce(p.months, '{}'::jsonb)) ORDER BY lower(u.name), u.id), '[]'::jsonb)
           FROM crm.app_user u
           LEFT JOIN LATERAL (SELECT jsonb_object_agg(to_char(s.month, 'YYYY-MM-DD'), s.amount::text) AS months
                                FROM crm.sales_plan s
                               WHERE s.user_id = u.id AND s.month >= make_date($1, 1, 1) AND s.month < make_date($1 + 1, 1, 1)) p ON true
          WHERE u.id <> crm.system_user_id() AND u.id IN (SELECT id FROM shown)",
    )
    .bind(year)
    .fetch_one(&mut *conn)
    .await?;
    let currency: String = sqlx::query_scalar("SELECT company_currency FROM crm.currency_settings").fetch_one(conn).await?;
    Ok(json!({ "year": year, "currency": currency, "people": people }))
}

/// `GET /api/sales-plans?year=2027`.
pub async fn plans(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(query): Query<PlansQuery>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let plans = plans_of(&mut tx, known_year(query.year)?).await?;
    tx.commit().await?;
    Ok(Json(plans))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlansBody {
    year: i32,
    changes: Vec<PlanChange>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanChange {
    user_id: String,
    /// Первый день месяца.
    month: String,
    /// Текстом; `null` — плана нет.
    amount: Option<String>,
}

impl PlanChange {
    fn check(&self, year: i32) -> Result<(), ApiError> {
        if !is_date(&self.month) || !self.month.ends_with("-01") || !self.month.starts_with(&format!("{year}-")) {
            return Err(invalid(format!("\"{}\" is not the first day of a month of {year}", self.month), "month"));
        }
        let Some(amount) = &self.amount else { return Ok(()) };
        // Шестнадцать цифр до запятой — предел колонки.
        let usable = amount.parse::<Decimal>().is_ok_and(|a| {
            a >= Decimal::ZERO && a.normalize().scale() <= 2 && a < Decimal::from(10_000_000_000_000_000_i64)
        });
        if usable { Ok(()) } else { Err(invalid(format!("\"{amount}\" is not an amount of a plan"), "amount")) }
    }
}

/// `PUT /api/sales-plans` — меняет названные планы, прочие остаются.
pub async fn change_plans(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<PlansBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let year = known_year(body.year)?;
    if body.changes.len() > MAX_CHANGES {
        return Err(invalid(format!("at most {MAX_CHANGES} plans are saved at once"), "changes"));
    }
    let mut seen = HashSet::new();
    for change in &body.changes {
        change.check(year)?;
        if !seen.insert((&change.user_id, &change.month)) {
            return Err(invalid("a plan is listed twice", "changes"));
        }
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    // Встречные сохранения идут по одному, а не блокируют друг друга; читать планы можно.
    sqlx::query("LOCK TABLE crm.sales_plan IN SHARE ROW EXCLUSIVE MODE").execute(&mut *tx).await?;
    let ids: Vec<&str> = body.changes.iter().map(|c| c.user_id.as_str()).collect();
    let unknown: Option<String> = sqlx::query_scalar(
        "SELECT x.id FROM unnest($1::text[]) AS x (id)
          WHERE NOT EXISTS (SELECT 1 FROM crm.app_user u WHERE u.id::text = x.id AND u.id <> crm.system_user_id()) LIMIT 1",
    )
    .bind(&ids)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(id) = unknown {
        return Err(invalid(format!("user \"{id}\" not found"), "user_id"));
    }
    let (set, cleared): (Vec<&PlanChange>, Vec<&PlanChange>) = body.changes.iter().partition(|c| c.amount.is_some());
    sqlx::query(
        "INSERT INTO crm.sales_plan AS p (user_id, month, amount, last_modified_by_id)
         SELECT x.id, x.month::date, x.amount::numeric, crm.current_user_id()
           FROM unnest($1::text[], $2::text[], $3::text[]) AS x (id, month, amount)
         ON CONFLICT (user_id, month) DO UPDATE
            SET amount = excluded.amount, last_modified_by_id = excluded.last_modified_by_id, last_modified_date = now()
          WHERE p.amount <> excluded.amount",
    )
    .bind(set.iter().map(|c| c.user_id.as_str()).collect::<Vec<_>>())
    .bind(set.iter().map(|c| c.month.as_str()).collect::<Vec<_>>())
    .bind(set.iter().filter_map(|c| c.amount.as_deref()).collect::<Vec<_>>())
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM crm.sales_plan p USING unnest($1::text[], $2::text[]) AS x (id, month)
          WHERE p.user_id = x.id AND p.month = x.month::date",
    )
    .bind(cleared.iter().map(|c| c.user_id.as_str()).collect::<Vec<_>>())
    .bind(cleared.iter().map(|c| c.month.as_str()).collect::<Vec<_>>())
    .execute(&mut *tx)
    .await?;
    let plans = plans_of(&mut tx, year).await?;
    tx.commit().await?;
    Ok(Json(plans))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_month_belongs_to_its_quarter_and_year() {
        for (span, month, start) in [
            (Span::Month, "2027-05-01", "2027-05-01"),
            (Span::Quarter, "2027-03-01", "2027-01-01"),
            (Span::Quarter, "2027-04-01", "2027-04-01"),
            (Span::Quarter, "2027-12-01", "2027-10-01"),
            (Span::Year, "2027-12-01", "2027-01-01"),
        ] {
            assert_eq!(span.start(month), start, "{span:?} of {month}");
        }
    }

    #[test]
    fn a_team_goes_from_managers_down() {
        let person = |id: &str, manager: Option<&str>| Person { id: id.into(), name: id.into(), manager_id: manager.map(Into::into) };
        let team = || Team::of(vec![person("ann", Some("max")), person("bob", None), person("eve", Some("ann")), person("max", Some("gone"))]);
        let order = |t: &Team| t.order.iter().map(|&(i, d)| format!("{}{d}", t.people[i].id)).collect::<Vec<_>>().join(" ");
        assert_eq!(order(&team()), "bob0 max0 ann1 eve2");
        assert_eq!(order(&team().below("ann").unwrap()), "ann0 eve1");
        assert!(team().below("zed").is_none());
    }

    #[test]
    fn a_plan_without_a_part_is_not_a_plan() {
        let months: Months = [("2027-01-01", None), ("2027-02-01", Some(5)), ("2027-04-01", Some(7)), ("2027-05-01", Some(1))]
            .map(|(month, amount)| (month.to_string(), amount.map(Decimal::from)))
            .into();
        let expected: Months = [("2027-01-01".to_string(), None), ("2027-04-01".to_string(), Some(Decimal::from(8)))].into();
        assert_eq!(by_span(&months, Span::Quarter), expected);
    }
}
