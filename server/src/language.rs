//! Язык ответа (MC-67, контракт — `docs/translations.md`): страница называет его в заголовке `X-Language`, и подписи объектов, полей,
//! значений и сообщения об ошибках уходят переведёнными. Без заголовка (CLI, API, страницы настройки) всё остаётся исходным:
//! иначе перевод сохранили бы вместо самого названия.
//!
//! Чего администратор не перевёл сам, переводит словарь из поставки (`locale/`), и он ищет по английскому тексту: название,
//! которое администратор поменял, словарь уже не тронет.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use serde_json::Value;
use sqlx::{PgConnection, PgPool};

use crate::error::ApiError;

pub const ENGLISH: &str = "en";

/// Словарь: исходный текст → перевод; пустой перевод — его нет.
type Words = HashMap<String, String>;

/// Словари одного языка из поставки.
#[derive(Default)]
struct Shipped {
    setup: Words,
    messages: Messages,
    documents: Words,
    /// Страница читает свой словарь сама; здесь он — чтобы показать администратору, что уже переведено.
    interface: Words,
}

const FILES: &[(&str, [&str; 4])] = include!(concat!(env!("OUT_DIR"), "/locales.rs"));

fn shipped(language: &str) -> &'static Shipped {
    static ALL: OnceLock<HashMap<&'static str, Shipped>> = OnceLock::new();
    static NONE: OnceLock<Shipped> = OnceLock::new();
    let read = |text: &str| -> Words {
        let mut words: Words = serde_json::from_str(text).expect("a shipped dictionary is a JSON object of texts");
        words.retain(|_, text| !text.is_empty());
        words
    };
    ALL.get_or_init(|| {
        let files = FILES.iter().map(|(code, [setup, messages, documents, interface])| {
            (*code, Shipped { setup: read(setup), messages: Messages::new(read(messages)), documents: read(documents), interface: read(interface) })
        });
        files.collect()
    })
    .get(language)
    .unwrap_or_else(|| NONE.get_or_init(Shipped::default))
}

/// Перевод из поставки, как его покажет страница переводов; `None` — его нет.
pub fn shipped_text(language: &str, kind: &str, owner: &str, part: &str, source: &str) -> Option<&'static str> {
    let shipped = shipped(language);
    match kind {
        "message" => shipped.messages.words.get(source),
        "document" => shipped.documents.get(source),
        "interface" => shipped.interface.get(part).or_else(|| shipped.interface.get(source)),
        "label" | "record" | "template" => None,
        _ => setup_word(&shipped.setup, &place(kind, owner, part), source),
    }
    .map(String::as_str)
}

/// Место названия — для слов, у которых в разных местах разный смысл: `quote.status|Draft`, `quote.total|Total`.
fn place(kind: &str, owner: &str, part: &str) -> String {
    if kind == "section" { part.to_string() } else { owner.to_string() }
}

fn setup_word<'a>(words: &'a Words, place: &str, source: &str) -> Option<&'a String> {
    words.get(&format!("{place}|{source}")).or_else(|| words.get(source))
}

/// Тексты одного языка: свои переводы администратора и словарь поставки.
pub struct Texts {
    pub code: String,
    own: HashMap<(String, String, String), String>,
    messages: Messages,
    shipped: &'static Shipped,
}

impl Texts {
    async fn load(conn: &mut PgConnection, code: &str) -> Result<Texts, sqlx::Error> {
        let rows: Vec<(String, String, String, String)> =
            sqlx::query_as("SELECT kind, owner, part, text FROM crm.translation WHERE language = $1 AND kind NOT IN ('record', 'interface')")
                .bind(code)
                .fetch_all(conn)
                .await?;
        let own: HashMap<_, _> = rows.into_iter().map(|(kind, owner, part, text)| ((kind, owner, part), text)).collect();
        let messages = own.iter().filter(|((kind, ..), _)| kind == "message").map(|((_, _, part), text)| (part.clone(), text.clone())).collect();
        Ok(Texts { code: code.to_string(), messages: Messages::new(messages), own, shipped: shipped(code) })
    }

    fn own(&self, kind: &str, owner: &str, part: &str) -> Option<&String> {
        // Ключ карты — три строки: искать по трём срезам она не умеет, а подписей в ответе немного.
        self.own.get(&(kind.to_string(), owner.to_string(), part.to_string()))
    }

    /// Перевод названия; нет его — оно само.
    pub fn setup(&self, kind: &str, owner: &str, part: &str, source: &str) -> String {
        self.own(kind, owner, part).or_else(|| setup_word(&self.shipped.setup, &place(kind, owner, part), source)).map_or(source, String::as_str).to_string()
    }

    /// Исходный язык: переводить нечего.
    fn english() -> Texts {
        Texts { code: ENGLISH.to_string(), own: HashMap::new(), messages: Messages::default(), shipped: shipped(ENGLISH) }
    }

