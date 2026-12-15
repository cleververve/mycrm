//! Разбор значений, общий для импорта и параметров запросов.

/// Id записи: 18 латинских букв и цифр (домен `crm.record_id`).
pub(crate) fn is_record_id(text: &str) -> bool {
    text.len() == 18 && text.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        2 if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Год, месяц и день из `YYYY-MM-DD` или `DD.MM.YYYY`.
pub(crate) fn date_parts(text: &str) -> Option<(u32, u32, u32)> {
    let number = |part: &str, len: std::ops::RangeInclusive<usize>| {
        (len.contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit())).then(|| part.parse::<u32>().ok()).flatten()
    };
    let (y, m, d) = if let [y, m, d] = text.split('-').collect::<Vec<_>>()[..] {
        (number(y, 4..=4)?, number(m, 1..=2)?, number(d, 1..=2)?)
    } else if let [d, m, y] = text.split('.').collect::<Vec<_>>()[..] {
        (number(y, 4..=4)?, number(m, 1..=2)?, number(d, 1..=2)?)
    } else {
        return None;
    };
    (y >= 1 && (1..=12).contains(&m) && d >= 1 && d <= days_in_month(y, m)).then_some((y, m, d))
}
