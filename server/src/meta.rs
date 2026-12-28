//! Метаданные: объекты, поля, значения пиклистов (менеджер объектов).

use std::collections::{BTreeMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;
use sqlx::postgres::PgDatabaseError;

use crate::access::{Access, Action, FieldAccess, Saving, add_owner_field, lock_roles, set_field_access};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::language;
use crate::timeline::Timeline;
use crate::{AppState, action_plans, attributes, begin_as, board, formula};

/// Поле объекта в объёме, нужном для работы с записями.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct FieldMeta {
    pub name: String,
    pub label: String,
    pub field_type: String,
    pub read_only: bool,
    pub system: bool,
    /// Для ссылок: имя объекта, на запись которого ссылается поле.
    pub references: Option<String>,
    /// Свой ключ записи (External ID, `docs/import-by-key.md`): уникален без учёта
    /// регистра и пробелов по краям.
    pub external_id: bool,
    /// Сумма в валюте записи (`docs/currencies.md`): отчёт пересчитывает её по курсу.
    pub money: bool,
    /// Знаков после запятой; только у `decimal`.
    pub scale: Option<i32>,
}

/// Объект и его поля; имя взято из реестра, поэтому его можно подставлять в SQL.
#[derive(Debug)]
pub struct ObjectMeta {
    pub name: String,
    pub fields: Vec<FieldMeta>,
}

impl ObjectMeta {
    pub fn field(&self, name: &str) -> Option<&FieldMeta> {
        self.fields.iter().find(|f| f.name == name)
    }

    /// Поля-ключи объекта (External ID).
    pub fn external_ids(&self) -> impl Iterator<Item = &FieldMeta> {
        self.fields.iter().filter(|f| f.external_id)
    }

    /// Таблица объекта: все записи, включая корзину.
    pub fn table(&self) -> String {
        format!("crm.{}", quote_ident(&self.name))
    }

    /// Представление объекта: записи не из корзины и поля просмотров.
    pub fn view(&self) -> String {
        view_name(&self.name)
    }
}

/// Представление объекта по его имени (см. `ObjectMeta::view`).
pub fn view_name(object: &str) -> String {
    format!("crm.{}", quote_ident(&format!("v_{object}")))
}

pub fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Объекты схемы `crm` из реестра `crm.object_type`.
const OBJECTS_FROM: &str = "
    FROM crm.object_type o
    JOIN pg_class c ON c.oid = o.rel
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'crm'";

pub async fn load_object(conn: &mut PgConnection, name: &str) -> Result<ObjectMeta, ApiError> {
    let found: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT c.relname::text {OBJECTS_FROM} WHERE c.relname = $1"
    )))
    .bind(name)
    .fetch_optional(&mut *conn)
    .await?;
    let name = found.ok_or_else(|| ApiError::not_found(format!("object \"{name}\" not found")))?;

    let mut fields: Vec<FieldMeta> = sqlx::query_as(
        "SELECT f.column_name AS name, f.label, f.type AS field_type, f.is_read_only AS read_only,
                f.is_system AS system, f.is_external_id AS external_id, f.is_money AS money, f.scale, rc.relname::text AS \"references\"
           FROM crm.field f
           LEFT JOIN pg_class rc ON rc.oid = f.references_rel
          WHERE f.object_rel = ('crm.' || quote_ident($1))::regclass",
    )
    .bind(&name)
    .fetch_all(&mut *conn)
    .await?;

    // Подписи — только для сообщений; отбирают и сохраняют по именам.
    for field in &mut fields {
        field.label = language::field(&name, &field.name, &field.label);
    }
    Ok(ObjectMeta { name, fields })
}

/// Полное описание объекта для клиента: поля в порядке создания колонок,
/// значения пиклистов и матрица зависимостей, а также `child_relationships` —
/// поля других объектов, ссылающиеся на этот (lookup и master-detail).
/// `custom` у объекта и поля — создано в менеджере объектов, а не миграцией:
/// такое можно удалить, а у поля — менять не только подпись.
/// У сводного поля заполнен `rollup`, у флажка — `default_checked` (значение
/// новой записи по умолчанию); `track_history` — изменения поля пишутся в историю
/// записи (`docs/field-history.md`); `searchable` — поле участвует в глобальном
/// поиске (`docs/global-search.md`), у Name — всегда; `external_id` — поле —
/// свой ключ записи (`docs/import-by-key.md`); `money` — сумма, её отчёты пересчитывают по курсу
/// (`docs/currencies.md`). `approvals` — записи согласуют
/// (`docs/approvals.md`). `activities` — объекты, записи которых показывает лента записи
/// (`docs/activities.md`). `action_plans` — у записей бывают планы действий (`docs/action-plans.md`). `closing` — по каким полям доска узнаёт завершённые записи (`docs/board.md`). `attributes` — поля `attr.*` (`docs/attributes.md`). `permissions` — права того, кто спрашивает;
/// связи с объектами, которые ему не видны, в описание не попадают. Описание —
/// глазами спрашивающего (`docs/field-permissions.md`): скрытых от него полей нет,
/// текст формулы (`formula`, `docs/formula-fields.md`) — только у администратора,
/// поля, которые он только читает, — `read_only`, поля, которые он вправе задать лишь в
/// существующих или лишь в новых записях, — с ключом `read_only_on` (`"create"` или
/// `"edit"`: где поле только для чтения; у остальных полей ключа нет), а связи, чьё поле-ссылка у
/// дочернего объекта от него скрыто, не попадают в `child_relationships`.
pub async fn describe(
    conn: &mut PgConnection,
    user: &CurrentUser,
    name: &str,
) -> Result<Value, ApiError> {
    let access = Access::load(conn, user).await?;
    describe_with(conn, &access, name).await
}