    /// Слова документа из поставки и замены администратора.
    pub fn document(&self) -> HashMap<&str, &str> {
        let mut words: HashMap<&str, &str> = self.shipped.documents.iter().map(|(source, text)| (source.as_str(), text.as_str())).collect();
        words.extend(self.own.iter().filter(|((kind, ..), _)| kind == "document").map(|((_, _, part), text)| (part.as_str(), text.as_str())));
        words
    }

    fn message(&self, text: &str) -> String {
        self.translate(text, 0).unwrap_or_else(|| text.to_string())
    }

    fn translate(&self, text: &str, depth: usize) -> Option<String> {
        // Сообщение бывает внутри другого: «line 3: …».
        let inner = |part: &str| {
            let words = part.trim_start();
            let said = if depth < 3 { self.translate(words, depth + 1) } else { None };
            said.map(|said| format!("{}{said}", &part[..part.len() - words.len()]))
        };
        // Вставленными бывают и несколько причин сразу: «field "X" cannot be deleted: …; …», «… is used by price rule "A", list view "B"».
        let lists: Vec<(&str, Vec<(&str, Option<String>)>)> = ["; ", ", "]
            .into_iter()
            .map(|separator| (separator, if depth > 0 { split(text, separator) } else { Vec::new() }))
            .filter(|(_, parts)| (2..=MAX_PARTS).contains(&parts.len()))
            .map(|(separator, parts)| (separator, parts.into_iter().map(|part| (part, inner(part))).collect()))
            .collect();
        let join = |(separator, parts): &(&str, Vec<(&str, Option<String>)>)| {
            parts.iter().map(|(source, said)| said.as_deref().unwrap_or(source)).collect::<Vec<_>>().join(separator)
        };
        // Список, в котором знакомо всё, — раньше образца: образец одной причины принял бы остальные за имя.
        lists
            .iter()
            .find(|(_, parts)| parts.iter().all(|(_, said)| said.is_some()))
            .map(join)
            .or_else(|| self.messages.translate(text, inner))
            .or_else(|| self.shipped.messages.translate(text, inner))
            .or_else(|| lists.iter().find(|(_, parts)| parts.iter().any(|(_, said)| said.is_some())).map(join))
    }
}

/// Длиннее этого — не список причин, а чьи-то данные.
const MAX_PARTS: usize = 40;

/// Делит список; разделитель в кавычках — часть имени.
fn split<'t>(text: &'t str, separator: &str) -> Vec<&'t str> {
    let (mut parts, mut start, mut quoted) = (Vec::new(), 0, false);
    for (at, c) in text.char_indices() {
        if c == '"' {
            quoted = !quoted;
        } else if !quoted && at >= start && text[at..].starts_with(separator) {
            parts.push(&text[start..at]);
            start = at + separator.len();
        }
    }
    parts.push(&text[start..]);
    parts
}

/// Сообщения с подстановками: `field "{name}" is required`. Сообщение собрано раньше, чем стал известен язык, поэтому его узнают
/// по образцу.
#[derive(Default)]
struct Messages {
    words: Words,
    patterns: Vec<Pattern>,
}

struct Pattern {
    /// Постоянные части; между ними — подстановки `names`.
    fixed: Vec<String>,
    names: Vec<String>,
    text: String,
}

impl Messages {
    fn new(words: Words) -> Messages {
        let mut patterns: Vec<Pattern> = words
            .iter()
            .filter_map(|(source, text)| {
                let (fixed, names) = pieces(source);
                (!names.is_empty()).then(|| Pattern { fixed, names, text: text.clone() })
            })
            .collect();
        // Сначала те, что начинаются со слов: «line {name}: {message}» раньше «{what} is required». Среди них более подробный —
        // раньше; при равной длине порядок тоже постоянный.
        patterns.sort_by_cached_key(|p| (p.fixed[0].is_empty(), std::cmp::Reverse(p.fixed.iter().map(String::len).sum::<usize>()), p.fixed.clone()));
        Messages { words, patterns }
    }

    fn translate(&self, text: &str, inner: impl Fn(&str) -> Option<String>) -> Option<String> {
        if let Some(found) = self.words.get(text) {
            return Some(found.clone());
        }
        self.patterns.iter().find_map(|pattern| {
            let values = pattern.read(text)?;
            let mut said = String::new();
            let (fixed, names) = pieces(&pattern.text);
            for (i, part) in fixed.iter().enumerate() {
                said.push_str(part);
                if let Some(name) = names.get(i) {
                    let at = pattern.names.iter().position(|n| n == name)?;
                    // В кавычках — имя, которое кто-то дал, даже если такое же слово есть среди сообщений.
                    let quoted = pattern.fixed[at].ends_with('"') && pattern.fixed[at + 1].starts_with('"');
                    // Вид значения («a number», «text») — слово, которое вне своего места ничего не значит: `type|text`.
                    let kind = if name.starts_with("type") { self.words.get(&format!("type|{}", values[at])).cloned() } else { None };
                    let value = if quoted { None } else { kind.or_else(|| inner(values[at])) };
                    said.push_str(&value.unwrap_or_else(|| values[at].to_string()));
                }
            }
            Some(said)
        })
    }
}

