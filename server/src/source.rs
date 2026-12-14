//! Откуда список берёт поля: записи объекта и записи, на которые они ссылаются.
//!
//! Поле называется именем из реестра либо, через точку, полем записи за ссылкой:
//! `account_id.industry`. Так оно пишется и в условиях отбора, и в сортировке, и
//! среди дополнительных колонок. Если ссылка пуста, а запись за ней лежит в
//! корзине или не видна пользователю, все её поля считаются пустыми.

use sqlx::PgConnection;

use crate::access::{Access, Action};
use crate::error::ApiError;
use crate::meta::{FieldMeta, ObjectMeta, load_object, quote_ident};

/// Аргументов у функции в PostgreSQL не больше 100, а на поле их уходит два.
const FIELDS_PER_CALL: usize = 50;

/// Записи объекта — псевдоним `t`, связанные — `r0`, `r1`…
pub struct Source<'a> {
    obj: &'a ObjectMeta,
    related: Vec<Related>,
}

struct Related {
    /// Поле-ссылка: `account_id`, а для сортировки ещё и `account_id.owner_id`.
    link: String,
    /// Колонка этой ссылки в запросе.
    column: String,
    obj: ObjectMeta,
    /// Какие из записей видны пользователю.
    readable: String,
}

impl<'a> Source<'a> {
    pub fn new(obj: &'a ObjectMeta) -> Self {
        Source { obj, related: Vec::new() }
    }

    /// Подключает то, что нужно полю `path`; о неизвестном поле скажет [`Self::column`].
    pub async fn connect(
        &mut self,
        conn: &mut PgConnection,
        access: &Access,
        path: &str,
    ) -> Result<(), ApiError> {
        match path.split_once('.') {
            Some((link, _)) => self.join(conn, access, link).await.map_err(|e| e.with_field(path)),
            None => Ok(()),
        }
    }

    /// Подключает объект за ссылкой `link`. Объект, который роль не разрешает
    /// читать, — ошибка: иначе список молча оказался бы неполным.
    async fn join(&mut self, conn: &mut PgConnection, access: &Access, link: &str) -> Result<(), ApiError> {
        if self.related.iter().any(|r| r.link == link) {
            return Ok(());
        }
        let Some((column, field)) = self.column(link) else { return Ok(()) };
        let Some(target) = field.references.clone() else { return Ok(()) };
        access.require(&target, Action::Read)?;
        let obj = load_object(conn, &target).await?;
        let readable = access.condition(&target, Action::Read);
        self.related.push(Related { link: link.to_string(), column, obj, readable });
        Ok(())
    }

    /// `FROM` запроса. Связанная запись не больше чем одна, строк не прибавляется.
    pub fn from_sql(&self) -> String {
        let mut sql = format!("{} t", self.obj.view());
        for (index, related) in self.related.iter().enumerate() {
            sql.push_str(&format!(
                " LEFT JOIN (SELECT t.* FROM {} t WHERE {}) r{index} ON r{index}.id = {}",
                related.obj.view(),
                related.readable,
                related.column
            ));
        }
        sql
    }

    /// Поле и его колонка в запросе.
    pub fn column(&self, path: &str) -> Option<(String, &FieldMeta)> {
        let (alias, obj, name) = match path.split_once('.') {
            None => ("t".to_string(), self.obj, path),
            Some((link, name)) => {
                let index = self.related.iter().position(|r| r.link == link)?;
                (format!("r{index}"), &self.related[index].obj, name)
            }
        };
        let field = obj.field(name)?;
        Some((format!("{alias}.{}", quote_ident(&field.name)), field))
    }

    /// `ORDER BY` из имени поля с минусом или без. Ссылка сортируется по названию
    /// записи, на которую ведёт: порядок Id никому ничего не говорит.
    pub async fn order_by(
        &mut self,
        conn: &mut PgConnection,
        access: &Access,
        sort: &str,
    ) -> Result<String, ApiError> {
        let (path, direction) = match sort.strip_prefix('-') {
            Some(path) => (path, "DESC"),
            None => (sort, "ASC"),
        };
        self.connect(conn, access, path).await?;
        self.join(conn, access, path).await.map_err(|e| e.with_field(path))?;
        let target = self.related.iter().position(|r| r.link == path);
        let (column, field_type) = match target {
            Some(index) => (format!("r{index}.name"), "text"),
            None => {
                let (column, field) = self.column(path).ok_or_else(|| {
                    ApiError::bad_request("unknown_field", format!("unknown sort field \"{path}\"")).with_field(path)
                })?;
                (column, field.field_type.as_str())
            }
        };
        // Текст сортируется без учёта регистра, как бы ни была настроена база.
        Ok(match field_type {
            "text" | "textarea" | "picklist" | "autonumber" => {
                format!("lower({column}) {direction} NULLS LAST, {column} {direction}")
            }
            _ => format!("{column} {direction} NULLS LAST"),
        })
    }

    /// JSON с полями `paths`, уже подключёнными: `{"account_id.industry": …}`.
    pub fn json(&self, paths: &[&str]) -> Result<String, ApiError> {
        let mut parts = Vec::with_capacity(paths.len());
        for &path in paths {
            let (column, _) = self.column(path).ok_or_else(|| {
                ApiError::bad_request("unknown_field", format!("unknown field \"{path}\"")).with_field(path)
            })?;
            // Имя нашлось в реестре, поэтому кавычек в нём нет.
            parts.push(format!("'{path}', {column}"));
        }
        let calls: Vec<String> =
            parts.chunks(FIELDS_PER_CALL).map(|part| format!("jsonb_build_object({})", part.join(", "))).collect();
        Ok(calls.join(" || "))
    }
}
