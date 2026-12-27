//! Настройка языков и переводов (MC-67, контракт — `docs/translations.md`): какие языки есть, что переведено, свои надписи. Сам перевод
//! ответов — в [`crate::language`].

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action, Saving};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::language::{self, ENGLISH};
use crate::meta::load_object;
use crate::records::{require_record, require_visible};
use crate::{AppState, begin_as};

/// Тексты самой CRM: `[интерфейс, сообщения сервера, слова документов]`.
const CATALOGS: [(&str, &str); 3] = [
    ("interface", include_str!("../../locale/interface.json")),
    ("message", include_str!("../../locale/messages.json")),
    ("document", include_str!("../../locale/documents.json")),
];
const MAX_ITEMS: usize = 5000;
const PAGE: usize = 200;

fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message).with_field(field)
}

// ---------------------------------------------------------------------------
// Языки
// ---------------------------------------------------------------------------

/// `GET /api/language` — язык страницы: `{"code", "locale", "direction", "texts"}`. Вошедшему — его, а без него и до входа — язык
/// компании; `texts` — тексты интерфейса, которые перевёл администратор, только вошедшему.
pub async fn mine(State(state): State<AppState>, user: Result<CurrentUser, ApiError>) -> Result<Json<Value>, ApiError> {
    let user = user.ok().map(|user| user.id);
    let answer: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object('code', l.code, 'locale', l.locale, 'direction', l.direction,
                    'texts', (SELECT coalesce(jsonb_object_agg(t.part, t.text), '{}') FROM crm.translation t
                               WHERE t.language = l.code AND t.kind = 'interface' AND $1::text IS NOT NULL))
           FROM crm.language l
          WHERE l.code = coalesce((SELECT o.code FROM crm.app_user u JOIN crm.language o ON o.code = u.language AND o.is_active WHERE u.id = $1),
                                  (SELECT company_language FROM crm.language_settings))",
    )
    .bind(&user)
    .fetch_one(&state.db)
    .await?;
    Ok(Json(answer))
}

async fn languages(conn: &mut PgConnection, user: &CurrentUser) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT jsonb_build_object(
                    'company', (SELECT company_language FROM crm.language_settings),
                    'own', (SELECT language FROM crm.app_user WHERE id = $1),
                    'languages', (SELECT jsonb_agg(jsonb_build_object('code', code, 'name', name, 'locale', locale, 'direction', direction, 'active', is_active)
                                                   ORDER BY sort_order, name) FROM crm.language))",
    )
    .bind(&user.id)
    .fetch_one(conn)
    .await?)
}

/// `GET /api/languages` — `{"company", "own", "languages": [{"code", "name", "locale", "direction", "active"}]}`.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    Ok(Json(languages(&mut tx, &user).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Chosen {
    language: Option<String>,
}

/// Язык из списка, на который можно перейти.
async fn check_active(conn: &mut PgConnection, code: &str) -> Result<(), ApiError> {
    let active: Option<bool> =
        sqlx::query_scalar("SELECT is_active FROM crm.language WHERE code = $1 FOR SHARE").bind(code).fetch_optional(conn).await?;
    match active {
        Some(true) => Ok(()),
        Some(false) => Err(invalid(format!("the language \"{code}\" is not active"), "language")),
        None => Err(invalid(format!("there is no language \"{code}\""), "language")),
    }
}

/// `PUT /api/me/language` — `{"language": "uk"}`, `null` — язык компании.
pub async fn set_own(State(state): State<AppState>, user: CurrentUser, ApiJson(body): ApiJson<Chosen>) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    if let Some(code) = &body.language {
        check_active(&mut tx, code).await?;
    }
    sqlx::query("UPDATE crm.app_user SET language = $2 WHERE id = $1 AND language IS DISTINCT FROM $2")
        .bind(&user.id)
        .bind(&body.language)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `PUT /api/languages/company` — язык тех, кто своего не выбрал, и документов клиентов без языка; только администратор.
