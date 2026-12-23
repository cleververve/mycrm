//! Расчёт цен строк документа: правила со скидками, наценками и таблицами (`docs/cpq-design.md`,
//! раздел 4). Здесь — ядро: какие правила действуют на строки ([`applicable`]) и чистая цена
//! строки с объяснением ([`price`]). Откуда берутся сами правила и куда идёт итог, ядро не знает.
//!
//! Расчёт читает только введённое: условия и ключи таблиц (в том числе по полям-формулам) видят
//! поля строк, какими их передали, но не цену, получившуюся по ходу расчёта. Поэтому повторный расчёт даёт ту же цену,
//! а все правила на все строки проверяются одним запросом.
//!
//! Строки не обязаны быть в базе: предпросмотр считает по присланным значениям. Шапку, на которую
//! они ссылаются, запрос читает из базы — несохранённую шапку вызывающий пишет в точке сохранения
//! и откатывает её.
//!
//! Правила видят все поля и записи, как правила проверки, а не глазами пользователя: иначе цена
//! зависела бы от того, кто её считает.

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection};

use crate::counts::{Count, Tallies};
use crate::error::ApiError;
use crate::filter::Filter;
use crate::formula;
use crate::meta::ObjectMeta;
use crate::rules::known_zone;
use crate::source::{self, Source};
use crate::triggers::Run;

/// Колонок-ключей в таблице правила: `key1`…`key4`.
pub const MAX_KEYS: usize = 4;
/// Знаков после запятой у значения-формулы.
pub const FORMULA_PLACES: i32 = 10;

/// Правило цены.
pub struct Rule {
    /// Id: по нему находятся строки таблицы правила.
    pub id: String,
    pub label: String,
    pub condition: Filter,
    /// Условия о составе документа: нужны все.
    pub counts: Vec<Count>,
    pub effect: Effect,
    /// От чего считается процент.
    pub base: Base,
    pub value: RuleValue,
    /// Из правил одной группы действует одно — дающее меньшую цену; место в порядке — первого из них.
    pub group: Option<String>,
    /// Сработало — следующие правила не смотрятся, в том числе как соперники в группе. Правило из группы
    /// срабатывает, только если победило в ней.
    pub last: bool,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Effect {
    DiscountPercent,
    DiscountAmount,
    MarkupPercent,
    MarkupAmount,
    /// Значение и есть новая цена.
    Price,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Base {
    /// Цена из прайс-листа.
    List,
    /// Цена после предыдущих правил.
    Current,
}

pub enum RuleValue {
    Constant(Decimal),
    /// Текст формулы (`docs/formula-fields.md`) над строкой. Пустой результат — правило не действует.
    Formula(String),
    Table(Table),
}

/// Таблица правила: строки `crm.price_rule_row` с ключами, порогом «количество от» и значением.
/// Пустой ключ — «любое». Действует строка, где совпало больше ключей; при равенстве важнее
/// левый; среди строк с теми же ключами — с наибольшим подходящим порогом. Колонки ключей —
/// `text COLLATE "C"`, индекс — (rule_id, key1…key4, quantity_from).
pub struct Table {
    /// Поля строки, с которыми сравниваются ключи, по порядку: `product_id.family`.
    pub keys: Vec<String>,
    pub measure: Measure,
    pub scope: Scope,
    pub tiers: Tiers,
}

/// Что сравнивается с порогом.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Measure {
    Quantity,
    /// Сумма по прайсовой цене: чистая зависела бы от самих правил.
    Amount,
    /// Срок в месяцах; у строки без срока — 0.
    Months,
}

/// По каким строкам складывается сравниваемое с порогом.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Scope {
    Line,
    /// Этого продукта во всём документе. У строки без продукта — её собственное.
    Product,
    /// Все строки документа, подходящие условию правила.
    Matching,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Tiers {
    /// Значение достигнутой ступени — на всё количество.
    Whole,
    /// Каждая единица — по своей ступени: при порогах 1 и 5 первые четыре по первой, с пятой — по
    /// второй. Только у порога по количеству.
    Steps,
}

/// Что расчёту нужно от строки: выражения SQL над её записью `g`.
pub struct LineFields<'a> {
    pub document: &'a str,
    pub product: &'a str,
    pub quantity: &'a str,
    /// Сумма по прайсовой цене.
    pub amount: &'a str,
    pub months: &'a str,
}