/// [`describe`] глазами уже загруженного `access` — для того, кому он нужен и дальше
/// (импорт): права не читаются второй раз. Объекта нет — `404`, нет права Read — `403`.
pub async fn describe_with(conn: &mut PgConnection, access: &Access, name: &str) -> Result<Value, ApiError> {
    let described: Option<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT jsonb_build_object(
            'name', c.relname,
            'label', o.label,
            'key_prefix', o.key_prefix,
            'name_format', o.name_format,
            'custom', o.is_custom,
            'approvals', crm.is_approved_object(o.rel),
            'child_relationships', (
                SELECT coalesce(jsonb_agg(jsonb_build_object(
                           'object', cc.relname, 'field', rl.column_name, 'type', rl.type)
                           ORDER BY cc.relname, rl.column_name), '[]'::jsonb)
                  FROM crm.relationship rl
                  JOIN pg_class cc ON cc.oid = rl.child_rel
                 WHERE rl.parent_rel = o.rel),
            'fields', (
                SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'name', f.column_name,
                    'label', f.label,
                    'type', f.type,
                    'required', f.is_required,
                    'read_only', f.is_read_only,
                    'system', f.is_system,
                    'custom', f.is_custom,
                    'track_history', f.track_history,
                    'searchable', f.is_searchable OR f.column_name = 'name',
                    'external_id', f.is_external_id,
                    'money', f.is_money,
                    'text_format', f.text_format,
                    'length', f.length,
                    'precision', f.precision,
                    'scale', f.scale,
                    'references', (SELECT rc.relname FROM pg_class rc WHERE rc.oid = f.references_rel),
                    'controlling_field', f.controlling_field,
                    'default_checked', CASE WHEN f.type = 'checkbox' THEN coalesce((
                        SELECT pg_get_expr(ad.adbin, ad.adrelid) = 'true'
                          FROM pg_attribute a
                          JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
                         WHERE a.attrelid = f.object_rel AND a.attname = f.column_name), false) END,
                    'formula', (SELECT x.expression FROM crm.formula x
                                 WHERE x.object_rel = f.object_rel AND x.column_name = f.column_name),
                    'rollup', (
                        SELECT jsonb_build_object(
                                   'object', rc.relname, 'relationship', ru.relationship_column,
                                   'function', ru.function, 'field', ru.summarized_column)
                          FROM crm.rollup ru JOIN pg_class rc ON rc.oid = ru.child_rel
                         WHERE ru.object_rel = f.object_rel AND ru.column_name = f.column_name),
                    'picklist_values', CASE WHEN f.type IN ('picklist', 'multipicklist') THEN (
                        SELECT coalesce(jsonb_agg(jsonb_build_object(
                                   'value', v.value, 'label', v.label,
                                   'active', v.is_active, 'default', v.is_default)
                                   || CASE WHEN c.relname = 'quote' AND f.column_name = 'status'
                                           THEN jsonb_build_object('accepted', v.is_accepted) ELSE '{{}}' END
                                   || CASE WHEN c.relname = 'opportunity' AND f.column_name = 'stage'
                                           THEN jsonb_build_object('stage', jsonb_build_object(
                                                    'type', coalesce(v.stage_type, 'open'), 'probability', coalesce(v.probability, 0),
                                                    'category', coalesce(v.forecast_category, 'Pipeline'))) ELSE '{{}}' END
                                   ORDER BY v.sort_order, v.value), '[]'::jsonb)
                          FROM crm.picklist_value v
                         WHERE v.object_rel = f.object_rel AND v.column_name = f.column_name) END,
                    'dependencies', CASE WHEN f.controlling_field IS NOT NULL THEN (
                        SELECT coalesce(jsonb_object_agg(d.controlling_value, d.vals), '{{}}'::jsonb)
                          FROM (SELECT pd.controlling_value, jsonb_agg(pd.value ORDER BY pd.value) AS vals
                                  FROM crm.picklist_dependency pd
                                 WHERE pd.object_rel = f.object_rel AND pd.column_name = f.column_name
                                 GROUP BY pd.controlling_value) d) END
                ) ORDER BY a.attnum NULLS LAST, f.column_name), '[]'::jsonb)
                  FROM crm.field f
                  LEFT JOIN pg_attribute a
                    ON a.attrelid = f.object_rel AND a.attname = f.column_name AND NOT a.attisdropped
                 WHERE f.object_rel = o.rel)
         )
         {OBJECTS_FROM}
         WHERE c.relname = $1"
    )))
    .bind(name)
    .fetch_optional(&mut *conn)
    .await?;
    let mut described =
        described.ok_or_else(|| ApiError::not_found(format!("object \"{name}\" not found")))?;
    access.require(name, Action::Read)?;
    add_access(&mut described, access);
    let attributes = described["fields"].as_array().into_iter().flatten();
    if attributes.into_iter().any(|f| f["name"] == attributes::FIELD && f["type"] == attributes::FIELD_TYPE)
        && !access.field_hidden(name, attributes::FIELD)
    {
        described["attributes"] = attributes::described(conn).await?;
    }
    if let Some(children) = described["child_relationships"].as_array_mut() {
        children.retain(|r| {
            r["object"].as_str().is_some_and(|o| {
                access.can(o, Action::Read) && !access.field_hidden(o, r["field"].as_str().unwrap_or_default())
            })
        });
    }
    described["translated"] = json!(!crate::language::record_columns(name).is_empty());
    described["closing"] = board::described(name, |field| access.field_hidden(name, field));
    described["activities"] = json!(Timeline::load(conn, access, name).await?.objects());
    described["action_plans"] = json!(action_plans::is_planned(conn, access, &format!("crm.{}", quote_ident(name))).await?);
    if let Some(fields) = described["fields"].as_array_mut() {
        fields.retain(|f| !access.field_hidden(name, f["name"].as_str().unwrap_or_default()));
        for field in fields.iter_mut() {
            // Текст формулы называет поля, которых роль может не видеть: он — администратору.
            if !access.is_admin() {
                field["formula"] = Value::Null;
            }
            // Управляющее поле скрыто: для пользователя пиклист независим, ни имени
            // управляющего поля, ни его значений в описании нет.
            if field["controlling_field"].as_str().is_some_and(|c| access.field_hidden(name, c)) {
                field["controlling_field"] = Value::Null;
                field["dependencies"] = Value::Null;
            }
            // Сводное поле: суммируемое поле, связь или сам дочерний объект недоступны.
            let rollup_hidden = field["rollup"].as_object().is_some_and(|r| {
                let text = |key: &str| r.get(key).and_then(Value::as_str);
                let child = text("object").unwrap_or_default();
                !access.can(child, Action::Read)
                    || text("relationship").is_some_and(|f| access.field_hidden(child, f))
                    || text("field").is_some_and(|f| access.field_hidden(child, f))
            });
            if rollup_hidden {
                field["rollup"] = Value::Null;
            }
            // Роли могут давать поле только в новых записях или только в существующих.
            let writable = |saving| access.field_writable(name, field["name"].as_str().unwrap_or_default(), saving);
            match (writable(Saving::New), writable(Saving::Existing)) {
                (true, true) => {}
                (false, false) => field["read_only"] = true.into(),
                _ if field["read_only"] == true => {}
                (true, false) => field["read_only_on"] = "edit".into(),
                (false, true) => field["read_only_on"] = "create".into(),
            }
        }
    }
    Ok(described)
}

