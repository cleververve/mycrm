//! Счета и оплаты для бухгалтерии (MC-70, контракт — `docs/accounting-export.md`): файлы CSV за период. Что выгружено, помечено
//! номером выгрузки, и второй раз не выгрузится.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::billing::{ACCOUNT_OBJECT, INVOICE_LINE_OBJECT, INVOICE_OBJECT, PAYMENT_OBJECT};
use crate::error::{ApiError, ApiJson};
use crate::{AppState, begin_as, system_update};

/// Что ещё не выгружено.
const NEW_INVOICES: &str = "NOT t.is_deleted AND t.status <> 'Draft' AND t.accounting_export IS NULL";
const NEW_PAYMENTS: &str = "NOT t.is_deleted AND t.accounting_export IS NULL";

/// Колонка файла: заголовок, поле, из которого она взята, и как её читать. `t` — запись файла, `i` — счёт, `a` — клиент.
type Column = (&'static str, (&'static str, &'static str), &'static str);

const INVOICES: &[Column] = &[
    ("Invoice", (INVOICE_OBJECT, "name"), "t.name"),
    ("Kind", (INVOICE_OBJECT, "kind"), "t.kind"),
    ("Issue Date", (INVOICE_OBJECT, "issue_date"), "t.issue_date"),
    ("Due Date", (INVOICE_OBJECT, "due_date"), "t.due_date"),
    ("Account", (ACCOUNT_OBJECT, "name"), "a.name"),
    ("Account Number", (ACCOUNT_OBJECT, "account_number"), "a.account_number"),
    ("Bill To", (INVOICE_OBJECT, "bill_to"), "t.bill_to"),
    ("Customer Reference", (INVOICE_OBJECT, "reference"), "t.reference"),
    ("Currency", (INVOICE_OBJECT, "currency"), "t.currency"),
    ("Total", (INVOICE_OBJECT, "total"), "t.total"),
    ("Credit For", (INVOICE_OBJECT, "credited_invoice_id"), "c.name"),
    ("Written Off", (INVOICE_OBJECT, "is_written_off"), "CASE WHEN t.is_written_off THEN 'Yes' ELSE 'No' END"),
    ("Description", (INVOICE_OBJECT, "description"), "t.description"),
    ("Invoice Id", (INVOICE_OBJECT, "name"), "t.id"),
    ("Account Id", (INVOICE_OBJECT, "account_id"), "t.account_id"),
];
const LINES: &[Column] = &[
    ("Invoice", (INVOICE_OBJECT, "name"), "i.name"),
    ("Description", (INVOICE_LINE_OBJECT, "description"), "t.description"),
    ("Product Code", ("product", "product_code"), "p.product_code"),
    ("Quantity", (INVOICE_LINE_OBJECT, "quantity"), "t.quantity"),
    ("Price", (INVOICE_LINE_OBJECT, "unit_price"), "trim_scale(t.unit_price)"),
    ("Amount", (INVOICE_LINE_OBJECT, "amount"), "t.amount"),
    ("Currency", (INVOICE_OBJECT, "currency"), "i.currency"),
    ("From", (INVOICE_LINE_OBJECT, "period_start"), "t.period_start"),
    ("To", (INVOICE_LINE_OBJECT, "period_end"), "t.period_end"),
    ("Line Id", (INVOICE_LINE_OBJECT, "name"), "t.id"),
    ("Invoice Id", (INVOICE_OBJECT, "name"), "t.invoice_id"),
];
const PAYMENTS: &[Column] = &[
    ("Payment", (PAYMENT_OBJECT, "name"), "t.name"),
    ("Paid On", (PAYMENT_OBJECT, "paid_on"), "t.paid_on"),
    ("Invoice", (INVOICE_OBJECT, "name"), "i.name"),
    ("Account", (ACCOUNT_OBJECT, "name"), "a.name"),
    ("Account Number", (ACCOUNT_OBJECT, "account_number"), "a.account_number"),
    ("Amount", (PAYMENT_OBJECT, "amount"), "t.amount"),
    ("Currency", (INVOICE_OBJECT, "currency"), "i.currency"),
    ("Method", (PAYMENT_OBJECT, "method"), "t.method"),
    ("Reference", (PAYMENT_OBJECT, "reference"), "t.reference"),
    ("Offset By", (PAYMENT_OBJECT, "offset_payment_id"), "o.name"),
    ("Payment Id", (PAYMENT_OBJECT, "name"), "t.id"),
    ("Invoice Id", (PAYMENT_OBJECT, "invoice_id"), "t.invoice_id"),
];

