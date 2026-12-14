//! Фильтр списка записей: условия из запроса -> `WHERE`.
//!
//! Параметр `filter` — JSON:
//! `{"logic": "and"|"or", "conditions": [{"field", "op", "value"}]}`.
//!
//! Имена полей берутся из реестра, значения уходят в базу только параметрами.
//! `field` — поле объекта либо, через точку, поле записи, на которую он
//! ссылается: `account_id.industry`, см. [`crate::source`].
//!
//! Набор операций зависит от типа поля:
//!
//! - текст: `contains`, `not_contains`, `eq`, `ne`, `starts_with`, `ends_with` (без учёта регистра);
//! - число, дата, дата со временем: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`;
//! - флажок: `eq`;
//! - пиклист: `eq`, `ne`, `in`, `not_in`;
//! - мультипиклист: `in` (есть хотя бы одно из значений), `not_in` (нет ни одного);
//! - ссылка и Id: `eq`, `ne`;
//! - ссылка на пользователя: ещё и `me` — тот, кто смотрит список (без `value`);
//! - все, кроме флажка: `empty`, `not_empty` (без `value`).
//!
//! Отрицания (`ne`, `not_contains`, `not_in`) подходят и записям с пустым полем.
//! Дата со временем сравнивается по дню в часовом поясе клиента.
//!
//! Значением даты бывает не только день, но и период, который отсчитывается от
//! сегодняшнего дня при каждом запросе:
//!
//! - `today`, `yesterday`, `tomorrow`;
//! - `this_`, `last_` и `next_` с `week`, `month`, `quarter`, `year`; неделя начинается с понедельника;
//! - `last_n_days:30`, `next_n_days:30` — столько дней вместе с сегодняшним.
//!
//! `eq` — день попадает в период, `ne` — не попадает, `lt` и `gt` — раньше его
//! начала и позже конца, `lte` и `gte` включают и сам период.

use serde::Deserialize;
use serde_json::Value;

use crate::error::ApiError;
use crate::meta::FieldMeta;
use crate::source::Source;