/// Дополняет описание объекта правами пользователя и доступом к чужим записям.
fn add_access(object: &mut Value, access: &Access) {
    let name = object["name"].as_str().unwrap_or_default().to_string();
    object["sharing"] = access.sharing(&name).into();
    let (manager_access, record_visibility) = access.limits(&name);
    object["manager_access"] = manager_access.into();
    object["record_visibility"] = record_visibility.into();
    object["permissions"] =
        serde_json::to_value(access.permissions(&name)).expect("permissions serialize to JSON");
}

fn regclass_text(object_name: &str) -> String {
    format!("crm.{}", quote_ident(object_name))
}

// ---------------------------------------------------------------------------
// Обработчики
// ---------------------------------------------------------------------------

/// Объекты, записи которых пользователю можно читать.
pub async fn list_objects(
    State(state): State<AppState>,
    user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let mut objects: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'name', c.relname, 'label', o.label,
                    'key_prefix', o.key_prefix, 'name_format', o.name_format,
                    'custom', o.is_custom)
                    ORDER BY o.label, c.relname), '[]'::jsonb)
         {OBJECTS_FROM}"
    )))
    .fetch_one(&mut *tx)
    .await?;
    let access = Access::load(&mut tx, &user).await?;
    tx.commit().await?;
    if let Some(objects) = objects.as_array_mut() {
        objects.retain(|o| o["name"].as_str().is_some_and(|name| access.can(name, Action::Read)));
        for object in objects.iter_mut() {
            add_access(object, &access);
            let name = object["name"].as_str().unwrap_or_default().to_string();
            language::put(object, "label", |label| language::object(&name, label));
        }
        if language::code().is_some() {
            objects.sort_by_key(|o| o["label"].as_str().unwrap_or_default().to_lowercase());
        }
    }
    Ok(Json(serde_json::json!({ "objects": objects })))
}

