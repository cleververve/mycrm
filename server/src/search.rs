//! Глобальный поиск (MC-7, `docs/global-search.md`): подстрока без учёта
//! регистра в Name и в полях, отмеченных «Searchable», по всем объектам, записи
//! которых пользователь вправе читать; поля, скрытые от него правами на поля, не
//! участвуют. Ускоряют поиск индексы `pg_trgm` (миграция `0024`).

use axum::Json;
use axum::extract::{Query, State};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::ApiError;
use crate::language;
use crate::meta::{load_object, quote_ident, view_name};
use crate::records::page_bounds_within;
use crate::{AppState, begin_as};

const DEFAULT_LIMIT: i64 = 5;
const MAX_LIMIT: i64 = 50;
/// Короче (без пробелов) запрос не ищется.
const MIN_CHARS: usize = 2;
/// Слова сверх этого числа отбрасываются.
const MAX_WORDS: usize = 10;
/// Столько символов значения поля попадает в `match`.
const MATCH_CHARS: i32 = 200;
/// Запрос длиннее (в символах) обрезается до разбора на слова.
const MAX_QUERY_CHARS: usize = 200;

#[derive(Deserialize)]
pub struct SearchParams {
    q: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
    /// Искать только в этом объекте («Show more» на странице результатов).
    object: Option<String>,
}

/// Объект, в котором ищется: подпись и отмеченные поля в порядке колонок.
#[derive(sqlx::FromRow)]
struct Searched {
    name: String,
    label: String,
    columns: Vec<String>,
    labels: Vec<String>,
}

/// Объекты из реестра в порядке навигации (как `GET /api/objects`); с `only` — один.
async fn searched_objects(conn: &mut PgConnection, only: Option<&str>) -> Result<Vec<Searched>, ApiError> {
    Ok(sqlx::query_as(
        "SELECT c.relname::text AS name, o.label,
                coalesce(array_agg(f.column_name ORDER BY a.attnum, f.column_name)
                         FILTER (WHERE f.column_name IS NOT NULL), '{}') AS columns,
                coalesce(array_agg(f.label ORDER BY a.attnum, f.column_name)
                         FILTER (WHERE f.column_name IS NOT NULL), '{}') AS labels
           FROM crm.object_type o
           JOIN pg_class c ON c.oid = o.rel
           JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'crm'
           LEFT JOIN crm.field f ON f.object_rel = o.rel AND f.is_searchable
           LEFT JOIN pg_attribute a ON a.attrelid = f.object_rel AND a.attname = f.column_name AND NOT a.attisdropped
          WHERE $1::text IS NULL OR c.relname = $1
          GROUP BY o.rel, c.relname, o.label
          ORDER BY o.label, c.relname",
    )
    .bind(only)
    .fetch_all(conn)
    .await?)
}

/// Значение для ILIKE: `%`, `_` и `\` запроса — буквально.
pub(crate) fn escape_like(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '%' | '_' | '\\') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}

