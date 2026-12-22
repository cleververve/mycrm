//! Команды `mycrm role`: файл назначений, отправка частями, выгрузка страницами.

use serde_json::{Value, json};

use crate::client::{Client, Failure};

/// Сколько назначений принимает один запрос (`role_assignments.rs` сервера).
const BATCH: usize = 200;
const PAGE: usize = 1000;

/// Колонки выгрузки; `user` и `role` читает обратно `role assign --file`.
pub const LIST_COLUMNS: &[(&str, &str)] = &[
    ("user", "username"),
    ("role", "role_name"),
    ("main", "main"),
    ("user_name", "user_name"),
    ("user_id", "user_id"),
    ("role_id", "role_id"),
    ("role_deleted", "role_deleted"),
    ("assigned_by", "created_by_name"),
    ("assigned_date", "created_date"),
];

pub const HISTORY_COLUMNS: &[(&str, &str)] = &[
    ("date", "created_date"),
    ("event", "event"),
    ("user", "username"),
    ("role", "role_name"),
    ("main", "main"),
    ("by", "created_by_name"),
    ("user_id", "user_id"),
    ("role_id", "role_id"),
];

pub struct Pair {
    /// Строка файла; у назначений из аргументов её нет.
    pub line: Option<u64>,
    pub user: String,
    pub role: String,
}

/// Назначения из CSV. Заголовок обязателен, лишние колонки не мешают. Нужны `user` и
/// `role`; без колонки `role` роль у всех строк — `default_role`. Пустая ячейка —
/// ошибка всего файла: до сервера ничего не доходит.
pub fn read_pairs(text: &str, default_role: Option<&str>) -> Result<Vec<Pair>, Failure> {
    let mut reader = csv::ReaderBuilder::new().trim(csv::Trim::All).from_reader(text.trim_start_matches('\u{feff}').as_bytes());
    let bad = |e: csv::Error| Failure::local(format!("bad CSV: {e}"));
    let headers = reader.headers().map_err(bad)?.clone();
    let column = |name: &str| headers.iter().position(|h| h.eq_ignore_ascii_case(name));
    let found = || headers.iter().collect::<Vec<_>>().join(", ");
    let user = column("user").ok_or_else(|| Failure::local(format!("the file has no \"user\" column, only: {}", found())))?;
    let role = column("role");
    // Обе роли сразу — неясно, какая верна.
    match (role, default_role) {
        (None, None) => return Err(Failure::local(format!("the file has no \"role\" column, only: {}; add it or give --role", found()))),
        (Some(_), Some(_)) => return Err(Failure::local("the file has its own \"role\" column: drop --role")),
        _ => {}
    }
    let mut pairs = Vec::new();
    for record in reader.records() {
        let record = record.map_err(bad)?;
        let line = record.position().map(|p| p.line());
        let cell = |index: usize| unescape(record.get(index).unwrap_or_default()).to_string();
        let pair = Pair { line, user: cell(user), role: role.map_or_else(|| default_role.unwrap_or_default().to_string(), cell) };
        if pair.user.is_empty() || pair.role.is_empty() {
            let line = line.unwrap_or_default();
            return Err(Failure::local(format!("line {line}: the user and the role must not be empty")));
        }
        pairs.push(pair);
    }
    if pairs.is_empty() {
        return Err(Failure::local("the file has no rows"));
    }
    Ok(pairs)
}