/// Файл: имя, колонка базы, где он хранится, его колонки и записи выгрузки `$1`.
const FILES: [(&str, &str, &[Column], &str); 3] = [
    ("invoices.csv", "invoices_csv", INVOICES,
     "crm.invoice t LEFT JOIN crm.account a ON a.id = t.account_id LEFT JOIN crm.invoice c ON c.id = t.credited_invoice_id
      WHERE t.accounting_export = $1 ORDER BY t.issue_date, t.name, t.id"),
    ("invoice-lines.csv", "lines_csv", LINES,
     "crm.invoice_line t JOIN crm.invoice i ON i.id = t.invoice_id LEFT JOIN crm.product p ON p.id = t.product_id
      WHERE i.accounting_export = $1 AND NOT t.is_deleted ORDER BY i.issue_date, i.name, i.id, t.sort_order, t.id"),
    ("payments.csv", "payments_csv", PAYMENTS,
     "crm.payment t JOIN crm.invoice i ON i.id = t.invoice_id LEFT JOIN crm.account a ON a.id = i.account_id
      LEFT JOIN crm.payment o ON o.id = t.offset_payment_id WHERE t.accounting_export = $1 ORDER BY t.paid_on, t.name, t.id"),
];

/// Выгружает тот, кому роли дают менять любые счета и оплаты и видеть всё, что есть в файлах: в них счета всей компании.
async fn require_exporter(conn: &mut PgConnection, user: &CurrentUser) -> Result<(), ApiError> {
    let allowed: bool = sqlx::query_scalar("SELECT crm.exports_accounting($1)").bind(&user.id).fetch_one(&mut *conn).await?;
    if !allowed {
        return Err(ApiError::forbidden("to export for accounting, you need the right to change all invoices and all payments"));
    }
    let access = Access::load(conn, user).await?;
    for (_, (object, field), _) in FILES.iter().flat_map(|(_, _, columns, _)| *columns) {
        if !access.can(object, Action::Read) || access.field_hidden(object, field) {
            return Err(ApiError::forbidden(format!("the files have fields that your roles do not show you, for example \"{field}\" of \"{object}\"")));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Period {
    from: String,
    to: String,
}

impl Period {
    async fn check(&self, conn: &mut PgConnection) -> Result<(), ApiError> {
        let wrong = |field: &str, text: &str| Err(ApiError::bad_request("validation_failed", text).with_field(field));
        let is_date = |text: &str| text.len() == 10 && text.bytes().enumerate().all(|(n, b)| if n == 4 || n == 7 { b == b'-' } else { b.is_ascii_digit() });
        for (field, date) in [("from", &self.from), ("to", &self.to)] {
            let known: bool = is_date(date) && sqlx::query_scalar("SELECT pg_input_is_valid($1, 'date')").bind(date).fetch_one(&mut *conn).await?;
            if !known {
                return wrong(field, "enter a date like 2027-01-31");
            }
        }
        // Обе записаны как ГГГГ-ММ-ДД: порядок текста — порядок дат.
        if self.from > self.to {
            return wrong("to", "the period ends before it starts");
        }
        Ok(())
    }
}

/// Сколько счетов и оплат войдёт в выгрузку и сколько осталось невыгруженных до неё.
async fn counted(conn: &mut PgConnection, period: &Period) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT jsonb_build_object('invoices', count(*) FILTER (WHERE x.is_invoice AND x.day >= $1::date), 'payments', count(*) FILTER (WHERE NOT x.is_invoice AND x.day >= $1::date),
                'earlier', jsonb_build_object('invoices', count(*) FILTER (WHERE x.is_invoice AND x.day < $1::date),
                                              'payments', count(*) FILTER (WHERE NOT x.is_invoice AND x.day < $1::date),
                                              'since', min(x.day) FILTER (WHERE x.day < $1::date)))
           FROM (SELECT true AS is_invoice, t.issue_date AS day FROM crm.invoice t WHERE {NEW_INVOICES} AND t.issue_date <= $2::date
                 UNION ALL
                 SELECT false, t.paid_on FROM crm.payment t WHERE {NEW_PAYMENTS} AND t.paid_on <= $2::date) x"
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).bind(&period.from).bind(&period.to).fetch_one(conn).await?)
}

/// `GET /api/accounting-exports/preview?from=…&to=…` → `{"invoices", "payments", "earlier": {"invoices", "payments", "since"}}`.
pub async fn preview(State(state): State<AppState>, user: CurrentUser, Query(period): Query<Period>) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_exporter(&mut tx, &user).await?;
    period.check(&mut tx).await?;
    Ok(Json(counted(&mut tx, &period).await?))
}

const EXPORT_JSON: &str = "jsonb_build_object('number', e.number, 'from', e.date_from, 'to', e.date_to, 'invoices', e.invoices, 'payments', e.payments,
    'created_date', e.created_date, 'created_by', (SELECT u.name FROM crm.app_user u WHERE u.id = e.created_by_id))";

/// `GET /api/accounting-exports` → `{"exports": [...]}` — последние сто.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_exporter(&mut tx, &user).await?;
    let sql = format!("SELECT {EXPORT_JSON} FROM crm.accounting_export e ORDER BY e.number DESC LIMIT 100");
    let exports: Vec<Value> = sqlx::query_scalar(AssertSqlSafe(sql)).fetch_all(&mut *tx).await?;
    Ok(Json(json!({ "exports": exports })))
}

