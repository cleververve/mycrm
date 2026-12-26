//! Команды `mycrm translation`: переводы файлом (`docs/translations.md`). Файл тот же, что у страницы «Languages».

use std::collections::HashMap;

use serde_json::{Value, json};

use crate::bulk::{read_table, unescape};
use crate::client::{Client, Failure, encode};

pub const COLUMNS: &[(&str, &str)] =
    &[("kind", "kind"), ("owner", "owner"), ("part", "part"), ("where", "place"), ("source", "source"), ("translation", "translation")];
/// Столько сервер принимает за раз.
const BATCH: usize = 5000;

fn path(language: &str) -> String {
    format!("/api/translations/{}", encode(language))
}

/// Тексты с переводами; `translation` — действующий: свой, а без него — из поставки.
pub fn list(client: &Client, language: &str, kind: Option<String>, state: Option<String>) -> Result<Vec<Value>, Failure> {
    let mut query = vec![("limit", "0".to_string())];
    query.extend(kind.map(|kind| ("kind", kind)));
    query.extend(state.map(|state| ("state", state)));
    let mut answer = client.get(&path(language), &query)?;
    let mut items: Vec<Value> = answer["items"].as_array_mut().map(std::mem::take).unwrap_or_default();
    for item in &mut items {
        item["translation"] = if item["text"].is_null() { item["shipped"].clone() } else { item["text"].clone() };
    }
    Ok(items)
}

/// Что изменит файл: `(правки с номерами строк, номера строк без такого текста, номера строк, чей текст с тех пор изменился)`. Пустой перевод ничего не меняет.
fn changes(text: &str, known: &[Value]) -> Result<(Vec<(u64, Value)>, Vec<u64>, Vec<u64>), Failure> {
    let table = read_table(text, ["kind", "owner", "part", "source", "translation"])?;
    if ![0, 1, 2, 4].iter().all(|n| table.present[*n]) {
        return Err(Failure::local(format!("the file needs the columns kind, owner, part and translation, it has: {}", table.headers)));
    }
    let key = |item: &Value| ["kind", "owner", "part"].map(|name| item[name].as_str().unwrap_or_default().to_string());
    let known: HashMap<[String; 3], &Value> = known.iter().map(|item| (key(item), item)).collect();
    let plain = |text: &str| text.replace("\r\n", "\n").trim().to_string();
    let (mut found, mut unknown, mut outdated) = (Vec::new(), Vec::new(), Vec::new());
    for (line, [kind, owner, part, source, translation]) in &table.rows {
        let translation = plain(unescape(translation));
        if translation.is_empty() {
            continue;
        }
        let place = [kind, owner, part].map(|cell| unescape(cell).to_string());
        match known.get(&place) {
            None => unknown.push(*line),
            Some(item) if table.present[3] && plain(unescape(source)) != plain(item["source"].as_str().unwrap_or_default()) => outdated.push(*line),
            Some(item) if translation == plain(item["translation"].as_str().unwrap_or_default()) => {}
            Some(_) => found.push((*line, json!({ "kind": place[0], "owner": place[1], "part": place[2], "text": translation }))),
        }
    }
    Ok((found, unknown, outdated))
}

/// Загружает переводы. Строки, чей текст в CRM уже другой, пропускаются, их номера — в ответе: перевели прежний.
pub fn load(client: &Client, language: &str, text: &str) -> Result<Value, Failure> {
    let (found, unknown, outdated) = changes(text, &list(client, language, None, None)?)?;
    for (n, batch) in found.chunks(BATCH).enumerate() {
        client.send("PUT", &path(language), Some(&json!({ "items": batch.iter().map(|(_, change)| change).collect::<Vec<_>>() }))).map_err(|failure| match failure {
            // Прежние части уже записаны, эта — нет: файл загружают ещё раз, записанное не повторится.
            Failure::Refused { status, mut body } if body["error"].is_object() => {
                body["error"]["saved_before"] = (n * BATCH).into();
                // Сервер называет место в пачке, а человеку нужна строка файла.
                let place = body["error"]["field"].as_str().and_then(|field| field.strip_prefix("items.")?.parse::<usize>().ok());
                if let Some((line, _)) = place.and_then(|place| batch.get(place)) {
                    body["error"]["line"] = (*line).into();
                }
                Failure::Refused { status, body }
            }
            Failure::Local { message } => Failure::local(format!("{message}; saved before that: {}", n * BATCH)),
            other => other,
        })?;
    }
    Ok(json!({ "saved": found.len(), "skipped_unknown": unknown, "skipped_outdated": outdated }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_changes_only_what_is_translated_anew() {
        let known = [
            json!({ "kind": "object", "owner": "account", "part": "label", "source": "Account", "translation": "Kunde" }),
            json!({ "kind": "message", "owner": "", "part": "sign in", "source": "sign in", "translation": null }),
        ];
        let read = |rows: &str| changes(&format!("kind,owner,part,where,source,translation\n{rows}"), &known).ok();
        assert_eq!(read("object,account,label,x,Account,Kunde\nmessage,,sign in,,sign in,\n"), Some((vec![], vec![], vec![])));
        let change = json!({ "kind": "message", "owner": "", "part": "sign in", "text": "Log ind" });
        assert_eq!(read("message,,sign in,,sign in,Log ind\nobject,gone,label,,Gone,Væk\nobject,account,label,,Client,Klient\n"), Some((vec![(2, change)], vec![3], vec![4])));
        assert!(changes("kind,owner,translation\nobject,account,Kunde\n", &known).is_err());
    }
}
