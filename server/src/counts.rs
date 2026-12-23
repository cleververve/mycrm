//! Условие о составе (MC-36, `docs/config-rules.md`): «в квоте / в бандле / среди компонентов строк, подходящих под условие,
//! не меньше N». Им пользуются правила состава и правила цены.
//!
//! Строки складываются один раз на условие, в своём подзапросе `WITH` ([`Tallies`]), и подключаются к той строке, о которой
//! спрашивают: пройти квоту заново ради каждой из тысячи строк было бы долго.

use std::collections::BTreeSet;

use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::PgConnection;

use crate::access::Access;
use crate::error::ApiError;
use crate::filter::Filter;
use crate::meta::ObjectMeta;
use crate::price_rules::{check_condition, decimal, invalid, no_conditions, walk};
use crate::quotes::LINE_OBJECT;
use crate::source::Source;

/// Условий о составе у одного правила.
const MAX_COUNTS: usize = 5;

/// Среди каких строк считать.
#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Within {
    Quote,
    /// Весь бандл, в котором стоит строка.
    Bundle,
    /// Прямые компоненты строки.
    Parts,
}

#[derive(Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum Op {
    Eq,
    Ne,
    Gt,
    Gte,
    Lt,
    Lte,
}

impl Op {
    fn sql(self) -> &'static str {
        match self {
            Op::Eq => "=",
            Op::Ne => "<>",
            Op::Gt => ">",
            Op::Gte => ">=",
            Op::Lt => "<",
            Op::Lte => "<=",
        }
    }
}

/// С чем сравнивается: поле самой строки (квоты) или число.
#[derive(Deserialize, Serialize, Clone)]
#[serde(untagged)]
enum Compared {
    Field { field: String },
    Number(Value),
}

/// Условие о составе в запросе и в базе.
#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct CountBody {
    within: Within,
    #[serde(default = "no_conditions")]
    condition: Value,
    /// Поле, которое складывается; пусто — число строк.
    #[serde(default)]
    sum: Option<String>,
    op: Op,
    value: Compared,
}

/// Разобранное условие о составе.
pub struct Count {
    within: Within,
    condition: Filter,
    sum: Option<String>,
    op: Op,
    value: Limit,
}

enum Limit {
    Number(Decimal),
    Field(String),
}

/// Условия из базы.
pub fn parse(stored: Value) -> Result<Vec<Count>, ApiError> {
    let bodies: Vec<CountBody> =
        serde_json::from_value(stored).map_err(|e| ApiError::bad_request("invalid_rule", e.to_string()))?;
    bodies.into_iter().map(CountBody::into_count).collect()
}

impl CountBody {
    fn into_count(self) -> Result<Count, ApiError> {
        Ok(Count {
            within: self.within,
            condition: Filter::conditions_from_json(self.condition)?,
            sum: self.sum.filter(|field| !field.is_empty()),
            op: self.op,
            value: match self.value {
                Compared::Field { field } => Limit::Field(field),
                Compared::Number(value) => {
                    Limit::Number(decimal(&value).ok_or_else(|| invalid("compare the lines with a number", "counts"))?)
                }
            },
        })
    }
}

/// Проверяет условия глазами того, кто сохраняет правило. `owner` — о чём само правило: строка или квота.
pub async fn check(
    conn: &mut PgConnection,
    access: &Access,
    line: &ObjectMeta,
    owner: &ObjectMeta,
    counts: &[CountBody],
    used: &mut BTreeSet<(String, String)>,
) -> Result<(), ApiError> {
    if counts.len() > MAX_COUNTS {
        return Err(invalid(format!("a rule can have at most {MAX_COUNTS} conditions about the lines of the quote"), "counts"));
    }
    for body in counts {
        check_within(owner, body.within, "counts")?;
        check_condition(conn, access, line, &body.condition, used).await?;
        let count = body.clone().into_count()?;
        if let Some(field) = &count.sum {
            check_number(conn, access, line, field, "counts", used).await?;
        }
        if let Limit::Field(field) = &count.value {
            check_number(conn, access, owner, field, "counts", used).await?;
        }
    }
    Ok(())
}

/// Бандл и компоненты есть только у строки.
pub fn check_within(owner: &ObjectMeta, within: Within, field: &str) -> Result<(), ApiError> {
    if owner.name != LINE_OBJECT && within != Within::Quote {
        return Err(invalid("a rule about the whole quote counts the lines of the quote", field));
    }
    Ok(())
}