/// Правило, действующее на строку: номер в списке правил и его значения.
#[derive(Clone, PartialEq, Debug)]
pub struct Applied {
    pub rule: usize,
    pub amount: Amount,
}

#[derive(Clone, PartialEq, Debug)]
pub enum Amount {
    Single(Decimal),
    /// Ступени: «от» и значение, по возрастанию, и количество, которое по ним раскладывается.
    Steps { quantity: Decimal, steps: Vec<(Decimal, Decimal)> },
}

/// Шаг объяснения цены.
#[derive(Clone, PartialEq, Debug)]
pub struct Step {
    pub rule: usize,
    pub before: Decimal,
    pub after: Decimal,
}

#[derive(Clone, PartialEq, Debug)]
pub struct Priced {
    /// Цена за единицу после правил, без округления.
    pub unit_price: Decimal,
    pub steps: Vec<Step>,
}

/// Какие правила действуют на каждую из строк, в порядке правил. `lines` — JSON-массив записей
/// `obj` без повторов Id; ответ — в том же порядке. Правило с таблицей, где строке ничего не подошло, не действует.
pub async fn applicable(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    fields: &LineFields<'_>,
    lines: &str,
    rules: &[Rule],
) -> Result<Vec<Vec<Applied>>, ApiError> {
    applicable_to(conn, run, obj, fields, lines, rules, None).await
}

/// То же, но ответ нужен только строкам с номерами `wanted`: у остальных он пуст, а в суммах и условиях о составе
/// участвуют все.
pub async fn applicable_to(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    fields: &LineFields<'_>,
    lines: &str,
    rules: &[Rule],
    wanted: Option<&Vec<usize>>,
) -> Result<Vec<Vec<Applied>>, ApiError> {
    let count = check_ids(lines)?;
    let access = run.system_access(conn).await?;
    let time_zone = known_zone(conn, &run.time_zone).await?;
    let mut source = Source::new(obj, &access).over("line").deep();
    for rule in rules {
        for path in rule.condition.fields() {
            source.connect(conn, path).await.map_err(|e| rule.blame(e))?;
        }
        for path in rule.counts.iter().flat_map(Count::fields) {
            source.connect(conn, path).await.map_err(|e| rule.blame(e))?;
        }
        if let RuleValue::Table(table) = &rule.value {
            for path in &table.keys {
                source.connect(conn, path).await.map_err(|e| rule.blame(e))?;
            }
        }
    }
    let mut binds = vec![lines.to_string()];
    let mut parts = Vec::with_capacity(rules.len());
    let mut totals = Vec::new();
    let mut tallies = Tallies::new("t.\"$document\"", "true");
    for (index, rule) in rules.iter().enumerate() {
        let condition = rule.condition.to_sql(&source, time_zone, &mut binds).map_err(|e| rule.blame(e))?;
        let counted = tallies.all(&rule.counts, &source, &source, "t.\"$document\"", time_zone, &mut binds).map_err(|e| rule.blame(e))?;
        let condition = format!("({condition} AND {counted})");
        let value = match &rule.value {
            RuleValue::Constant(_) => "'true'::jsonb".to_string(),
            RuleValue::Formula(expression) => {
                let compiled = formula::compile(conn, &obj.name, expression, "decimal", Some(FORMULA_PLACES)).await;
                format!("to_jsonb(({})::text)", compiled.map_err(|e| rule.blame(e))?.sql())
            }
            RuleValue::Table(table) => {
                let mut threshold = table.threshold();
                if table.scope == Scope::Matching {
                    // Условие уже переведено — складываются строки, которым оно подошло.
                    totals.push(format!(
                        "sum({threshold}) FILTER (WHERE coalesce({condition}, false)) OVER (PARTITION BY t.\"$document\") AS \"m{index}\""
                    ));
                    threshold = format!("\"$total\".\"m{index}\"");
                }
                table.to_sql(&rule.id, &threshold, &source, &mut binds).map_err(|e| rule.blame(e))?
            }
        };
        parts.push(format!("CASE WHEN coalesce({condition}, false) THEN {value} END"));
    }
    let LineFields { document, product, quantity, amount, months } = fields;
    let from = format!("{}{}", source.from_sql(), tallies.joins());
    let (total, joined) = if totals.is_empty() {
        (String::new(), String::new())
    } else {
        (
            format!(", total AS MATERIALIZED (SELECT t.\"$n\" AS n, {} FROM {from})", totals.join(", ")),
            " JOIN total \"$total\" ON \"$total\".n = t.\"$n\"".to_string(),
        )
    };
    // Номера строк — свои числа, а не данные запроса.
    let only = wanted.map_or(String::new(), |wanted| {
        let numbers: Vec<String> = wanted.iter().map(|n| (n + 1).to_string()).collect();
        format!(" WHERE t.\"$n\" = ANY (ARRAY[{}]::bigint[])", numbers.join(", "))
    });
    let of_product = |own: &str| {
        format!("CASE WHEN {product} IS NULL THEN {own} ELSE sum({own}) OVER (PARTITION BY {document}, {product}) END::numeric")
    };
    let sql = format!(
        "WITH given AS MATERIALIZED ({}),
              line AS MATERIALIZED (
                  SELECT g.*, {document} AS \"$document\", ({quantity})::numeric AS \"$quantity\",
                         ({amount})::numeric AS \"$amount\", ({months})::numeric AS \"$months\",
                         {} AS \"$product_quantity\", {} AS \"$product_amount\"
                    FROM given g){}{total}
         SELECT t.\"$n\", ARRAY[{}]::text[] FROM {from}{joined}{only} ORDER BY t.\"$n\"",
        source::unsaved_rows(conn, obj).await?,
        of_product(quantity),
        of_product(amount),
        tallies.with(),
        parts.join(", "),
    );
    let mut query = sqlx::query_as::<_, (i64, Vec<Option<String>>)>(AssertSqlSafe(sql)).persistent(false);
    for value in &binds {
        query = query.bind(value);
    }
    // Какое из правил отвергла база, она не говорит; их значения проверяются при сохранении.
    let rows = query.fetch_all(conn).await.map_err(|e| {
        let error = ApiError::from(e);
        ApiError { message: format!("price rules: {}", error.message), ..error }
    })?;
    let mut applied = vec![Vec::new(); count];
    for (n, found) in rows {
        let found = found.into_iter().zip(rules).enumerate();
        applied[n as usize - 1] = found
            .filter_map(|(rule, (value, r))| value.map(|v| r.amount(&v).map(|amount| Applied { rule, amount })))
            .collect::<Result<_, _>>()?;
    }
    Ok(applied)
}

