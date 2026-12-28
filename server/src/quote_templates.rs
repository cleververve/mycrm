//! Документы квоты и счёта: шаблоны и PDF (контракт — `docs/quote-pdf.md`). Вёрстка — [`crate::print`].

use std::collections::{HashMap, HashSet};

use axum::{Extension, Json};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::language::{self, Cache, Records};
use crate::meta::load_object;
use crate::print;
use crate::quotes::{self, LINE_OBJECT, QUOTE_OBJECT};
use crate::records::require_visible;
use crate::{AppState, INVOICE_TABLES, QUOTE_TABLES, begin_as, begin_snapshot};

const MAX_TEMPLATES: i64 = 50;

// ---------------------------------------------------------------------------
// Шаблоны
// ---------------------------------------------------------------------------

const TEMPLATE_JSON: &str = "jsonb_build_object(
    'id', t.id, 'label', t.label, 'document', t.document, 'is_default', t.is_default, 'seller', t.seller, 'terms', t.terms, 'body', t.body,
    'email_subject', t.email_subject, 'email_body', t.email_body, 'reminders', t.reminders,
    'has_logo', t.logo IS NOT NULL, 'last_modified_date', t.last_modified_date,
    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = t.last_modified_by_id))";

/// Чего документ. У каждого свои шаблоны и свой обычный.
#[derive(Deserialize, Clone, Copy, Default, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Document {
    #[default]
    Quote,
    Invoice,
}

impl Document {
    fn name(self) -> &'static str {
        match self {
            Document::Quote => "quote",
            Document::Invoice => "invoice",
        }
    }

    /// Текст стандартного вида.
    fn standard(self) -> &'static str {
        match self {
            Document::Quote => print::QUOTE,
            Document::Invoice => print::INVOICE,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TemplateBody {
    label: String,
    /// После создания не меняется.
    #[serde(default)]
    document: Document,
    #[serde(default)]
    is_default: bool,
    #[serde(default)]
    seller: String,
    #[serde(default)]
    terms: String,
    /// Нет — стандартный вид.
    #[serde(default)]
    body: Option<String>,
    /// Письмо со счётом (`docs/invoice-email.md`); пусто — стандартное.
    #[serde(default)]
    email_subject: String,
    #[serde(default)]
    email_body: String,
    /// Напоминания о долге (`docs/reminders.md`), по одному на ступень; пусто — стандартные, нет — остаются прежние.
    #[serde(default)]
    reminders: Option<Reminders>,
}

/// Письмо ступени.
#[derive(Deserialize, Serialize, Clone, Default)]
#[serde(deny_unknown_fields)]
pub struct Wording {
    pub subject: String,
    pub body: String,
}

pub type Reminders = [Wording; 3];

/// `GET /api/quote-templates` — шаблоны, первым — тот, которым печатают обычно. Их имена видит каждый, кто печатает квоты,
/// остальное — администратор; ему же — `standard`, текст стандартного вида.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let shown = if user.is_admin { TEMPLATE_JSON } else { "jsonb_build_object('id', t.id, 'label', t.label, 'document', t.document, 'is_default', t.is_default)" };
    let sql = format!("SELECT {shown} FROM crm.quote_template t ORDER BY t.document DESC, t.is_default DESC, lower(t.label)");
    let templates: Vec<Value> = sqlx::query_scalar(AssertSqlSafe(sql)).fetch_all(&state.db).await?;
    let mut answer = json!({ "templates": templates });
    if user.is_admin {
        answer["standard"] = json!(print::QUOTE);
        answer["standard_invoice"] = json!(print::INVOICE);
    }
    Ok(Json(answer))
}

async fn read(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    let sql = format!("SELECT {TEMPLATE_JSON} FROM crm.quote_template t WHERE t.id::text = $1");
    let found: Option<Value> = sqlx::query_scalar(AssertSqlSafe(sql)).bind(id).fetch_optional(conn).await?;
    found.ok_or_else(|| ApiError::not_found("document template not found"))
}

/// Правят по очереди: «обычный» шаблон всегда один.
async fn lock(conn: &mut PgConnection) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('crm.quote_template'))").execute(conn).await?;
    Ok(())
}