pub async fn describe_object(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let mut described = describe(&mut tx, &user, &object).await?;
    tx.commit().await?;
    language::describe(&mut described);
    Ok(Json(described))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewObject {
    name: String,
    label: String,
    /// Формат автонумерации Name, например `INV-{0000}`.
    name_format: Option<String>,
    /// Добавить записям владельца (поле `owner_id`); без него чужие записи не закрыть.
    #[serde(default)]
    owner: bool,
}

pub async fn create_object(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<NewObject>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    sqlx::query("SELECT crm.create_object($1, $2, $3)")
        .bind(&body.name)
        .bind(&body.label)
        .bind(&body.name_format)
        .execute(&mut *tx)
        .await?;
    if body.owner {
        add_owner_field(&mut tx, &regclass_text(&body.name)).await?;
    }
    let described = describe(&mut tx, &user, &body.name).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(described)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewFormula {
    expression: String,
    /// `text`, `decimal`, `checkbox`, `date` или `datetime`; знаки после запятой числа —
    /// `scale` поля, без него 2.
    result: String,
}

/// Знаков после запятой у формулы: только у числа.
fn formula_scale(result: &str, scale: Option<i32>) -> Option<i32> {
    if result == "decimal" { Some(scale.unwrap_or(2)) } else { scale }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewField {
    name: String,
    #[serde(rename = "type")]
    field_type: String,
    label: String,
    #[serde(default)]
    required: bool,
    length: Option<i32>,
    precision: Option<i32>,
    scale: Option<i32>,
    /// Для lookup и master-detail: имя объекта, на запись которого ссылается поле.
    references: Option<String>,
    /// Для `"type": "rollup"`: что и по каким дочерним записям считать.
    rollup: Option<NewRollup>,
    /// Для `"type": "formula"`: текст формулы и тип её значения.
    formula: Option<NewFormula>,
    /// Значения нового пиклиста по порядку показа.
    values: Option<Vec<PicklistValue>>,
    #[serde(default)]
    track_history: bool,
    #[serde(default)]
    searchable: bool,
    #[serde(default)]
    external_id: bool,
    /// Нет ключа — нет, а у сводного поля — как у поля, которое оно складывает.
    money: Option<bool>,
    /// Права ролей на поле, по Id роли. Не названная роль поля не видит.
    #[serde(default)]
    access: BTreeMap<String, FieldAccess>,
    /// Ставить ли поле на настроенную форму записи; нет ключа — ставить.
    on_form: Option<bool>,
}

/// Сводное поле: итог по записям дочернего объекта `object`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewRollup {
    object: String,
    /// `count`, `sum`, `min` или `max`.
    function: String,
    /// Поле дочернего объекта, по которому считается итог (не нужно для `count`).
    field: Option<String>,
    /// Поле-связь дочернего объекта; нужно, только если связей с этим объектом несколько.
    relationship: Option<String>,
}

/// `POST /api/objects/{object}/fields` — поле со всем, что задаёт мастер (`docs/field-wizard.md`):
/// свойства, значения пиклиста, права ролей, место на форме. Всё или ничего.
pub async fn create_field(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<NewField>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    // `tab` — параметр адреса записи: `/o/child/new?tab=…` не отличил бы поле от вкладки.
    if body.name == "tab" {
        return Err(ApiError::bad_request("validation_failed", "\"tab\" is reserved").with_field("name"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    if body.required || body.field_type == "masterdetail" {
        can_require(&obj, body.field_type == "masterdetail")?;
    }
    if body.field_type == "formula" || body.formula.is_some() {
        // Своей колонки у формулы нет: значение считается при чтении.
        let formula = match (&body.formula, body.field_type.as_str()) {
            (Some(formula), "formula") => formula,
            (None, _) => return Err(ApiError::bad_request("validation_failed", "a formula field needs \"formula\"")),
            (_, _) => {
                return Err(ApiError::bad_request("validation_failed", "\"formula\" applies only to type \"formula\""));
            }
        };
        if body.required || body.length.is_some() || body.precision.is_some() || body.references.is_some() || body.rollup.is_some() {
            return Err(ApiError::bad_request(
                "validation_failed",
                "a formula field has only a label, a formula, its result type and decimal places",
            ));
        }
        formula::lock(&mut tx).await?;
        sqlx::query("SELECT crm.add_formula($1::regclass, $2, $3, $4, $5)")
            .bind(regclass_text(&obj.name))
            .bind(&body.name)
            .bind(&body.label)
            .bind(&formula.result)
            .bind(formula_scale(&formula.result, body.scale))
            .execute(&mut *tx)
            .await?;
        formula::save(&mut tx, &obj.name, &body.name, &formula.expression).await?;
    } else if body.field_type == "rollup" || body.rollup.is_some() {
        // Сводное поле — не тип хранения: его тип определяется тем, что считается.
        let rollup = match (&body.rollup, body.field_type.as_str()) {
            (Some(rollup), "rollup") => rollup,
            (None, _) => return Err(ApiError::bad_request("validation_failed", "a rollup field needs \"rollup\"")),
            (Some(_), _) => {
                return Err(ApiError::bad_request("validation_failed", "\"rollup\" applies only to type \"rollup\""));
            }
        };
        let child = regclass_text(&load_object(&mut tx, &rollup.object).await?.name);
        sqlx::query(
            "SELECT crm.add_rollup(
                p_object => $1::regclass, p_column => $2, p_label => $3, p_child => $4::regclass,
                p_function => $5, p_summarized => $6, p_relationship => $7, p_custom => true)",
        )
        .bind(regclass_text(&obj.name))
        .bind(&body.name)
        .bind(&body.label)
        .bind(child)
        .bind(&rollup.function)
        .bind(&rollup.field)
        .bind(&rollup.relationship)
        .execute(&mut *tx)
        .await?;
    } else {
        let parent = match &body.references {
            Some(name) => Some(regclass_text(&load_object(&mut tx, name).await?.name)),
            None => None,
        };
        sqlx::query(
            "SELECT crm.add_field(
                p_object => $1::regclass, p_column => $2, p_type => $3, p_label => $4,
                p_required => $5, p_length => $6, p_precision => $7, p_scale => $8,
                p_parent => $9::regclass, p_custom => true)",
        )
        .bind(regclass_text(&obj.name))
        .bind(&body.name)
        .bind(&body.field_type)
        .bind(&body.label)
        .bind(body.required)
        .bind(body.length)
        .bind(body.precision)
        .bind(body.scale)
        .bind(parent)
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            let mut e = ApiError::from(e);
            // Общий текст («field … is required») — про значение в записи, а отказано полю.
            if e.code == "required_field" {
                e.message = format!("a required field cannot be added while {} has records", obj.name);
            }
            e
        })?;
    }

    // Поле уже в описании объекта: дальше — те же пути, что у правки готового поля.
    let obj = load_object(&mut tx, &obj.name).await?;
    if let Some(values) = &body.values {
        save_picklist_values(&mut tx, &obj, &body.name, values).await?;
    }
    let on = |flag: bool| flag.then_some(true);
    let money = match (&body.rollup, body.money) {
        (Some(_), None) => {
            sqlx::query_scalar(
                "SELECT s.is_money FROM crm.rollup r JOIN crm.field s ON s.object_rel = r.child_rel AND s.column_name = r.summarized_column
                  WHERE r.object_rel = $1::regclass AND r.column_name = $2 AND r.function <> 'count'",
            )
            .bind(obj.table())
            .bind(&body.name)
            .fetch_optional(&mut *tx)
            .await?
        }
        (_, money) => money,
    };
    set_field_flags(&mut tx, &obj, &body.name, on(body.track_history), on(body.searchable), on(body.external_id), on(money == Some(true))).await?;
    // Роли — после таблицы объекта (её держит `add_field`): выдача доступа к записи и сохранение
    // пользователя тоже берут роль второй. Раньше — взаимоблокировка с ними, а пока поле ждёт
    // долгую запись в таблицу, стояло бы и назначение ролей.
    lock_roles(&mut tx, body.access.keys()).await?;
    set_field_access(&mut tx, &obj.name, &body.name, &body.access).await?;
    if body.on_form == Some(false) {
        // На форму поле поставил триггер базы (`field_join_layout`).
        sqlx::query(
            "UPDATE crm.record_layout SET page = crm.page_map(page, 'crm.block_without_field', $2)
              WHERE object_rel = $1::regclass",
        )
        .bind(obj.table())
        .bind(&body.name)
        .execute(&mut *tx)
        .await?;
    }
    let described = describe(&mut tx, &user, &obj.name).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(described)))
}

