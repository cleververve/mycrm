//! Условие подписки на флоу (MC-74, `docs/flows.md`): формат и смысл — как у правил проверки ([`crate::rules`]), но записи берутся не
//! из базы, а такими, какими они вот-вот запишутся или были в конце своей транзакции. Записи за ссылками — из базы.
//! Так же до записи проверяются и сами правила ([`crate::rules::failures_before`]).

use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::Access;
use crate::error::ApiError;
use crate::filter::{Filter, Moment, Saving};
use crate::formula;
use crate::meta::ObjectMeta;
use crate::source::{Source, unsaved_rows};

/// Признаки, которых у флоу не узнать: их считают только при сохранении.
pub(crate) const RULES_ONLY: [&str; 3] = ["needs_approval", "invoiced", "pack_used"];

/// `$1` — записи, `$2` — их прежние значения, `null` у новой.
fn saving(moment: Moment) -> Saving {
    Saving { old: "o".to_string(), is_new: "(jsonb_typeof(x.item) = 'null')".to_string(), facts: "x.item".to_string(), moment }
}

/// Проверяет условие при сохранении подписки: негодное иначе обнаружилось бы у каждой записи объекта.
pub async fn check(conn: &mut PgConnection, access: &Access, obj: &ObjectMeta, condition: &Value) -> Result<(), ApiError> {
    let wrong = |error: ApiError| if error.field.is_some() { error } else { error.with_field("condition") };
    let filter = Filter::conditions_from_json(condition.clone()).map_err(wrong)?;
    if filter.is_empty() {
        return Err(ApiError::bad_request("validation_failed", "add at least one condition").with_field("condition"));
    }
    if filter.asks(&RULES_ONLY) {
        let message = "invalid filter: only validation rules ask whether a record needs approval, is invoiced or its pack is used";
        return Err(ApiError::bad_request("invalid_filter", message).with_field("condition"));
    }
    let mut source = Source::new(obj, access);
    for field in filter.fields() {
        source.connect(conn, field).await?;
    }
    filter.to_rule_sql(&source, "UTC", &mut Vec::new(), &saving(Moment::Save)).map_err(wrong)?;
    filter.check_values(&source).map_err(wrong)
}

/// Каким из записей подходит условие, в том же порядке; остальное — как у [`fulfilled`].
#[allow(clippy::too_many_arguments)]
pub async fn matching(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    condition: &Value,
    moment: Moment,
    time_zone: &str,
    records: String,
    old: String,
) -> Result<Vec<bool>, ApiError> {
    let filter = Filter::conditions_from_json(condition.clone())?;
    let found = fulfilled(conn, access, obj, &[&filter], moment, time_zone, records, old).await?;
    Ok(found.iter().map(|conditions| !conditions.is_empty()).collect())
}

/// Номера условий, которым подходит каждая из записей. `records` и `old` — массивы JSON одной длины: все колонки таблицы и
/// прежние значения или `null`; формулы считаются здесь и у тех, и у других. Ошибка базы обрывает транзакцию: звать в точке сохранения.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fulfilled(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    conditions: &[&Filter],
    moment: Moment,
    time_zone: &str,
    records: String,
    old: String,
) -> Result<Vec<Vec<i32>>, ApiError> {
    let mut source = Source::new(obj, access).over("saved").with_saved_parents();
    for field in conditions.iter().flat_map(|condition| condition.fields()) {
        source.connect(conn, field).await?;
    }
    let mut binds = vec![records, old];
    let mut checks = Vec::with_capacity(conditions.len());
    for (index, condition) in conditions.iter().enumerate() {
        let sql = condition.to_rule_sql(&source, time_zone, &mut binds, &saving(moment))?;
        checks.push(format!("CASE WHEN coalesce({sql}, false) THEN {index} END"));
    }
    // В прежних значениях события формул нет: его пишет триггер таблицы.
    let formulas = formula::values(conn, &obj.name).await?.unwrap_or_else(|| "'{}'::jsonb".to_string());
    let sql = format!(
        "WITH saved AS MATERIALIZED ({})
         SELECT array_remove(ARRAY[{}]::int[], NULL)
           FROM {} JOIN jsonb_array_elements($2::jsonb) WITH ORDINALITY AS x (item, n) ON x.n = t.\"$n\"
          CROSS JOIN LATERAL (SELECT f.* FROM jsonb_populate_record(NULL::{}, coalesce(nullif(x.item, 'null'::jsonb), '{{}}'::jsonb)) t
                               CROSS JOIN LATERAL jsonb_populate_record(t, {formulas}) f) o
          ORDER BY x.n",
        unsaved_rows(conn, obj).await?,
        checks.join(", "),
        source.from_sql(),
        obj.view()
    );
    let mut query = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false);
    for value in &binds {
        query = query.bind(value);
    }
    Ok(query.fetch_all(conn).await?)
}
