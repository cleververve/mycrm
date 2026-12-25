//! Доска (`docs/board.md`): настройка в сохранённом представлении и что доска не показывает.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::ApiError;
use crate::meta::ObjectMeta;
use crate::source::Source;

/// Полей на карточке, кроме названия записи.
const MAX_FIELDS: usize = 10;
const MAX_DAYS: i64 = 3650;

/// Доска представления: по какому полю колонки и дорожки и что на карточке.
#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Board {
    /// Поле-список: колонка на каждое значение.
    column: String,
    /// Другое поле-список или ссылка на пользователя; `null` — без дорожек.
    #[serde(default)]
    lane: Option<String>,
    /// Поля карточки по порядку. Название записи есть на ней всегда.
    #[serde(default)]
    fields: Vec<String>,
    /// Завершённые записи — только за столько дней; `null` — все.
    #[serde(default)]
    closed_days: Option<i64>,
}

fn refused(message: String, key: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message).with_field(key)
}

impl Board {
    pub fn check(&self, source: &Source, obj: &ObjectMeta) -> Result<(), ApiError> {
        column(source, obj, &self.column)?;
        if let Some(name) = &self.lane {
            if *name == self.column {
                return Err(refused("the lanes and the columns of a board need different fields".into(), "lane"));
            }
            lane(source, obj, name)?;
        }
        if self.fields.len() > MAX_FIELDS {
            return Err(refused(format!("a card shows at most {MAX_FIELDS} fields"), "fields"));
        }
        let mut seen = HashSet::new();
        for name in &self.fields {
            own(source, obj, name)?;
            if name == "name" || !seen.insert(name) {
                return Err(refused(format!("field \"{name}\" is on the card already"), "fields"));
            }
        }
        if self.closed_days.is_some() {
            closed_days(self.closed_days, source, obj)?;
        }
        Ok(())
    }
}

/// Доска глазами пользователя: без скрытых от него полей. Скрыто поле колонок — представление для него таблица.
pub fn without_hidden(view: &mut Value, source: &Source) {
    let hidden = |name: &Value| name.as_str().is_some_and(|name| source.hides(name));
    let Some(board) = view.get_mut("board").filter(|board| board.is_object()) else { return };
    if hidden(&board["column"]) {
        *board = Value::Null;
        return;
    }
    if hidden(&board["lane"]) {
        board["lane"] = Value::Null;
    }
    if let Some(fields) = board["fields"].as_array_mut() {
        fields.retain(|name| !hidden(name));
    }
}

/// Своё, открытое пользователю поле. Поле за ссылкой источник знает, только если её уже подключил отбор, в том числе скрытый от
/// пользователя: такое — не своё.
fn own<'s>(source: &'s Source, obj: &ObjectMeta, field: &str) -> Result<(String, &'s crate::meta::FieldMeta), ApiError> {
    obj.field(field).and_then(|_| source.column(field)).ok_or_else(|| {
        ApiError::bad_request("unknown_field", format!("unknown board field \"{field}\"")).with_field(field)
    })
}

fn unfit(message: String, field: &str) -> ApiError {
    ApiError::bad_request("invalid_parameter", message).with_field(field)
}

/// Колонка базы для поля, по которому стоят колонки доски.
pub fn column(source: &Source, obj: &ObjectMeta, field: &str) -> Result<String, ApiError> {
    let (column, meta) = own(source, obj, field)?;
    if meta.field_type != "picklist" {
        return Err(unfit(format!("a board needs a picklist field, and \"{field}\" is not one"), field));
    }
    Ok(column)
}

/// То же для дорожек.
pub fn lane(source: &Source, obj: &ObjectMeta, field: &str) -> Result<String, ApiError> {
    let (column, meta) = own(source, obj, field)?;
    if meta.field_type != "picklist" && meta.references.as_deref() != Some("app_user") {
        return Err(unfit(format!("lanes need a picklist or a user field, and \"{field}\" is neither"), field));
    }
    Ok(column)
}

/// Поля, по которым видно, что запись завершена и когда. У прочих объектов завершённых записей доска не знает.
fn closing(object: &str) -> Option<(&'static str, &'static str)> {
    match object {
        "task" => Some(("is_closed", "completed_at")),
        "opportunity" => Some(("is_closed", "close_date")),
        _ => None,
    }
}

/// Те же поля — для описания объекта; `null` — их нет или хотя бы одно скрыто: срока у доски тогда нет.
pub fn described(object: &str, hidden: impl Fn(&str) -> bool) -> Value {
    match closing(object) {
        Some((flag, date)) if !hidden(flag) && !hidden(date) => json!({ "flag": flag, "date": date }),
        _ => Value::Null,
    }
}

/// Условие «завершена раньше, чем `days` дней назад» по дням пояса в параметре `$zone`; `None` — срока нет. Без даты запись не
/// старая: молча пропадать ей не с чего.
pub fn closed_before(days: Option<i64>, source: &Source, obj: &ObjectMeta, zone: usize) -> Result<Option<String>, ApiError> {
    let Some((days, flag, date)) = closed_days(days, source, obj)? else { return Ok(None) };
    let (flag, _) = own(source, obj, flag)?;
    let (date, meta) = own(source, obj, date)?;
    let first = format!("((now() AT TIME ZONE ${zone})::date - {days})");
    let first = if meta.field_type == "date" { first } else { format!("({first}::timestamp AT TIME ZONE ${zone})") };
    Ok(Some(format!("coalesce({flag} AND {date} < {first}, false)")))
}

fn closed_days(days: Option<i64>, source: &Source, obj: &ObjectMeta) -> Result<Option<(i64, &'static str, &'static str)>, ApiError> {
    let Some(days) = days else { return Ok(None) };
    if !(1..=MAX_DAYS).contains(&days) {
        return Err(unfit(format!("closed_days must be between 1 and {MAX_DAYS}"), "closed_days"));
    }
    let Some((flag, date)) = closing(&obj.name) else {
        return Err(unfit(format!("records of \"{}\" are never completed: closed_days does not apply", obj.name), "closed_days"));
    };
    own(source, obj, flag)?;
    own(source, obj, date)?;
    Ok(Some((days, flag, date)))
}
