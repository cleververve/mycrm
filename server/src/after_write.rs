//! Что сервер делает сам, когда запись изменилась (MC-91): двигает планы действий, собирает бандлы, пересчитывает квоты, снимает
//! согласование. Одна последовательность на все пути: сохранение и удаление пачкой ([`crate::batch`]) и возврат из корзины
//! ([`crate::records::undelete_record`]).
//!
//! Новое действие — сюда, с ответом [`On`] на каждое событие: забытое не скомпилируется. Почему действие какое-то событие пропускает,
//! сказано у него же. Скриптов, флоу и правил проверки здесь нет: их зовут сами пути. Запись, которую база меняет мимо них (каскады,
//! очистка ссылок), сюда не попадает: действие для неё — триггер базы.

use std::collections::HashMap;

use serde_json::Value;
use sqlx::PgConnection;

use crate::approvals::{self, Family};
use crate::batch::Options;
use crate::error::ApiError;
use crate::meta::ObjectMeta;
use crate::quotes::{self, LinePrice};
use crate::triggers::{Event, Run};
use crate::{action_plans, bundles, configurator};

/// Записанная запись.
pub struct Written<'a> {
    pub id: &'a str,
    /// Номер в пачке.
    pub index: usize,
    /// Записанные значения; у возвращённой — вся запись.
    pub body: &'a Value,
    /// Запись до правки или удаления.
    pub old: Option<&'a Value>,
    /// Новая цена строки квоты.
    pub pricing: Option<&'a LinePrice>,
}

/// На какие события откликается действие. Умолчания нет нарочно: о каждом событии надо решить.
struct On {
    insert: bool,
    update: bool,
    delete: bool,
    undelete: bool,
}

impl On {
    fn event(self, event: Event) -> bool {
        match event {
            Event::Insert => self.insert,
            Event::Update => self.update,
            Event::Delete => self.delete,
            Event::Undelete => self.undelete,
        }
    }
}