/// Что можно изменить у объекта; чего в запросе нет, то остаётся прежним.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObjectChanges {
    label: Option<String>,
    /// Формат автонумерации Name — только у объекта, который уже нумеруется.
    name_format: Option<String>,
}

/// `PATCH /api/objects/{object}` — подпись и формат нумерации. Имя объекта не меняется.
pub async fn update_object(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<ObjectChanges>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    sqlx::query("SELECT crm.alter_object($1::regclass, p_label => $2, p_name_format => $3)")
        .bind(obj.table())
        .bind(&body.label)
        .bind(&body.name_format)
        .execute(&mut *tx)
        .await?;
    let described = describe(&mut tx, &user, &obj.name).await?;
    tx.commit().await?;
    Ok(Json(described))
}

/// `GET /api/objects/{object}/usage` — что уйдёт вместе с объектом и что мешает
/// его удалить (`crm.object_usage`).
pub async fn object_usage(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let mut usage: Value = sqlx::query_scalar("SELECT crm.object_usage($1::regclass)")
        .bind(obj.table())
        .fetch_one(&mut *tx)
        .await?;
    language::reasons(&mut usage["blockers"]);
    tx.commit().await?;
    Ok(Json(usage))
}

/// `DELETE /api/objects/{object}` — удаляет свой объект насовсем: с записями,
/// корзиной, представлениями, формой, триггерами и правами ролей.
pub async fn delete_object(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    // Правка формул идёт по реестру: поле или объект не должны исчезнуть посреди неё.
    formula::lock(&mut tx).await?;
    sqlx::query("SELECT crm.drop_object($1::regclass)").bind(obj.table()).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Отличает «не меняй» (ключа нет) от «сними ограничение» (`null`).
fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Что можно изменить у поля; чего в запросе нет, то остаётся прежним. Имя и тип
/// не меняются. У системных, стандартных и сводных полей меняется только подпись
/// и, если поле можно отслеживать, `track_history`; у стандартных — и `searchable`
/// и `external_id`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FieldChanges {
    label: Option<String>,
    required: Option<bool>,
    /// `null` — без ограничения длины (только textarea).
    #[serde(default, deserialize_with = "present")]
    length: Option<Option<i32>>,
    precision: Option<i32>,
    scale: Option<i32>,
    /// Писать ли изменения поля в историю записи (`crm.set_field_history`).
    track_history: Option<bool>,
    /// Участвует ли поле в глобальном поиске (`crm.set_field_searchable`).
    searchable: Option<bool>,
    /// Свой ключ записи (`crm.set_field_external_id`). Отказы базы приходят с кодом
    /// из HINT и полем `external_id` (общее правило `error.rs`): `not_external_id`,
    /// `too_many_keys`, `duplicate_key`.
    external_id: Option<bool>,
    /// Сумма ли это (`crm.set_field_money`): только у своих числовых полей, считая сводные и формулы; отказ — `not_money`.
    money: Option<bool>,
    /// Что за текст в поле (`crm.set_field_text_format`, `docs/phone-calls.md`): `"phone"` — номер телефона, `null` — обычный
    /// текст; отказ — `not_a_phone`.
    #[serde(default, deserialize_with = "present")]
    text_format: Option<Option<TextFormat>>,
    /// Новый текст формулы; только у поля-формулы.
    formula: Option<String>,
}

/// Объекты, записи которых CRM заводит сама: при принятии квоты, выставлении счетов и зачёте кредит-нот, а звонки — пока
/// телефон ещё звонит.
const MADE_BY_CRM: [&str; 7] = ["sales_order", "order_line", "subscription", "invoice", "invoice_line", "payment", crate::phone::CALL_OBJECT];

/// Обязательное поле, о котором CRM не знает, остановило бы принятие квот и счета. Правило проверки действует только на
/// сохранение людьми — кроме звонка: его программа телефонии сохраняет обычным запросом, и правило остановило бы и её.
fn can_require(obj: &ObjectMeta, master_detail: bool) -> Result<(), ApiError> {
    if !MADE_BY_CRM.contains(&obj.name.as_str()) {
        return Ok(());
    }
    let instead = if master_detail {
        "use a lookup field instead of master-detail"
    } else if obj.name == crate::phone::CALL_OBJECT {
        "leave it optional"
    } else {
        "leave it optional and add a validation rule"
    };
    let message = format!("CRM creates records of {} itself and could not fill a required field in: {instead}", obj.name);
    Err(ApiError::bad_request("validation_failed", message).with_field("required"))
}

fn field_of<'a>(obj: &'a ObjectMeta, field: &str) -> Result<&'a FieldMeta, ApiError> {
    obj.field(field).ok_or_else(|| ApiError::not_found(format!("field \"{field}\" not found")))
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum TextFormat {
    Phone,
}

