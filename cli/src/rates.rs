//! Команды `mycrm rate`: курсы валют файлом (`docs/currencies.md`).

use serde_json::{Value, json};

use crate::bulk::{Row, read_table};
use crate::client::Failure;

/// Колонки выгрузки; `currency`, `date` и `rate` читает обратно `rate set --file`.
pub const COLUMNS: &[(&str, &str)] = &[
    ("currency", "currency"),
    ("date", "date"),
    ("rate", "rate"),
    ("per_company_currency", "inverse_rate"),
    ("entered_by", "last_modified_by"),
    ("entered_date", "last_modified_date"),
];

/// Строка запроса; без курса — для удаления.
pub fn row(line: Option<u64>, currency: &str, date: &str, rate: Option<(&str, bool)>) -> Row {
    let mut value = json!({ "currency": currency, "date": date });
    if let Some((rate, inverse)) = rate {
        value[if inverse { "inverse_rate" } else { "rate" }] = json!(rate);
    }
    Row { line, value }
}

/// Курсы из CSV: `currency`, `date` и ровно одна из `rate`, `inverse_rate` (для удаления курс не нужен). Негодная строка —
/// ошибка всего файла.
pub fn read_rows(text: &str, deleting: bool) -> Result<Vec<Row>, Failure> {
    let table = read_table(text, ["currency", "date", "rate", "inverse_rate"])?;
    let found = &table.headers;
    if !(table.present[0] && table.present[1]) || !deleting && table.present[2] == table.present[3] {
        let needed = if deleting { "currency and date" } else { "currency, date and either rate or inverse_rate" };
        return Err(Failure::local(format!("the file needs the columns {needed}, it has: {found}")));
    }
    if table.rows.is_empty() {
        return Err(Failure::local("the file has no rows"));
    }
    let inverse = table.present[3];
    let rows = table.rows.iter().map(|(line, [currency, date, rate, back])| {
        let rate = if inverse { back } else { rate };
        if currency.is_empty() || date.is_empty() || !deleting && rate.is_empty() {
            return Err(Failure::local(format!("line {line}: an empty cell")));
        }
        Ok(row(Some(*line), currency, date, (!deleting).then_some((rate.as_str(), inverse))))
    });
    rows.collect()
}

/// Валюта компании — к ней отнесены курсы ответа.
pub fn company(currencies: &Value) -> &str {
    currencies["company"].as_str().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_gives_one_side_of_the_rate() {
        let rows = |text: &str, deleting: bool| read_rows(text, deleting).ok().map(|rows| rows.into_iter().map(|r| r.value).collect::<Vec<_>>());
        assert_eq!(rows("Currency,Date,Rate\nEUR,2027-01-01,1.08\n", false), Some(vec![json!({ "currency": "EUR", "date": "2027-01-01", "rate": "1.08" })]));
        assert_eq!(
            rows("currency,date,inverse_rate\nUAH,2027-01-01,41.5\n", false),
            Some(vec![json!({ "currency": "UAH", "date": "2027-01-01", "inverse_rate": "41.5" })])
        );
        // Выгруженное удаляется тем же файлом: курс строке не нужен.
        assert_eq!(rows("currency,date,rate\nEUR,2027-01-01,1.08\n", true), Some(vec![json!({ "currency": "EUR", "date": "2027-01-01" })]));
        for bad in ["currency,date\nEUR,2027-01-01\n", "currency,date,rate,inverse_rate\nEUR,2027-01-01,1,1\n", "currency,date,rate\nEUR,2027-01-01,\n", "currency,date,rate\n"] {
            assert!(read_rows(bad, false).is_err(), "{bad}");
        }
    }
}
