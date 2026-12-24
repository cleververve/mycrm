//! Процедуры расчёта (MC-32, контракт — `docs/price-procedures.md`): из каких шагов и в каком порядке
//! складывается цена строки квоты. Хранение, проверка и выбор процедуры для квоты; считает по шагам
//! [`crate::quotes`].
//!
//! Стандартная процедура поставляется с продуктом, её не правят, а копируют. Ведёт процедуры тот же, кто ведёт
//! правила цены, и блокировка у них общая ([`price_rules::lock`]).

use std::collections::{BTreeSet, HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::Access;
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::filter::Filter;
use crate::meta::load_object;
use crate::price_rules::{
    self, Active, Trial, check_condition, invalid, lock, no_conditions, refuse_circle, require_manager, split, text,
};
use crate::pricing::{Base, Effect, Rule, RuleValue};
use crate::quotes::{LINE_OBJECT, QUOTE_OBJECT};
use crate::rules::{ClientTimeZone, known_zone};
use crate::source::Source;
use crate::triggers::Run;
use crate::{AppState, begin_as};

/// Процедур всего: условие каждой проверяется при расчёте.
const MAX_PROCEDURES: i64 = 50;
/// Шагов в процедуре.
const MAX_STEPS: usize = 24;

/// Процедура, готовая к расчёту.
pub struct Procedure {
    pub label: String,
    pub standard: bool,
    condition: Filter,
    pub steps: Vec<Step>,
}

pub struct Step {
    /// Номер в [`Active::rules`] условия шага: нашлось среди действующих на строку — шаг выполняется.
    pub gate: Option<usize>,
    pub action: Action,
}

pub enum Action {
    /// Исходная цена: из первого источника, где она есть.
    Price(Vec<PriceSource>),
    /// Правила цены: номера в [`Active::rules`].
    Rules(HashSet<usize>),
    ManualDiscount,
    /// Доля строки в скидке её группы и квоты.
    QuoteDiscount,
    /// Нижняя граница прайс-листа: цена не ниже неё, а кому и начальная цена ниже — не ниже начальной.
    Floor,
    /// Изменение подписки: `added_only` — купленное остаётся по своей цене, по новой — только добавленное. Без шага и
    /// без отметки купленное отменяется, а новое количество считается заново.
    Amendment { added_only: bool },
    /// Срок: цена за период, а сумма — за все. `whole` — неполный период оплачивается целиком.
    Term { whole: bool },
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum PriceSource {
    /// Цена клиента.
    Contracted,
    /// Прайс-лист.
    List,
    /// Чистая цена подписки, о которой строка.
    Subscription,
    /// Прайсовая цена, по которой подписку купили.
    FirstPurchase,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Price,
    Rules,
    ManualDiscount,
    QuoteDiscount,
    Floor,
    Amendment,
    Term,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
enum AmendmentMode {
    Replace,
    AddedOnly,
}

/// Шаг в запросе и в базе.
#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct StepBody {
    kind: Kind,
    /// На какие строки действует, в формате фильтра; нет — на все.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    condition: Option<Value>,
    /// У `price`: источники по порядку.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    from: Option<Vec<PriceSource>>,
    /// У `rules`: набор правил; нет — все, которых не берут другие шаги процедуры.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    set: Option<String>,
    /// У `term`: неполный период оплачивается целиком, а не долей.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    whole_periods: Option<bool>,
    /// У `amendment`: `replace`, если не названо.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mode: Option<AmendmentMode>,
}

/// Условие в запросе: пустое — то же, что никакого.
fn condition(value: &Option<Value>) -> Option<&Value> {
    value.as_ref().filter(|v| !v.is_null() && v["conditions"].as_array().is_none_or(|list| !list.is_empty()))
}

/// Добавляет к действующим правилам процедуры: включённые по порядку, последней — стандартную. `sets` — набор каждого из
/// правил. Условия шагов проверяет тот же запрос, что и условия правил, поэтому они встают за ними.
pub(crate) async fn load(conn: &mut PgConnection, active: &mut Active, sets: &[Option<String>]) -> Result<(), ApiError> {
    let rows: Vec<(String, bool, Value, Value)> = sqlx::query_as(
        "SELECT label, is_standard, condition, steps FROM crm.price_procedure
          WHERE is_active ORDER BY is_standard, position, label",
    )
    .fetch_all(conn)
    .await?;
    for (label, standard, filter, steps) in rows {
        let broken = |message: String| ApiError::bad_request("invalid_rule", format!("price procedure \"{label}\": {message}"));
        let bodies: Vec<StepBody> = serde_json::from_value(steps).map_err(|e| broken(e.to_string()))?;
        let named: HashSet<String> = bodies.iter().filter_map(|step| step.set.clone()).collect();
        let mut steps = Vec::with_capacity(bodies.len());
        for (index, step) in bodies.into_iter().enumerate() {
            let gate = match condition(&step.condition) {
                None => None,
                Some(condition) => {
                    active.rules.push(Rule {
                        id: String::new(),
                        label: format!("{label}, step {}", index + 1),
                        condition: Filter::conditions_from_json(condition.clone()).map_err(|e| broken(e.message))?,
                        counts: Vec::new(),
                        effect: Effect::DiscountAmount,
                        base: Base::Current,
                        value: RuleValue::Constant(Default::default()),
                        group: None,
                        last: false,
                    });
                    Some(active.rules.len() - 1)
                }
            };
            let action = match step.kind {
                Kind::Price => Action::Price(step.from.unwrap_or_default()),
                Kind::Rules => Action::Rules(
                    (0..sets.len())
                        .filter(|&rule| match (&step.set, &sets[rule]) {
                            (Some(set), of) => of.as_ref() == Some(set),
                            (None, of) => !of.as_ref().is_some_and(|set| named.contains(set)),
                        })
                        .collect(),
                ),
                Kind::ManualDiscount => Action::ManualDiscount,
                Kind::QuoteDiscount => Action::QuoteDiscount,
                Kind::Floor => Action::Floor,
                Kind::Amendment => Action::Amendment { added_only: step.mode == Some(AmendmentMode::AddedOnly) },
                Kind::Term => Action::Term { whole: step.whole_periods.unwrap_or(false) },
            };
            steps.push(Step { gate, action });
        }
        let condition = Filter::conditions_from_json(filter).map_err(|e| broken(e.message))?;
        active.procedures.push(Procedure { label, standard, condition, steps });
    }
    if active.procedures.last().is_none_or(|procedure| !procedure.standard) {
        return Err(ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "the standard price procedure is missing",
        ));
    }
    Ok(())
}

/// Процедура каждой из квот: номер в [`Active::procedures`]. Кого в ответе нет — считает последняя,
/// стандартная.
pub async fn choose(
    conn: &mut PgConnection,
    run: &mut Run,
    active: &Active,
    quotes: &[&str],
) -> Result<HashMap<String, usize>, ApiError> {
    let custom = &active.procedures[..active.procedures.len() - 1];
    if custom.is_empty() || quotes.is_empty() {
        return Ok(HashMap::new());
    }
    let access = run.system_access(conn).await?;
    let zone = known_zone(conn, &run.time_zone).await?;
    let obj = load_object(conn, QUOTE_OBJECT).await?;
    let mut source = Source::new(&obj, &access).deep();
    let mut binds = Vec::new();
    let mut parts = String::new();
    for (index, procedure) in custom.iter().enumerate() {
        let blame = |e: ApiError| ApiError { message: format!("price procedure \"{}\": {}", procedure.label, e.message), ..e };
        for path in procedure.condition.fields() {
            source.connect(conn, path).await.map_err(blame)?;
        }
        let condition = procedure.condition.to_sql(&source, zone, &mut binds).map_err(blame)?;
        parts.push_str(&format!(" WHEN coalesce({condition}, false) THEN {index}"));
    }
    let sql = format!(
        "SELECT t.id::text, (CASE{parts} END)::int FROM {} WHERE t.id = ANY (${})",
        source.from_sql(),
        binds.len() + 1
    );
    let mut query = sqlx::query_as::<_, (String, Option<i32>)>(AssertSqlSafe(sql)).persistent(false);
    for value in &binds {
        query = query.bind(value);
    }
    let found = query.bind(quotes).fetch_all(conn).await?;
    Ok(found.into_iter().filter_map(|(quote, index)| Some((quote, index? as usize))).collect())
}

// ---------------------------------------------------------------------------
// Процедура в запросе
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProcedureBody {
    label: String,
    #[serde(default)]
    active: bool,
    /// Условие на квоту; ни одного — процедура для всех.
    #[serde(default = "no_conditions")]
    condition: Value,
    steps: Vec<StepBody>,
}

impl ProcedureBody {
    /// Проверяет процедуру и отдаёт поля, которые она называет. Набор и источники — в едином виде.
    async fn check(&mut self, conn: &mut PgConnection, access: &Access) -> Result<BTreeSet<(String, String)>, ApiError> {
        self.label = self.label.trim().to_string();
        if !(1..=80).contains(&self.label.chars().count()) {
            return Err(invalid("the name must have 1 to 80 characters", "label"));
        }
        if self.steps.is_empty() || self.steps.len() > MAX_STEPS {
            return Err(invalid(format!("a procedure has 1 to {MAX_STEPS} steps"), "steps"));
        }
        let mut used = BTreeSet::new();
        let quote = load_object(conn, QUOTE_OBJECT).await?;
        check_condition(conn, access, &quote, &self.condition, &mut used).await?;
        let line = load_object(conn, LINE_OBJECT).await?;
        let count = self.steps.len();
        let mut sets = HashSet::new();
        let mut discounted = false;
        let mut shared = false;
        let mut floored = false;
        let mut amended = false;
        for (index, step) in self.steps.iter_mut().enumerate() {
            let wrong = |message: &str| Err(invalid(format!("step {}: {message}", index + 1), "steps"));
            if condition(&step.condition).is_none() {
                step.condition = None;
            }
            step.set = text(&step.set);
            if step.kind != Kind::Price && step.from.is_some() {
                return wrong("only a starting price has sources");
            }
            if step.kind != Kind::Rules && step.set.is_some() {
                return wrong("only a step with price rules has a set");
            }
            if step.kind != Kind::Term && step.whole_periods.is_some() {
                return wrong("only the term has whole periods");
            }
            if step.kind != Kind::Amendment && step.mode.is_some() {
                return wrong("only an amendment has a mode");
            }
            if index == 0 && (step.kind != Kind::Price || step.condition.is_some()) {
                return wrong("a procedure starts with the price of every line");
            }
            // Дальше меняли бы и цену уже купленных единиц.
            if amended && step.kind != Kind::Term {
                return wrong("only the term may follow the amendment");
            }
            // Скидку квоты делят по готовым ценам всех строк: после неё строка сама по себе цену уже не меняет.
            if shared && matches!(step.kind, Kind::Price | Kind::Rules | Kind::ManualDiscount) {
                return wrong("only the lowest price, the amendment and the term may follow the discount of the quote");
            }
            match step.kind {
                Kind::Price => {
                    let from = step.from.as_deref().unwrap_or_default();
                    if from.is_empty() || (1..from.len()).any(|n| from[..n].contains(&from[n])) {
                        return wrong("name each source of the price once");
                    }
                }
                Kind::Rules => {
                    if step.set.as_ref().is_some_and(|set| set.chars().count() > 80) {
                        return wrong("the name of a set can have at most 80 characters");
                    }
                    // Иначе правило подействовало бы на цену дважды.
                    if !sets.insert(step.set.clone()) {
                        return wrong("these price rules are already applied by another step");
                    }
                }
                Kind::ManualDiscount => {
                    if std::mem::replace(&mut discounted, true) {
                        return wrong("the manual discount is already applied by another step");
                    }
                }
                Kind::QuoteDiscount => {
                    if std::mem::replace(&mut shared, true) {
                        return wrong("the discount of the quote is already applied by another step");
                    }
                }
                Kind::Floor => {
                    if std::mem::replace(&mut floored, true) {
                        return wrong("the lowest price is already applied by another step");
                    }
                }
                Kind::Amendment => amended = true,
                Kind::Term => {
                    if index + 1 != count {
                        return wrong("the term is the last step: it turns the price into the total");
                    }
                }
            }
            if let Some(condition) = &step.condition {
                check_condition(conn, access, &line, condition, &mut used).await.map_err(|error| ApiError {
                    message: format!("step {}: {}", index + 1, error.message),
                    ..error
                })?;
            }
        }
        refuse_circle(conn, &used).await?;
        Ok(used)
    }
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

fn not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("price procedure \"{id}\" not found"))
}