/// `PATCH /api/objects/{object}/fields/{field}`. Уже введённые данные не
/// портятся: обязательным поле не станет, пока есть записи без значения, а
/// длина и разрядность не уменьшатся ниже того, что хранится.
pub async fn update_field(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, field)): Path<(String, String)>,
    ApiJson(body): ApiJson<FieldChanges>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    // В базе 0 означает «снять ограничение», поэтому как длина он не годится.
    let length = match body.length {
        None => None,
        Some(None) => Some(0),
        Some(Some(length)) if length >= 1 => Some(length),
        Some(Some(_)) => {
            return Err(ApiError::bad_request("validation_failed", "length must be positive").with_field("length"));
        }
    };
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let name = &field_of(&obj, &field)?.name;
    if body.required == Some(true) {
        let already: bool = sqlx::query_scalar("SELECT is_required FROM crm.field WHERE object_rel = $1::regclass AND column_name = $2")
            .bind(obj.table())
            .bind(name)
            .fetch_one(&mut *tx)
            .await?;
        if !already {
            can_require(&obj, false)?;
        }
    }
    let (is_formula, is_custom, current_scale): (bool, bool, Option<i32>) = sqlx::query_as(
        "SELECT crm.is_formula(object_rel, column_name), is_custom, scale FROM crm.field WHERE object_rel = $1::regclass AND column_name = $2",
    )
    .bind(obj.table())
    .bind(name)
    .fetch_one(&mut *tx)
    .await?;
    let mut scale = body.scale;
    if is_formula {
        // Знаки после запятой у формулы меняются вместе с выражением, а не с колонкой.
        if scale.is_some() || body.formula.is_some() {
            formula::lock(&mut tx).await?;
            // Только теперь: пока ждали очереди, текст могла сменить другая правка.
            let current: Option<String> = sqlx::query_scalar(
                "SELECT expression FROM crm.formula WHERE object_rel = $1::regclass AND column_name = $2",
            )
            .bind(obj.table())
            .bind(name)
            .fetch_optional(&mut *tx)
            .await?;
            let current = current.ok_or_else(|| ApiError::not_found(format!("field \"{name}\" not found")))?;
            if is_custom {
                change_formula_scale(&mut tx, &obj, name, scale.take()).await?;
                formula::save(&mut tx, &obj.name, name, body.formula.as_deref().unwrap_or(&current)).await?;
            } else {
                // Прежнее значение, присланное вместе с подписью, — не правка.
                let changed = if body.formula.as_ref().is_some_and(|f| *f != current) {
                    Some("formula")
                } else {
                    (scale.is_some() && scale.take() != current_scale).then_some("scale")
                };
                if let Some(key) = changed {
                    let message = "a standard formula cannot be changed, only its label: add a formula field of your own instead";
                    return Err(ApiError::bad_request("validation_failed", message).with_field(key));
                }
            }
        }
    } else if body.formula.is_some() {
        return Err(ApiError::bad_request("validation_failed", "this field is not a formula").with_field("formula"));
    }
    sqlx::query(
        "SELECT crm.alter_field(
            $1::regclass, $2, p_label => $3, p_required => $4, p_length => $5,
            p_precision => $6, p_scale => $7)",
    )
    .bind(obj.table())
    .bind(name)
    .bind(&body.label)
    .bind(body.required)
    .bind(length)
    .bind(body.precision)
    .bind(scale)
    .execute(&mut *tx)
    .await?;
    set_field_flags(&mut tx, &obj, name, body.track_history, body.searchable, body.external_id, body.money).await?;
    if let Some(format) = body.text_format {
        sqlx::query("SELECT crm.set_field_text_format($1::regclass, $2, $3)")
            .bind(obj.table())
            .bind(name)
            .bind(format.map(|TextFormat::Phone| "phone"))
            .execute(&mut *tx)
            .await?;
    }
    let described = describe(&mut tx, &user, &obj.name).await?;
    tx.commit().await?;
    Ok(Json(described))
}

fn check_formula_scale(scale: Option<i32>) -> Result<(), ApiError> {
    if scale.is_some_and(|s| !(0..=18).contains(&s)) {
        return Err(ApiError::bad_request("validation_failed", "decimal places must be from 0 to 18").with_field("scale"));
    }
    Ok(())
}