impl Pattern {
    /// Что стоит на местах подстановок, если текст подходит под образец.
    fn read<'t>(&self, text: &'t str) -> Option<Vec<&'t str>> {
        let mut rest = text.strip_prefix(self.fixed[0].as_str())?;
        let mut values = Vec::with_capacity(self.names.len());
        for (i, fixed) in self.fixed.iter().enumerate().skip(1) {
            let last = i + 1 == self.fixed.len();
            let at = if last { rest.ends_with(fixed.as_str()).then(|| rest.len() - fixed.len())? } else { rest.find(fixed.as_str())? };
            values.push(&rest[..at]);
            rest = &rest[at + fixed.len()..];
        }
        // Подстановка в начале — имя, а не начало другого сообщения.
        let whole = self.fixed[0].is_empty() && self.fixed[1] != ": " && values[0].contains(": ");
        // `{count} records` — число записей, а не объект «Medical records».
        let counts = self.names.iter().zip(&values).all(|(name, value)| name != "count" || value.bytes().all(|b| b.is_ascii_digit()));
        (!whole && counts && values.iter().all(|value| !value.is_empty())).then_some(values)
    }
}

/// `"a {x} b"` → `(["a ", " b"], ["x"])`. Скобка без имени — просто текст.
fn pieces(text: &str) -> (Vec<String>, Vec<String>) {
    let (mut fixed, mut names) = (vec![String::new()], Vec::new());
    let mut rest = text;
    while let Some(open) = rest.find('{') {
        let end = rest[open..].find('}').map(|n| open + n);
        let name = end.map(|end| &rest[open + 1..end]).filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'));
        let here = fixed.last_mut().expect("there is always a piece");
        match (name, end) {
            (Some(name), Some(end)) => {
                here.push_str(&rest[..open]);
                names.push(name.to_string());
                fixed.push(String::new());
                rest = &rest[end + 1..];
            }
            _ => {
                here.push_str(&rest[..=open]);
                rest = &rest[open + 1..];
            }
        }
    }
    fixed.last_mut().expect("there is always a piece").push_str(rest);
    (fixed, names)
}

/// Подстановки текста — чтобы сверить с ними перевод.
pub fn names_in(text: &str) -> Vec<String> {
    let mut names = pieces(text).1;
    names.sort();
    names.dedup();
    names
}

// ---------------------------------------------------------------------------
// Язык запроса
// ---------------------------------------------------------------------------

tokio::task_local! {
    /// `None` — исходный язык внутри работы на другом ([`source`]).
    static REQUEST: Option<Spoken>;
}

/// Выполняет `work` на исходном языке, на каком бы ни был запрос.
pub(crate) async fn source<T>(work: impl Future<Output = T>) -> T {
    REQUEST.scope(None, work).await
}

fn spoken<T>(work: impl FnOnce(&Spoken) -> T) -> Option<T> {
    REQUEST.try_with(|spoken| spoken.as_ref().map(work)).ok().flatten()
}

/// Чем отвечать на запрос.
#[derive(Clone)]
struct Spoken {
    texts: Arc<Texts>,
    /// Названия — тоже на языке; иначе только сообщения: страница настройки правит сами названия и должна получить исходные.
    names: bool,
}

/// Работает с текстами языка, если ответ на нём; `None` — названия нужны исходные.
fn named<T>(work: impl FnOnce(&Texts) -> T) -> Option<T> {
    spoken(|spoken| spoken.names.then(|| work(&spoken.texts))).flatten()
}

/// Тексты уже спрошенных языков; `i64` — номер `crm.text_version`, с которым они прочитаны.
#[derive(Clone, Default)]
pub struct Cache(Arc<Mutex<HashMap<String, (i64, Arc<Texts>)>>>);

impl Cache {
    /// Тексты языка; незнакомого или выключенного — `None`.
    pub async fn texts(&self, conn: &mut PgConnection, code: &str) -> Result<Option<Arc<Texts>>, sqlx::Error> {
        let known: Option<i64> = sqlx::query_scalar("SELECT v.version FROM crm.text_version v JOIN crm.language l ON l.code = $1")
            .bind(code)
            .fetch_optional(&mut *conn)
            .await?;
        let Some(version) = known else { return Ok(None) };
        let held = self.0.lock().expect("no panic under the lock").get(code).filter(|(v, _)| *v == version).map(|(_, texts)| texts.clone());
        if let Some(texts) = held {
            return Ok(Some(texts));
        }
        // Прочитаны после номера: изменённое между ними перечитается в следующий раз, а старое под новым номером не останется.
        let texts = Arc::new(Texts::load(conn, code).await?);
        self.0.lock().expect("no panic under the lock").insert(code.to_string(), (version, texts.clone()));
        Ok(Some(texts))
    }
}