/// Процедуры в том порядке, в каком выбираются. У называющей скрытое от пользователя поле нет условий
/// (`"locked": true`), как у правила цены.
async fn read(conn: &mut PgConnection, access: &Access, id: Option<&str>) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(Value, Value)> = sqlx::query_as(
        "SELECT jsonb_build_object(
                    'id', p.id, 'label', p.label, 'active', p.is_active, 'standard', p.is_standard,
                    'condition', p.condition, 'steps', p.steps, 'last_modified_date', p.last_modified_date,
                    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = p.last_modified_by_id)),
                coalesce((SELECT jsonb_agg(jsonb_build_array(c.relname, f.used_column))
                            FROM crm.price_procedure_field f JOIN pg_class c ON c.oid = f.used_rel
                           WHERE f.procedure_id = p.id), '[]')
           FROM crm.price_procedure p WHERE $1::text IS NULL OR p.id::text = $1
          ORDER BY p.is_standard, p.position, lower(p.label)",
    )
    .bind(id)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(mut procedure, used)| {
            let hidden = price_rules::names_hidden(access, &used);
            procedure["locked"] = json!(hidden);
            if hidden {
                procedure["condition"] = Value::Null;
                procedure["steps"] = Value::Null;
            }
            procedure
        })
        .collect())
}

