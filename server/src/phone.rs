//! Номер телефона находит записи (MC-100, `docs/phone-calls.md`): по полям с видом текста «телефон»
//! (`crm.field.text_format`). Номера сравниваются цифрами с конца; цифры выделяет база (`crm.phone_tail`), и по тому же
//! выражению у каждого такого поля стоит индекс.
//!
//! Один и тот же номер пишут с кодом страны и без, с «8» или «0» перед кодом города: равны последние десять цифр — номер
//! тот же. Короче десяти — должны совпасть все цифры короткого: для поиска — не меньше семи, для привязки — не меньше
//! восьми. Семь цифр — местный номер без кода города: человеку его покажут, а сам звонок к нему не привяжется.
//!
//! Новый звонок (`voice_call`) без связей находит контакт, лид или клиента сам — среди записей, которые видит сохраняющий.

use std::collections::BTreeMap;

use axum::Json;
use axum::extract::{Query, State};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::ApiError;
use crate::meta::{ObjectMeta, quote_ident, view_name};
use crate::{AppState, begin_as};

/// Объект звонка.
pub const CALL_OBJECT: &str = "voice_call";
/// Статусы и направления, которые ставит панель Phone (MC-101, `docs/softphone.md`): в списках они есть всегда.
const KEPT_STATUSES: [&str; 6] = ["Ringing", "In Progress", "Completed", "Missed", "No Answer", "Failed"];
const KEPT_DIRECTIONS: [&str; 3] = ["Inbound", "Outbound", "Internal"];
/// Короче — только точное совпадение: с хвостом из трёх цифр совпал бы каждый сотый номер.
const MIN_TAIL: usize = 7;
/// Привязка строже поиска: местным номером из семи цифр кончаются и чужие номера, а поправить её некому.
const LINK_TAIL: usize = 8;
/// Дальше с конца идут код страны и выход на межгород: их пишут по-разному или не пишут вовсе.
const MAX_TAIL: usize = 10;
/// Сколько записей одного объекта отдаёт поиск.
const SHOWN: usize = 5;
/// Сколько совпавших записей привязка рассматривает: общий номер офиса бывает у сотен контактов. Больше — не привязывает.
const WEIGHED: i64 = 200;
const MAX_NUMBER_CHARS: usize = 80;
/// Связи, по которым видно, что звонок уже привязан.
const LINKS: [&str; 3] = ["contact_id", "lead_id", "account_id"];

/// Значения списка `object.field`, которые нельзя удалить; у прочих полей таких нет.
pub(crate) fn kept_values(object: &str, field: &str) -> &'static [&'static str] {
    match (object, field) {
        (CALL_OBJECT, "status") => &KEPT_STATUSES,
        (CALL_OBJECT, "direction") => &KEPT_DIRECTIONS,
        _ => &[],
    }
}

/// Номер, каким его ищут: цифры с конца и границы для индекса.
struct Sought {
    tail: String,
    /// Номера, у которых с искомым общие последние цифры — все его, но не больше десяти: от `lower` до `upper`.
    lower: String,
    upper: String,
    /// Номера короче этого, которыми искомый кончается.
    shorter: Vec<String>,
}

impl Sought {
    /// `None` — в номере нет цифр. `min` — сколько общих цифр с конца уже делают номера одним.
    async fn of(conn: &mut PgConnection, number: &str, min: usize) -> Result<Option<Self>, ApiError> {
        let tail: Option<String> = sqlx::query_scalar("SELECT crm.phone_tail($1)").bind(number).fetch_one(conn).await?;
        Ok(tail.map(|tail| Self::from_tail(tail, min)))
    }

    fn from_tail(tail: String, min: usize) -> Self {
        if tail.len() < min {
            // Пустые границы не находят ничего: остаётся равенство.
            return Self { shorter: vec![tail.clone()], tail, lower: String::new(), upper: String::new() };
        }
        // Цифры — один байт каждая; «:» идёт сразу за «9».
        let common = &tail[..tail.len().min(MAX_TAIL)];
        let shorter = (min..common.len()).map(|n| tail[..n].to_string()).collect();
        Self { lower: common.to_string(), upper: format!("{common}:"), shorter, tail }
    }
}

