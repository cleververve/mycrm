//! Команды `mycrm price-rule`: таблица правила цены файлом (`docs/price-rules.md`).

use serde_json::{Map, Value, json};

use crate::bulk::{escape, unescape};
use crate::client::Failure;

/// Правило по Id или имени: имена у правил не повторяются.
pub fn find(rules: &Value, wanted: &str) -> Result<Value, Failure> {
    let rules = rules["rules"].as_array().cloned().unwrap_or_default();
    let is = |rule: &Value| {
        rule["id"] == *wanted || rule["label"].as_str().is_some_and(|label| label.to_lowercase() == wanted.trim().to_lowercase())
    };
    rules.into_iter().find(is).ok_or_else(|| Failure::local(format!("there is no price rule \"{wanted}\"")))
}

/// Колонки таблицы правила.
pub fn keys(rule: &Value) -> Result<Vec<String>, Failure> {
    if rule["locked"] == json!(true) {
        return Err(Failure::local("this rule uses fields that are hidden from you"));
    }
    if rule["value"]["kind"] != "table" {
        return Err(Failure::local("this rule has no table"));
    }
    Ok(serde_json::from_value(rule["value"]["keys"].clone()).unwrap_or_default())
}

/// Таблица файлом: ключи-ссылки — именем записи; имя, которое носят две записи, заменяет Id.
pub fn to_csv(keys: &[String], answer: &Value) -> Result<String, Failure> {
    let bad = |e: csv::Error| Failure::local(e.to_string());
    let names = answer["names"].as_object().cloned().unwrap_or_default();
    let lower = |name: &Value| name.as_str().unwrap_or_default().to_lowercase();
    let mut writer = csv::Writer::from_writer(Vec::new());
    writer.write_record(keys.iter().map(String::as_str).chain(["from", "value"])).map_err(bad)?;
    for row in answer["rows"].as_array().into_iter().flatten() {
        let mut cells: Vec<String> = Vec::with_capacity(keys.len() + 2);
        for index in 0..keys.len() {
            let key = row["keys"][index].as_str().unwrap_or_default();
            let name = names.get(key).filter(|name| names.values().filter(|n| lower(n) == lower(name)).count() == 1);
            cells.push(escape(name.and_then(Value::as_str).unwrap_or(key)));
        }
        cells.extend(["from", "value"].map(|name| row[name].as_str().unwrap_or_default().to_string()));
        writer.write_record(cells).map_err(bad)?;
    }
    let bytes = writer.into_inner().map_err(|e| Failure::local(e.to_string()))?;
    String::from_utf8(bytes).map_err(|e| Failure::local(e.to_string()))
}

/// Строки из файла. Колонки — ровно ключи таблицы, `value` и необязательная `from`: лишняя — скорее всего
/// ключ, которого у правила нет, и без него строки значили бы другое.
pub fn read_rows(text: &str, keys: &[String]) -> Result<Vec<Value>, Failure> {
    let mut reader =
        csv::ReaderBuilder::new().trim(csv::Trim::All).from_reader(text.trim_start_matches('\u{feff}').as_bytes());
    let bad = |e: csv::Error| Failure::local(format!("bad CSV: {e}"));
    let headers = reader.headers().map_err(bad)?.clone();
    let find = |name: &str| headers.iter().position(|h| h.eq_ignore_ascii_case(name));
    let expected = || format!("the columns must be: {}, from, value", keys.join(", "));
    let columns = keys.iter().map(|key| find(key)).collect::<Option<Vec<usize>>>();
    let (Some(columns), Some(value)) = (columns, find("value")) else { return Err(Failure::local(expected())) };
    let from = find("from");
    if (0..headers.len()).any(|i| i != value && Some(i) != from && !columns.contains(&i)) {
        return Err(Failure::local(expected()));
    }
    let mut rows = Vec::new();
    for record in reader.records() {
        let record = record.map_err(bad)?;
        let cell = |index: usize| unescape(record.get(index).unwrap_or_default());
        let row_keys: Vec<&str> = columns.iter().map(|&i| cell(i)).collect();
        rows.push(json!({ "keys": row_keys, "from": from.map_or("", cell), "value": cell(value) }));
    }
    if rows.is_empty() { Err(Failure::local("the file has no rows")) } else { Ok(rows) }
}

/// Правило, каким его принимает сервер, с новыми строками таблицы.
pub fn with_rows(rule: &Value, rows: Vec<Value>) -> Value {
    let sent = ["label", "active", "valid_from", "valid_to", "condition", "effect", "base", "value", "best_of", "last"];
    let mut body: Map<String, Value> = sent.iter().map(|key| (key.to_string(), rule[*key].clone())).collect();
    body.insert("rows".to_string(), Value::Array(rows));
    Value::Object(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table() -> Value {
        json!({ "id": "r1", "label": "Volume", "active": true, "effect": "price", "position": 3, "locked": false,
                "value": { "kind": "table", "keys": ["product_id", "quote_id.status"] } })
    }

    #[test]
    fn a_rule_is_found_by_id_or_name() {
        let rules = json!({ "rules": [table()] });
        assert_eq!(find(&rules, "r1").ok(), Some(table()));
        assert_eq!(find(&rules, " volume ").ok(), Some(table()));
        assert!(find(&rules, "Other").is_err());
        assert!(keys(&json!({ "locked": true, "value": null })).is_err());
        assert!(keys(&json!({ "locked": false, "value": { "kind": "number" } })).is_err());
    }

    #[test]
    fn a_saved_table_is_read_back() {
        let keys = keys(&table()).ok().unwrap();
        let answer = json!({
            "rows": [
                { "keys": ["P1", "Draft"], "from": "1", "value": "10" },
                { "keys": ["P2", ""], "from": "0", "value": "5" },
                { "keys": ["P3", ""], "from": "0", "value": "6" },
            ],
            "names": { "P1": "=Seat, annual", "P2": "Seat", "P3": "seat" },
        });
        let text = to_csv(&keys, &answer).ok().unwrap();
        assert_eq!(text, "product_id,quote_id.status,from,value\n\"'=Seat, annual\",Draft,1,10\nP2,,0,5\nP3,,0,6\n");
        let rows = read_rows(&text, &keys).ok().unwrap();
        assert_eq!(rows[0], json!({ "keys": ["=Seat, annual", "Draft"], "from": "1", "value": "10" }));
        let body = with_rows(&table(), rows);
        assert_eq!((body["rows"].as_array().map(Vec::len), body.get("position"), body.get("locked")), (Some(3), None, None));
    }

    #[test]
    fn a_file_of_another_table_is_refused() {
        let keys = vec!["product_id".to_string()];
        assert!(read_rows("value,Product_Id\n5,Seat\n", &keys).is_ok());
        for text in ["product_id,from\nSeat,1\n", "value\n5\n", "product_id,region,value\nSeat,EU,5\n", "product_id,value\n"] {
            assert!(read_rows(text, &keys).is_err(), "{text}");
        }
    }
}