/// Процедура, которую пользователь вправе изменить.
async fn read_own(conn: &mut PgConnection, access: &Access, id: &str) -> Result<Value, ApiError> {
    let procedure = read(conn, access, Some(id)).await?.pop().ok_or_else(|| not_found(id))?;
    if procedure["standard"] == json!(true) {
        return Err(ApiError::conflict("standard_procedure", "the standard procedure cannot be changed: make a copy of it"));
    }
    if procedure["locked"] == json!(true) {
        return Err(ApiError::forbidden("this procedure uses fields that are hidden from you: ask your administrator"));
    }
    Ok(procedure)
}

/// `GET /api/price-procedures`.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    Ok(Json(json!({ "procedures": read(&mut tx, &access, None).await? })))
}

/// Записывает процедуру; `id` нет — новая, перед стандартной. Ответ — её Id. Перед ним — [`lock`].
async fn save(
    conn: &mut PgConnection,
    user: &CurrentUser,
    access: &Access,
    id: Option<&str>,
    body: &mut ProcedureBody,
) -> Result<String, ApiError> {
    if let Some(id) = id {
        read_own(conn, access, id).await?;
    }
    let used = body.check(conn, access).await?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.price_procedure").fetch_one(&mut *conn).await?;
    if id.is_none() && count >= MAX_PROCEDURES {
        let text = format!("there can be at most {MAX_PROCEDURES} price procedures");
        return Err(ApiError::bad_request("too_many_procedures", text));
    }
    let sql = match id {
        None => {
            "INSERT INTO crm.price_procedure (label, is_active, condition, steps, last_modified_by_id, position)
             VALUES ($1, $2, $3, $4, $5, (SELECT coalesce(max(position), 0) + 1 FROM crm.price_procedure))
             RETURNING id::text, $6::text"
        }
        Some(_) => {
            "UPDATE crm.price_procedure
                SET label = $1, is_active = $2, condition = $3, steps = $4, last_modified_by_id = $5, last_modified_date = now()
              WHERE id::text = $6 RETURNING id::text, $6::text"
        }
    };
    let (id, _): (String, Option<String>) = sqlx::query_as(sql)
        .bind(&body.label)
        .bind(body.active)
        .bind(&body.condition)
        .bind(json!(body.steps))
        .bind(&user.id)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| {
            if e.as_database_error().and_then(|e| e.constraint()) == Some("price_procedure_label_key") {
                let text = format!("a price procedure named \"{}\" already exists", body.label);
                return ApiError::conflict("duplicate_value", text).with_field("label");
            }
            e.into()
        })?;
    let (rels, columns) = split(&used);
    sqlx::query("DELETE FROM crm.price_procedure_field WHERE procedure_id = $1::uuid").bind(&id).execute(&mut *conn).await?;
    sqlx::query(
        "INSERT INTO crm.price_procedure_field (procedure_id, used_rel, used_column)
         SELECT $1::uuid, u.rel::regclass, u.col FROM unnest($2::text[], $3::text[]) AS u (rel, col)",
    )
    .bind(&id)
    .bind(rels)
    .bind(columns)
    .execute(conn)
    .await?;
    Ok(id)
}