async fn save(conn: &mut PgConnection, user: &CurrentUser, id: Option<&str>, body: &TemplateBody) -> Result<Value, ApiError> {
    lock(conn).await?;
    if let Some(id) = id {
        let old = read(conn, id).await?;
        if old["document"] != body.document.name() {
            return Err(ApiError::bad_request("invalid_body", "a template cannot change its document: make another one").with_field("document"));
        }
        if old["is_default"] == true && !body.is_default {
            return Err(ApiError::bad_request("default_template", "make another template the default one instead").with_field("is_default"));
        }
    } else {
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.quote_template").fetch_one(&mut *conn).await?;
        if count >= MAX_TEMPLATES {
            return Err(ApiError::bad_request("too_many_templates", format!("there can be at most {MAX_TEMPLATES} document templates")));
        }
    }
    for (field, value, most) in [("label", Some(&body.label), 80), ("seller", Some(&body.seller), 2000), ("terms", Some(&body.terms), 20_000), ("body", body.body.as_ref(), 100_000),
        ("email_subject", Some(&body.email_subject), 200), ("email_body", Some(&body.email_body), 10_000)] {
        if value.is_some_and(|value| value.chars().count() > most) {
            return Err(ApiError::bad_request("invalid_body", format!("at most {most} characters")).with_field(field));
        }
    }
    if body.email_subject.contains(['\r', '\n']) {
        return Err(ApiError::bad_request("invalid_body", "the subject is one line").with_field("email_subject"));
    }
    for (n, letter) in body.reminders.iter().flatten().enumerate() {
        for (part, value, most) in [("subject", &letter.subject, 200), ("body", &letter.body, 10_000)] {
            let wrong = |text: String| Err(ApiError::bad_request("invalid_body", text).with_field(format!("reminder_{}_{part}", n + 1)));
            if value.chars().count() > most {
                return wrong(format!("at most {most} characters"));
            }
            if part == "subject" && value.contains(['\r', '\n']) {
                return wrong("the subject is one line".to_string());
            }
        }
    }
    let reminders = body.reminders.clone().map(|letters| {
        sqlx::types::Json(letters.map(|letter| Wording { subject: letter.subject.trim().to_string(), body: letter.body.trim().to_string() }))
    });
    let label = body.label.trim();
    if label.is_empty() {
        return Err(ApiError::bad_request("invalid_body", "enter the name of the template").with_field("label"));
    }
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM crm.quote_template WHERE lower(label) = lower($1) AND id::text IS DISTINCT FROM $2 AND document = $3)",
    )
    .bind(label)
    .bind(id)
    .bind(body.document.name())
    .fetch_one(&mut *conn)
    .await?;
    if taken {
        return Err(ApiError::conflict("duplicate_label", format!("there is already a template \"{label}\"")).with_field("label"));
    }
    if body.is_default {
        sqlx::query("UPDATE crm.quote_template SET is_default = false WHERE is_default AND id::text IS DISTINCT FROM $1 AND document = $2")
            .bind(id)
            .bind(body.document.name())
            .execute(&mut *conn)
            .await?;
    }
    let sql = match id {
        None => {
            "INSERT INTO crm.quote_template (label, is_default, seller, terms, body, last_modified_by_id, document, email_subject, email_body, reminders)
             VALUES ($1, $2, $3, $4, $5, $6, $8, $9, $10, coalesce($11, $12)) RETURNING id::text, $7::text"
        }
        Some(_) => {
            "UPDATE crm.quote_template
                SET label = $1, is_default = $2, seller = $3, terms = $4, body = $5, last_modified_by_id = $6, last_modified_date = now(),
                    email_subject = $9, email_body = $10, reminders = coalesce($11, reminders, $12)
              WHERE id::text = $7 AND document = $8 RETURNING id::text, $7::text"
        }
    };
    let (id, _): (String, Option<String>) = sqlx::query_as(sql)
        .bind(label)
        .bind(body.is_default)
        .bind(&body.seller)
        .bind(&body.terms)
        .bind(body.body.as_deref().filter(|text| !text.trim().is_empty()))
        .bind(&user.id)
        .bind(id)
        .bind(body.document.name())
        .bind(body.email_subject.trim())
        .bind(body.email_body.trim())
        .bind(reminders)
        .bind(sqlx::types::Json(Reminders::default()))
        .fetch_one(&mut *conn)
        .await?;
    read(conn, &id).await
}

