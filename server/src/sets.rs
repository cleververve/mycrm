//! Проверки пачки наборами (MC-91, `docs/bulk-save.md`): записи с правами на них и ссылки читаются одним запросом на пачку, а не по
//! запросу на строку.
//!
//! Набор отвечает то же, что построчный запрос ([`crate::records::require_record`], [`crate::records::check_reference`]). Читать его
//! можно, пока между строками никто ничего не пишет, — то есть заново для каждой группы пачки и каждой подпачки импорта. О чём
//! набор не спрашивали, спросит построчный запрос: у пустого набора ([`Known::default`]) — обо всём.

use std::collections::{BTreeMap, HashMap};

use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action};
use crate::batch::{Entry, read_records};
use crate::error::ApiError;
use crate::meta::{ObjectMeta, quote_ident};
use crate::records::{raw_record, record_verdict, require_record};
use crate::values::is_record_id;

/// Запись, которую пользователь видит.
pub struct Found {
    /// Вправе ли он сделать с ней то, ради чего её читали.
    pub allowed: bool,
    /// Вправе ли менять её и без ручного доступа — только если об этом спрашивали.
    pub own: Option<bool>,
    /// Сама запись, как у [`crate::records::raw_record`]; только у доступной.
    pub record: Option<Value>,
}

#[derive(Default)]
pub struct Known {
    /// `None` — записи нет, она в корзине или не видна.
    records: HashMap<String, Option<Found>>,
    /// Записи за ссылками по объекту и Id.
    targets: Targets,
}

type Targets = HashMap<String, HashMap<String, Option<Target>>>;

/// Видимая запись, на которую ссылаются.
#[derive(Clone, Copy)]
struct Target {
    /// Вправе ли пользователь её менять; `None` — не спрашивали: на неё ссылаются только lookup.
    editable: Option<bool>,
}

impl Known {
    /// Блокирует и читает записи, которые будут менять (`Action::Edit`) или удалять, — в порядке Id: два таких запроса с общими
    /// записями идут по очереди. `owners` — спросить и о праве без ручного доступа.
    ///
    /// Права — на начало запроса, а не на конец ожидания замка: пачка поэтому берёт замки раньше, своим запросом, и эти права уже
    /// нынешние. Сама запись читается после замка.
    pub async fn read_records(
        &mut self,
        conn: &mut PgConnection,
        access: &Access,
        obj: &ObjectMeta,
        ids: &[&str],
        action: Action,
        owners: bool,
    ) -> Result<(), ApiError> {
        // Id другого вида построчный запрос не найдёт или отвергнет сама база.
        let ids: Vec<&str> = ids.iter().copied().filter(|id| is_record_id(id)).collect();
        if ids.is_empty() || !access.can(&obj.name, action) {
            return Ok(());
        }
        let own = if owners { Access::flag(&access.own_condition(&obj.name, action)) } else { "NULL::boolean".to_string() };
        let sql = format!(
            "SELECT t.id::text, {}, {own} FROM {} t WHERE t.id = ANY ($1) AND NOT t.is_deleted AND {}
              ORDER BY t.id FOR NO KEY UPDATE OF t",
            Access::flag(&access.row_condition(&obj.name, action)),
            obj.table(),
            access.row_condition(&obj.name, Action::Read)
        );
        let seen: Vec<(String, bool, Option<bool>)> =
            sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(&ids).fetch_all(&mut *conn).await?;
        let allowed: Vec<String> = seen.iter().filter(|(_, allowed, _)| *allowed).map(|(id, ..)| id.clone()).collect();
        let mut records = if allowed.is_empty() { HashMap::new() } else { read_records(conn, obj, &allowed).await? };
        self.records.extend(ids.into_iter().map(|id| (id.to_string(), None)));
        for (id, allowed, own) in seen {
            let record = records.remove(&id);
            self.records.insert(id, Some(Found { allowed, own, record }));
        }
        Ok(())
    }

