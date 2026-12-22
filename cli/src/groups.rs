//! Команды `mycrm group`: файл состава и колонки выгрузок.

use serde_json::{Map, Value, json};

use crate::bulk::{Row, read_table};
use crate::client::Failure;

/// Кого можно назвать участником: имена колонок файла и ключей запроса.
pub const MEMBERS: [&str; 3] = ["user", "role", "member_group"];

/// Колонки выгрузки; первые четыре читает обратно `group add --file`.
pub const LIST_COLUMNS: &[(&str, &str)] = &[
    ("group", "group_name"),
    ("user", "username"),
    ("role", "role_name"),
    ("member_group", "member_group_name"),
    ("user_name", "user_name"),
    ("in_recycle_bin", "deleted"),
    ("group_id", "group_id"),
    ("user_id", "user_id"),
    ("role_id", "role_id"),
    ("member_group_id", "member_group_id"),
    ("added_by", "created_by_name"),
    ("added_date", "created_date"),
];

pub const USERS_COLUMNS: &[(&str, &str)] = &[("user", "username"), ("user_name", "user_name"), ("user_id", "user_id")];

/// Строка запроса: группа и участник — ключ из [`MEMBERS`] и кто это.
pub fn row(line: Option<u64>, group: &str, kind: &str, member: &str) -> Row {
    let mut value = Map::from_iter([("group".to_string(), json!(group))]);
    value.insert(kind.to_string(), json!(member));
    Row { line, value: Value::Object(value) }
}

/// Состав из CSV: `group` (или `default_group` на весь файл) и колонки [`MEMBERS`]; в каждой
/// строке заполнена ровно одна из них. Негодная строка — ошибка всего файла.
pub fn read_rows(text: &str, default_group: Option<&str>) -> Result<Vec<Row>, Failure> {
    let table = read_table(text, ["group", MEMBERS[0], MEMBERS[1], MEMBERS[2]])?;
    let found = &table.headers;
    match (table.present[0], default_group) {
        (false, None) => return Err(Failure::local(format!("the file has no \"group\" column, only: {found}; add it or give --group"))),
        (true, Some(_)) => return Err(Failure::local("the file has its own \"group\" column: drop --group")),
        _ => {}
    }
    if !table.present[1..].contains(&true) {
        return Err(Failure::local(format!("the file needs a \"user\", \"role\" or \"member_group\" column, only: {found}")));
    }
    if table.rows.is_empty() {
        return Err(Failure::local("the file has no rows"));
    }
    table
        .rows
        .iter()
        .map(|(line, [group, members @ ..])| {
            let group = default_group.unwrap_or(group);
            let mut given = MEMBERS.iter().zip(members).filter(|(_, member)| !member.is_empty());
            match (group.is_empty(), given.next(), given.next()) {
                (false, Some((kind, member)), None) => Ok(row(Some(*line), group, kind, member)),
                _ => Err(Failure::local(format!("line {line}: name the group and exactly one of user, role and member_group"))),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bulk::to_csv;

    fn read(text: &str, group: Option<&str>) -> Result<Vec<(u64, Value)>, String> {
        match read_rows(text, group) {
            Ok(rows) => Ok(rows.into_iter().map(|r| (r.line.unwrap(), r.value)).collect()),
            Err(e) => Err(e.to_json()["error"]["message"].as_str().unwrap().to_string()),
        }
    }

    #[test]
    fn files_name_the_group_and_one_member() {
        let text = "User,group,role,member_group\ndana,Team,,\n,Team,Sales,\n,Team,,Inner\n";
        let rows = vec![
            (2, json!({ "group": "Team", "user": "dana" })),
            (3, json!({ "group": "Team", "role": "Sales" })),
            (4, json!({ "group": "Team", "member_group": "Inner" })),
        ];
        assert_eq!(read(text, None), Ok(rows));
        assert_eq!(read("user\ndana\n", Some("Team")), Ok(vec![(2, json!({ "group": "Team", "user": "dana" }))]));
        for (text, group, expected) in [
            ("user\ndana\n", None, "no \"group\" column"),
            ("group,user\nTeam,dana\n", Some("Other"), "drop --group"),
            ("group,login\nTeam,dana\n", None, "needs a \"user\""),
            ("group,user\n", None, "no rows"),
            ("group,user\nTeam,dana\n,dana\n", None, "line 3"),
            ("group,user,role\nTeam,dana,Sales\n", None, "line 2"),
            ("group,user,role\nTeam,,\n", None, "line 2"),
        ] {
            let message = read(text, group).unwrap_err();
            assert!(message.contains(expected), "{text:?}: {message}");
        }
    }

    #[test]
    fn an_exported_list_is_read_back() {
        let rows = [
            json!({ "group_name": "=Team", "username": "dana", "user_name": "Dana", "role_name": null, "member_group_name": null }),
            json!({ "group_name": "Team", "username": null, "role_name": null, "member_group_name": "Inner, new" }),
        ];
        let expected = vec![(2, json!({ "group": "=Team", "user": "dana" })), (3, json!({ "group": "Team", "member_group": "Inner, new" }))];
        assert_eq!(read(&to_csv(LIST_COLUMNS, &rows).unwrap(), None), Ok(expected));
    }
}