/// `POST /api/accounting-exports` `{"from", "to"}` — выгрузить то, что ещё не выгружали.
pub async fn create(State(state): State<AppState>, user: CurrentUser, ApiJson(period): ApiJson<Period>) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_exporter(&mut tx, &user).await?;
    period.check(&mut tx).await?;
    lock(&mut tx).await?;
    let found = counted(&mut tx, &period).await?;
    if found["invoices"] == 0 && found["payments"] == 0 {
        return Err(ApiError::bad_request("nothing_to_export", "there is nothing new to export for these dates"));
    }
    let number: i32 = sqlx::query_scalar("INSERT INTO crm.accounting_export (date_from, date_to, created_by_id) VALUES ($1::date, $2::date, $3) RETURNING number")
        .bind(&period.from)
        .bind(&period.to)
        .bind(&user.id)
        .fetch_one(&mut *tx)
        .await?;
    // Сначала оплаты, потом счета: в том же порядке их блокирует правка оплаты.
    system_update(&mut tx).await?;
    let mut marked = [0i64; 2];
    for (n, (table, day, new)) in [("payment", "paid_on", NEW_PAYMENTS), ("invoice", "issue_date", NEW_INVOICES)].into_iter().enumerate() {
        let sql = format!("UPDATE crm.{table} t SET accounting_export = $1 WHERE {new} AND t.{day} BETWEEN $2::date AND $3::date");
        marked[n] = sqlx::query(AssertSqlSafe(sql)).bind(number).bind(&period.from).bind(&period.to).execute(&mut *tx).await?.rows_affected() as i64;
    }
    for (_, column, columns, from) in FILES {
        let csv = csv(&mut tx, columns, from, number).await?;
        let sql = format!("UPDATE crm.accounting_export SET {column} = $2 WHERE number = $1");
        sqlx::query(AssertSqlSafe(sql)).bind(number).bind(csv).execute(&mut *tx).await?;
    }
    let sql = format!("UPDATE crm.accounting_export e SET invoices = $2, payments = $3 WHERE e.number = $1 RETURNING {EXPORT_JSON}");
    let made: Value = sqlx::query_scalar(AssertSqlSafe(sql)).bind(number).bind(marked[1]).bind(marked[0]).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(made)))
}