/// Поле, которое можно сложить или сравнить с суммой.
pub async fn check_number(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    path: &str,
    place: &str,
    used: &mut BTreeSet<(String, String)>,
) -> Result<(), ApiError> {
    let (_, field) = walk(conn, access, obj, path, used).await?;
    if !matches!(field.field_type.as_str(), "integer" | "decimal") {
        return Err(invalid(format!("\"{path}\" is not a number"), place));
    }
    Ok(())
}

impl Count {
    /// Поля строк, которые условие читает.
    pub fn fields(&self) -> impl Iterator<Item = &str> {
        let own = match &self.value {
            Limit::Field(field) => Some(field.as_str()),
            Limit::Number(_) => None,
        };
        self.line_fields().chain(own)
    }

    /// Те из них, что относятся к складываемым строкам.
    pub fn line_fields(&self) -> impl Iterator<Item = &str> {
        self.condition.fields().chain(self.sum.as_deref())
    }

    /// Поле того, о чём правило, — с ним сравнивают.
    pub fn own_field(&self) -> Option<&str> {
        match &self.value {
            Limit::Field(field) => Some(field),
            Limit::Number(_) => None,
        }
    }
}

fn unknown(path: &str) -> ApiError {
    ApiError::bad_request("unknown_field", format!("unknown field \"{path}\"")).with_field(path)
}

/// Подзапросы с суммами по строкам.
pub struct Tallies {
    /// Колонка строки с её документом.
    document: String,
    /// Какие строки вообще складывать.
    only: String,
    with: Vec<String>,
    joins: Vec<String>,
}

impl Tallies {
    pub fn new(document: &str, only: &str) -> Self {
        Tallies { document: document.to_string(), only: only.to_string(), with: Vec::new(), joins: Vec::new() }
    }

    /// Сумма поля `sum` (или число строк) по строкам `lines` — выражение для строки, о которой спрашивают; `document` — её
    /// документ. Нет ни одной — NULL.
    #[allow(clippy::too_many_arguments)]
    pub fn total(
        &mut self,
        within: Within,
        condition: &Filter,
        sum: Option<&str>,
        lines: &Source,
        document: &str,
        time_zone: &str,
        binds: &mut Vec<String>,
    ) -> Result<String, ApiError> {
        let name = format!("\"$k{}\"", self.with.len());
        let condition = condition.to_sql(lines, time_zone, binds)?;
        let value = match sum {
            None => "1".to_string(),
            Some(path) => lines.column(path).ok_or_else(|| unknown(path))?.0,
        };
        const ROOT: &str = "coalesce(t.root_line_id, t.id)::text";
        let (part, own) = match within {
            Within::Quote => ("''", "''"),
            Within::Bundle => (ROOT, ROOT),
            Within::Parts => ("t.parent_line_id::text", "t.id::text"),
        };
        self.with.push(format!(
            "{name} AS MATERIALIZED (SELECT {}::text AS document, {part} AS part, sum(({value})::numeric) AS total
               FROM {} WHERE t.quantity > 0 AND {} AND coalesce({condition}, false) GROUP BY 1, 2)",
            self.document,
            lines.from_sql(),
            self.only
        ));
        self.joins.push(format!(" LEFT JOIN {name} ON {name}.document = {document}::text AND {name}.part = {own}"));
        Ok(format!("{name}.total"))
    }

    /// Выполнены ли все условия о составе. `own` — источник того, о чём правило.
    pub fn all(
        &mut self,
        counts: &[Count],
        lines: &Source,
        own: &Source,
        document: &str,
        time_zone: &str,
        binds: &mut Vec<String>,
    ) -> Result<String, ApiError> {
        let mut parts = vec!["true".to_string()];
        for count in counts {
            let total = self.total(count.within, &count.condition, count.sum.as_deref(), lines, document, time_zone, binds)?;
            let value = match &count.value {
                Limit::Number(number) => format!("{number}::numeric"),
                Limit::Field(path) => format!("({})::numeric", own.column(path).ok_or_else(|| unknown(path))?.0),
            };
            parts.push(format!("coalesce({total}, 0) {} {value}", count.op.sql()));
        }
        Ok(format!("({})", parts.join(" AND ")))
    }

    /// Подзапросы для `WITH`, каждый — после запятой.
    pub fn with(&self) -> String {
        self.with.iter().map(|part| format!(", {part}")).collect()
    }

    pub fn joins(&self) -> String {
        self.joins.concat()
    }
}