pub async fn set_company(State(state): State<AppState>, user: CurrentUser, ApiJson(body): ApiJson<Chosen>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let code = body.language.ok_or_else(|| invalid("choose a language", "language"))?;
    check_active(&mut tx, &code).await?;
    sqlx::query("UPDATE crm.language_settings SET company_language = $1 WHERE company_language <> $1").bind(&code).execute(&mut *tx).await?;
    let answer = languages(&mut tx, &user).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LanguageBody {
    name: String,
    #[serde(default)]
    locale: Option<String>,
    #[serde(default)]
    direction: Direction,
    active: bool,
}

#[derive(Deserialize, Clone, Copy, Default)]
#[serde(rename_all = "snake_case")]
enum Direction {
    #[default]
    Ltr,
    Rtl,
}

/// `PUT /api/languages/{code}` — добавляет язык или меняет его; только администратор.
pub async fn save(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(code): Path<String>,
    ApiJson(body): ApiJson<LanguageBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let name = body.name.trim();
    if !(1..=60).contains(&name.chars().count()) {
        return Err(invalid("the name must have 1 to 60 characters", "name"));
    }
    let is_tag = |text: &str| text.split('-').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric()));
    let mut parts = code.split('-');
    let base = parts.next().unwrap_or_default();
    if !(2..=3).contains(&base.len()) || !base.bytes().all(|b| b.is_ascii_lowercase()) || code.len() > 20 || !parts.all(|p| (2..=8).contains(&p.len()) && is_tag(p)) {
        return Err(invalid("a language code looks like \"de\" or \"pt-BR\"", "code"));
    }
    let locale = body.locale.as_deref().map(str::trim).filter(|locale| !locale.is_empty());
    if locale.is_some_and(|locale| locale.len() > 60 || !is_tag(locale)) {
        return Err(invalid("a format looks like \"de-DE\"", "locale"));
    }
    if code == ENGLISH && !body.active {
        return Err(invalid("English is the language CRM is written in and stays active", "active"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    sqlx::query(
        "INSERT INTO crm.language (code, name, locale, direction, is_active, sort_order)
         VALUES ($1, $2, $3, $4, $5, (SELECT coalesce(max(sort_order), 0) + 1 FROM crm.language))
             ON CONFLICT (code) DO UPDATE SET name = excluded.name, locale = excluded.locale, direction = excluded.direction, is_active = excluded.is_active",
    )
    .bind(&code)
    .bind(name)
    .bind(locale)
    .bind(match body.direction { Direction::Ltr => "ltr", Direction::Rtl => "rtl" })
    .bind(body.active)
    .execute(&mut *tx)
    .await?;
    let answer = languages(&mut tx, &user).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

/// `DELETE /api/languages/{code}` — вместе с переводами администратора; только он сам. Языка, выбранного у записей, не удалить.
pub async fn delete(State(state): State<AppState>, user: CurrentUser, Path(code): Path<String>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let gone = sqlx::query("DELETE FROM crm.language WHERE code = $1").bind(&code).execute(&mut *tx).await?.rows_affected();
    if gone == 0 {
        return Err(ApiError::not_found(format!("there is no language \"{code}\"")));
    }
    let answer = languages(&mut tx, &user).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

// ---------------------------------------------------------------------------
// Что переводится и что переведено
// ---------------------------------------------------------------------------

/// Одно место с текстом. `place` — где человек его увидит.
#[derive(Serialize, sqlx::FromRow, Clone)]
struct Item {
    kind: String,
    owner: String,
    part: String,
    source: String,
    place: String,
}

pub const SETUP_ITEMS: &str = "
    SELECT 'object' AS kind, c.relname::text AS owner, 'label' AS part, o.label AS source, o.label AS place, 1 AS n, o.label AS a, 0 AS b
      FROM crm.object_type o JOIN pg_class c ON c.oid = o.rel
    UNION ALL
    SELECT 'field', c.relname || '.' || f.column_name, 'label', f.label, o.label || ' › ' || f.label, 2, o.label, 0
      FROM crm.field f JOIN crm.object_type o ON o.rel = f.object_rel JOIN pg_class c ON c.oid = o.rel
    UNION ALL
    SELECT 'value', c.relname || '.' || v.column_name, v.value, v.label, o.label || ' › ' || f.label || ' › ' || v.label, 3, o.label || f.label, v.sort_order
      FROM crm.picklist_value v JOIN crm.field f ON f.object_rel = v.object_rel AND f.column_name = v.column_name
      JOIN crm.object_type o ON o.rel = v.object_rel JOIN pg_class c ON c.oid = o.rel
     -- Язык и валюта называют себя сами.
     WHERE NOT (v.column_name = 'language' AND c.relname IN ('app_user', 'account', 'quote')
                OR v.column_name IN ('currency', 'cost_currency') AND v.label = v.value AND v.value ~ '^[A-Z]{3}$')
    UNION ALL
    SELECT DISTINCT 'section', c.relname::text, s.label #>> '{}', s.label #>> '{}', o.label || ' › form', 4, o.label, 0
      FROM crm.record_layout l JOIN crm.object_type o ON o.rel = l.object_rel JOIN pg_class c ON c.oid = o.rel
     CROSS JOIN LATERAL jsonb_path_query(l.page, 'strict $.**.label ? (@.type() == \"string\")', silent => true) AS s (label)
    UNION ALL
    SELECT DISTINCT 'section', coalesce(h.app_id::text, ''), s.label #>> '{}', s.label #>> '{}', coalesce(a.label || ' › ', '') || 'Home', 5, a.label, 0
      FROM crm.home_page h LEFT JOIN crm.app a ON a.id = h.app_id
     CROSS JOIN LATERAL jsonb_path_query(h.page, 'strict $.**.label ? (@.type() == \"string\")', silent => true) AS s (label)
    UNION ALL
    SELECT 'app', id::text, 'label', label, 'App › ' || label, 6, label, 0 FROM crm.app
    UNION ALL
    SELECT 'activity', key, 'label', label, 'Activity type › ' || label, 7, label, 0 FROM crm.activity_kind
    UNION ALL
    SELECT 'rule', r.id::text, 'message', r.message, o.label || ' › rule › ' || r.label, 8, o.label || r.label, 0
      FROM crm.validation_rule r JOIN crm.object_type o ON o.rel = r.object_rel
    UNION ALL
    SELECT 'template', t.id::text, p.part, p.source, 'Document template › ' || t.label || ' › ' || p.part, 9, t.label, 0
      FROM crm.quote_template t CROSS JOIN LATERAL (VALUES ('seller', t.seller), ('terms', t.terms), ('email_subject', t.email_subject), ('email_body', t.email_body),
                ('reminder_1_subject', t.reminders #>> '{0,subject}'), ('reminder_1_body', t.reminders #>> '{0,body}'), ('reminder_2_subject', t.reminders #>> '{1,subject}'),
                ('reminder_2_body', t.reminders #>> '{1,body}'), ('reminder_3_subject', t.reminders #>> '{2,subject}'), ('reminder_3_body', t.reminders #>> '{2,body}')) AS p (part, source) WHERE btrim(p.source) <> ''
    UNION ALL
    SELECT 'label', name, 'value', value, coalesce(description, name), 10, name, 0 FROM crm.custom_label";

/// Всё, что переводится, и в каком порядке это показать.
async fn inventory(conn: &mut PgConnection, kinds: &HashSet<&str>) -> Result<Vec<Item>, ApiError> {
    let wanted = |kind: &str| kinds.is_empty() || kinds.contains(kind);
    let mut parts = vec![SETUP_ITEMS.to_string()];
    for (object, columns) in language::RECORD_COLUMNS {
        for (n, column) in columns.iter().enumerate() {
            parts.push(format!(
                "SELECT 'record', t.id::text, '{column}', t.{column}, o.label || ' › ' || t.name || ' › ' || f.label, 11, o.label || lower(t.name) || t.id, {n}
                   FROM crm.{object} t JOIN crm.object_type o ON o.rel = 'crm.{object}'::regclass JOIN crm.field f ON f.object_rel = o.rel AND f.column_name = '{column}'
                  WHERE NOT t.is_deleted AND btrim(t.{column}) <> ''"
            ));
        }
    }
    let sql = format!(
        "SELECT kind, owner, part, source, place FROM ({}) x WHERE $1::text[] = '{{}}' OR kind = ANY ($1) ORDER BY n, a, b, part",
        parts.join(" UNION ALL ")
    );
    let names: Vec<&str> = kinds.iter().copied().collect();
    let mut items: Vec<Item> = sqlx::query_as(AssertSqlSafe(sql)).bind(names).fetch_all(conn).await?;
    for (kind, texts) in catalogs().iter().filter(|(kind, _)| wanted(kind)) {
        items.extend(texts.iter().map(|text| {
            // `контекст|текст`: переводят текст, а контекст говорит, где он стоит.
            let (place, source) = text.split_once('|').unwrap_or(("", text));
            Item { kind: kind.to_string(), owner: String::new(), part: text.clone(), source: source.to_string(), place: place.to_string() }
        }));
    }
    Ok(items)
}

fn catalogs() -> &'static [(&'static str, Vec<String>)] {
    static ALL: OnceLock<Vec<(&'static str, Vec<String>)>> = OnceLock::new();
    ALL.get_or_init(|| CATALOGS.iter().map(|(kind, file)| (*kind, serde_json::from_str(file).expect("a catalog is a list of texts"))).collect())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Search {
    /// Виды через запятую; без него — все.
    #[serde(default)]
    kind: String,
    /// `missing` — без перевода, `outdated` — исходный текст с тех пор изменили, `own` — переведённые администратором.
    #[serde(default)]
    state: Option<Wanted>,
    /// Искать в исходном тексте, переводе и месте.
    #[serde(default)]
    q: String,
    #[serde(default)]
    offset: usize,
    /// `0` — всё сразу, для выгрузки.
    limit: Option<usize>,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Wanted {
    Missing,
    Outdated,
    Own,
}

type Own = HashMap<(String, String, String), (String, String)>;

async fn own(conn: &mut PgConnection, code: &str) -> Result<Own, ApiError> {
    let rows: Vec<(String, String, String, String, String)> =
        sqlx::query_as("SELECT kind, owner, part, source, text FROM crm.translation WHERE language = $1").bind(code).fetch_all(conn).await?;
    Ok(rows.into_iter().map(|(kind, owner, part, source, text)| ((kind, owner, part), (source, text))).collect())
}

/// `GET /api/translations/{code}?kind=&state=&q=&offset=&limit=` — `{"items": [{"kind", "owner", "part", "source", "place", "text", "shipped",
/// "outdated"}], "total", "counts": {"<вид>": {"total", "missing", "outdated"}}}`: `text` — перевод администратора, `shipped` — из
/// поставки. Только администратор.
pub async fn items(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(code): Path<String>,
    Query(search): Query<Search>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_language(&mut tx, &code).await?;
    let kinds: HashSet<&str> = search.kind.split(',').filter(|kind| !kind.is_empty()).collect();
    let mut all = inventory(&mut tx, &HashSet::new()).await?;
    if code == ENGLISH {
        all.retain(|item| item.kind == "interface");
    }
    let own = own(&mut tx, &code).await?;
    drop(tx);
    let q = search.q.trim().to_lowercase();
    let mut counts: BTreeMap<String, [usize; 3]> = BTreeMap::new();
    let mut found = Vec::new();
    for item in all {
        let mine = own.get(&(item.kind.clone(), item.owner.clone(), item.part.clone()));
        let shipped = language::shipped_text(&code, &item.kind, &item.owner, &item.part, &item.source);
        let missing = code != ENGLISH && mine.is_none() && shipped.is_none();
        let outdated = mine.is_some_and(|(source, _)| *source != item.source);
        let count = counts.entry(item.kind.clone()).or_default();
        count[0] += 1;
        count[1] += usize::from(missing);
        count[2] += usize::from(outdated);
        let text = mine.map(|(_, text)| text.as_str());
        let asked = (kinds.is_empty() || kinds.contains(item.kind.as_str()))
            && match search.state {
                None => true,
                Some(Wanted::Missing) => missing,
                Some(Wanted::Outdated) => outdated,
                Some(Wanted::Own) => mine.is_some(),
            }
            && (q.is_empty() || [Some(item.source.as_str()), Some(&item.place), text, shipped].into_iter().flatten().any(|t| t.to_lowercase().contains(&q)));
        if asked {
            let mut shown = json!(item);
            shown["text"] = json!(text);
            shown["shipped"] = json!(shipped);
            shown["outdated"] = json!(outdated);
            found.push(shown);
        }
    }
    let total = found.len();
    let limit = match search.limit { Some(0) => total, limit => limit.unwrap_or(PAGE) };
    let page: Vec<Value> = found.into_iter().skip(search.offset).take(limit).collect();
    let counts: BTreeMap<String, Value> =
        counts.into_iter().map(|(kind, [total, missing, outdated])| (kind, json!({ "total": total, "missing": missing, "outdated": outdated }))).collect();
    Ok(Json(json!({ "items": page, "total": total, "counts": counts })))
}

async fn require_language(conn: &mut PgConnection, code: &str) -> Result<(), ApiError> {
    let known: Option<i32> = sqlx::query_scalar("SELECT 1 FROM crm.language WHERE code = $1 FOR KEY SHARE").bind(code).fetch_optional(conn).await?;
    known.map(drop).ok_or_else(|| ApiError::not_found(format!("there is no language \"{code}\"")))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Changes {
    items: Vec<Change>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    kind: String,
    #[serde(default)]
    owner: String,
    part: String,
    /// Пусто или `null` — убрать свой перевод.
    text: Option<String>,
}

/// Подстановки и теги текста: `{name}`, `{count, plural, …}`, `<b>`. Без них перевод потеряет имя или число.
fn placeholders(text: &str) -> HashSet<String> {
    let mut found = HashSet::new();
    for (i, open) in text.char_indices().filter(|(_, c)| matches!(c, '{' | '<')) {
        let rest = &text[i + 1..];
        let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(rest.len());
        let name = &rest[..end];
        match (open, rest[end..].chars().next()) {
            ('{', Some('}' | ',')) if !name.is_empty() => found.insert(name.to_string()),
            ('<', Some('>')) if !name.is_empty() => found.insert(format!("<{name}>")),
            _ => false,
        };
    }
    // `{count, plural, one {day}}` — «day» внутри формы числа словом и остаётся.
    let forms: HashSet<String> = if text.contains(", plural,") { words_in_forms(text) } else { HashSet::new() };
    found.retain(|name| !forms.contains(name));
    found
}

/// Слова, которые стоят в скобках сразу после названия формы числа.
fn words_in_forms(text: &str) -> HashSet<String> {
    const FORMS: [&str; 6] = ["zero {", "one {", "two {", "few {", "many {", "other {"];
    let inside = FORMS.iter().flat_map(|form| text.match_indices(form).map(|(i, form)| &text[i + form.len()..]));
    inside.filter_map(|rest| rest.split_once('}')).map(|(word, _)| word.to_string()).collect()
}

fn check_text(source: &str, text: &str, part: &str) -> Result<(), String> {
    let (wanted, given) = (placeholders(source), placeholders(text));
    let list = |names: std::collections::hash_set::Difference<'_, String, _>| -> Option<String> { names.min().cloned() };
    if let Some(name) = list(wanted.difference(&given)) {
        return Err(format!("the translation lost {}", shown_placeholder(&name)));
    }
    if let Some(name) = list(given.difference(&wanted)) {
        return Err(format!("the translation names {}, which the text does not have", shown_placeholder(&name)));
    }
    if part == "options" && language::lines(source).len() != language::lines(text).len() {
        return Err(format!("the list has {} values: write one translation per line, in the same order", language::lines(source).len()));
    }
    if text.chars().count() > 20_000 {
        return Err("the translation is too long".to_string());
    }
    Ok(())
}

fn shown_placeholder(name: &str) -> String {
    if name.starts_with('<') { name.to_string() } else { format!("{{{name}}}") }
}

/// `PUT /api/translations/{code}` — `{"items": [{"kind", "owner", "part", "text"}]}`: всё или ничего; пустой `text` убирает перевод.
/// Ответ: `{"saved", "removed"}`. Только администратор.
pub async fn change(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(code): Path<String>,
    ApiJson(body): ApiJson<Changes>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    if body.items.is_empty() || body.items.len() > MAX_ITEMS {
        return Err(ApiError::bad_request("invalid_body", format!("send from 1 to {MAX_ITEMS} translations per request")));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_language(&mut tx, &code).await?;
    let kinds: HashSet<&str> = body.items.iter().map(|item| item.kind.as_str()).collect();
    let known: HashMap<(String, String, String), Item> =
        inventory(&mut tx, &kinds).await?.into_iter().map(|item| ((item.kind.clone(), item.owner.clone(), item.part.clone()), item)).collect();
    let mut saved = Vec::new();
    let mut removed = Vec::new();
    for (n, change) in body.items.into_iter().enumerate() {
        let wrong = |text: String| ApiError::bad_request("validation_failed", format!("translation {}: {text}", n + 1)).with_field(format!("items.{n}"));
        let text = change.text.as_deref().map(str::trim).unwrap_or_default().to_string();
        let key = (change.kind, change.owner, change.part);
        if code == ENGLISH && key.0 != "interface" {
            return Err(wrong("in English only the texts of pages can be changed here".to_string()));
        }
        if text.is_empty() {
            removed.push(key);
            continue;
        }
        let item = known.get(&key).ok_or_else(|| wrong(format!("there is no text \"{}\" here", key.2)))?;
        check_text(&item.source, &text, &item.part).map_err(wrong)?;
        saved.push((key, item.source.clone(), text));
    }
    let counts = store(&mut tx, &user, &code, saved, removed).await?;
    tx.commit().await?;
    Ok(Json(counts))
}

type Key = (String, String, String);

async fn store(conn: &mut PgConnection, user: &CurrentUser, code: &str, saved: Vec<(Key, String, String)>, removed: Vec<Key>) -> Result<Value, ApiError> {
    let row = |(kind, owner, part): Key| json!({ "kind": kind, "owner": owner, "part": part });
    let gone = removed.into_iter().map(row).collect::<Value>();
    // Один и тот же текст дважды в файле: действует последний.
    let rows: HashMap<Key, (String, String)> = saved.into_iter().map(|(key, source, text)| (key, (source, text))).collect();
    let rows = rows.into_iter().map(|(key, (source, text))| { let mut row = row(key); row["source"] = source.into(); row["text"] = text.into(); row }).collect::<Value>();
    let removed = sqlx::query(
        "DELETE FROM crm.translation t USING jsonb_to_recordset($2) AS x (kind text, owner text, part text)
          WHERE t.language = $1 AND t.kind = x.kind AND t.owner = x.owner AND t.part = x.part",
    )
    .bind(code)
    .bind(gone)
    .execute(&mut *conn)
    .await?
    .rows_affected();
    let saved = sqlx::query(
        "INSERT INTO crm.translation (language, kind, owner, part, source, text, last_modified_by_id)
         SELECT $1, x.kind, x.owner, x.part, x.source, x.text, $3 FROM jsonb_to_recordset($2) AS x (kind text, owner text, part text, source text, text text)
          ORDER BY x.kind, x.owner, x.part
             ON CONFLICT (language, kind, owner, part) DO UPDATE
            SET source = excluded.source, text = excluded.text, last_modified_by_id = excluded.last_modified_by_id, last_modified_date = now()
          WHERE (translation.source, translation.text) IS DISTINCT FROM (excluded.source, excluded.text)",
    )
    .bind(code)
    .bind(rows)
    .bind(&user.id)
    .execute(conn)
    .await?
    .rows_affected();
    Ok(json!({ "saved": saved, "removed": removed }))
}

// ---------------------------------------------------------------------------
// Переводы одной записи: продукта и того, из чего он состоит
// ---------------------------------------------------------------------------

/// Что в записи переводится и видно этому пользователю: `{колонка: (подпись, текст)}`.
async fn record_sources(
    conn: &mut PgConnection,
    user: &CurrentUser,
    object: &str,
    id: &str,
    action: Action,
) -> Result<Vec<(String, String, Option<String>)>, ApiError> {
    let obj = load_object(conn, object).await?;
    let access = Access::load(conn, user).await?;
    if action == Action::Read {
        require_visible(conn, &access, &obj, id, action).await?;
    } else {
        require_record(conn, &access, &obj, id, action, false).await?;
    }
    let columns: Vec<&str> = language::record_columns(&obj.name)
        .iter()
        .copied()
        .filter(|column| !access.field_hidden(&obj.name, column) && (action == Action::Read || access.field_writable(&obj.name, column, Saving::Existing)))
        .collect();
    let sql = format!("SELECT to_jsonb(t) FROM {} t WHERE t.id = $1", obj.table());
    let record: Value = sqlx::query_scalar(AssertSqlSafe(sql)).bind(id).fetch_one(conn).await?;
    let label = |column: &str| obj.field(column).map_or_else(|| column.to_string(), |f| f.label.clone());
    Ok(columns.into_iter().map(|column| (column.to_string(), label(column), record[column].as_str().map(str::to_string))).collect())
}

/// `GET /api/records/{object}/{id}/translations` — `{"columns": [{"name", "label", "source"}], "languages": [{"code", "name"}], "texts":
/// {"uk": {"name": {"text", "outdated"}}}}`; у объекта, чьи записи не переводят, `columns` пуст.
pub async fn of_record(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let sources = record_sources(&mut tx, &user, &object, &id, Action::Read).await?;
    Ok(Json(record_answer(&mut tx, &id, sources).await?))
}

async fn record_answer(conn: &mut PgConnection, id: &str, sources: Vec<(String, String, Option<String>)>) -> Result<Value, ApiError> {
    let languages: Value = sqlx::query_scalar(
        "SELECT coalesce(jsonb_agg(jsonb_build_object('code', code, 'name', name) ORDER BY sort_order, name), '[]') FROM crm.language WHERE is_active AND code <> 'en'",
    )
    .fetch_one(&mut *conn)
    .await?;
    let rows: Vec<(String, String, String, String)> =
        sqlx::query_as("SELECT language, part, source, text FROM crm.translation WHERE kind = 'record' AND owner = $1").bind(id).fetch_all(conn).await?;
    let mut texts: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
    for (language, part, source, text) in rows {
        // Закрытого поля нет и в переводах.
        let Some((_, _, now)) = sources.iter().find(|(column, ..)| *column == part) else { continue };
        let outdated = now.as_deref() != Some(source.as_str());
        texts.entry(language).or_default().insert(part, json!({ "text": text, "outdated": outdated }));
    }
    let columns: Vec<Value> = sources.iter().map(|(name, label, source)| json!({ "name": name, "label": label, "source": source })).collect();
    Ok(json!({ "columns": columns, "languages": languages, "texts": texts }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordTexts {
    language: String,
    /// Колонка → перевод; `null` или пусто — убрать.
    texts: BTreeMap<String, Option<String>>,
}

/// `PUT /api/records/{object}/{id}/translations` — `{"language", "texts": {"name": "…"}}`: тому, кто правит саму запись и эти поля.
pub async fn change_record(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<RecordTexts>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let sources = record_sources(&mut tx, &user, &object, &id, Action::Edit).await?;
    require_language(&mut tx, &body.language).await?;
    if body.language == ENGLISH {
        return Err(invalid("the record itself is in the original language: edit it instead", "language"));
    }
    let (mut saved, mut removed) = (Vec::new(), Vec::new());
    for (column, text) in body.texts {
        let Some((_, _, source)) = sources.iter().find(|(name, ..)| *name == column) else {
            return Err(invalid(format!("the field \"{column}\" is not translated"), &column));
        };
        let key = ("record".to_string(), id.clone(), column.clone());
        let text = text.as_deref().map(str::trim).unwrap_or_default().to_string();
        match source.as_deref().filter(|source| !source.trim().is_empty() && !text.is_empty()) {
            Some(source) => {
                check_text(source, &text, &column).map_err(|text| invalid(text, &column))?;
                saved.push((key, source.to_string(), text));
            }
            None if text.is_empty() => removed.push(key),
            None => return Err(invalid(format!("the field \"{column}\" is empty: there is nothing to translate"), &column)),
        }
    }
    store(&mut tx, &user, &body.language, saved, removed).await?;
    let sources = record_sources(&mut tx, &user, &object, &id, Action::Read).await?;
    let answer = record_answer(&mut tx, &id, sources).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

// ---------------------------------------------------------------------------
// Свои надписи
// ---------------------------------------------------------------------------

async fn labels(conn: &mut PgConnection) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT jsonb_build_object('labels', coalesce(jsonb_agg(jsonb_build_object('name', l.name, 'value', l.value, 'description', l.description,
                    'last_modified_date', l.last_modified_date, 'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = l.last_modified_by_id),
                    'translations', (SELECT coalesce(jsonb_object_agg(t.language, jsonb_build_object('text', t.text, 'outdated', t.source <> l.value)), '{}')
                                       FROM crm.translation t WHERE t.kind = 'label' AND t.owner = l.name))
                    ORDER BY lower(l.name), l.name), '[]')) FROM crm.custom_label l",
    )
    .fetch_one(conn)
    .await?)
}

/// `GET /api/custom-labels` — `{"labels": [{"name", "value", "description", "translations": {"uk": {"text", "outdated"}}}]}`; только администратор.
pub async fn custom_labels(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    Ok(Json(labels(&mut tx).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LabelBody {
    value: String,
    #[serde(default)]
    description: Option<String>,
    /// Переводы: язык → текст, `null` убирает; не названные остаются.
    #[serde(default)]
    translations: BTreeMap<String, Option<String>>,
}

/// `PUT /api/custom-labels/{name}` — заводит или меняет надпись; только администратор. Ответ — как у списка.
pub async fn save_label(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(name): Path<String>,
    ApiJson(body): ApiJson<LabelBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let good = name.len() <= 80 && name.starts_with(|c: char| c.is_ascii_alphabetic()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
    if !good {
        return Err(invalid("a label name has up to 80 Latin letters, digits and underscores and starts with a letter", "name"));
    }
    let value = body.value.trim();
    if !(1..=5000).contains(&value.chars().count()) {
        return Err(invalid("the text must have 1 to 5000 characters", "value"));
    }
    let description = body.description.as_deref().map(str::trim).filter(|text| !text.is_empty());
    if description.is_some_and(|text| text.chars().count() > 1000) {
        return Err(invalid("the description is longer than 1000 characters", "description"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    sqlx::query(
        "INSERT INTO crm.custom_label (name, value, description, last_modified_by_id) VALUES ($1, $2, $3, $4)
             ON CONFLICT (name) DO UPDATE SET value = excluded.value, description = excluded.description,
                    last_modified_by_id = excluded.last_modified_by_id, last_modified_date = now()",
    )
    .bind(&name)
    .bind(value)
    .bind(description)
    .bind(&user.id)
    .execute(&mut *tx)
    .await?;
    for (code, text) in body.translations {
        require_language(&mut tx, &code).await?;
        let key = ("label".to_string(), name.clone(), "value".to_string());
        let text = text.as_deref().map(str::trim).unwrap_or_default().to_string();
        let field = format!("translations.{code}");
        if text.chars().count() > 5000 {
            return Err(invalid("the text must have 1 to 5000 characters", &field));
        }
        if !text.is_empty() {
            check_text(value, &text, "value").map_err(|reason| invalid(reason, &field))?;
        }
        let (saved, removed) = if text.is_empty() { (vec![], vec![key]) } else { (vec![(key, value.to_string(), text)], vec![]) };
        store(&mut tx, &user, &code, saved, removed).await?;
    }
    let answer = labels(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

/// `DELETE /api/custom-labels/{name}` — вместе с переводами; только администратор.
pub async fn delete_label(State(state): State<AppState>, user: CurrentUser, Path(name): Path<String>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    if sqlx::query("DELETE FROM crm.custom_label WHERE name = $1").bind(&name).execute(&mut *tx).await?.rows_affected() == 0 {
        return Err(ApiError::not_found(format!("there is no label \"{name}\"")));
    }
    let answer = labels(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

/// Надпись на языке запроса — триггерам (`label('Name')`).
pub async fn label(conn: &mut PgConnection, name: &str) -> Result<String, ApiError> {
    let value: Option<String> = sqlx::query_scalar("SELECT value FROM crm.custom_label WHERE name = $1").bind(name).fetch_optional(conn).await?;
    value
        .map(|value| language::label(name, &value))
        .ok_or_else(|| ApiError::bad_request("unknown_label", format!("there is no custom label \"{name}\"")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_translation_keeps_what_is_put_into_it() {
        const RECORDS: &str = "<b>{count, plural, one {# record} other {# records}}</b> of {name}";
        assert_eq!(placeholders(RECORDS), HashSet::from(["count", "name", "<b>"].map(String::from)));
        assert!(check_text(RECORDS, "{name}: <b>{count, plural, one {# запис} few {# записи} many {# записів} other {# запису}}</b>", "").is_ok());
        assert_eq!(check_text(RECORDS, "<b>{count, plural, other {#}}</b>", ""), Err("the translation lost {name}".into()));
        assert_eq!(check_text("Hi", "Hi {name}", ""), Err("the translation names {name}, which the text does not have".into()));
        assert_eq!(placeholders("{count, plural, one {day} other {days}}"), HashSet::from(["count".to_string()]));
    }

    #[test]
    fn a_list_of_values_is_translated_line_by_line() {
        assert!(check_text("Red\nBlue", "Червоний\n\nСиній\n", "options").is_ok());
        assert!(check_text("Red\nBlue", "Червоний", "options").is_err());
    }
}