/// Совпадает ли номер в колонке `t.<column>` с искомым (`$1` — нижняя граница, `$2` — верхняя, `$3` — короткие хвосты).
fn hit(column: &str) -> String {
    let tail = format!("crm.phone_tail(t.{})", quote_ident(column));
    format!("({tail} ~>=~ $1 AND {tail} ~<~ $2 OR {tail} = ANY ($3))")
}

/// Тот же ли это номер целиком (`$4` — искомый хвост).
fn exact(columns: &[String]) -> String {
    let same: Vec<String> = columns.iter().map(|c| format!("coalesce(crm.phone_tail(t.{}) = $4, false)", quote_ident(c))).collect();
    format!("({})", same.join(" OR "))
}

fn any_hit(columns: &[String]) -> String {
    columns.iter().map(|c| hit(c)).collect::<Vec<_>>().join(" OR ")
}

/// Лид, ставший контактом, звонившего уже не представляет.
fn alive(object: &str) -> &'static str {
    if object == "lead" { " AND NOT t.is_converted" } else { "" }
}

/// Поля-телефоны по объектам: те, что пользователь видит, у объектов, записи которых он читает. Номера самих звонков — не люди.
async fn phone_fields(conn: &mut PgConnection, access: &Access) -> Result<BTreeMap<String, Vec<String>>, ApiError> {
    let fields: Vec<(String, String)> = sqlx::query_as(
        "SELECT c.relname::text, f.column_name
           FROM crm.field f JOIN pg_class c ON c.oid = f.object_rel
          WHERE f.text_format = 'phone'
          ORDER BY c.relname, f.column_name",
    )
    .fetch_all(conn)
    .await?;
    let mut by_object: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (object, field) in fields {
        if object != CALL_OBJECT && access.can(&object, Action::Read) && !access.field_hidden(&object, &field) {
            by_object.entry(object).or_default().push(field);
        }
    }
    Ok(by_object)
}

/// Записи объекта с таким номером: `[id, name, field]`. Сначала те, у кого номер совпал целиком, затем недавно изменённые.
async fn found(
    conn: &mut PgConnection,
    access: &Access,
    object: &str,
    columns: &[String],
    sought: &Sought,
) -> Result<Vec<(String, String, String)>, ApiError> {
    // Поле называется то, где номер совпал целиком, а нет такого — первое совпавшее.
    let same = columns.iter().map(|c| format!(" WHEN crm.phone_tail(t.{}) = $4 THEN {}", quote_ident(c), literal(c)));
    let field: String = same.chain(columns.iter().map(|c| format!(" WHEN {} THEN {}", hit(c), literal(c)))).collect();
    let sql = format!(
        "SELECT t.id::text, t.name, CASE{field} END
           FROM {view} t
          WHERE ({any}){alive} AND {condition}
          ORDER BY {exact} DESC, t.last_modified_date DESC, t.id LIMIT {limit}",
        exact = exact(columns),
        view = view_name(object),
        any = any_hit(columns),
        alive = alive(object),
        condition = access.condition(object, Action::Read),
        limit = SHOWN + 1,
    );
    Ok(sqlx::query_as(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&sought.lower)
        .bind(&sought.upper)
        .bind(&sought.shorter)
        .bind(&sought.tail)
        .fetch_all(conn)
        .await?)
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// Сколько записей объекта с таким номером и что у них общего.
struct Tally {
    count: i64,
    /// Запись, если она одна.
    id: Option<String>,
    /// Клиент, если он у всех один; только у контактов.
    account: Option<String>,
}

/// Считаются все совпавшие, как бы номер ни записали: кто из двух коллег с общим номером «тот самый», формат записи не решает.
async fn tally(conn: &mut PgConnection, access: &Access, object: &str, columns: &[String], sought: &Sought) -> Result<Tally, ApiError> {
    let account = if object == "contact" && !access.field_hidden(object, "account_id") { "t.account_id::text" } else { "NULL::text" };
    let sql = format!(
        "WITH hits AS (
             SELECT t.id::text AS id, {account} AS account
               FROM {view} t
              WHERE ({any}){alive} AND {condition}
              LIMIT {limit})
         SELECT count(*), min(id), count(DISTINCT account), coalesce(bool_or(account IS NULL), true), min(account) FROM hits",
        view = view_name(object),
        any = any_hit(columns),
        alive = alive(object),
        condition = access.condition(object, Action::Read),
        limit = WEIGHED + 1,
    );
    let (count, id, accounts, loose, account): (i64, Option<String>, i64, bool, Option<String>) = sqlx::query_as(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&sought.lower)
        .bind(&sought.upper)
        .bind(&sought.shorter)
        .fetch_one(conn)
        .await?;
    // Совпавших больше, чем рассмотрено: что у них общего, по части судить нельзя.
    if count > WEIGHED {
        return Ok(Tally { count, id: None, account: None });
    }
    Ok(Tally { count, id: id.filter(|_| count == 1), account: account.filter(|_| accounts == 1 && !loose) })
}

