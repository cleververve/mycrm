//! Команды `mycrm role`: файл назначений и колонки выгрузок.

use serde_json::json;

use crate::bulk::{Row, read_table};
use crate::client::Failure;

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

pub fn row(line: Option<u64>, user: &str, role: &str) -> Row {
    Row { line, value: json!({ "user": user, "role": role }) }
}

/// Назначения из CSV. Нужны `user` и `role`; без колонки `role` роль у всех строк —
/// `default_role`. Пустая ячейка — ошибка всего файла: до сервера ничего не доходит.
pub fn read_rows(text: &str, default_role: Option<&str>) -> Result<Vec<Row>, Failure> {
    let table = read_table(text, ["user", "role"])?;
    let found = &table.headers;
    if !table.present[0] {
        return Err(Failure::local(format!("the file has no \"user\" column, only: {found}")));
    }
    // Обе роли сразу — неясно, какая верна.
    match (table.present[1], default_role) {
        (false, None) => return Err(Failure::local(format!("the file has no \"role\" column, only: {found}; add it or give --role"))),
        (true, Some(_)) => return Err(Failure::local("the file has its own \"role\" column: drop --role")),
        _ => {}
    }
    if table.rows.is_empty() {
        return Err(Failure::local("the file has no rows"));
    }
    table
        .rows
        .iter()
        .map(|(line, [user, role])| {
            let role = default_role.unwrap_or(role);
            if user.is_empty() || role.is_empty() {
                return Err(Failure::local(format!("line {line}: the user and the role must not be empty")));
            }
            Ok(row(Some(*line), user, role))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bulk::to_csv;

    fn read(text: &str, role: Option<&str>) -> Result<Vec<(u64, String, String)>, String> {
        let text_of = |v: &serde_json::Value| v.as_str().unwrap().to_string();
        match read_rows(text, role) {
            Ok(rows) => Ok(rows.iter().map(|r| (r.line.unwrap(), text_of(&r.value["user"]), text_of(&r.value["role"]))).collect()),
            Err(e) => Err(text_of(&e.to_json()["error"]["message"])),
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
}