    /// Читает записи, на которые ссылаются `bodies`: значения записи и она сама до правки. Ссылка, которая не меняется, не
    /// проверяется ([`crate::records::check_references`]).
    pub async fn read_references<'b>(
        &mut self,
        conn: &mut PgConnection,
        access: &Access,
        obj: &ObjectMeta,
        bodies: impl Iterator<Item = (&'b Value, Option<&'b Value>)>,
    ) -> Result<(), ApiError> {
        self.targets = read_targets(conn, access, obj, bodies).await?;
        Ok(())
    }

    /// То же для правок, чьи записи уже прочитаны ([`Self::read_records`]). У недоступной записи до ссылок дело не дойдёт.
    pub async fn read_references_of(
        &mut self,
        conn: &mut PgConnection,
        access: &Access,
        obj: &ObjectMeta,
        entries: impl Iterator<Item = &Entry>,
    ) -> Result<(), ApiError> {
        let edits = entries.filter_map(|entry| Some((&entry.body, Some(self.record(entry.id.as_deref()?)??.record.as_ref()?))));
        self.targets = read_targets(conn, access, obj, edits).await?;
        Ok(())
    }

    /// `None` — о записи не спрашивали; `Some(None)` — её нет или она не видна.
    pub fn record(&self, id: &str) -> Option<Option<&Found>> {
        self.records.get(id).map(Option::as_ref)
    }

    /// [`crate::records::require_record`] записи не из корзины: прочитанное набором второй раз не спрашивается.
    pub async fn require(&self, conn: &mut PgConnection, access: &Access, obj: &ObjectMeta, id: &str, action: Action) -> Result<(), ApiError> {
        match self.record(id) {
            Some(found) => record_verdict(id, found.map(|found| found.allowed), false),
            None => require_record(conn, access, obj, id, action, false).await,
        }
    }

    /// Запись до правки или удаления, право на которое уже проверено ([`Self::require`]).
    pub async fn current(&self, conn: &mut PgConnection, obj: &ObjectMeta, id: &str) -> Result<Option<Value>, ApiError> {
        match self.record(id) {
            Some(found) => Ok(found.and_then(|found| found.record.clone())),
            None => raw_record(conn, obj, id).await,
        }
    }

    /// Доступна ли запись за ссылкой — как ответил бы запрос [`crate::records::check_reference`]; внешнее `None` — не спрашивали.
    pub fn target(&self, object: &str, id: &str, action: Action) -> Option<Option<bool>> {
        match self.targets.get(object)?.get(id)? {
            None => Some(None),
            Some(_) if action == Action::Read => Some(Some(true)),
            Some(target) => target.editable.map(Some),
        }
    }
}

async fn read_targets<'b>(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    bodies: impl Iterator<Item = (&'b Value, Option<&'b Value>)>,
) -> Result<Targets, ApiError> {
    let mut wanted: BTreeMap<&str, (Vec<&str>, bool)> = BTreeMap::new();
    let mut targets = Targets::new();
    for (body, current) in bodies {
        for field in &obj.fields {
            let (Some(object), Some(value)) = (&field.references, body.get(&field.name)) else { continue };
            if current.and_then(|c| c.get(&field.name)) == Some(value) {
                continue;
            }
            let Some(id) = value.as_str().filter(|id| is_record_id(id)) else { continue };
            let (ids, masters) = wanted.entry(object).or_default();
            ids.push(id);
            *masters |= field.field_type == "masterdetail";
        }
    }
    for (object, (mut ids, masters)) in wanted {
        ids.sort_unstable();
        ids.dedup();
        let editable = if masters { Access::flag(&access.row_condition(object, Action::Edit)) } else { "NULL::boolean".to_string() };
        let sql = format!(
            "SELECT t.id::text, {editable} FROM crm.{} t WHERE t.id = ANY ($1) AND NOT t.is_deleted AND {}",
            quote_ident(object),
            access.row_condition(object, Action::Read)
        );
        let seen: Vec<(String, Option<bool>)> =
            sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(&ids).fetch_all(&mut *conn).await?;
        let found = targets.entry(object.to_string()).or_default();
        found.extend(ids.into_iter().map(|id| (id.to_string(), None)));
        found.extend(seen.into_iter().map(|(id, editable)| (id, Some(Target { editable }))));
    }
    Ok(targets)
}