/// Видит ли пользователь клиента: чужого звонок за собой не открывает.
async fn sees_account(conn: &mut PgConnection, access: &Access, id: &str) -> Result<bool, ApiError> {
    if !access.can("account", Action::Read) {
        return Ok(false);
    }
    let sql = format!(
        "SELECT EXISTS (SELECT 1 FROM {} t WHERE t.id = $1 AND {})",
        view_name("account"),
        access.row_condition("account", Action::Read)
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_one(conn).await?)
}

/// Новый звонок: без названия называется по направлению, без связей — находит их по номеру собеседника. Собеседник
/// входящего звонка — `from_number`, исходящего — `to_number`; направление не названо — звонок входящий, как и в базе.
///
/// Номера в названии нет: название видят все, кто видит запись, а номер бывает скрыт правами на поле.
///
/// Привязывается то, что однозначно: единственный контакт (и его клиент), иначе клиент, общий для всех совпавших контактов,
/// иначе единственный лид, иначе единственный клиент. Несколько разных — выбирает человек. Вызывается после проверки
/// присланного: найденное пользователь не присылал, и права на эти поля ему не нужны.
pub(crate) async fn prepare(conn: &mut PgConnection, access: &Access, obj: &ObjectMeta, body: &mut Value) -> Result<(), ApiError> {
    if obj.name != CALL_OBJECT {
        return Ok(());
    }
    let Some(record) = body.as_object_mut() else { return Ok(()) };
    // Номер программы присылают и числом: база сохранит его текстом.
    let text = |record: &serde_json::Map<String, Value>, key: &str| match record.get(key) {
        Some(Value::String(text)) => Some(text.trim().to_string()).filter(|text| !text.is_empty()),
        Some(Value::Number(number)) => Some(number.to_string()),
        _ => None,
    };
    let (title, number) = match record.get("direction").and_then(Value::as_str).unwrap_or("Inbound") {
        "Inbound" => ("Inbound call", text(record, "from_number")),
        "Outbound" => ("Outbound call", text(record, "to_number")),
        "Internal" => ("Internal call", None),
        // Своё направление администратора: кто здесь собеседник, неизвестно.
        _ => ("Call", None),
    };
    if text(record, "name").is_none() {
        record.insert("name".to_string(), json!(title));
    }
    if LINKS.iter().any(|link| record.get(*link).is_some_and(|value| !value.is_null())) {
        return Ok(());
    }
    let Some(number) = number else { return Ok(()) };
    let Some(sought) = Sought::of(conn, &number, LINK_TAIL).await? else { return Ok(()) };
    let fields = phone_fields(conn, access).await?;
    for object in ["contact", "lead", "account"] {
        let columns = linked(obj, &fields, object);
        if columns.is_empty() {
            continue;
        }
        let found = tally(conn, access, object, columns, &sought).await?;
        if found.count == 0 {
            continue;
        }
        if let Some(id) = found.id {
            record.insert(format!("{object}_id"), json!(id));
        }
        if let Some(id) = found.account {
            if obj.field("account_id").is_some() && sees_account(conn, access, &id).await? {
                record.insert("account_id".to_string(), json!(id));
            }
        }
        // Нашлись, пусть и несколько разных: дальше искать — значит выбирать за человека.
        break;
    }
    Ok(())
}