/// Повтор Id сделал бы строку-родителя двумя: ответ разошёлся бы со строками.
/// Ответ — сколько строк.
fn check_ids(lines: &str) -> Result<usize, ApiError> {
    #[derive(serde::Deserialize)]
    struct Line<'a> {
        #[serde(borrow, default)]
        id: Option<std::borrow::Cow<'a, str>>,
    }
    let lines: Vec<Line> = serde_json::from_str(lines)
        .map_err(|e| ApiError::bad_request("invalid_body", format!("the lines are not usable: {e}")))?;
    let mut seen = std::collections::HashMap::new();
    for (index, id) in lines.iter().enumerate().filter_map(|(index, line)| Some((index, line.id.as_ref()?))) {
        if let Some(first) = seen.insert(id, index) {
            return Err(crate::batch::duplicate_id(first, index));
        }
    }
    Ok(lines.len())
}

impl Rule {
    fn blame(&self, error: ApiError) -> ApiError {
        ApiError { message: format!("price rule \"{}\": {}", self.label, error.message), ..error }
    }

    /// Значение, пришедшее из запроса: у таблицы — `[количество, [[от, значение], …]]`, числа текстом.
    fn amount(&self, found: &str) -> Result<Amount, ApiError> {
        let broken = || self.blame(ApiError::bad_request("invalid_rule", "the value of the rule is not a usable number"));
        let table = match &self.value {
            RuleValue::Constant(value) => return Ok(Amount::Single(*value)),
            RuleValue::Formula(_) => {
                let text: String = serde_json::from_str(found).map_err(|_| broken())?;
                let value: Decimal = text.parse().map_err(|_| broken())?;
                // Как у числа и таблицы: скидка не поднимает цену, а наценка не снижает.
                if value < Decimal::ZERO && self.effect != Effect::Price {
                    let message = "the formula gives a negative value: use a markup or a discount instead";
                    return Err(self.blame(ApiError::bad_request("invalid_rule", message)));
                }
                return Ok(Amount::Single(value));
            }
            RuleValue::Table(table) => table,
        };
        let number = |v: &Value| v.as_str().and_then(|text| text.parse::<Decimal>().ok());
        let found: Value = serde_json::from_str(found).map_err(|_| broken())?;
        let quantity = number(&found[0])
            .ok_or_else(|| ApiError::bad_request("invalid_value", "the quantity of a line is not a usable number"))?;
        let steps = found[1]
            .as_array()
            .into_iter()
            .flatten()
            .map(|row| Some((number(&row[0])?, number(&row[1])?)))
            .collect::<Option<Vec<_>>>()
            .filter(|steps| !steps.is_empty())
            .ok_or_else(broken)?;
        Ok(match table.tiers {
            Tiers::Whole => Amount::Single(steps[steps.len() - 1].1),
            Tiers::Steps => Amount::Steps { quantity, steps },
        })
    }