/// Одна группа ответа — найденное в объекте, или `None`, если не нашлось ничего.
/// Параметры запроса: `$1` — «Name начинается с запроса», `$2…` — по слову.
async fn search_object(
    conn: &mut PgConnection,
    access: &Access,
    object: &Searched,
    patterns: &[String],
    limit: i64,
    offset: i64,
) -> Result<Option<Value>, ApiError> {
    let words = 2..patterns.len() + 1;
    // Продукт находят и по его названию на языке пользователя.
    let name = language::name_column(&object.name);
    let has = |column: &str, n: usize| {
        let own = format!("t.{} ILIKE ${n}", quote_ident(column));
        match if column == "name" { language::renamed(&object.name, |text| format!("{text} ILIKE ${n}")) } else { None } {
            Some(renamed) => format!("({own} OR {renamed})"),
            None => own,
        }
    };
    // Каждое слово — хотя бы в одном участвующем поле.
    let found = words
        .clone()
        .map(|n| {
            let mut fields = vec![has("name", n)];
            fields.extend(object.columns.iter().map(|c| has(c, n)));
            format!("({})", fields.join(" OR "))
        })
        .collect::<Vec<_>>()
        .join(" AND ");
    let all_in_name = words.clone().map(|n| has("name", n)).collect::<Vec<_>>().join(" AND ");
    // Индекс первого отмеченного поля, где нашлось слово, которого нет в Name;
    // считается только для строк страницы.
    let mut match_index = String::new();
    let mut match_value = String::new();
    for (i, column) in object.columns.iter().enumerate() {
        let condition = words
            .clone()
            .map(|n| format!("({} AND NOT {})", has(column, n), has("name", n)))
            .collect::<Vec<_>>()
            .join(" OR ");
        match_index.push_str(&format!(" WHEN {condition} THEN {i}"));
        match_value.push_str(&format!(" WHEN {i} THEN left(t.{}, {MATCH_CHARS})", quote_ident(column)));
    }
    let (match_index, match_value) = if object.columns.is_empty() {
        ("NULL::integer".to_string(), "NULL::text".to_string())
    } else {
        (
            format!("CASE WHEN {all_in_name} THEN NULL{match_index} END"),
            format!("CASE m.i{match_value} END"),
        )
    };
    let view = view_name(&object.name);
    let condition = access.condition(&object.name, Action::Read);
    // Найденные считаются один раз и хранят только ключи сортировки; поля
    // совпадения — лишь у строк страницы.
    let sql = format!(
        "WITH hits AS MATERIALIZED (
             SELECT t.id, t.last_modified_date,
                    CASE WHEN t.name ILIKE $1 THEN 0 WHEN {all_in_name} THEN 1 ELSE 2 END AS rank
               FROM {view} t
              WHERE {condition} AND {found}),
         page AS (SELECT * FROM hits ORDER BY rank, last_modified_date DESC, id LIMIT {limit} OFFSET {offset})
         SELECT (SELECT count(*) FROM hits),
                coalesce((SELECT jsonb_agg(jsonb_build_array(t.id, {name}, m.i, {match_value})
                                           ORDER BY p.rank, p.last_modified_date DESC, p.id)
                            FROM page p
                            JOIN {view} t ON t.id = p.id
                           CROSS JOIN LATERAL (SELECT {match_index} AS i) m), '[]'::jsonb)"
    );
    let mut query = sqlx::query_as::<_, (i64, Value)>(AssertSqlSafe(sql)).persistent(false);
    for pattern in patterns {
        query = query.bind(pattern);
    }
    let (total, rows) = query.fetch_one(conn).await?;
    if total == 0 {
        return Ok(None);
    }
    let records: Vec<Value> = rows
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .map(|row| {
            let matched = row[2].as_u64().and_then(|i| usize::try_from(i).ok()).map_or(Value::Null, |i| {
                json!({ "field": object.columns[i], "label": object.labels[i], "value": row[3] })
            });
            json!({ "id": row[0], "name": row[1], "match": matched })
        })
        .collect();
    Ok(Some(json!({ "object": object.name, "label": object.label, "total": total, "records": records })))
}

/// `GET /api/search?q&limit&offset&object` — найденные записи по объектам:
/// `{"q", "groups": [{"object", "label", "total", "records": [{"id", "name",
/// "match": null | {"field", "label", "value"}}]}]}`. Группы — только где что-то
/// нашлось, в порядке навигации; объекты без права Read пропускаются, а с
/// `object` такой объект — `403 forbidden`.
pub async fn search(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(params): Query<SearchParams>,
) -> Result<Json<Value>, ApiError> {
    let (limit, offset) = page_bounds_within(params.limit, params.offset, DEFAULT_LIMIT, MAX_LIMIT)?;
    let q = params.q.unwrap_or_default();
    let cut = q.char_indices().nth(MAX_QUERY_CHARS).map_or(q.len(), |(i, _)| i);
    let words: Vec<&str> = q[..cut].split_whitespace().take(MAX_WORDS).collect();

    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let only = match params.object.as_deref() {
        Some(object) => {
            let obj = load_object(&mut tx, object).await?;
            access.require(&obj.name, Action::Read)?;
            Some(obj.name)
        }
        None => None,
    };
    if words.iter().map(|w| w.chars().count()).sum::<usize>() < MIN_CHARS {
        tx.commit().await?;
        return Ok(Json(json!({ "q": q, "groups": [] })));
    }

    let mut patterns = vec![format!("{}%", escape_like(&words.join(" ")))];
    patterns.extend(words.iter().map(|w| format!("%{}%", escape_like(w))));
    let mut groups = Vec::new();
    for mut object in searched_objects(&mut tx, only.as_deref()).await? {
        if !access.can(&object.name, Action::Read) {
            continue;
        }
        // Поле, скрытое от пользователя, в поиске не участвует: ни в отборе, ни в ранге, ни в `match`.
        let shown: Vec<bool> = object.columns.iter().map(|c| !access.field_hidden(&object.name, c)).collect();
        let mut keep = shown.iter().copied();
        object.columns.retain(|_| keep.next().unwrap_or(false));
        let mut keep = shown.iter().copied();
        object.labels.retain(|_| keep.next().unwrap_or(false));
        object.label = language::object(&object.name, &object.label);
        for (column, label) in object.columns.iter().zip(&mut object.labels) {
            *label = language::field(&object.name, column, label);
        }
        if let Some(group) = search_object(&mut tx, &access, &object, &patterns, limit, offset).await? {
            groups.push(group);
        }
    }
    tx.commit().await?;
    Ok(Json(json!({ "q": q, "groups": groups })))
}