async fn change_formula_scale(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    name: &str,
    scale: Option<i32>,
) -> Result<(), ApiError> {
    let Some(scale) = scale else { return Ok(()) };
    check_formula_scale(Some(scale))?;
    let changed = sqlx::query(
        "UPDATE crm.field SET scale = $3 WHERE object_rel = $1::regclass AND column_name = $2 AND type = 'decimal'",
    )
    .bind(obj.table())
    .bind(name)
    .bind(scale)
    .execute(conn)
    .await?;
    if changed.rows_affected() == 0 {
        return Err(ApiError::bad_request("validation_failed", "only a number has decimal places").with_field("scale"));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FormulaCheck {
    expression: String,
    result: String,
    scale: Option<i32>,
    /// Поле, чью формулу правят: она не должна читать саму себя.
    field: Option<String>,
}

/// `POST /api/objects/{object}/formula-check` — проверка формулы без сохранения:
/// `400 invalid_formula` с местом ошибки либо `{"reveals": […]}` ([`formula::check`]).
pub async fn check_formula(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<FormulaCheck>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let scale = formula_scale(&body.result, body.scale);
    check_formula_scale(scale)?;
    if let Some(field) = &body.field {
        field_of(&obj, field)?;
    }
    let checked =
        formula::check(&mut tx, &obj.name, body.field.as_deref(), &body.expression, &body.result, scale).await?;
    tx.commit().await?;
    Ok(Json(checked))
}

/// Флажки поля: история, глобальный поиск, свой ключ записи, деньги. `None` — не менять.
async fn set_field_flags(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    name: &str,
    track_history: Option<bool>,
    searchable: Option<bool>,
    external_id: Option<bool>,
    money: Option<bool>,
) -> Result<(), ApiError> {
    if let Some(on) = track_history {
        set_field_history(&mut *conn, obj, name, on).await?;
    }
    if let Some(on) = searchable {
        set_field_searchable(&mut *conn, obj, name, on).await?;
    }
    if let Some(on) = external_id {
        sqlx::query("SELECT crm.set_field_external_id($1::regclass, $2, $3)")
            .bind(obj.table())
            .bind(name)
            .bind(on)
            .execute(&mut *conn)
            .await?;
    }
    if let Some(on) = money {
        sqlx::query("SELECT crm.set_field_money($1::regclass, $2, $3)").bind(obj.table()).bind(name).bind(on).execute(conn).await?;
    }
    Ok(())
}

/// Отмечает поле для истории или снимает отметку. Отказы базы получают свои коды:
/// `not_trackable` — значение поля вычисляется, `history_limit` — отмечено уже 20 полей.
async fn set_field_history(conn: &mut PgConnection, obj: &ObjectMeta, name: &str, on: bool) -> Result<(), ApiError> {
    sqlx::query("SELECT crm.set_field_history($1::regclass, $2, $3)")
        .bind(obj.table())
        .bind(name)
        .bind(on)
        .execute(conn)
        .await
        .map_err(|e| {
            // Признак отказа — HINT из RAISE в crm.set_field_history, не текст сообщения.
            let hint = match &e {
                sqlx::Error::Database(db) => db.try_downcast_ref::<PgDatabaseError>().and_then(|p| p.hint()),
                _ => None,
            };
            let code = match hint {
                Some("not_trackable") => "not_trackable",
                Some("history_limit") => "history_limit",
                _ => return ApiError::from(e),
            };
            ApiError::bad_request(code, ApiError::from(e).message).with_field("track_history")
        })?;
    Ok(())
}

/// Отмечает поле для глобального поиска или снимает отметку. Отказ базы
/// `not_searchable` — поле не текст, системное или это Name (оно ищется всегда).
async fn set_field_searchable(conn: &mut PgConnection, obj: &ObjectMeta, name: &str, on: bool) -> Result<(), ApiError> {
    sqlx::query("SELECT crm.set_field_searchable($1::regclass, $2, $3)")
        .bind(obj.table())
        .bind(name)
        .bind(on)
        .execute(conn)
        .await
        .map_err(|e| {
            // Признак отказа — HINT из RAISE в crm.set_field_searchable.
            let hint = match &e {
                sqlx::Error::Database(db) => db.try_downcast_ref::<PgDatabaseError>().and_then(|p| p.hint()),
                _ => None,
            };
            match hint {
                Some("not_searchable") => {
                    ApiError::bad_request("not_searchable", ApiError::from(e).message).with_field("searchable")
                }
                _ => ApiError::from(e),
            }
        })?;
    Ok(())
}

/// `GET /api/objects/{object}/fields/{field}/usage` — где поле упоминается и что
/// мешает его удалить (`crm.field_usage`).
pub async fn field_usage(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, field)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let name = &field_of(&obj, &field)?.name;
    let mut usage: Value = sqlx::query_scalar("SELECT crm.field_usage($1::regclass, $2)")
        .bind(obj.table())
        .bind(name)
        .fetch_one(&mut *tx)
        .await?;
    language::reasons(&mut usage["blockers"]);
    tx.commit().await?;
    Ok(Json(usage))
}

/// `DELETE /api/objects/{object}/fields/{field}` — удаляет своё поле вместе со
/// значениями; формы и представления списков перестают его упоминать.
pub async fn delete_field(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, field)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let name = &field_of(&obj, &field)?.name;
    // Правка формул идёт по реестру: поле или объект не должны исчезнуть посреди неё.
    formula::lock(&mut tx).await?;
    sqlx::query("SELECT crm.drop_field($1::regclass, $2)")
        .bind(obj.table())
        .bind(name)
        .execute(&mut *tx)
        .await?;
    let described = describe(&mut tx, &user, &obj.name).await?;
    tx.commit().await?;
    Ok(Json(described))
}

#[derive(Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct PicklistValue {
    value: String,
    /// Подпись для пользователя; по умолчанию совпадает со значением.
    label: Option<String>,
    active: Option<bool>,
    default: Option<bool>,
    /// Только у статуса квоты: «клиент согласился» (`docs/subscriptions.md`). Не прислано — остаётся прежним.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    accepted: Option<bool>,
    /// Только у стадии сделки (`docs/sales-forecast.md`). Не прислано — остаётся прежним.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stage: Option<StageOutcome>,
}

/// Что стадия значит для прогноза. У закрытой вероятность и категория следуют из типа, прислать их нельзя.
#[derive(Deserialize, serde::Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum StageOutcome {
    Open { probability: u8, category: String },
    Won {},
    Lost {},
}

/// Категории, которые бывают у открытой сделки.
const OPEN_CATEGORIES: [&str; 4] = ["Pipeline", "Best Case", "Commit", "Omitted"];

impl PicklistValue {
    fn check_stage(&self) -> Result<(), ApiError> {
        let Some(StageOutcome::Open { probability, category }) = &self.stage else { return Ok(()) };
        if *probability > 100 {
            return Err(ApiError::bad_request("validation_failed", format!("the probability of \"{}\" must be between 0 and 100", self.value)));
        }
        if !OPEN_CATEGORIES.contains(&category.as_str()) {
            let message = format!("\"{category}\" is not a forecast category of an open stage: use {}", OPEN_CATEGORIES.join(", "));
            return Err(ApiError::bad_request("validation_failed", message));
        }
        Ok(())
    }
}

/// Заменяет весь список значений пиклиста; порядок в запросе — порядок показа.
/// Значения, которых нет в новом списке, удаляются вместе со своими зависимостями;
/// данные записей при этом не меняются.
pub async fn replace_picklist_values(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, field)): Path<(String, String)>,
    ApiJson(values): ApiJson<Vec<PicklistValue>>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    save_picklist_values(&mut tx, &obj, &field, &values).await?;
    let described = describe(&mut tx, &user, &obj.name).await?;
    tx.commit().await?;
    Ok(Json(described))
}