/// Язык документа и всё, что шаблону о нём нужно.
pub struct Document {
    texts: Arc<Texts>,
    direction: String,
}

/// Готовит язык документа: `wanted` — язык квоты или клиента, без него — язык компании. Дальше эта транзакция читает названия
/// продуктов на нём.
pub async fn document(conn: &mut PgConnection, cache: &Cache, wanted: Option<&str>) -> Result<Document, ApiError> {
    let (code, direction): (String, String) = sqlx::query_as(
        "SELECT l.code, l.direction FROM crm.language l
          WHERE l.code = coalesce((SELECT code FROM crm.language WHERE code = $1), (SELECT company_language FROM crm.language_settings))",
    )
    .bind(wanted)
    .fetch_one(&mut *conn)
    .await?;
    let texts = if code == ENGLISH { None } else { cache.texts(&mut *conn, &code).await? };
    let texts = texts.unwrap_or_else(|| Arc::new(Texts::english()));
    let setting = if texts.code == ENGLISH { "" } else { texts.code.as_str() };
    sqlx::query("SELECT set_config('crm.language', $1, true), set_config('crm.entry_words', '', true)").bind(setting).execute(conn).await?;
    Ok(Document { texts, direction })
}

impl Document {
    /// Собирает данные документа на его языке.
    pub async fn read<T>(&self, work: impl Future<Output = T>) -> T {
        REQUEST.scope(Some(Spoken { texts: self.texts.clone(), names: true }), work).await
    }

    /// `data.language`, `data.texts` — слова, `data.labels` — свои надписи администратора.
    pub async fn describe(&self, conn: &mut PgConnection, data: &mut Value) -> Result<(), ApiError> {
        let mut words: serde_json::Map<String, Value> =
            self.texts.document().into_iter().map(|(source, text)| (source.to_string(), text.into())).collect();
        // Значения списков документ печатает словами: период, изменение подписки.
        let values: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT v.object_rel::text, v.column_name, v.value FROM crm.picklist_value v
              WHERE (v.object_rel, v.column_name) IN (('crm.quote_line'::regclass, 'change_type'), ('crm.pricebook_entry'::regclass, 'billing_period'))",
        )
        .fetch_all(&mut *conn)
        .await?;
        for (object, column, value) in values {
            let object = object.trim_start_matches("crm.").to_string();
            words.entry(value.clone()).or_insert_with(|| self.texts.setup("value", &format!("{object}.{column}"), &value, &value).into());
        }
        let labels: Vec<(String, String)> = sqlx::query_as("SELECT name, value FROM crm.custom_label").fetch_all(conn).await?;
        data["labels"] = labels.into_iter().map(|(name, value)| { let text = self.texts.setup("label", &name, "value", &value); (name, Value::from(text)) }).collect::<serde_json::Map<_, _>>().into();
        data["texts"] = words.into();
        data["language"] = serde_json::json!({ "code": self.texts.code, "direction": self.direction });
        Ok(())
    }

    /// Текст шаблона, который написал администратор, — условия и реквизиты.
    pub fn template(&self, id: &str, part: &str, source: &str) -> String {
        // Текст очистили, а перевод прежнего остался: пустой — это «стандартный», а не прежний.
        if source.trim().is_empty() { String::new() } else { self.texts.setup("template", id, part, source) }
    }
}

/// Помнит язык, пока обрабатывается запрос. Не вышло прочитать переводы — ответ будет на исходном: из-за них не отказывают.
pub async fn with_language(State((db, cache)): State<(PgPool, Cache)>, request: Request, next: Next) -> Response {
    let headers = request.headers().clone();
    let asked = |header: &str| {
        headers.get(header).and_then(|v| v.to_str().ok()).filter(|c| *c != ENGLISH && c.len() <= 20).map(str::to_string)
    };
    let (names, code) = match (asked("x-language"), asked("x-message-language")) {
        (Some(code), _) => (true, code),
        (None, Some(code)) => (false, code),
        (None, None) => return next.run(request).await,
    };
    let texts = async {
        let mut conn = db.acquire().await?;
        cache.texts(&mut conn, &code).await
    };
    match texts.await {
        Ok(Some(texts)) => REQUEST.scope(Some(Spoken { texts, names }), next.run(request)).await,
        Ok(None) => next.run(request).await,
        Err(error) => {
            tracing::warn!(%error, "the translations could not be read");
            next.run(request).await
        }
    }
}