#[derive(Deserialize, Clone, Copy, Default)]
#[serde(rename_all = "snake_case")]
enum Logic {
    #[default]
    And,
    Or,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Condition {
    field: String,
    op: String,
    #[serde(default)]
    value: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Filter {
    #[serde(default)]
    logic: Logic,
    conditions: Vec<Condition>,
}

impl Filter {
    pub fn parse(json: &str) -> Result<Self, ApiError> {
        serde_json::from_str(json)
            .map_err(|e| ApiError::bad_request("invalid_filter", format!("invalid filter: {e}")))
    }

    pub fn from_json(value: Value) -> Result<Self, ApiError> {
        serde_json::from_value(value)
            .map_err(|e| ApiError::bad_request("invalid_filter", format!("invalid filter: {e}")))
    }

    /// Условий нет: такой фильтр подходит любой записи.
    pub fn is_empty(&self) -> bool {
        self.conditions.is_empty()
    }

    /// Поля, по которым отбирают условия.
    pub fn fields(&self) -> impl Iterator<Item = &str> {
        self.conditions.iter().map(|c| c.field.as_str())
    }

    /// Выражение для `WHERE` над `source`, к которому уже подключены поля условий. Значения добавляются в `binds`: параметр `$n` — это `binds[n - 1]`.
    pub fn to_sql(
        &self,
        source: &Source,
        time_zone: &str,
        binds: &mut Vec<String>,
    ) -> Result<String, ApiError> {
        if self.conditions.is_empty() {
            return Ok("true".to_string());
        }
        let mut parts = Vec::with_capacity(self.conditions.len());
        for condition in &self.conditions {
            let (column, field) = source.column(&condition.field).ok_or_else(|| {
                ApiError::bad_request(
                    "unknown_field",
                    format!("unknown filter field \"{}\"", condition.field),
                )
                .with_field(&condition.field)
            })?;
            parts.push(format!("({})", condition.to_sql(&column, field, time_zone, binds)?));
        }
        let glue = match self.logic {
            Logic::And => " AND ",
            Logic::Or => " OR ",
        };
        Ok(format!("({})", parts.join(glue)))
    }
}

/// Больше дней в `last_n_days` и `next_n_days` не бывает.
const MAX_PERIOD_DAYS: u32 = 9999;

/// Границы периода — выражения SQL: первый день и день после последнего.
/// `today` — выражение с сегодняшней датой. `None` — такого периода нет.
pub fn period_bounds(period: &str, today: &str) -> Option<(String, String)> {
    let days = |from: i64, to: i64| Some((format!("({today} + {from})"), format!("({today} + {to})")));
    match period {
        "today" => return days(0, 1),
        "yesterday" => return days(-1, 0),
        "tomorrow" => return days(1, 2),
        _ => {}
    }
    if let Some((name, count)) = period.split_once(':') {
        let count = i64::from(count.parse::<u32>().ok().filter(|n| (1..=MAX_PERIOD_DAYS).contains(n))?);
        return match name {
            "last_n_days" => days(1 - count, 1),
            "next_n_days" => days(0, count),
            _ => None,
        };
    }
    let (which, unit) = period.split_once('_')?;
    let shift = match which {
        "last" => -1,
        "this" => 0,
        "next" => 1,
        _ => return None,
    };
    let length = match unit {
        "week" => "1 week",
        "month" => "1 month",
        "quarter" => "3 months",
        "year" => "1 year",
        _ => return None,
    };
    let bound = |n: i32| format!("(date_trunc('{unit}', {today}::timestamp) + {n} * interval '{length}')::date");
    Some((bound(shift), bound(shift + 1)))
}

fn bind(binds: &mut Vec<String>, value: String) -> String {
    binds.push(value);
    format!("${}::text", binds.len())
}

impl Condition {
    fn invalid(&self, message: impl std::fmt::Display) -> ApiError {
        ApiError::bad_request("invalid_filter", format!("filter by \"{}\": {message}", self.field))
            .with_field(&self.field)
    }

    /// Одиночное значение условия в виде текста; к типу поля его приводит база.
    fn text(&self, value: &Value) -> Result<String, ApiError> {
        match value {
            Value::String(s) if !s.is_empty() => Ok(s.clone()),
            Value::Number(n) => Ok(n.to_string()),
            _ => Err(self.invalid(format!("operator \"{}\" needs a value", self.op))),
        }
    }

    /// Непустой список значений как массив `text[]` из отдельных параметров.
    fn text_array(&self, binds: &mut Vec<String>) -> Result<String, ApiError> {
        let values = self.value.as_array().filter(|v| !v.is_empty()).ok_or_else(|| {
            self.invalid(format!("operator \"{}\" needs a list of values", self.op))
        })?;
        let params = values
            .iter()
            .map(|v| Ok(bind(binds, self.text(v)?)))
            .collect::<Result<Vec<_>, ApiError>>()?;
        Ok(format!("ARRAY[{}]", params.join(", ")))
    }

    /// Сравнение дня `column` с датой или с периодом, см. [`period_bounds`].
    fn date_sql(
        &self,
        kind: &str,
        column: &str,
        comparison: &str,
        time_zone: &str,
        binds: &mut Vec<String>,
    ) -> Result<String, ApiError> {
        let value = self.text(&self.value)?;
        // Дата начинается с цифры, период — с буквы.
        let is_period = value.starts_with(|c: char| c.is_alphabetic());
        let zone = if is_period || kind == "datetime" { bind(binds, time_zone.to_string()) } else { String::new() };
        let day = match kind {
            "datetime" => format!("({column} AT TIME ZONE {zone})::date"),
            _ => column.to_string(),
        };
        if !is_period {
            return Ok(format!("{day} {comparison} {}::date", bind(binds, value)));
        }
        let today = format!("(now() AT TIME ZONE {zone})::date");
        let (start, end) = period_bounds(&value, &today).ok_or_else(|| {
            self.invalid(format!(
                "unknown period \"{value}\"; use a date, today, yesterday, tomorrow, this_, last_ or next_ with \
                 week, month, quarter or year, last_n_days:N or next_n_days:N with N from 1 to {MAX_PERIOD_DAYS}"
            ))
        })?;
        Ok(match self.op.as_str() {
            "eq" => format!("{day} >= {start} AND {day} < {end}"),
            "ne" => format!("NOT coalesce({day} >= {start} AND {day} < {end}, false)"),
            "gt" => format!("{day} >= {end}"),
            "lte" => format!("{day} < {end}"),
            // `lt` и `gte` отсчитываются от первого дня.
            _ => format!("{day} {comparison} {start}"),
        })
    }

    fn to_sql(
        &self,
        column: &str,
        field: &FieldMeta,
        time_zone: &str,
        binds: &mut Vec<String>,
    ) -> Result<String, ApiError> {
        let kind = field.field_type.as_str();
        let op = self.op.as_str();

        if matches!(op, "empty" | "not_empty") && kind != "checkbox" {
            if !self.value.is_null() {
                return Err(self.invalid(format!("operator \"{op}\" takes no value")));
            }
            let empty = match kind {
                "text" | "textarea" | "autonumber" | "picklist" => {
                    format!("coalesce({column}, '') = ''")
                }
                "multipicklist" => format!("coalesce(cardinality({column}), 0) = 0"),
                _ => format!("{column} IS NULL"),
            };
            return Ok(if op == "empty" { empty } else { format!("NOT ({empty})") });
        }

        if op == "me" && field.references.as_deref() == Some("app_user") {
            if !self.value.is_null() {
                return Err(self.invalid("operator \"me\" takes no value"));
            }
            return Ok(format!("{column} = crm.current_user_id()"));
        }

        let sql = match (kind, op) {
            ("text" | "textarea" | "autonumber", _) => {
                let column = format!("lower({column})");
                let mut value = || Ok::<_, ApiError>(format!("lower({})", bind(binds, self.text(&self.value)?)));
                match op {
                    "contains" => format!("position({} in {column}) > 0", value()?),
                    "not_contains" => format!("coalesce(position({} in {column}), 0) = 0", value()?),
                    "eq" => format!("{column} = {}", value()?),
                    "ne" => format!("{column} IS DISTINCT FROM {}", value()?),
                    "starts_with" => format!("starts_with({column}, {})", value()?),
                    "ends_with" => {
                        let value = value()?;
                        format!("right({column}, length({value})) = {value}")
                    }
                    _ => return Err(self.unknown_operator(kind)),
                }
            }
            ("integer" | "decimal" | "date" | "datetime", _) => {
                let comparison = match op {
                    "eq" => "=",
                    "ne" => "IS DISTINCT FROM",
                    "gt" => ">",
                    "gte" => ">=",
                    "lt" => "<",
                    "lte" => "<=",
                    _ => return Err(self.unknown_operator(kind)),
                };
                match kind {
                    "integer" | "decimal" => {
                        format!("{column} {comparison} {}::numeric", bind(binds, self.text(&self.value)?))
                    }
                    _ => self.date_sql(kind, column, comparison, time_zone, binds)?,
                }
            }
            ("checkbox", "eq") => {
                let value = self
                    .value
                    .as_bool()
                    .ok_or_else(|| self.invalid("the value must be true or false"))?;
                format!("{column} = {value}")
            }
            ("picklist" | "lookup" | "masterdetail" | "id", "eq") => {
                format!("{column} = {}", bind(binds, self.text(&self.value)?))
            }
            ("picklist" | "lookup" | "masterdetail" | "id", "ne") => {
                format!("{column} IS DISTINCT FROM {}", bind(binds, self.text(&self.value)?))
            }
            ("picklist", "in") => format!("{column} = ANY({})", self.text_array(binds)?),
            ("picklist", "not_in") => {
                format!("NOT coalesce({column} = ANY({}), false)", self.text_array(binds)?)
            }
            ("multipicklist", "in") => format!("{column} && {}", self.text_array(binds)?),
            ("multipicklist", "not_in") => {
                format!("NOT coalesce({column} && {}, false)", self.text_array(binds)?)
            }
            _ => return Err(self.unknown_operator(kind)),
        };
        Ok(sql)
    }

    fn unknown_operator(&self, kind: &str) -> ApiError {
        self.invalid(format!("operator \"{}\" does not apply to a {kind} field", self.op))
    }
}