/// `POST /api/quote-templates`.
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<TemplateBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let template = save(&mut tx, &user, None, &body).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(template)))
}

/// `PUT /api/quote-templates/{id}` — заменяет всё, кроме логотипа.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<TemplateBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let template = save(&mut tx, &user, Some(&id), &body).await?;
    tx.commit().await?;
    Ok(Json(template))
}

/// `DELETE /api/quote-templates/{id}` — любой, кроме обычного.
pub async fn delete(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    lock(&mut tx).await?;
    if read(&mut tx, &id).await?["is_default"] == true {
        return Err(ApiError::bad_request("default_template", "this is the default template: make another one the default first"));
    }
    sqlx::query("DELETE FROM crm.quote_template WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `PUT /api/quote-templates/{id}/logo` — картинка PNG или JPEG как она есть; пустое тело убирает логотип.
pub async fn put_logo(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    image: Bytes,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    if image.len() > 1 << 20 {
        return Err(ApiError::bad_request("invalid_logo", "the logo must be at most 1 MB"));
    }
    let known = image.is_empty() || image.starts_with(b"\x89PNG\r\n\x1a\n") || image.starts_with(b"\xff\xd8\xff");
    if !known {
        return Err(ApiError::bad_request("invalid_logo", "the logo must be a PNG or JPEG image"));
    }
    if !image.is_empty() {
        // Битая картинка не дала бы напечатать ни одной квоты.
        let trial = print::print(&state.printer, "#image(\"/logo\")", &json!({}), Some(&image)).await;
        if trial.as_ref().is_err_and(|e| e.code == "template_failed") {
            return Err(ApiError::bad_request("invalid_logo", "the logo cannot be read: save the image again"));
        }
        trial?;
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    lock(&mut tx).await?;
    read(&mut tx, &id).await?;
    sqlx::query("UPDATE crm.quote_template SET logo = $2, last_modified_by_id = $3, last_modified_date = now() WHERE id::text = $1")
        .bind(&id)
        .bind(Some(image.to_vec()).filter(|image| !image.is_empty()))
        .bind(&user.id)
        .execute(&mut *tx)
        .await?;
    let template = read(&mut tx, &id).await?;
    tx.commit().await?;
    Ok(Json(template))
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

/// Чем печатать.
#[derive(sqlx::FromRow, Default, Clone)]
pub struct Template {
    /// Нет у несохранённого: переводить его ещё нечему.
    pub id: Option<String>,
    pub label: String,
    seller: String,
    terms: String,
    body: Option<String>,
    logo: Option<Vec<u8>>,
    pub email_subject: String,
    pub email_body: String,
    pub reminders: sqlx::types::Json<Reminders>,
}

impl Template {
    /// Первая строка реквизитов: как себя называет компания.
    pub fn company(&self) -> &str {
        self.seller.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default()
    }

    /// Отпечаток всего, что из шаблона попадёт в документ и письмо, вместе с переводом: изменилось — изменился и он.
    pub fn version(&self) -> String {
        let (body, logo) = (self.body.as_deref().unwrap_or_default(), self.logo.as_deref().unwrap_or_default());
        let mut hash = Sha256::new();
        for part in [self.seller.as_bytes(), self.terms.as_bytes(), body.as_bytes(), logo, self.email_subject.as_bytes(), self.email_body.as_bytes()] {
            hash.update((part.len() as u64).to_be_bytes());
            hash.update(part);
        }
        hash.finalize().iter().take(8).map(|byte| format!("{byte:02x}")).collect()
    }
}

/// Шаблон `id`, без него — обычный.
pub async fn template(conn: &mut PgConnection, document: Document, id: Option<&str>) -> Result<Template, ApiError> {
    let found = sqlx::query_as("SELECT id::text, label, seller, terms, body, logo, email_subject, email_body, reminders FROM crm.quote_template WHERE document = $2 AND CASE WHEN $1 IS NULL THEN is_default ELSE id::text = $1 END")
        .bind(id)
        .bind(document.name())
        .fetch_optional(conn)
        .await?;
    found.ok_or_else(|| ApiError::not_found("document template not found"))
}

/// Из чего выбирают шаблон документа: `[{"id", "label", "is_default"}]`, обычный — первым.
pub async fn choices(conn: &mut PgConnection, document: Document) -> Result<Value, ApiError> {
    let sql = "SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'label', label, 'is_default', is_default) ORDER BY is_default DESC, lower(label)), '[]')
                 FROM crm.quote_template WHERE document = $1";
    Ok(sqlx::query_scalar(sql).bind(document.name()).fetch_one(conn).await?)
}

#[derive(Deserialize)]
pub struct PdfParams {
    pub template: Option<String>,
}

/// `GET /api/quotes/{id}/pdf?template=…` — документ квоты. В нём только то, что видит сам пользователь.
pub async fn pdf(
    State(state): State<AppState>,
    Extension(texts): Extension<Cache>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(params): Query<PdfParams>,
) -> Result<Response, ApiError> {
    let mut tx = begin_snapshot(&state.db, &user.id, QUOTE_TABLES).await?;
    let mut template = template(&mut tx, Document::Quote, params.template.as_deref()).await?;
    let data = translated(&mut tx, &texts, &user, Document::Quote, &id, &mut template).await?;
    // Соединение с базой печать не держит.
    tx.commit().await?;
    printed(&state, Document::Quote, &template, data).await
}

/// Данные документа на его языке: у квоты — своём, у обоих — языке клиента, а без него — компании.
///
/// Собирают их несколько запросов, а суммы должны быть одного сохранения: `conn` — снимок ([`begin_snapshot`]), либо сами записи
/// уже заперты.
pub async fn translated(
    conn: &mut PgConnection,
    texts: &Cache,
    user: &CurrentUser,
    kind: Document,
    id: &str,
    template: &mut Template,
) -> Result<Value, ApiError> {
    // Язык — не сведения о клиенте: документ говорит на нём и у того, кому поле закрыто.
    let sql = match kind {
        Document::Quote => "SELECT coalesce(q.language, a.language) FROM crm.quote q LEFT JOIN crm.account a ON a.id = q.account_id WHERE q.id = $1",
        Document::Invoice => "SELECT a.language FROM crm.invoice i LEFT JOIN crm.account a ON a.id = i.account_id WHERE i.id = $1",
    };
    let wanted: Option<Option<String>> = sqlx::query_scalar(sql).bind(id).fetch_optional(&mut *conn).await?;
    let language = language::document(&mut *conn, texts, wanted.flatten().as_deref()).await?;
    let mut data = language
        .read(async {
            match kind {
                Document::Quote => document(&mut *conn, user, id).await,
                Document::Invoice => crate::billing::document(&mut *conn, user, id).await,
            }
        })
        .await?;
    if let Some(id) = &template.id {
        template.terms = language.template(id, "terms", &template.terms);
        template.seller = language.template(id, "seller", &template.seller);
        template.email_subject = language.template(id, "email_subject", &template.email_subject);
        template.email_body = language.template(id, "email_body", &template.email_body);
        for (n, letter) in template.reminders.0.iter_mut().enumerate() {
            letter.subject = language.template(id, &format!("reminder_{}_subject", n + 1), &letter.subject);
            letter.body = language.template(id, &format!("reminder_{}_body", n + 1), &letter.body);
        }
    }
    language.describe(conn, &mut data).await?;
    Ok(data)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PreviewBody {
    /// Сохранённый шаблон, который правят: логотип — его.
    #[serde(default)]
    id: Option<String>,
    /// Одно из двух: по чему печатать.
    #[serde(default)]
    quote_id: Option<String>,
    #[serde(default)]
    invoice_id: Option<String>,
    #[serde(default)]
    seller: String,
    #[serde(default)]
    terms: String,
    #[serde(default)]
    body: Option<String>,
}

/// `POST /api/quote-templates/preview` — документ квоты или счёта по ещё не сохранённому шаблону.
pub async fn preview(
    State(state): State<AppState>,
    Extension(texts): Extension<Cache>,
    user: CurrentUser,
    ApiJson(body): ApiJson<PreviewBody>,
) -> Result<Response, ApiError> {
    user.require_admin()?;
    let (kind, record, tables) = match (&body.quote_id, &body.invoice_id) {
        (Some(id), None) => (Document::Quote, id.clone(), QUOTE_TABLES),
        (None, Some(id)) => (Document::Invoice, id.clone(), INVOICE_TABLES),
        _ => return Err(ApiError::bad_request("invalid_body", "name a quote or an invoice")),
    };
    let mut tx = begin_snapshot(&state.db, &user.id, tables).await?;
    let logo = match &body.id {
        Some(id) => template(&mut tx, kind, Some(id)).await?.logo,
        None => None,
    };
    let PreviewBody { seller, terms, body, .. } = body;
    let mut template = Template { id: None, seller, terms, body: body.filter(|text| !text.trim().is_empty()), logo, ..Template::default() };
    let data = translated(&mut tx, &texts, &user, kind, &record, &mut template).await?;
    tx.commit().await?;
    printed(&state, kind, &template, data).await
}

pub async fn printed(state: &AppState, document: Document, template: &Template, data: Value) -> Result<Response, ApiError> {
    let (name, pdf) = file(state, document, template, data).await?;
    let headers = [
        (header::CONTENT_TYPE, "application/pdf".to_string()),
        (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}\"")),
    ];
    Ok((headers, pdf).into_response())
}

/// Документ и имя его файла.
pub async fn file(state: &AppState, document: Document, template: &Template, mut data: Value) -> Result<(String, Vec<u8>), ApiError> {
    data["template"] = json!({ "seller": template.seller, "terms": template.terms, "logo": template.logo.is_some() });
    let text = template.body.as_deref().unwrap_or(document.standard());
    let pdf = print::print(&state.printer, text, &data, template.logo.as_deref()).await?;
    Ok((file_name(document, &data), pdf))
}

/// Имя записи — по образцу администратора: в имя файла годится не всё.
pub fn file_name(document: Document, data: &Value) -> String {
    let name = data[document.name()]["name"].as_str().unwrap_or_default();
    let name: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect();
    format!("{}.pdf", if name.trim_matches(['.', '_']).is_empty() { document.name() } else { &name })
}

/// Данные документа. Закрытых полей и записей в них нет, как и в ответах API; числа — текстом.
async fn document(conn: &mut PgConnection, user: &CurrentUser, id: &str) -> Result<Value, ApiError> {
    let access = Access::load(conn, user).await?;
    let quote = load_object(conn, QUOTE_OBJECT).await?;
    access.require(LINE_OBJECT, Action::Read)?;
    require_visible(conn, &access, &quote, id, Action::Read).await?;
    let answer = quotes::read_quote(conn, &access, &quote, id).await?;
    let Value::Object(mut answer) = answer else { return Err(ApiError::not_found("record not found")) };
    let mut take = |name: &str| answer.remove(name).unwrap_or_default();
    let (mut quote, mut groups, mut lines, classes, rules) = (take("quote"), take("groups"), take("lines"), take("classes"), take("rules"));
    let usage = take("usage");
    let mut lines: Vec<Value> = std::mem::take(lines.as_array_mut().unwrap_or(&mut Vec::new()));

    // Клиент, сделка, продукты — вместо их Id.
    let text = |record: &Value, field: &str| record[field].as_str().map(str::to_string);
    for (field, name, object) in [("account_id", "account", "account"), ("opportunity_id", "opportunity", "opportunity")] {
        let ids: Vec<String> = text(&quote, field).into_iter().collect();
        quote[name] = visible(conn, &access, object, &ids).await?.into_values().next().unwrap_or_default();
    }
    let ids: Vec<String> = lines.iter().filter_map(|line| text(line, "product_id")).collect();
    let products = visible(conn, &access, "product", &ids).await?;
    let names = Records::load(conn, language::code().as_deref(), &ids).await?;
    let shown: HashSet<String> = groups.as_array().into_iter().flatten().filter_map(|group| text(group, "id")).collect();
    let included = crate::usage::included_totals(conn, id).await?;
    for line in &mut lines {
        crate::usage::for_document(&usage, line, &included);
        let key = text(line, "product_id").unwrap_or_default();
        line["product"] = products.get(&key).cloned().unwrap_or_default();
        for column in ["name", "description"] {
            names.put(&mut line["product"], column, &key, column);
        }
        line["group"] = json!(text(line, "quote_group_id").filter(|group| shown.contains(group)));
        let class = text(line, crate::bundles::COMPONENT).map(|part| format!("{key}:{part}")).filter(|class| classes.get(class).is_some());
        let hidden = &rules["hidden"][line["id"].as_str().unwrap_or_default()];
        line["attributes"] = attributes(&classes[class.unwrap_or(key)], &line["attributes"], hidden);
    }
    // Место в дереве — мимо прав на поля: иначе скрытый от клиента компонент показался бы тем, кому поле закрыто.
    let places: Vec<(String, Option<String>, bool)> = sqlx::query_as(
        "SELECT l.id::text, l.parent_line_id::text, coalesce(c.is_hidden_in_documents, false)
           FROM crm.quote_line l LEFT JOIN crm.bundle_component c ON c.id = l.bundle_component_id
          WHERE l.quote_id = $1 AND NOT l.is_deleted",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?;
    let mut lines = folded(lines, &places);
    lines.iter_mut().chain(groups.as_array_mut().into_iter().flatten()).for_each(as_text);
    as_text(&mut quote);

    let (today, name): (Option<String>, Option<String>) =
        sqlx::query_as("SELECT crm.local_date(now())::text, (SELECT name::text FROM crm.app_user WHERE id = $1)").bind(&user.id).fetch_one(conn).await?;
    Ok(json!({ "quote": quote, "groups": groups, "lines": lines, "today": today, "user": name }))
}

/// Записи объекта, видимые пользователю, без закрытых полей; числа — текстом.
pub async fn visible(conn: &mut PgConnection, access: &Access, object: &str, ids: &[String]) -> Result<HashMap<String, Value>, ApiError> {
    if ids.is_empty() || !access.can(object, Action::Read) {
        return Ok(HashMap::new());
    }
    let sql = format!(
        "SELECT t.id::text, {} FROM {} t WHERE t.id = ANY ($1) AND NOT t.is_deleted AND {}",
        access.record_json(object),
        load_object(conn, object).await?.view(),
        access.row_condition(object, Action::Read)
    );
    let rows: Vec<(String, Value)> = sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(ids).fetch_all(conn).await?;
    Ok(rows.into_iter().map(|(id, mut record)| { as_text(&mut record); (id, record) }).collect())
}

/// Заполненные атрибуты строки: `[{"label", "value"}]`, в порядке продукта. Скрытое правилом состава клиенту не показывают.
fn attributes(known: &Value, values: &Value, hidden: &Value) -> Value {
    let is_hidden = |code: &Value| hidden.as_array().is_some_and(|hidden| hidden.contains(code));
    let shown = |attribute: &Value| {
        let value = match values.get(attribute["code"].as_str()?)? {
            Value::Null => return None,
            Value::Bool(yes) => language::document_word(if *yes { "Yes" } else { "No" }),
            Value::String(text) if text.is_empty() => return None,
            Value::String(text) => attribute["value_labels"][text].as_str().unwrap_or(text).to_string(),
            other => plain(other).unwrap_or_else(|| other.to_string()),
        };
        Some(json!({ "label": attribute["label"], "value": value }))
    };
    known.as_array().into_iter().flatten().filter(|attribute| !is_hidden(&attribute["code"])).filter_map(shown).collect()
}

/// Дерево строк без компонентов, о которых клиенту не пишут: их сумма и цена входят в ближайшую показанную строку над ними.
/// `depth` — глубина в показанном дереве.
fn folded(lines: Vec<Value>, places: &[(String, Option<String>, bool)]) -> Vec<Value> {
    let places: HashMap<&str, (Option<&str>, bool)> =
        places.iter().map(|(id, parent, hidden)| (id.as_str(), (parent.as_deref(), *hidden))).collect();
    // Номер показанной строки, в которую вошла эта, и её глубина; у скрытой глубины нет.
    let mut at: HashMap<String, (Option<usize>, Option<usize>)> = HashMap::new();
    let mut shown: Vec<Value> = Vec::with_capacity(lines.len());
    let mut inside: HashMap<usize, Vec<Value>> = HashMap::new();
    for mut line in lines {
        let id = line["id"].as_str().unwrap_or_default().to_string();
        let (parent, hidden) = places.get(id.as_str()).copied().unwrap_or_default();
        let above = parent.and_then(|parent| at.get(parent)).copied();
        // Под скрытой строкой не показывают ничего.
        if hidden || above.is_some_and(|(_, depth)| depth.is_none()) {
            let host = above.and_then(|(host, _)| host);
            if let Some(host) = host {
                inside.entry(host).or_default().push(line);
            }
            at.insert(id, (host, None));
            continue;
        }
        let depth = above.and_then(|(_, depth)| depth).map_or(0, |depth| depth + 1);
        line["depth"] = json!(depth);
        at.insert(id, (Some(shown.len()), Some(depth)));
        shown.push(line);
    }
    for (host, inside) in inside {
        absorb(&mut shown[host], &inside);
    }
    shown
}

/// Прибавляет к строке `line` скрытые компоненты. Чего не сложить — закрыто поле, нет количества, — того в документе нет:
/// неполная цена обманула бы клиента.
fn absorb(line: &mut Value, inside: &[Value]) {
    let is_free = |part: &Value| ["unit_price", "total_price"].iter().all(|name| amount(&part[*name]).is_some_and(|x| x.is_zero()));
    let inside: Vec<&Value> = inside.iter().filter(|part| !is_free(part)).collect();
    if inside.is_empty() {
        return;
    }
    let sum = |name: &str| inside.iter().map(|part| amount(&part[name])).try_fold(amount(&line[name])?, |sum, x| Some(sum + x?));
    let total = sum("total_price");
    // У отменённой строки количество — ноль: цена — за то, что было.
    let count = |line: &Value| ["quantity", "prior_quantity"].iter().filter_map(|name| amount(&line[*name])).find(|x| !x.is_zero());
    let same_term = |part: &&Value| ["selling_model", "billing_period"].iter().all(|name| part[*name] == line[*name]);
    let price = if inside.iter().all(same_term) {
        let share = |part: &Value| (amount(&part["unit_price"])? * count(part)?).checked_div(count(line)?);
        inside.iter().try_fold(amount(&line["unit_price"]), |sum, part| Some(Some(sum? + share(part)?))).flatten()
    } else {
        // Разовое внутри годового: цена за год — доля всей суммы. Число лет видно по своей цене строки.
        let own = amount(&line["unit_price"]).filter(|x| !x.is_zero()).zip(amount(&line["total_price"]));
        let units = own.and_then(|(price, total)| total.checked_div(price)).filter(|x| !x.is_zero());
        let units = units.or_else(|| count(line).filter(|_| line["selling_model"] != "Term"));
        total.zip(units).and_then(|(total, units)| total.checked_div(units))
    };
    let text = |x: Option<Decimal>, digits| json!(x.map(|x| x.round_dp(digits).normalize().to_string()));
    let (total, price) = (text(total, 2), text(price, 6));
    for (name, value) in [("total_price", total), ("unit_price", price), ("is_included", json!(false))] {
        if line.get(name).is_some() {
            line[name] = value;
        }
    }
}

fn amount(value: &Value) -> Option<Decimal> {
    let text = match value {
        Value::Number(number) => number.to_string(),
        Value::String(text) => text.clone(),
        _ => return None,
    };
    text.parse().or_else(|_| Decimal::from_scientific(&text)).ok()
}

/// Число без хвоста из нулей: 10.0 — это 10.
fn plain(value: &Value) -> Option<String> {
    value.is_number().then(|| amount(value)).flatten().map(|number| number.normalize().to_string())
}

/// Числа записи — текстом: у шаблона они десятичные, а не двоичные. `depth` — номер, а не данные.
pub fn as_text(record: &mut Value) {
    let Some(fields) = record.as_object_mut() else { return };
    let plain: Map<String, Value> =
        fields.iter().filter(|(name, _)| *name != "depth").filter_map(|(name, value)| Some((name.clone(), json!(plain(value)?)))).collect();
    fields.extend(plain);
}