    fn unit_price(&self, list: Decimal, current: Decimal, value: Decimal) -> Option<Decimal> {
        let base = match self.base {
            Base::List => list,
            Base::Current => current,
        };
        let share = || base.checked_mul(value)?.checked_div(Decimal::ONE_HUNDRED);
        match self.effect {
            Effect::DiscountPercent => current.checked_sub(share()?),
            Effect::DiscountAmount => current.checked_sub(value),
            Effect::MarkupPercent => current.checked_add(share()?),
            Effect::MarkupAmount => current.checked_add(value),
            Effect::Price => Some(value),
        }
    }

    /// Цена после правила. `None` — число вышло за пределы.
    fn apply(&self, list: Decimal, current: Decimal, amount: &Amount) -> Option<Decimal> {
        let (quantity, steps) = match amount {
            Amount::Single(value) => return self.unit_price(list, current, *value),
            Amount::Steps { quantity, steps } => (*quantity, steps),
        };
        if quantity <= Decimal::ZERO {
            return Some(current);
        }
        // «От 5» — начиная с пятой единицы: до ступени остаются четыре.
        let before = |from: Decimal| (from - Decimal::ONE).max(Decimal::ZERO).min(quantity);
        // То, что ниже первой ступени, — по цене без правила.
        let mut total = before(steps[0].0).checked_mul(current)?;
        for (index, (from, value)) in steps.iter().enumerate() {
            let to = steps.get(index + 1).map_or(quantity, |next| before(next.0));
            let part = to - before(*from);
            if part > Decimal::ZERO {
                total = total.checked_add(part.checked_mul(self.unit_price(list, current, *value)?)?)?;
            }
        }
        total.checked_div(quantity)
    }
}

impl Table {
    /// Колонка строки, которая сравнивается с порогом; у [`Scope::Matching`] — слагаемое.
    fn threshold(&self) -> String {
        let column = match (self.measure, self.scope) {
            (Measure::Quantity, Scope::Product) => "$product_quantity",
            (Measure::Amount, Scope::Product) => "$product_amount",
            (Measure::Quantity, _) => "$quantity",
            (Measure::Amount, _) => "$amount",
            (Measure::Months, _) => "$months",
        };
        format!("t.\"{column}\"")
    }