/// Приводит к записанному планы и квоты. `options` — как сохраняли пачку; у возврата пачки нет. Ответ — отказы: по Id записи или её
/// квоты ([`refusal`]).
pub async fn recalculate(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    event: Event,
    options: Option<&Options<'_>>,
    written: &[Written<'_>],
) -> Result<HashMap<String, ApiError>, ApiError> {
    let ids: Vec<&str> = written.iter().map(|w| w.id).collect();
    let olds: Vec<&Value> = written.iter().filter_map(|w| w.old).collect();

    // Планы, в которых стоит задача. Новую поставил сам план или к плану она не относится.
    let on = On { insert: false, update: true, delete: true, undelete: true };
    if obj.name == action_plans::TASK && on.event(event) {
        action_plans::tasks_changed(conn, run, &ids).await?;
    }

    let refused = recalculate_quotes(conn, run, obj, event, options, written, &ids, &olds).await?;

    // Планы самой записи: ждать им больше нечего. Пока запись лежала в корзине, они стояли; у прочих событий будить некого.
    let on = On { insert: false, update: false, delete: false, undelete: true };
    if on.event(event) {
        for id in &ids {
            action_plans::record_restored(conn, id).await?;
        }
    }
    Ok(refused)
}

/// Квоты, чьи состав и цены задела запись: строка, шапка или группа строк.
#[allow(clippy::too_many_arguments)]
async fn recalculate_quotes(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    event: Event,
    options: Option<&Options<'_>>,
    written: &[Written<'_>],
    ids: &[&str],
    olds: &[&Value],
) -> Result<HashMap<String, ApiError>, ApiError> {
    let line = obj.name == quotes::LINE_OBJECT;
    let header = obj.name == quotes::QUOTE_OBJECT;
    let group = obj.name == quotes::GROUP_OBJECT;
    let mut bundled = bundles::Settled::default();

    // Компоненты нового бандла. Возвращённый вернулся вместе со своими.
    let on = On { insert: true, update: true, delete: false, undelete: false };
    if line && on.event(event) && let Some(options) = options {
        let fresh: Vec<(usize, &str, Option<&str>)> = written
            .iter()
            .filter(|w| w.old.is_none() || w.body.get("pricebook_entry_id").is_some())
            .map(|w| (w.index, w.id, w.old.and_then(|old| old["product_id"].as_str())))
            .collect();
        let refused = bundles::expand(conn, run, obj, options, &fresh).await?;
        if !refused.is_empty() {
            return Ok(refused);
        }
    }

    // Бандлы и правила состава квот, чьи это строки. Бандл, пока компонент лежал в корзине, мог и измениться.
    let on = On { insert: true, update: true, delete: true, undelete: true };
    if line && on.event(event) {
        let mut quotes: Vec<String> = written.iter().filter_map(|w| quote_of(obj, w)).collect();
        quotes.sort();
        quotes.dedup();
        // Возвращённая строка одна: чей бандл не собрать, и так видно.
        let blamed: &[&str] = if event == Event::Undelete { &[] } else { ids };
        bundled = bundles::settle(conn, &quotes, blamed).await?;
        quotes.retain(|quote| !bundled.failed.contains(quote));
        // Удалённую строку правила не убирали: отказывать ей не в чем.
        let kept: &[&str] = if event == Event::Delete { &[] } else { ids };
        let refused = rule(conn, run, &quotes, false, kept).await?;
        if !refused.is_empty() {
            return Ok(refused.into_iter().chain(bundled.refused).collect());
        }
    }

    // Шапка, на которую смотрят правила состава. У новой квоты строк ещё нет, а в корзине шапку не правят: она и её строки вернулись
    // такими же, какими ушли.
    let on = On { insert: false, update: true, delete: false, undelete: false };
    if header && on.event(event) {
        let quotes = configurator::ruled_headers(conn, run, olds).await?;
        let refused = rule(conn, run, &quotes, true, &[]).await?;
        if !refused.is_empty() {
            return Ok(refused);
        }
    }

    // Группа: даты строк периода и правила состава — от неё. У новой строк ещё нет, у удалённой — уже, а вернулась она без них.
    let on = On { insert: false, update: true, delete: false, undelete: false };
    let group = group && on.event(event);
    let mut regrouped: Vec<String> = Vec::new();
    if group {
        regrouped = quotes::repriced_groups(conn, run, olds).await?;
        bundled = bundles::settle(conn, &regrouped, &[]).await?;
        regrouped.retain(|quote| !bundled.failed.contains(quote));
        let mut ruled = configurator::ruled_groups(conn, run, olds).await?;
        ruled.retain(|quote| !bundled.failed.contains(quote));
        let refused = rule(conn, run, &ruled, true, &[]).await?;
        if !refused.is_empty() {
            return Ok(refused.into_iter().chain(bundled.refused).collect());
        }
    }

    // Цены остальных строк: пороги считают по всей квоте.
    let mut moved = Vec::new();
    let mut touched: Vec<String> = match event {
        _ if group => regrouped,
        Event::Update if header => {
            let changed = quotes::repriced_headers(conn, run, olds).await?;
            moved.extend(changed.iter().filter(|(_, moved)| *moved).map(|(id, _)| id.clone()));
            changed.into_iter().map(|(id, _)| id).collect()
        }
        // Ушедшая и вернувшаяся строка меняет счёт, какой бы ни была её цена.
        Event::Delete | Event::Undelete if line => written.iter().filter_map(|w| quote_of(obj, w)).collect(),
        Event::Insert | Event::Update => written.iter().filter_map(|w| w.pricing?.touched.clone()).collect(),
        Event::Delete | Event::Undelete => Vec::new(),
    };
    touched.extend(bundled.changed);
    touched.sort();
    touched.dedup();
    touched.retain(|quote| !bundled.failed.contains(quote));
    let mut refused = quotes::settle(conn, run, &touched, &moved, header || group).await?;
    refused.extend(bundled.refused);

    // Принятие. Принятая квота из корзины возвращается уже принятой.
    let on = On { insert: true, update: true, delete: false, undelete: false };
    if header && on.event(event) {
        let accepted: Vec<(&str, Option<&Value>)> =
            written.iter().filter(|w| !refused.contains_key(w.id)).map(|w| (w.id, w.old)).collect();
        refused.extend(quotes::accept(conn, run, &accepted).await?);
    }
    Ok(refused)
}

/// Снимает согласование, под которым записанное стало другим. События здесь не различаются: любое меняет и саму запись, и главную над
/// ней. `own` — запись, которую сохраняет само согласование этим шагом.
pub async fn approvals(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    families: &[&Family],
    own: Option<(&str, &approvals::Step<'_>)>,
) -> Result<(), ApiError> {
    let family: Family = families.iter().copied().flatten().cloned().collect();
    approvals::withdraw(conn, run, family.iter(), own.map(|(id, _)| id)).await?;
    if let Some((id, step)) = own {
        approvals::carry(conn, run, obj, id, step.request, step.before).await?;
    }
    Ok(())
}

/// Отказ этой записи среди отказов [`recalculate`]: `errors` — что нашли у неё правила проверки.
pub fn refusal(
    obj: &ObjectMeta,
    written: &Written<'_>,
    refused: &HashMap<String, ApiError>,
    errors: Vec<crate::error::FieldError>,
) -> Option<ApiError> {
    // Бандл, который не собрать.
    if let Some(error) = refused.get(written.id) {
        return Some(error.clone());
    }
    if !errors.is_empty() {
        return Some(ApiError::several("validation_failed", errors));
    }
    refused.get(&quote_of(obj, written)?).cloned()
}

/// Квота, к которой относится запись: сама шапка или квота строки.
fn quote_of(obj: &ObjectMeta, written: &Written<'_>) -> Option<String> {
    match obj.name.as_str() {
        quotes::QUOTE_OBJECT => Some(written.id.to_string()),
        quotes::LINE_OBJECT | quotes::GROUP_OBJECT => {
            written.old.unwrap_or(written.body).get("quote_id")?.as_str().map(str::to_string)
        }
        _ => None,
    }
}

/// Приводит квоты к правилам состава — или запоминает их до конца правок, если те ещё идут.
async fn rule(
    conn: &mut PgConnection,
    run: &mut Run,
    quotes: &[String],
    header: bool,
    lines: &[&str],
) -> Result<HashMap<String, ApiError>, ApiError> {
    if quotes.is_empty() {
        return Ok(HashMap::new());
    }
    if run.held_rules > 0 {
        run.unruled.extend(quotes.iter().cloned());
        return Ok(HashMap::new());
    }
    configurator::settle(conn, run, quotes, header, lines).await
}