/// Что вышло из назначения или снятия.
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

    pub fn to_json(&self, action: &str) -> Value {
        let mut answer = json!({
            format!("{action}ed"): self.changed,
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

/// Шлёт назначения частями по [`BATCH`]. Отказ всего запроса или обрыв связи
/// останавливает отправку: прошла ли эта часть, неизвестно, а повтор безопасен.
pub fn change(action: &str, pairs: &[Pair], send: impl Fn(&Value) -> Result<Value, Failure>) -> Report {
    let mut report = Report::default();
    for (index, part) in pairs.chunks(BATCH).enumerate() {
        let assignments: Vec<Value> = part.iter().map(|p| json!({ "user": p.user, "role": p.role })).collect();
        let answer = send(&json!({ "action": action, "assignments": assignments }));
        let results = answer.and_then(|a| match a["results"].as_array() {
            Some(results) if results.len() == part.len() => Ok(results.clone()),
            _ => Err(Failure::local("unexpected answer: a result for every row was expected")),
        });
        let results = match results {
            Ok(results) => results,
            Err(failure) => {
                report.stopped = Some((pairs.len() - index * BATCH, failure.to_json()));
                break;
            }
        };
        for (pair, result) in part.iter().zip(&results) {
            match result["result"].as_str() {
                Some("unchanged") => report.unchanged += 1,
                Some(_) => report.changed += 1,
                None => {
                    let mut error = json!({ "user": pair.user, "role": pair.role, "error": result["error"] });
                    if let Some(line) = pair.line {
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

fn unescape(cell: &str) -> &str {
    cell.strip_prefix('\'').filter(|rest| is_formula(rest)).unwrap_or(cell)
}

/// CSV из строк ответа: колонка и ключ строки. `null` — пустая ячейка.
pub fn to_csv(columns: &[(&str, &str)], rows: &[Value]) -> Result<String, Failure> {
    let mut writer = csv::Writer::from_writer(Vec::new());
    let bad = |e: csv::Error| Failure::local(e.to_string());
    writer.write_record(columns.iter().map(|(name, _)| name)).map_err(bad)?;
    for row in rows {
        let cells = columns.iter().map(|(_, key)| match &row[*key] {
            Value::Null => String::new(),
            Value::String(text) if is_formula(text) => format!("'{text}"),
            Value::String(text) => text.clone(),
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

    fn read(text: &str, role: Option<&str>) -> Result<Vec<(u64, String, String)>, String> {
        match read_pairs(text, role) {
            Ok(pairs) => Ok(pairs.into_iter().map(|p| (p.line.unwrap(), p.user, p.role)).collect()),
            Err(e) => Err(e.to_json()["error"]["message"].as_str().unwrap().to_string()),
        }
    }

    fn row(line: u64, user: &str, role: &str) -> (u64, String, String) {
        (line, user.into(), role.into())
    }

    #[test]
    fn files_name_the_user_and_the_role() {
        let text = "\u{feff}Role,note,USER\n\"Sales, East\",x, dana \nSupport,,lee\n";
        assert_eq!(read(text, None), Ok(vec![row(2, "dana", "Sales, East"), row(3, "lee", "Support")]));
        assert_eq!(read("user\ndana\n", Some("Sales")), Ok(vec![row(2, "dana", "Sales")]));
        for (text, role, expected) in [
            ("user\ndana\n", None, "no \"role\" column"),
            ("login,role\ndana,Sales\n", None, "no \"user\" column, only: login, role"),
            ("user,role\ndana,Sales\n", Some("Support"), "drop --role"),
            ("user,role\ndana,Sales\n,Sales\n", None, "line 3"),
            ("user,role\ndana,\n", None, "line 2"),
            ("user,role\ndana\n", None, "bad CSV"),
            ("user,role\n", None, "no rows"),
        ] {
            let message = read(text, role).unwrap_err();
            assert!(message.contains(expected), "{text:?}: {message}");
        }
    }

    #[test]
    fn an_exported_list_is_read_back() {
        let rows = [json!({ "username": "dana", "role_name": "Sales, \"East\"", "main": false, "created_by_name": null })];
        let text = to_csv(LIST_COLUMNS, &rows).unwrap();
        assert!(text.contains(",false,"), "{text}");
        assert_eq!(read(&text, None), Ok(vec![row(2, "dana", "Sales, \"East\"")]));

        // Название, похожее на формулу, уходит с апострофом и возвращается без него; свой апостроф остаётся.
        for (name, cell) in [("=1+1", "'=1+1"), ("'Quoted'", "'Quoted'")] {
            let text = to_csv(LIST_COLUMNS, &[json!({ "username": "dana", "role_name": name })]).unwrap();
            assert!(text.contains(&format!("dana,{cell},")), "{text}");
            assert_eq!(read(&text, None), Ok(vec![row(2, "dana", name)]));
        }
    }

    fn pairs(count: usize) -> Vec<Pair> {
        (0..count).map(|n| Pair { line: Some(n as u64 + 2), user: format!("u{n}"), role: "Sales".into() }).collect()
    }

    #[test]
    fn rows_go_in_parts_and_every_row_is_accounted_for() {
        let sizes = RefCell::new(Vec::new());
        let report = change("assign", &pairs(401), |body| {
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
            report.to_json("assign"),
            json!({ "assigned": 399, "unchanged": 1, "failed": 1,
                    "errors": [{ "user": "u200", "role": "Sales", "error": { "code": "invalid_reference" }, "line": 202 }] })
        );
    }

    #[test]
    fn a_lost_request_stops_the_rest() {
        let calls = RefCell::new(0);
        let report = change("unassign", &pairs(450), |body| {
            *calls.borrow_mut() += 1;
            if *calls.borrow() == 2 {
                return Err(Failure::local("connection lost"));
            }
            Ok(json!({ "results": vec![json!({ "result": "unassigned" }); body["assignments"].as_array().unwrap().len()] }))
        });
        let answer = report.to_json("unassign");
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
