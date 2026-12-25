//! Умолчания пиклистов новой записи — одно правило для импорта ([`crate::import`]) и
//! пакетного сохранения ([`crate::batch`]); контракт — `docs/field-permissions.md`,
//! «Как устроено», и `docs/csv-import-export.md`, «Значения».
//!
//! Умолчание пиклиста ставит не база, а форма новой записи. Импорт ставит его сам
//! пиклистам, которых нет в строке, а пачка — пиклистам, закрытым для пользователя
//! (их нет в описании объекта, по которому работает форма). Правило одно:
//! - управляющий пиклист — раньше зависимых от него, на любую глубину цепочки; на одном
//!   уровне — по имени: от умолчания управляющего может зависеть умолчание зависимого;
//! - мультипиклисту — все активные умолчания, пиклисту — первое;
//! - умолчание ставится, только если держатся зависимости, касающиеся кандидата: он
//!   сам, если зависимый, и поля, зависимые от него; чужая зависимость умолчания не
//!   лишает. Не держатся — поле остаётся пустым.

use std::collections::HashMap;

use serde_json::Value;
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::meta::ObjectMeta;

/// Значение управляющего поля → разрешённые значения зависимого.
pub type Dependencies = HashMap<String, Vec<String>>;

/// Пиклист или флажок объекта — то, что нужно правилу умолчаний.
struct ChoiceField {
    /// Пиклист или мультипиклист; иначе — флажок.
    picklist: bool,
    multiple: bool,
    controlling: Option<String>,
    /// Активные значения по умолчанию в порядке пиклиста.
    defaults: Vec<String>,
    /// Матрица зависимостей у зависимого пиклиста.
    dependencies: Option<Dependencies>,
    /// Флажок: отмечен ли у новой записи.
    default_checked: Option<bool>,
}

/// Строка поля: имя, тип, управляющее поле, умолчания, зависимости, умолчание флажка.
type ChoiceRow = (String, String, Option<String>, Vec<String>, Option<sqlx::types::Json<Dependencies>>, Option<bool>);

/// Пиклисты и флажки объекта — все, без учёта прав на поля: что из них видит тот,
/// чьими глазами считаются умолчания, говорит `known` в [`Self::add_defaults`].
pub struct Picklists {
    fields: HashMap<String, ChoiceField>,
}

impl Picklists {
    /// Один запрос по полям объекта: умолчания, зависимости, умолчание флажка.
    pub async fn load(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<Self, ApiError> {
        let rows: Vec<ChoiceRow> = sqlx::query_as(
            "SELECT f.column_name, f.type, f.controlling_field,
                    ARRAY(SELECT v.value FROM crm.picklist_value v
                           WHERE v.object_rel = f.object_rel AND v.column_name = f.column_name
                             AND v.is_active AND v.is_default
                           ORDER BY v.sort_order, v.value),
                    CASE WHEN f.controlling_field IS NOT NULL THEN coalesce((
                        SELECT jsonb_object_agg(d.controlling_value, d.vals)
                          FROM (SELECT pd.controlling_value, jsonb_agg(pd.value ORDER BY pd.value) AS vals
                                  FROM crm.picklist_dependency pd
                                 WHERE pd.object_rel = f.object_rel AND pd.column_name = f.column_name
                                 GROUP BY pd.controlling_value) d), '{}'::jsonb) END,
                    CASE WHEN f.type = 'checkbox' THEN coalesce((
                        SELECT pg_get_expr(ad.adbin, ad.adrelid) = 'true'
                          FROM pg_attribute a
                          JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
                         WHERE a.attrelid = f.object_rel AND a.attname = f.column_name), false) END
               FROM crm.field f
              WHERE f.object_rel = $1::regclass AND f.type IN ('picklist', 'multipicklist', 'checkbox')",
        )
        .bind(obj.table())
        .fetch_all(conn)
        .await?;
        let fields = rows
            .into_iter()
            .map(|(name, field_type, controlling, defaults, dependencies, default_checked)| {
                let field = ChoiceField {
                    picklist: field_type != "checkbox",
                    multiple: field_type == "multipicklist",
                    controlling,
                    defaults,
                    dependencies: dependencies.map(|d| d.0),
                    default_checked,
                };
                (name, field)
            })
            .collect();
        Ok(Picklists { fields })
    }

    /// Ставит умолчания тем пиклистам из `candidates`, которых нет в теле новой записи
    /// `body` (правило — в описании модуля). `known(имя)` — видит ли поле тот, чьими глазами
    /// считаются умолчания: зависимость, чьё управляющее поле ему неизвестно, не
    /// проверяется, и такой пиклист для него независим.
    pub fn add_defaults<'a>(
        &self,
        body: &mut Value,
        candidates: impl IntoIterator<Item = &'a str>,
        known: impl Fn(&str) -> bool,
    ) {
        let mut names: Vec<&str> =
            candidates.into_iter().filter(|name| self.fields.get(*name).is_some_and(|f| f.picklist)).collect();
        names.sort_by_key(|name| (self.depth(name, &known), *name));
        names.dedup();
        for name in names {
            if body.get(name).is_some() {
                continue;
            }
            let field = &self.fields[name];
            let value = match (field.multiple, field.defaults.first()) {
                (_, None) => continue,
                (true, _) => Value::from(field.defaults.clone()),
                (false, Some(first)) => Value::from(first.as_str()),
            };
            let mut merged = body.clone();
            merged[name] = value;
            // Не прошло умолчание — его нет.
            if self.dependencies_hold(&merged, name, &known) {
                *body = merged;
            }
        }
    }