/// Язык названий в ответе; `None` — исходный.
pub fn code() -> Option<String> {
    named(|texts| texts.code.clone()).filter(|code| code != ENGLISH)
}

/// Переводятся ли сообщения этого запроса.
pub fn translates() -> bool {
    spoken(|_| ()).is_some()
}

/// Название из настроек на языке запроса.
pub fn setup(kind: &str, owner: &str, part: &str, source: &str) -> String {
    named(|texts| texts.setup(kind, owner, part, source)).unwrap_or_else(|| source.to_string())
}

pub fn object(object: &str, source: &str) -> String {
    setup("object", object, "label", source)
}

pub fn field(object: &str, column: &str, source: &str) -> String {
    setup("field", &format!("{object}.{column}"), "label", source)
}

pub fn value(object: &str, column: &str, value: &str, source: &str) -> String {
    setup("value", &format!("{object}.{column}"), value, source)
}

/// Слова в названии записи прайс-листа («Seat (Retail, Term, Year, from 2027-01-01)») для `crm.entry_text`; исходный язык — пусто.
pub fn entry_words() -> String {
    if code().is_none() {
        return String::new();
    }
    let mut words = serde_json::Map::new();
    for (column, values) in [("selling_model", ["One-time", "Term", "Evergreen"]), ("billing_period", ["Month", "Quarter", "Year"])] {
        for word in values {
            words.insert(word.to_string(), value("pricebook_entry", column, word, word).into());
        }
    }
    words.insert("from {date}".to_string(), document_word("from {date}").into());
    Value::Object(words).to_string()
}

/// Сообщение сервера на языке запроса.
pub fn message(text: &str) -> String {
    spoken(|spoken| spoken.texts.message(text)).unwrap_or_else(|| text.to_string())
}

/// Список причин в ответе (`blockers`) — на языке запроса.
pub fn reasons(list: &mut Value) {
    for reason in list.as_array_mut().into_iter().flatten() {
        if let Value::String(text) = reason {
            *text = message(text);
        }
    }
}

/// Сообщение переводится, а вставленное в него `text` — уже такое, каким его покажут.
pub fn around(phrase: impl FnOnce(&str) -> String, text: &str) -> String {
    const HERE: &str = "\u{FFFC}";
    message(&phrase(HERE)).replace(HERE, text)
}

/// Сообщение, конец которого (`foreign`) написала не CRM: он остаётся как есть.
pub fn but(text: &str, foreign: Option<&str>) -> String {
    match foreign.and_then(|own| Some((text.strip_suffix(own)?, own))) {
        Some(("", own)) => own.to_string(),
        Some((start, own)) => around(|end| format!("{start}{end}"), own),
        None => message(text),
    }
}

/// Сообщение CRM, в конце которого бывают слова администратора: «… cannot be added: …». Они остаются как есть.
pub fn composed(text: &str, authored: &[String]) -> String {
    match authored.iter().filter(|own| text.strip_suffix(own.as_str()).is_some_and(|start| start.ends_with(": "))).max_by_key(|own| own.len()) {
        Some(own) => around(|end| format!("{}{end}", &text[..text.len() - own.len()]), own),
        None => message(text),
    }
}

/// Что CRM записала сама вперемешку со словами администратора (`authored`), через «; »: переводится только своё.
pub fn problems(text: &str, authored: &[String]) -> String {
    if !translates() {
        return text.to_string();
    }
    let mut said = Vec::new();
    let mut rest = text;
    loop {
        // Слова администратора бывают и с точкой с запятой внутри.
        let ends = |part: &&String| rest.strip_prefix(part.as_str()).is_some_and(|after| after.is_empty() || after.starts_with("; "));
        let own = authored.iter().filter(ends).map(String::len).max();
        let end = own.unwrap_or_else(|| rest.find("; ").unwrap_or(rest.len()));
        said.push(if own.is_some() { rest[..end].to_string() } else { composed(&rest[..end], authored) });
        match rest[end..].strip_prefix("; ") {
            Some(after) => rest = after,
            None => return said.join("; "),
        }
    }
}

/// Слово или фраза документа, пока его собирают ([`Document::read`]); подстановки остаются на месте.
pub fn document_word(text: &str) -> String {
    named(|texts| texts.document().get(text).map(|word| word.to_string())).flatten().unwrap_or_else(|| text.to_string())
}

/// Своя надпись администратора на языке запроса.
pub fn label(name: &str, source: &str) -> String {
    setup("label", name, "value", source)
}

/// Переводит `target[key]`, если там текст.
pub fn put(target: &mut Value, key: &str, translate: impl FnOnce(&str) -> String) {
    if let Some(text) = target.get(key).and_then(Value::as_str) {
        target[key] = Value::String(translate(text));
    }
}

fn each<'a>(list: &'a mut Value, key: &str) -> impl Iterator<Item = &'a mut Value> {
    list.get_mut(key).and_then(Value::as_array_mut).into_iter().flatten()
}