    /// Подзапрос с подошедшими строками таблицы: `[количество, [[от, значение], …]]` или NULL. `quantity` —
    /// то, что сравнивается с порогом.
    fn to_sql(
        &self,
        rule: &str,
        quantity: &str,
        source: &Source,
        binds: &mut Vec<String>,
    ) -> Result<String, ApiError> {
        if self.keys.len() > MAX_KEYS {
            return Err(ApiError::bad_request("invalid_rule", format!("a table takes at most {MAX_KEYS} columns")));
        }
        binds.push(rule.to_string());
        let id = binds.len();
        let mut values = Vec::with_capacity(self.keys.len());
        for path in &self.keys {
            let (column, field) = source.column(path).ok_or_else(|| {
                ApiError::bad_request("unknown_field", format!("unknown field \"{path}\"")).with_field(path)
            })?;
            // 10 и 10.00 — одно и то же число. Сортировка — как у колонок ключей: у Id она "C", у
            // текста обычная, а при несовпадении индекс не работает и таблица читается целиком.
            values.push(match field.field_type.as_str() {
                "decimal" | "integer" => format!("coalesce(trim_scale({column}::numeric)::text, '') COLLATE \"C\""),
                _ => format!("coalesce({column}::text, '') COLLATE \"C\""),
            });
        }
        // Каждое сочетание «ключ совпал или любой» — одно обращение к индексу, сколько бы порогов
        // ни было в таблице.
        let probes: Vec<String> = specificity(self.keys.len())
            .iter()
            .enumerate()
            .map(|(n, exact)| {
                let keys = (0..MAX_KEYS).map(|k| match exact.get(k) {
                    Some(true) => values[k].as_str(),
                    _ => "''",
                });
                format!("({n}, {})", keys.collect::<Vec<_>>().join(", "))
            })
            .collect();
        let same = |left: &str, right: &str| {
            let keys = (1..=MAX_KEYS).map(|n| format!("{left}.key{n} = {right}.key{n}"));
            keys.collect::<Vec<_>>().join(" AND ")
        };
        let names = (1..=MAX_KEYS).map(|n| format!("key{n}")).collect::<Vec<_>>().join(", ");
        // Одной ступени достаточно последней; по частям нужны и все нижние с теми же ключами.
        let steps = match self.tiers {
            Tiers::Whole => "jsonb_build_array(jsonb_build_array(r.quantity_from::text, r.value::text))".to_string(),
            Tiers::Steps => format!(
                "(SELECT jsonb_agg(jsonb_build_array(s.quantity_from::text, s.value::text) ORDER BY s.quantity_from)
                    FROM crm.price_rule_row s
                   WHERE s.rule_id = ${id}::uuid AND s.quantity_from <= {quantity} AND {})",
                same("s", "r")
            ),
        };
        Ok(format!(
            "(SELECT jsonb_build_array({quantity}::text, {steps})
                FROM (VALUES {}) c (n, {names})
               CROSS JOIN LATERAL (
                     SELECT * FROM crm.price_rule_row r
                      WHERE r.rule_id = ${id}::uuid AND r.quantity_from <= {quantity} AND {}
                      ORDER BY r.quantity_from DESC LIMIT 1) r
               ORDER BY c.n LIMIT 1)",
            probes.join(", "),
            same("r", "c")
        ))
    }
}

/// Какие ключи совпали, а какие «любые», — от самого точного сочетания: больше совпавших, при
/// равенстве — левее.
fn specificity(keys: usize) -> Vec<Vec<bool>> {
    let mut all: Vec<Vec<bool>> =
        (0..1usize << keys).map(|mask| (0..keys).map(|k| mask >> k & 1 == 1).collect()).collect();
    all.sort_by_key(|exact| std::cmp::Reverse((exact.iter().filter(|e| **e).count(), exact.clone())));
    all
}

/// Цена строки после правил, действующих на неё ([`applicable`]), начиная с прайсовой `list`.
pub fn price(list: Decimal, rules: &[Rule], applied: &[Applied]) -> Result<Priced, ApiError> {
    price_from(list, list, rules, applied)
}

/// То же, начиная с цены `current`, которую дали предыдущие шаги расчёта; от прайсовой `list` считаются проценты
/// с основой [`Base::List`].
pub fn price_from(
    list: Decimal,
    mut current: Decimal,
    rules: &[Rule],
    applied: &[Applied],
) -> Result<Priced, ApiError> {
    let mut steps = Vec::new();
    let mut used: Vec<&str> = Vec::new();
    // Правило вне группы, дойдя до своей очереди, действует всегда: всё после останавливающего отпадает
    // сразу и в группе не соперничает.
    let stop = applied.iter().position(|a| rules[a.rule].last && rules[a.rule].group.is_none());
    let applied = &applied[..stop.map_or(applied.len(), |at| at + 1)];
    for (index, first) in applied.iter().enumerate() {
        let mut best = first;
        let mut after = first.after(list, current, rules)?;
        if let Some(group) = rules[first.rule].group.as_deref() {
            if used.contains(&group) {
                continue;
            }
            used.push(group);
            // Группа решается на месте первого своего правила, от одной и той же цены.
            for other in &applied[index + 1..] {
                if rules[other.rule].group.as_deref() == Some(group) {
                    let price = other.after(list, current, rules)?;
                    if price < after {
                        (best, after) = (other, price);
                    }
                }
            }
        }
        let rule = &rules[best.rule];
        if after < Decimal::ZERO {
            return Err(rule.blame(ApiError::bad_request("negative_price", "the price would drop below zero")));
        }
        steps.push(Step { rule: best.rule, before: current, after });
        current = after;
        if rule.last {
            break;
        }
    }
    Ok(Priced { unit_price: current, steps })
}