    /// Ставит в тело новой записи `body` значения из `values`, кроме тех, что не разрешены управляющим полем, —
    /// управляющее раньше зависимых. Отвечает именами поставленных.
    pub fn add_allowed(&self, body: &mut Value, mut values: Vec<(&str, Value)>) -> Vec<String> {
        values.sort_by_key(|(name, _)| (self.depth(name, |_| true), *name));
        let mut added = Vec::new();
        for (name, value) in values {
            let mut merged = body.clone();
            merged[name] = value;
            if self.dependencies_hold(&merged, name, |_| true) {
                *body = merged;
                added.push(name.to_string());
            }
        }
        added
    }

    /// Сколько управляющих полей стоит над полем `name`; неизвестное (`known`) цепочку
    /// обрывает. Цикла в цепочке база не запрещает — он обрывается на числе полей.
    fn depth(&self, name: &str, known: impl Fn(&str) -> bool) -> usize {
        std::iter::successors(Some(name), |name| {
            self.fields.get(*name)?.controlling.as_deref().filter(|controlling| known(controlling))
        })
        .skip(1)
        .take(self.fields.len())
        .count()
    }

    /// Значения зависимых пиклистов новой записи разрешены значением управляющего поля
    /// ([`Self::controlling_key`]). Смотрятся только зависимости, касающиеся кандидата
    /// `candidate` на умолчание: он сам, если зависимый, и поля, зависимые от него.
    fn dependencies_hold(&self, body: &Value, candidate: &str, known: impl Fn(&str) -> bool) -> bool {
        let related = |name: &str, field: &ChoiceField| name == candidate || field.controlling.as_deref() == Some(candidate);
        self.fields.iter().filter(|(name, field)| related(name, field)).all(|(name, field)| {
            let (Some(controlling), Some(dependencies), Some(value)) =
                (&field.controlling, &field.dependencies, body.get(name))
            else {
                return true;
            };
            if !known(controlling) {
                return true;
            }
            let allowed = self.controlling_key(controlling, body, None).and_then(|key| dependencies.get(&key));
            chosen(value).iter().all(|v| allowed.is_some_and(|a| a.iter().any(|x| x == v)))
        })
    }

    /// Ключ в матрице зависимостей того значения управляющего поля `controlling`, которое
    /// действует для записи: из тела `body`, иначе из записи до правки `current`, а у новой
    /// записи (`current` нет) — умолчание флажка (у пиклиста умолчание ставит не база).
    pub fn controlling_key(&self, controlling: &str, body: &Value, current: Option<&Value>) -> Option<String> {
        match body.get(controlling).or_else(|| current.and_then(|c| c.get(controlling))) {
            Some(value) => value_key(value),
            None if current.is_none() => {
                self.fields.get(controlling).and_then(|f| f.default_checked).map(|checked| checked.to_string())
            }
            None => None,
        }
    }
}

/// Ключ значения управляющего поля в матрице зависимостей, как у клиента:
/// флажок — `true`/`false`, пиклист — его значение.
fn value_key(value: &Value) -> Option<String> {
    match value {
        Value::Bool(checked) => Some(checked.to_string()),
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        _ => None,
    }
}

/// Выбранные значения пиклиста (одно) или мультипиклиста (список).
pub fn chosen(value: &Value) -> Vec<&str> {
    match value {
        Value::Array(list) => list.iter().filter_map(Value::as_str).collect(),
        Value::String(text) => vec![text.as_str()],
        _ => Vec::new(),
    }
}
