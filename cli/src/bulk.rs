//! Общее у массовых команд (`role`, `group`): чтение CSV, отправка строк частями с итогом,
//! выгрузка страницами.

use serde_json::{Value, json};

use crate::client::{Client, Failure};

/// Сколько строк принимает один запрос (`role_assignments.rs`, `groups.rs` сервера).
const BATCH: usize = 200;
const PAGE: usize = 1000;

/// Строка запроса.
pub struct Row {
    /// Строка файла; у строк из аргументов её нет.
    pub line: Option<u64>,
    pub value: Value,
}

/// Файл CSV: у нужных колонок — есть ли они, строки — номер и ячейки в порядке `wanted`
/// (колонки нет — пусто). Заголовок обязателен, регистр не важен, лишние колонки не мешают.
pub struct Table<const N: usize> {
    pub present: [bool; N],
    pub rows: Vec<(u64, [String; N])>,
    /// Заголовки файла — для сообщений.
    pub headers: String,
}

pub fn read_table<const N: usize>(text: &str, wanted: [&str; N]) -> Result<Table<N>, Failure> {
    let mut reader = csv::ReaderBuilder::new().trim(csv::Trim::All).from_reader(text.trim_start_matches('\u{feff}').as_bytes());
    let bad = |e: csv::Error| Failure::local(format!("bad CSV: {e}"));
    let headers = reader.headers().map_err(bad)?.clone();
    let columns = wanted.map(|name| headers.iter().position(|h| h.eq_ignore_ascii_case(name)));
    let mut rows = Vec::new();
    for record in reader.records() {
        let record = record.map_err(bad)?;
        let line = record.position().map(|p| p.line()).unwrap_or_default();
        rows.push((line, columns.map(|c| c.and_then(|c| record.get(c)).map(unescape).unwrap_or_default().to_string())));
    }
    Ok(Table { present: columns.map(|c| c.is_some()), rows, headers: headers.iter().collect::<Vec<_>>().join(", ") })
}

/// Что вышло из массового изменения.
#[derive(Default)]
pub struct Report {
    changed: usize,
    unchanged: usize,
    errors: Vec<Value>,
    /// Запрос, на котором остановились: его строки и все следующие не подтверждены.
    stopped: Option<(usize, Value)>,
}

impl Report {
    pub fn is_clean(&self) -> bool {
        self.errors.is_empty() && self.stopped.is_none()
    }

    /// `done` — как назвать сделанное: `assigned`, `added`.
    pub fn to_json(&self, done: &str) -> Value {
        let mut answer = json!({
            done: self.changed,
            "unchanged": self.unchanged,
            "failed": self.errors.len(),
            "errors": self.errors,
        });
        if let Some((rows, error)) = &self.stopped {
            answer["not_confirmed"] = json!(rows);
            answer["stopped_by"] = error.clone();
            answer["hint"] = json!("run the same command again: what is already done stays unchanged");
        }
        answer
    }
}

/// Шлёт строки частями по [`BATCH`]: `{"action", <key>: [строки]}`. Отказ всего запроса или
/// обрыв связи останавливает отправку: прошла ли эта часть, неизвестно, а повтор безопасен.
pub fn change(action: &str, key: &str, rows: &[Row], send: impl Fn(&Value) -> Result<Value, Failure>) -> Report {
    let mut report = Report::default();
    for (index, part) in rows.chunks(BATCH).enumerate() {
        let values: Vec<&Value> = part.iter().map(|r| &r.value).collect();
        let answer = send(&json!({ "action": action, key: values }));
        let results = answer.and_then(|a| match a["results"].as_array() {
            Some(results) if results.len() == part.len() => Ok(results.clone()),
            _ => Err(Failure::local("unexpected answer: a result for every row was expected")),
        });
        let results = match results {
            Ok(results) => results,
            Err(failure) => {
                report.stopped = Some((rows.len() - index * BATCH, failure.to_json()));
                break;
            }
        };
        for (row, result) in part.iter().zip(&results) {
            match result["result"].as_str() {
                Some("unchanged") => report.unchanged += 1,
                Some(_) => report.changed += 1,
                None => {
                    let mut error = row.value.clone();
                    error["error"] = result["error"].clone();
                    if let Some(line) = row.line {
                        error["line"] = json!(line);
                    }
                    report.errors.push(error);
                }
            }
        }
    }
    report
}