/// Поля-телефоны объекта, на который у звонка есть ссылка `<объект>_id`.
fn linked<'a>(obj: &ObjectMeta, fields: &'a BTreeMap<String, Vec<String>>, object: &str) -> &'a [String] {
    if obj.field(&format!("{object}_id")).is_none() {
        return &[];
    }
    fields.get(object).map_or(&[], Vec::as_slice)
}

#[derive(Deserialize)]
pub struct MatchParams {
    number: Option<String>,
}

/// `GET /api/phone-matches?number=…` — записи с таким номером, которые видит пользователь: `{"number", "matches": [{"object",
/// "id", "name", "field"}], "more"}`. Сначала контакты, лиды и клиенты, затем прочие объекты с полями-телефонами; в каждом —
/// до пяти: совпавшие целиком, затем недавно изменённые; `more` — у какого-то объекта их больше.
pub async fn matches(State(state): State<AppState>, user: CurrentUser, Query(params): Query<MatchParams>) -> Result<Json<Value>, ApiError> {
    let number = params.number.unwrap_or_default();
    if number.chars().count() > MAX_NUMBER_CHARS {
        let message = format!("a phone number has {MAX_NUMBER_CHARS} characters at most");
        return Err(ApiError::bad_request("invalid_value", message).with_field("number"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let mut matches = Vec::new();
    let mut more = false;
    if let Some(sought) = Sought::of(&mut tx, &number, MIN_TAIL).await? {
        let fields = phone_fields(&mut tx, &access).await?;
        let first = ["contact", "lead", "account"];
        let rest = fields.keys().map(String::as_str).filter(|object| !first.contains(object));
        for object in first.into_iter().chain(rest) {
            let Some(columns) = fields.get(object) else { continue };
            let mut records = found(&mut tx, &access, object, columns, &sought).await?;
            more |= records.len() > SHOWN;
            records.truncate(SHOWN);
            matches.extend(records.into_iter().map(|(id, name, field)| json!({ "object": object, "id": id, "name": name, "field": field })));
        }
    }
    tx.commit().await?;
    Ok(Json(json!({ "number": number, "matches": matches, "more": more })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_number_is_sought_by_its_tail_and_a_short_one_exactly() {
        let bounds = |tail: &str, min: usize| {
            let sought = Sought::from_tail(tail.to_string(), min);
            assert_eq!(sought.tail, tail);
            (sought.lower, sought.upper, sought.shorter.join(" "))
        };
        let of = |lower: &str, upper: &str, shorter: &str| (lower.to_string(), upper.to_string(), shorter.to_string());
        // Двенадцать цифр: общими считаются десять с конца, код страны — нет.
        assert_eq!(bounds("765432144083", MIN_TAIL), of("7654321440", "7654321440:", "7654321 76543214 765432144"));
        assert_eq!(bounds("7654321440", MIN_TAIL), of("7654321440", "7654321440:", "7654321 76543214 765432144"));
        assert_eq!(bounds("765432144", MIN_TAIL), of("765432144", "765432144:", "7654321 76543214"));
        // Семь цифр — уже номер, но короче него искать нечего; шесть — только он сам.
        assert_eq!(bounds("7654321", MIN_TAIL), of("7654321", "7654321:", ""));
        assert_eq!(bounds("654321", MIN_TAIL), of("", "", "654321"));
        assert_eq!(bounds("1", MIN_TAIL), of("", "", "1"));
        // Привязке семи цифр мало: местный номер — только он сам, и хвостом длинного он не служит.
        assert_eq!(bounds("765432144083", LINK_TAIL), of("7654321440", "7654321440:", "76543214 765432144"));
        assert_eq!(bounds("76543214", LINK_TAIL), of("76543214", "76543214:", ""));
        assert_eq!(bounds("7654321", LINK_TAIL), of("", "", "7654321"));
    }
}