async fn save_picklist_values(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    field: &str,
    values: &[PicklistValue],
) -> Result<(), ApiError> {
    let mut seen = HashSet::new();
    for v in values {
        if v.value.trim().is_empty() {
            return Err(ApiError::bad_request("invalid_value", "picklist value cannot be empty"));
        }
        if !seen.insert(v.value.as_str()) {
            return Err(ApiError::bad_request(
                "duplicate_value",
                format!("picklist value \"{}\" is listed twice", v.value),
            ));
        }
    }

    let meta = field_of(obj, field)?;
    if !matches!(meta.field_type.as_str(), "picklist" | "multipicklist") {
        return Err(ApiError::bad_request(
            "not_a_picklist",
            format!("field \"{field}\" is not a picklist"),
        )
        .with_field(field));
    }

    if matches!((obj.name.as_str(), field), ("contracted_price", "currency") | ("product", "cost_currency") | ("app_user", "currency")) {
        // Копию списка ведёт база (0082).
        let message = "these are the currencies of price books: change the values of Currency in the settings of Price Book";
        return Err(ApiError::bad_request("validation_failed", message).with_field(field));
    }

    // Выключенное значение из списков тоже уходит.
    let kept = |value: &&str| values.iter().any(|v| v.value == *value && v.active != Some(false));
    let missing: Vec<&str> = crate::phone::kept_values(&obj.name, field).iter().copied().filter(|value| !kept(value)).collect();
    if !missing.is_empty() {
        let message = format!("the Phone panel sets these values, so they cannot be removed from the list or turned off: {}", missing.join(", "));
        return Err(ApiError::bad_request("validation_failed", message).with_field(field));
    }

    if (obj.name.as_str(), field) != ("quote", "status") && values.iter().any(|v| v.accepted == Some(true)) {
        return Err(ApiError::bad_request("validation_failed", "only a quote status can mean that the quote is accepted"));
    }

    let stages = (obj.name.as_str(), field) == (crate::forecast::DEAL, "stage");
    if !stages && values.iter().any(|v| v.stage.is_some()) {
        return Err(ApiError::bad_request("validation_failed", "only a stage of a deal has a probability"));
    }
    if stages {
        values.iter().try_for_each(PicklistValue::check_stage)?;
        // До правки: сделка, которая сохраняется сейчас, не должна остаться с прежним типом стадии.
        sqlx::query("SELECT crm.lock_deals_for_stages()").execute(&mut *conn).await?;
    }

    let rel = regclass_text(&obj.name);
    let payload = serde_json::to_value(values).expect("picklist values serialize to JSON");
    sqlx::query(
        "DELETE FROM crm.picklist_value
          WHERE object_rel = $1::regclass AND column_name = $2
            AND value NOT IN (SELECT e->>'value' FROM jsonb_array_elements($3) AS e)",
    )
    .bind(&rel)
    .bind(field)
    .bind(&payload)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO crm.picklist_value AS pv
                (object_rel, column_name, value, label, sort_order, is_active, is_default, is_accepted)
         SELECT $1::regclass, $2, x.e->>'value',
                coalesce(nullif(btrim(x.e->>'label'), ''), x.e->>'value'),
                x.ord::integer,
                coalesce((x.e->>'active')::boolean, true),
                coalesce((x.e->>'default')::boolean, false),
                coalesce((x.e->>'accepted')::boolean,
                         (SELECT o.is_accepted FROM crm.picklist_value o
                           WHERE o.object_rel = $1::regclass AND o.column_name = $2 AND o.value = x.e->>'value'), false)
           FROM jsonb_array_elements($3) WITH ORDINALITY AS x (e, ord)
         ON CONFLICT (object_rel, column_name, value) DO UPDATE
            SET label = excluded.label, sort_order = excluded.sort_order,
                is_active = excluded.is_active, is_default = excluded.is_default,
                is_accepted = excluded.is_accepted",
    )
    .bind(&rel)
    .bind(field)
    .bind(&payload)
    .execute(&mut *conn)
    .await?;
    sqlx::query("SELECT crm.check_picklist_values($1::regclass, $2)").bind(&rel).bind(field).execute(&mut *conn).await?;
    if stages {
        // Стадия, которую не настраивали, приходит открытой, с нулём и Pipeline: пока это так, её и хранят без настройки.
        let first: Vec<String> = sqlx::query_scalar(
            "WITH sent AS (
                 SELECT e->>'value' AS value, e->'stage'->>'type' AS type, (e->'stage'->>'probability')::numeric AS probability, e->'stage'->>'category' AS category
                   FROM jsonb_array_elements($1) AS e WHERE e ? 'stage'
             ), changed AS (
                 SELECT v.value, v.stage_type IS NULL AND s.type = 'open' AND (s.probability, s.category) <> (0, 'Pipeline') AS first,
                        s.type, s.probability, s.category
                   FROM sent s JOIN crm.picklist_value v
                     ON v.object_rel = 'crm.opportunity'::regclass AND v.column_name = 'stage' AND v.value = s.value
             ), saved AS (
                 UPDATE crm.picklist_value v
                    SET (stage_type, probability, forecast_category) = (
                            SELECT CASE WHEN set THEN c.type END,
                                   CASE c.type WHEN 'won' THEN 100 WHEN 'lost' THEN 0 ELSE CASE WHEN set THEN c.probability END END,
                                   CASE c.type WHEN 'won' THEN 'Closed' WHEN 'lost' THEN 'Omitted' ELSE CASE WHEN set THEN c.category END END
                              FROM (SELECT v.stage_type IS NOT NULL OR c.type <> 'open' OR (c.probability, c.category) <> (0, 'Pipeline')) AS x (set))
                   FROM changed c
                  WHERE v.object_rel = 'crm.opportunity'::regclass AND v.column_name = 'stage' AND v.value = c.value
             )
             SELECT value FROM changed WHERE first",
        )
        .bind(&payload)
        .fetch_all(&mut *conn)
        .await?;
        sqlx::query("SELECT crm.apply_stage_types($1)").bind(&first).execute(conn).await?;
    }
    Ok(())
}