/// Выгружают и возвращают по очереди.
async fn lock(conn: &mut PgConnection) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('crm.accounting_export'))").execute(conn).await?;
    Ok(())
}

async fn csv(conn: &mut PgConnection, columns: &[Column], from: &str, number: i32) -> Result<String, ApiError> {
    let cells: Vec<String> = columns.iter().map(|(.., sql)| format!("({sql})::text")).collect();
    let sql = format!("SELECT ARRAY[{}] FROM {from}", cells.join(", "));
    let rows: Vec<Vec<Option<String>>> = sqlx::query_scalar(AssertSqlSafe(sql)).bind(number).fetch_all(conn).await?;
    let mut text = line(columns.iter().map(|(title, ..)| *title));
    for row in &rows {
        text.push_str(&line(row.iter().map(|cell| cell.as_deref().unwrap_or_default())));
    }
    Ok(text)
}

/// Строка CSV. Текст, который Excel принял бы за формулу, — с апострофом впереди, как в выгрузке списков; число не трогают.
fn line<'a>(cells: impl Iterator<Item = &'a str>) -> String {
    let cell = |text: &str| {
        let is_number = text.strip_prefix('-').is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit() || c == '.'));
        let text = if text.starts_with(['=', '+', '-', '@', '\t', '\r']) && !is_number { format!("'{text}") } else { text.to_string() };
        if text.contains([',', '"', '\n', '\r']) { format!("\"{}\"", text.replace('"', "\"\"")) } else { text }
    };
    cells.map(cell).collect::<Vec<_>>().join(",") + "\r\n"
}

fn missing() -> ApiError {
    ApiError::not_found("there is no such export")
}

/// `GET /api/accounting-exports/{number}/{file}` — `invoices.csv`, `invoice-lines.csv` или `payments.csv`, каким он ушёл.
pub async fn file(State(state): State<AppState>, user: CurrentUser, Path((number, file)): Path<(i32, String)>) -> Result<Response, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_exporter(&mut tx, &user).await?;
    let (name, column, ..) = FILES.into_iter().find(|(name, ..)| *name == file).ok_or_else(missing)?;
    let sql = format!("SELECT {column} FROM crm.accounting_export WHERE number = $1");
    let text: Option<String> = sqlx::query_scalar(AssertSqlSafe(sql)).bind(number).fetch_optional(&mut *tx).await?;
    // С BOM: без него Excel читает UTF-8 как местную кодировку.
    let text = format!("\u{feff}{}", text.ok_or_else(missing)?);
    let headers = [
        (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_string()),
        (header::CONTENT_DISPOSITION, format!("attachment; filename=\"export-{number}-{name}\"")),
    ];
    Ok((headers, text).into_response())
}

/// `DELETE /api/accounting-exports/{number}` — выгрузку не загрузили в бухгалтерию: её записи снова ждут выгрузки.
pub async fn take_back(State(state): State<AppState>, user: CurrentUser, Path(number): Path<i32>) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_exporter(&mut tx, &user).await?;
    lock(&mut tx).await?;
    if sqlx::query("DELETE FROM crm.accounting_export WHERE number = $1").bind(number).execute(&mut *tx).await?.rows_affected() == 0 {
        return Err(missing());
    }
    // И у записей в корзине.
    system_update(&mut tx).await?;
    for table in ["payment", "invoice"] {
        let sql = format!("UPDATE crm.{table} SET accounting_export = NULL WHERE accounting_export = $1");
        sqlx::query(AssertSqlSafe(sql)).bind(number).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cell_is_never_a_formula() {
        let cells = ["=1+1", "-5.00", "-", "+380 44", "a \"b\", c", "", "@x"];
        assert_eq!(line(cells.into_iter()), "'=1+1,-5.00,'-,'+380 44,\"a \"\"b\"\", c\",,'@x\r\n");
    }
}