/// Описание объекта ([`crate::meta::describe`]) на языке запроса.
pub fn describe(described: &mut Value) {
    if code().is_none() {
        return;
    }
    let name = described["name"].as_str().unwrap_or_default().to_string();
    put(described, "label", |label| object(&name, label));
    each(described, "fields").for_each(|f| describe_field(&name, f));
}

/// Поле с его значениями — `{"name", "label", "picklist_values"}` — на языке запроса.
pub fn describe_field(object: &str, described: &mut Value) {
    let column = described["name"].as_str().unwrap_or_default().to_string();
    let source = described["label"].as_str().unwrap_or_default().to_string();
    put(described, "label", |label| field(object, &column, label));
    // Импорт узнаёт колонку файла и по исходной подписи.
    if described["label"] != source.as_str() {
        described["source_label"] = source.into();
    }
    for option in each(described, "picklist_values") {
        let stored = option["value"].as_str().unwrap_or_default().to_string();
        put(option, "label", |label| value(object, &column, &stored, label));
    }
}

/// Заголовки вкладок и секций страницы; `owner` — объект формы или Id приложения домашней.
pub fn page(owner: &str, page: &mut Value) {
    if code().is_none() {
        return;
    }
    match page {
        Value::Array(items) => items.iter_mut().for_each(|item| self::page(owner, item)),
        Value::Object(map) => {
            for (key, inside) in map.iter_mut() {
                match inside {
                    Value::String(label) if key == "label" => *label = setup("section", owner, label, label),
                    _ => self::page(owner, inside),
                }
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Данные записей: названия и описания продуктов
// ---------------------------------------------------------------------------

/// Что у каких объектов переводится.
pub const RECORD_COLUMNS: &[(&str, &[&str])] = &[
    ("product", &["name", "description"]),
    ("product_class", &["name", "description"]),
    ("attribute", &["name", "options", "description"]),
    ("bundle_group", &["name", "description"]),
    ("usage_type", &["name", "unit", "description"]),
];

pub fn record_columns(object: &str) -> &'static [&'static str] {
    RECORD_COLUMNS.iter().find(|(name, _)| *name == object).map_or(&[], |(_, columns)| columns)
}

/// Название записи `t` в запросе: у продуктов и того, из чего они состоят, — на языке запроса.
pub fn name_column(object: &str) -> &'static str {
    match object {
        "pricebook_entry" => "crm.entry_text(t.product_id, t.name)",
        _ if record_columns(object).contains(&"name") => "crm.record_text(t.id, 'name', t.name)",
        _ => "t.name",
    }
}

/// Условие «название записи `t` на языке запроса подходит»; `text` — условие на колонку с названием. `None` — названия у объекта одни.
/// Ищет по переводам, а не по собранному названию: собирать его для каждой строки прайс-листа дорого.
pub fn renamed(object: &str, text: impl Fn(&str) -> String) -> Option<String> {
    let id = if object == "pricebook_entry" { "product_id" } else { "id" };
    renames(object).then(|| {
        format!(
            "t.{id} IN (SELECT n.owner::crm.record_id FROM crm.translation n WHERE n.language = current_setting('crm.language') AND n.kind = 'record' AND n.part = 'name' AND {})",
            text("n.text")
        )
    })
}

/// Есть ли у записей объекта название на языке запроса, отличное от исходного.
pub fn renames(object: &str) -> bool {
    code().is_some() && name_column(object) != "t.name"
}

/// Подписи атрибутов и их значений: `label` — на языке запроса, у значений — `value_labels`, `{значение: подпись}`; сами значения
/// остаются какими были: их сравнивают и сохраняют.
pub async fn attributes<'a>(conn: &mut PgConnection, lists: impl Iterator<Item = &'a mut Value>) -> Result<(), ApiError> {
    let Some(language) = code() else { return Ok(()) };
    let rows: Vec<(String, String, String, String, String)> = sqlx::query_as(
        "SELECT a.code, a.id::text, t.part, t.source, t.text FROM crm.translation t JOIN crm.attribute a ON a.id = t.owner AND NOT a.is_deleted
          WHERE t.language = $1 AND t.kind = 'record'",
    )
    .bind(&language)
    .fetch_all(conn)
    .await?;
    let ids: HashMap<String, String> = rows.iter().map(|(code, id, ..)| (code.clone(), id.clone())).collect();
    let texts = Records(rows.into_iter().map(|(_, id, part, source, text)| ((id, part), (source, text))).collect());
    for attribute in lists.filter_map(Value::as_array_mut).flatten() {
        let Some(id) = attribute["code"].as_str().and_then(|code| ids.get(code)) else { continue };
        texts.put(attribute, "label", id, "name");
        let values = attribute["values"].as_array().into_iter().flatten().filter_map(Value::as_str);
        let labels: serde_json::Map<String, Value> = values.map(|value| (value.to_string(), texts.option(id, value).into())).collect();
        if !labels.is_empty() {
            attribute["value_labels"] = labels.into();
        }
    }
    Ok(())
}

/// Переводы записей: `(Id, колонка)` → `(исходный текст, перевод)`.
#[derive(Default)]
pub struct Records(HashMap<(String, String), (String, String)>);

impl Records {
    /// Переводы этих записей на язык `language`; `None` — исходный, переводить нечего.
    pub async fn load(conn: &mut PgConnection, language: Option<&str>, ids: &[String]) -> Result<Records, ApiError> {
        let Some(language) = language.filter(|code| *code != ENGLISH && !ids.is_empty()) else { return Ok(Records::default()) };
        let rows: Vec<(String, String, String, String)> =
            sqlx::query_as("SELECT owner, part, source, text FROM crm.translation WHERE language = $1 AND kind = 'record' AND owner = ANY ($2)")
                .bind(language)
                .bind(ids)
                .fetch_all(conn)
                .await?;
        Ok(Records(rows.into_iter().map(|(owner, part, source, text)| ((owner, part), (source, text))).collect()))
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Перевод текста записи. Исходный с тех пор изменили — показывается всё равно перевод: устаревшее видно на странице переводов.
    pub fn text(&self, id: &str, column: &str, source: &str) -> String {
        self.0.get(&(id.to_string(), column.to_string())).map_or(source, |(_, text)| text).to_string()
    }

    /// Переводит `target[key]` — колонку `column` записи `id`.
    pub fn put(&self, target: &mut Value, key: &str, id: &str, column: &str) {
        put(target, key, |source| self.text(id, column, source));
    }

    /// Подпись значения атрибута: перевод его списка — те же строки в том же порядке, что были при переводе.
    pub fn option(&self, id: &str, value: &str) -> String {
        let found = self.0.get(&(id.to_string(), "options".to_string())).and_then(|(source, text)| {
            let (from, to): (Vec<&str>, Vec<&str>) = (lines(source), lines(text));
            if from.len() != to.len() { None } else { from.iter().position(|line| *line == value).map(|at| to[at]) }
        });
        found.unwrap_or(value).to_string()
    }
}

/// Строки списка значений: пустые не в счёт.
pub fn lines(text: &str) -> Vec<&str> {
    text.lines().map(str::trim).filter(|line| !line.is_empty()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn messages(list: &[(&str, &str)]) -> Messages {
        Messages::new(list.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect())
    }

    #[test]
    fn a_message_is_known_by_its_pattern() {
        let texts = Texts {
            code: "uk".into(),
            own: HashMap::new(),
            shipped: Box::leak(Box::default()),
            messages: messages(&[
                ("field \"{name}\" is required", "поле «{name}» обов'язкове"),
                ("field \"{name}\" needs {expected}", "полю «{name}» потрібно {expected}"),
                ("a whole number", "ціле число"),
                ("line {line}: {message}", "рядок {line}: {message}"),
                ("record {n} has the same id as record {m}", "запис {m} — той самий, що {n}"),
                ("{a}{b}", "never"),
                ("{what} is required", "потрібно вказати: {what}"),
            ]),
        };
        for (said, wanted) in [
            ("field \"Close Date\" is required", "поле «Close Date» обов'язкове"),
            ("field \"Qty\" needs a whole number", "полю «Qty» потрібно ціле число"),
            ("line 3: field \"Qty\" is required", "рядок 3: поле «Qty» обов'язкове"),
            ("record 1 has the same id as record 2", "запис 2 — той самий, що 1"),
            ("line Q-1: field \"Qty\" is required", "рядок Q-1: поле «Qty» обов'язкове"),
            ("a date is required", "потрібно вказати: a date"),
            ("Acme: a date is required", "Acme: a date is required"),
            ("nothing like it", "nothing like it"),
            ("record  has the same id as record 2", "record  has the same id as record 2"),
        ] {
            assert_eq!(texts.message(said), wanted);
        }
    }

    #[test]
    fn a_translation_that_names_what_the_message_does_not_have_is_not_used() {
        assert_eq!(messages(&[("no {x}", "{y}")]).translate("no way", |_| None), None);
    }

    #[test]
    fn a_translated_list_of_values_keeps_its_order() {
        let records = Records(HashMap::from([(("1".into(), "options".into()), ("Red\nBlue\n".into(), "Червоний\n\nСиній".into()))]));
        assert_eq!([records.option("1", "Blue"), records.option("1", "Green"), records.option("2", "Red")], ["Синій", "Green", "Red"]);
    }

    /// Каждое слово, которое просит печать, есть в каталоге: иначе его нечем перевести.
    #[test]
    fn the_words_of_documents_are_in_the_catalog() {
        let catalog: Vec<String> = serde_json::from_str(include_str!("../../locale/documents.json")).unwrap();
        for file in [include_str!("print/crm.typ"), include_str!("print/quote.typ"), include_str!("print/invoice.typ")] {
            for (word, rest) in file.split("say(\"").skip(1).map(|rest| rest.split_once('"').unwrap()) {
                // Фразу собирают из начала и периода: в каталоге — все варианты целиком.
                let composed = rest.starts_with(" + ");
                assert!(catalog.iter().any(|known| if composed { known.starts_with(word) } else { known == word }), "say(\"{word}\")");
            }
        }
    }

    #[test]
    fn data_and_names_are_not_taken_for_messages() {
        let words = messages(&[
            ("{1} uses it: {2}", "його використовує {1}: {2}"),
            ("price rule \"{1}\"", "правило ціни «{1}»"),
            ("list view \"{1}\"", "представлення «{1}»"),
            ("{count} records", "записів: {count}"),
            ("ask to view {what}", "попросіть показати {what}"),
            ("it is now \"{value}\"", "тепер «{value}»"),
            ("type|text", "текст"),
            ("it needs {type_needed}", "потрібен {type_needed}"),
        ]);
        let texts = Texts { code: "uk".into(), own: HashMap::new(), shipped: Box::leak(Box::default()), messages: words };
        for (source, said) in [
            ("X uses it: price rule \"A, B\", list view \"C\"", "його використовує X: правило ціни «A, B», представлення «C»"),
            ("ask to view 12 records", "попросіть показати записів: 12"),
            ("ask to view Medical records", "попросіть показати Medical records"),
            ("it is now \"phone, text\"", "тепер «phone, text»"),
            ("it needs text", "потрібен текст"),
            ("text", "text"),
        ] {
            assert_eq!(texts.message(source), said);
        }
    }

    #[tokio::test]
    async fn the_words_of_the_administrator_stay_as_they_are() {
        let texts = Texts { code: "uk".into(), own: HashMap::new(), shipped: Box::leak(Box::default()), messages: messages(&[("{what} is required", "потрібно вказати: {what}")]) };
        let authored = ["A contract; signed is required".to_string(), "A contract".to_string()];
        let said = REQUEST.scope(Some(Spoken { texts: Arc::new(texts), names: true }), async { problems("a date is required; A contract; signed is required; a price is required", &authored) }).await;
        assert_eq!(said, "потрібно вказати: a date; A contract; signed is required; потрібно вказати: a price");
        let words = messages(&[("{what} is required", "потрібно вказати: {what}"), ("cannot be added: {reason}", "не додати: {reason}")]);
        let texts = Texts { code: "uk".into(), own: HashMap::new(), shipped: Box::leak(Box::default()), messages: words };
        let rule = crate::error::FieldError { message: "A contract is required".into(), field: None, authored: true, rule: Some("R1".into()) };
        let refused = crate::error::ApiError::several("validation_failed", vec![rule]);
        let refused = crate::error::ApiError { message: format!("cannot be added: {}", refused.message), ..refused };
        let (own, wrapped) = REQUEST
            .scope(Some(Spoken { texts: Arc::new(texts), names: true }), async { (composed("cannot be added: A contract is required", &["A contract is required".to_string()]), refused.said()) })
            .await;
        assert_eq!([own, wrapped], ["не додати: A contract is required", "не додати: A contract is required"]);
        assert_eq!(problems("a date is required", &authored), "a date is required");
    }

    #[test]
    fn a_word_with_a_context_is_known_by_both() {
        assert_eq!(shipped_text("uk", "interface", "", "length|Term", "Term"), Some("Строк"));
        assert_ne!(shipped_text("uk", "interface", "", "Term", "Term"), Some("Строк"));
    }

    /// Каталог сообщений собран по нынешнему коду.
    #[test]
    fn the_catalog_of_messages_is_fresh() {
        let check = std::process::Command::new("python3").args(["-B", "../locale/messages.py", "--check"]).output().unwrap();
        assert!(check.status.success(), "python3 locale/messages.py: {}{}", String::from_utf8_lossy(&check.stdout), String::from_utf8_lossy(&check.stderr));
    }

    /// У перевода те же подстановки, что у исходного: иначе сообщение потеряет имя поля.
    #[test]
    fn the_shipped_dictionaries_keep_the_names() {
        for (code, files) in FILES {
            // Тексты страниц с их формами числа проверяет клиент (`web/scripts/check-texts.mjs`).
            for file in &files[..3] {
                let words: Words = serde_json::from_str(file).unwrap_or_else(|e| panic!("{code}: {e}"));
                for (source, text) in words.iter().filter(|(_, text)| !text.is_empty()) {
                    assert_eq!(names_in(source), names_in(text), "{code}: {source}");
                }
            }
        }
    }
}