impl Applied {
    fn after(&self, list: Decimal, current: Decimal, rules: &[Rule]) -> Result<Decimal, ApiError> {
        let rule = &rules[self.rule];
        rule.apply(list, current, &self.amount)
            .ok_or_else(|| rule.blame(ApiError::bad_request("price_overflow", "the price is too large")))
    }
}

/// Знаков, которых заведомо хватает настоящей сумме; дальше — след деления ([`total`]).
const EXACT_PLACES: u32 = 12;

/// Сумма строки: округляется только она, половина — от нуля, как `round` в базе. Цена из деления
/// (ступени, доля срока) неточна в последнем знаке: 0,115 приходит как 0,1149…9 и без первого
/// округления стало бы 0,11.
pub fn total(unit_price: Decimal, quantity: Decimal, places: u32) -> Option<Decimal> {
    let total = unit_price.checked_mul(quantity)?.round_dp(EXACT_PLACES);
    Some(total.round_dp_with_strategy(places, RoundingStrategy::MidpointAwayFromZero))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(text: &str) -> Decimal {
        text.parse().unwrap()
    }

    fn rule(label: &str, effect: Effect) -> Rule {
        Rule {
            id: label.into(),
            label: label.into(),
            condition: Filter::conditions_from_json(serde_json::json!({ "conditions": [] })).unwrap(),
            counts: Vec::new(),
            effect,
            base: Base::Current,
            value: RuleValue::Constant(d("0")),
            group: None,
            last: false,
        }
    }

    fn single(rule: usize, value: &str) -> Applied {
        Applied { rule, amount: Amount::Single(d(value)) }
    }

    #[test]
    fn a_percentage_is_taken_from_its_base() {
        let mut rules = vec![rule("a", Effect::DiscountPercent), rule("b", Effect::DiscountPercent)];
        let applied = [single(0, "10"), single(1, "10")];
        assert_eq!(price(d("1000"), &rules, &applied).unwrap().unit_price, d("810"));
        rules[1].base = Base::List;
        let priced = price(d("1000"), &rules, &applied).unwrap();
        assert_eq!(priced.unit_price, d("800"));
        assert_eq!(
            priced.steps,
            [Step { rule: 0, before: d("1000"), after: d("900") }, Step { rule: 1, before: d("900"), after: d("800") }]
        );
    }

    #[test]
    fn every_effect_moves_the_price_its_own_way() {
        let after = |effect, value| price(d("200"), &[rule("a", effect)], &[single(0, value)]).unwrap().unit_price;
        assert_eq!(after(Effect::DiscountPercent, "10"), d("180"));
        assert_eq!(after(Effect::DiscountAmount, "10"), d("190"));
        assert_eq!(after(Effect::MarkupPercent, "10"), d("220"));
        assert_eq!(after(Effect::MarkupAmount, "10"), d("210"));
        assert_eq!(after(Effect::Price, "10"), d("10"));
    }

    #[test]
    fn a_group_applies_its_best_rule_once() {
        let mut rules: Vec<Rule> = ["a", "b", "c", "d"].iter().map(|l| rule(l, Effect::DiscountPercent)).collect();
        for n in [0, 2, 3] {
            rules[n].group = Some("promo".into());
        }
        let applied = [single(0, "5"), single(1, "10"), single(2, "20"), single(3, "15")];
        let priced = price(d("100"), &rules, &applied).unwrap();
        assert_eq!(priced.steps.iter().map(|s| s.rule).collect::<Vec<_>>(), [2, 1]);
        assert_eq!(priced.unit_price, d("72"));
    }

    #[test]
    fn the_last_rule_stops_the_rest() {
        let mut rules = vec![rule("a", Effect::DiscountPercent), rule("b", Effect::DiscountPercent)];
        rules[0].last = true;
        assert_eq!(price(d("100"), &rules, &[single(0, "10"), single(1, "10")]).unwrap().unit_price, d("90"));
        // Правило, которое на строку не действует, ничего не останавливает.
        assert_eq!(price(d("100"), &rules, &[single(1, "10")]).unwrap().unit_price, d("90"));
    }

    #[test]
    fn a_rule_after_the_last_one_does_not_compete_in_its_group() {
        let mut rules: Vec<Rule> = ["a", "b", "c"].iter().map(|l| rule(l, Effect::DiscountPercent)).collect();
        rules[0].group = Some("promo".into());
        rules[2].group = Some("promo".into());
        let applied = [single(0, "5"), single(1, "10"), single(2, "20")];
        assert_eq!(price(d("100"), &rules, &applied).unwrap().unit_price, d("72"));
        rules[1].last = true;
        assert_eq!(price(d("100"), &rules, &applied).unwrap().unit_price, d("85.5"));
        // Проигравшее в группе не сработало и ничего не останавливает; победившее — останавливает.
        rules[1].last = false;
        rules[0].last = true;
        assert_eq!(price(d("100"), &rules, &applied).unwrap().unit_price, d("72"));
        rules[2].last = true;
        assert_eq!(price(d("100"), &rules, &applied).unwrap().unit_price, d("80"));
    }

    #[test]
    fn steps_price_each_part_at_its_own_tier() {
        let rules = [rule("a", Effect::DiscountPercent)];
        let steps = vec![(d("5"), d("10")), (d("10"), d("20"))];
        let at = |quantity: &str| {
            let amount = Amount::Steps { quantity: d(quantity), steps: steps.clone() };
            total(price(d("100"), &rules, &[Applied { rule: 0, amount }]).unwrap().unit_price, d(quantity), 2).unwrap()
        };
        // 4 по 100, с пятой по девятую — по 90, с десятой — по 80.
        assert_eq!(at("12"), d("1090"));
        assert_eq!(at("10"), d("930"));
        assert_eq!(at("7"), d("670"));
        // Ступень достигнута — её скидка уже есть.
        assert_eq!(at("5"), d("490"));
        assert_eq!(at("5.5"), d("535"));
    }

    #[test]
    fn a_row_with_more_exact_keys_goes_first() {
        let order: Vec<String> = specificity(3)
            .iter()
            .map(|exact| exact.iter().map(|e| if *e { 'x' } else { '-' }).collect())
            .collect();
        assert_eq!(order, ["xxx", "xx-", "x-x", "-xx", "x--", "-x-", "--x", "---"]);
        assert_eq!(specificity(0), [Vec::<bool>::new()]);
    }

    #[test]
    fn a_price_below_zero_names_the_rule() {
        let rules = [rule("Loyalty", Effect::DiscountAmount)];
        let error = price(d("5"), &rules, &[single(0, "6")]).unwrap_err();
        assert_eq!(error.code, "negative_price");
        assert!(error.message.contains("Loyalty"), "{}", error.message);
        assert_eq!(price(d("5"), &rules, &[single(0, "5")]).unwrap().unit_price, d("0"));
        let huge = [rule("Huge", Effect::MarkupPercent)];
        let error = price(Decimal::MAX, &huge, &[single(0, "50")]).unwrap_err();
        assert_eq!(error.code, "price_overflow");
    }

    #[test]
    fn a_total_rounds_half_away_from_zero() {
        assert_eq!(total(d("0.125"), d("1"), 2), Some(d("0.13")));
        assert_eq!(total(d("0.125"), d("-1"), 2), Some(d("-0.13")));
        assert_eq!(total(d("33.3333"), d("3"), 2), Some(d("100.00")));
        // 0,115 / 3 и обратно — 0,11499…9: след деления не сдвигает половину.
        let unit = d("0.115") / d("3");
        assert!(unit * d("3") < d("0.115"), "the case must carry the noise");
        assert_eq!(total(unit, d("3"), 2), Some(d("0.12")));
    }
}