/// Перечень целиком, страница за страницей: `cursor` — параметр, которым сервер берёт
/// `next` прежней страницы. С `most` — не больше стольких строк; второе значение ответа —
/// остались ли на сервере ещё.
pub fn pages(
    client: &Client,
    path: &str,
    key: &str,
    cursor: &'static str,
    query: Vec<(&'static str, String)>,
    most: Option<usize>,
) -> Result<(Vec<Value>, bool), Failure> {
    collect(key, cursor, query, most, |query| client.get(path, query))
}

fn collect(
    key: &str,
    cursor: &'static str,
    query: Vec<(&'static str, String)>,
    most: Option<usize>,
    get: impl Fn(&[(&str, String)]) -> Result<Value, Failure>,
) -> Result<(Vec<Value>, bool), Failure> {
    let mut rows = Vec::new();
    let mut next: Option<String> = None;
    loop {
        let limit = most.map_or(PAGE, |most| PAGE.min(most - rows.len()));
        if limit == 0 {
            return Ok((rows, next.is_some()));
        }
        let mut query = query.clone();
        query.push(("limit", limit.to_string()));
        query.extend(next.take().map(|n| (cursor, n)));
        let mut answer = get(&query)?;
        let Value::Array(page) = answer[key].take() else {
            return Err(Failure::local(format!("unexpected answer: no \"{key}\"")));
        };
        rows.extend(page);
        next = match &answer["next"] {
            Value::Null => return Ok((rows, false)),
            Value::String(text) => Some(text.clone()),
            other => Some(other.to_string()),
        };
    }
}

/// Ячейка, которую Excel выполнил бы как формулу, выгружается с апострофом впереди, а
/// чтение его снимает — как у выгрузки списков (docs/csv-import-export.md).
fn is_formula(text: &str) -> bool {
    text.starts_with(['=', '+', '-', '@', '\t', '\r'])
}

pub fn unescape(cell: &str) -> &str {
    cell.strip_prefix('\'').filter(|rest| is_formula(rest)).unwrap_or(cell)
}

pub fn escape(text: &str) -> String {
    if is_formula(text) { format!("'{text}") } else { text.to_string() }
}

/// CSV из строк ответа: колонка и ключ строки. `null` — пустая ячейка.
pub fn to_csv(columns: &[(&str, &str)], rows: &[Value]) -> Result<String, Failure> {
    let mut writer = csv::Writer::from_writer(Vec::new());
    let bad = |e: csv::Error| Failure::local(e.to_string());
    writer.write_record(columns.iter().map(|(name, _)| name)).map_err(bad)?;
    for row in rows {
        let cells = columns.iter().map(|(_, key)| match &row[*key] {
            Value::Null => String::new(),
            Value::String(text) => escape(text),
            other => other.to_string(),
        });
        writer.write_record(cells).map_err(bad)?;
    }
    let bytes = writer.into_inner().map_err(|e| Failure::local(e.to_string()))?;
    String::from_utf8(bytes).map_err(|e| Failure::local(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn rows(count: usize) -> Vec<Row> {
        (0..count)
            .map(|n| Row { line: Some(n as u64 + 2), value: json!({ "user": format!("u{n}"), "role": "Sales" }) })
            .collect()
    }

    #[test]
    fn rows_go_in_parts_and_every_row_is_accounted_for() {
        let sizes = RefCell::new(Vec::new());
        let report = change("assign", "assignments", &rows(401), |body| {
            let rows = body["assignments"].as_array().unwrap();
            sizes.borrow_mut().push(rows.len());
            let results: Vec<Value> = rows
                .iter()
                .map(|r| match r["user"].as_str().unwrap() {
                    "u0" => json!({ "result": "unchanged" }),
                    "u200" => json!({ "error": { "code": "invalid_reference" } }),
                    _ => json!({ "result": "assigned" }),
                })
                .collect();
            Ok(json!({ "results": results }))
        });
        assert_eq!(*sizes.borrow(), [200, 200, 1]);
        assert!(!report.is_clean());
        assert_eq!(
            report.to_json("assigned"),
            json!({ "assigned": 399, "unchanged": 1, "failed": 1,
                    "errors": [{ "user": "u200", "role": "Sales", "error": { "code": "invalid_reference" }, "line": 202 }] })
        );
    }

    #[test]
    fn a_lost_request_stops_the_rest() {
        let calls = RefCell::new(0);
        let report = change("unassign", "assignments", &rows(450), |body| {
            *calls.borrow_mut() += 1;
            if *calls.borrow() == 2 {
                return Err(Failure::local("connection lost"));
            }
            Ok(json!({ "results": vec![json!({ "result": "unassigned" }); body["assignments"].as_array().unwrap().len()] }))
        });
        let answer = report.to_json("unassigned");
        assert_eq!((*calls.borrow(), report.is_clean()), (2, false));
        assert_eq!((&answer["unassigned"], &answer["not_confirmed"]), (&json!(200), &json!(250)));
        assert_eq!(answer["stopped_by"]["error"]["message"], "connection lost");
    }

    #[test]
    fn lists_are_read_to_the_end_or_to_the_limit() {
        let read = |most: Option<usize>| {
            let asked = RefCell::new(Vec::new());
            let (rows, more) = collect("events", "before", vec![("user", "dana".into())], most, |query| {
                let get = |key: &str| query.iter().find(|q| q.0 == key).map(|q| q.1.clone());
                assert_eq!(get("user").as_deref(), Some("dana"));
                asked.borrow_mut().push((get("limit").unwrap(), get("before")));
                let last = get("before").is_some();
                let size = get("limit").unwrap().parse::<usize>().unwrap().min(if last { 5 } else { 1000 });
                Ok(json!({ "events": vec![1; size], "next": if last { Value::Null } else { json!(77) } }))
            })
            .unwrap();
            (rows.len(), more, asked.into_inner())
        };
        let (thousand, next) = ("1000".to_string(), Some("77".to_string()));
        assert_eq!(read(None), (1005, false, vec![(thousand.clone(), None), (thousand.clone(), next.clone())]));
        assert_eq!(read(Some(1002)), (1002, false, vec![(thousand.clone(), None), ("2".into(), next)]));
        assert_eq!(read(Some(10)), (10, true, vec![("10".into(), None)]));
    }
}