/// `POST /api/price-procedures`.
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(mut body): ApiJson<ProcedureBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    let id = save(&mut tx, &user, &access, None, &mut body).await?;
    let procedure = read_own(&mut tx, &access, &id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(procedure)))
}

/// `PUT /api/price-procedures/{id}` — заменяет процедуру целиком.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(mut body): ApiJson<ProcedureBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    save(&mut tx, &user, &access, Some(&id), &mut body).await?;
    let procedure = read_own(&mut tx, &access, &id).await?;
    tx.commit().await?;
    Ok(Json(procedure))
}

/// `DELETE /api/price-procedures/{id}`. Цены квот не меняются до следующей их правки.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    read_own(&mut tx, &access, &id).await?;
    sqlx::query("DELETE FROM crm.price_procedure WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `PUT /api/price-procedures/order` — в каком порядке квота ищет свою: Id всех, кроме стандартной.
pub async fn reorder(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<price_rules::OrderBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    let known: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.price_procedure WHERE NOT is_standard")
        .fetch_all(&mut *tx)
        .await?;
    if !body.lists(&known) {
        let text = "the list of price procedures has changed: reload it and try again";
        return Err(ApiError::conflict("procedures_changed", text));
    }
    sqlx::query(
        "UPDATE crm.price_procedure p SET position = x.n
           FROM unnest($1::text[]) WITH ORDINALITY AS x (id, n) WHERE p.id::text = x.id",
    )
    .bind(&body.ids)
    .execute(&mut *tx)
    .await?;
    let procedures = read(&mut tx, &access, None).await?;
    tx.commit().await?;
    Ok(Json(json!({ "procedures": procedures })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrialBody {
    /// Процедура, которую правят; нет — новая.
    #[serde(default)]
    id: Option<String>,
    procedure: ProcedureBody,
    quotes: Vec<String>,
}

/// `POST /api/price-procedures/try` — чем стали бы цены квот, если включить процедуру; ничего не сохраняет. Как и
/// в работе, квоту считает первая подошедшая: место в порядке прежнее, у новой — последнее перед стандартной.
pub async fn try_out(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    ApiJson(mut body): ApiJson<TrialBody>,
) -> Result<Json<Value>, ApiError> {
    let mut trial = Trial::start(&state, &user, &zone, body.quotes).await?;
    body.procedure.active = true;
    save(&mut trial.tx, &user, &trial.access, body.id.as_deref(), &mut body.procedure).await?;
    trial.finish().await
}
