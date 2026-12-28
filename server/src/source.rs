//! Откуда список берёт поля: записи объекта и записи, на которые они ссылаются.
//!
//! Поле называется именем из реестра либо, через точку, полем записи за ссылкой:
//! `account_id.industry`. Так оно пишется и в условиях отбора, и в сортировке, и
//! среди дополнительных колонок. Если ссылка пуста, а запись за ней лежит в
//! корзине или не видна пользователю, все её поля считаются пустыми.
//!
//! Источник смотрит глазами пользователя: поля, скрытого от него правами на поля
//! (`docs/field-permissions.md`), для источника нет — ни своего, ни поля связанной
//! записи, ни ссылки, через которую идёт путь. Отсюда `unknown_field` фильтру,
//! сортировке и колонкам. Доверенный режим ([`Source::trusted`]) на время одного
//! разбора видит и скрытые поля; записи за ссылками — по-прежнему по правам
//! пользователя.
//!
//! Путь через ссылку на объект, который роль не читает, — отказ `forbidden` с полем-путём
//! ([`Source::join`]); в списке, открытом в сохранённом представлении ([`Source::in_view`]), его
//! текст объясняет, что делать. Какие объекты нужно читать ради пути — [`Source::reads`].

use std::ops::{Deref, DerefMut};

use sqlx::PgConnection;

use crate::access::{Access, Action};
use crate::error::ApiError;
use crate::{attributes, batch, formula};
use crate::meta::{FieldMeta, ObjectMeta, load_object, quote_ident};

/// Аргументов у функции в PostgreSQL не больше 100, а на поле их уходит два.
pub(crate) const FIELDS_PER_CALL: usize = 50;

/// Записи объекта — псевдоним `t`, связанные — `r0`, `r1`…
pub struct Source<'a> {
    obj: &'a ObjectMeta,
    /// Чьими глазами: какие записи за ссылками видны и каких полей нет.
    access: &'a Access,
    related: Vec<Related>,
    /// Видны и скрытые поля: идёт доверенный разбор.
    trusted: bool,
    /// Список открыт в сохранённом представлении: отказ из-за объекта за ссылкой это называет.
    view: bool,
    /// Записи берутся не из базы, а из этой таблицы запроса ([`Self::over`]).
    rows: Option<String>,
    /// Строка-родитель — из базы и тогда ([`Self::with_saved_parents`]).
    saved_parents: bool,
    /// Путь через несколько ссылок ([`Self::deep`]).
    deep: bool,
    /// Путь к валюте записей через две ссылки ([`Self::connect_currency`]).
    currency: Option<String>,
}

struct Related {
    /// Поле-ссылка: `account_id`, а для сортировки ещё и `account_id.owner_id`.
    link: String,
    /// Колонка этой ссылки в запросе.
    column: String,
    obj: ObjectMeta,
    /// Какие из записей видны пользователю.
    readable: String,
    /// Не запись, а атрибуты продукта ([`attributes::values_object`]) из этой колонки.
    values: Option<String>,
}

impl<'a> Source<'a> {
    /// Записи `obj` глазами владельца `access`. Системный доступ видит всё.
    pub fn new(obj: &'a ObjectMeta, access: &'a Access) -> Self {
        Source { obj, access, related: Vec::new(), trusted: false, view: false, rows: None, saved_parents: false, deep: false, currency: None }
    }

    /// Записи — не из базы, а из `rows`: имени подзапроса `WITH`, у которого колонки
    /// представления объекта ([`unsaved_rows`]). Ссылка записи на запись того же объекта ведёт
    /// туда же: строка-родитель тоже ещё не сохранена.
    pub fn over(mut self, rows: &str) -> Self {
        self.rows = Some(rows.to_string());
        self
    }

    /// Связь записей [`Self::over`] между собой не важна: ссылка на запись того же объекта ведёт в базу, как и прочие.
    pub fn with_saved_parents(mut self) -> Self {
        self.saved_parents = true;
        self
    }

    /// Список открыт в сохранённом представлении (параметр `view`): путь через ссылку на объект,
    /// который роль не читает, — тот же отказ `forbidden` с тем же полем, но с текстом, который
    /// советует выбрать другое представление или обратиться к администратору.
    pub fn in_view(&mut self) {
        self.view = true;
    }

    /// Доверенный разбор: пока жив ответ, источнику видны и скрытые от пользователя
    /// поля (скрытые условия представления). Записи за ссылками видны по-прежнему
    /// по правам пользователя. Разобранное в этом режиме выражение не должно
    /// попадать пользователю иначе, чем условием отбора.
    pub fn trusted(&mut self) -> Trusted<'_, 'a> {
        self.trusted = true;
        Trusted(self)
    }

    /// Разрешает путь через несколько ссылок: `quote_id.account_id.region`. Только для системного доступа: права
    /// на поля по пути проверяются у первой ссылки и у самого поля.
    pub fn deep(mut self) -> Self {
        self.deep = true;
        self
    }

    /// Ссылка и поле за ней; у атрибута ссылка — всё до его кода: `attr` или `quote_line_id.attr`.
    fn split<'p>(&self, path: &'p str) -> Option<(&'p str, &'p str)> {
        let last = path.rsplit_once('.');
        let attribute = last.is_some_and(|(link, _)| link.rsplit('.').next() == Some(attributes::ATTR));
        if self.deep || attribute || self.currency.as_deref() == Some(path) { last } else { path.split_once('.') }
    }

    /// Подключает то, что нужно полю `path`; о неизвестном поле скажет [`Self::column`].
    pub async fn connect(&mut self, conn: &mut PgConnection, path: &str) -> Result<(), ApiError> {
        if self.deep {
            for (at, _) in path.match_indices('.') {
                self.join(conn, &path[..at]).await.map_err(|e| e.with_field(path))?;
            }
            return Ok(());
        }
        let (first, last) = (path.split_once('.'), self.split(path));
        for link in first.into_iter().chain(last.filter(|_| first != last)).map(|(link, _)| link) {
            self.join(conn, link).await.map_err(|e| e.with_field(path))?;
        }
        Ok(())
    }

    /// Подключает валюту сумм объекта, до которой две ссылки ([`crate::currencies::far_currency`]). Права — на каждом шаге; другие такие
    /// пути источнику неизвестны.
    pub async fn connect_currency(&mut self, conn: &mut PgConnection, path: &str) -> Result<(), ApiError> {
        for (at, _) in path.match_indices('.') {
            self.join(conn, &path[..at]).await.map_err(|e| e.with_field(path))?;
        }
        self.currency = Some(path.to_string());
        Ok(())
    }

    /// Подключает объект за ссылкой `link`. Объект, который роль не разрешает
    /// читать, — ошибка: иначе список молча оказался бы неполным.
    async fn join(&mut self, conn: &mut PgConnection, link: &str) -> Result<(), ApiError> {
        if self.related.iter().any(|r| r.link == link) {
            return Ok(());
        }
        if let Some(values) = self.values_of(link) {
            let obj = attributes::values_object(conn).await?;
            let related = Related { link: link.to_string(), column: String::new(), obj, readable: String::new(), values: Some(values) };
            self.related.push(related);
            return Ok(());
        }
        let Some((column, field)) = self.column(link) else { return Ok(()) };
        let Some(target) = field.references.clone() else { return Ok(()) };
        if self.view && !self.access.can(&target, Action::Read) {
            return Err(ApiError::forbidden(format!(
                "this list uses fields of {0} records, which your roles do not allow you to read: \
                 choose another list view, or take these fields out of the filter, the sort order and the columns; \
                 your administrator can let your roles read {0} records",
                self.access.label(&target)
            )));
        }
        self.access.require(&target, Action::Read)?;
        let obj = load_object(conn, &target).await?;
        let readable = self.access.condition(&target, Action::Read);
        self.related.push(Related { link: link.to_string(), column, obj, readable, values: None });
        Ok(())
    }

    /// Колонка атрибутов, если `link` ведёт к ним: `attr` или `quote_line_id.attr`.
    fn values_of(&self, link: &str) -> Option<String> {
        let (owner, name) = link.rsplit_once('.').map_or((None, link), |(owner, name)| (Some(owner), name));
        if name != attributes::ATTR {
            return None;
        }
        let path = owner.map_or(attributes::FIELD.to_string(), |owner| format!("{owner}.{}", attributes::FIELD));
        self.column(&path).filter(|(_, field)| field.field_type == attributes::FIELD_TYPE).map(|(column, _)| column)
    }

    /// Объекты за ссылками, которые подключает путь `path` и которые поэтому нужно читать
    /// (иначе [`Self::join`] откажет `forbidden`): объект за первой ссылкой пути через точку —
    /// у условия, колонки и сортировки; у сортировки (`sort`, путь без минуса) ещё и объект за
    /// самим полем, если оно ссылка: [`Self::order_by`] сортирует по названию записи за ней.
    /// Условие и колонка по самой ссылке ничего не подключают. Путь подключается. Путь, который
    /// больше не подключить, остаётся записью в журнале (отказ даст сам запрос списка), а если
    /// пропала и ссылка, объектов не называет; ошибка базы — ошибка.
    pub async fn reads(&mut self, conn: &mut PgConnection, path: &str, sort: bool) -> Result<Vec<String>, ApiError> {
        let link = path.split_once('.').map(|(link, _)| link);
        let connected = if sort { self.order_by(conn, path).await.map(|_| ()) } else { self.connect(conn, path).await };
        if let Err(e) = connected {
            if e.status.is_server_error() {
                return Err(e);
            }
            tracing::warn!(object = %self.obj.name, path, error = %e.message, "a list view path cannot be read");
        } else if !sort && self.column(path).is_none() {
            // `connect` о неизвестном пути молчит: о нём говорит тот, кто берёт колонку.
            tracing::warn!(object = %self.obj.name, path, error = "unknown field", "a list view path cannot be read");
        }
        Ok(self
            .related
            .iter()
            .filter(|r| r.values.is_none() && (Some(r.link.as_str()) == link || (sort && r.link == path)))
            .map(|r| r.obj.name.clone())
            .collect())
    }

    /// `FROM` запроса. Связанная запись не больше чем одна, строк не прибавляется.
    pub fn from_sql(&self) -> String {
        let mut sql = format!("{} t", self.rows.clone().unwrap_or_else(|| self.obj.view()));
        for (index, related) in self.related.iter().enumerate() {
            if related.values.is_some() {
                continue;
            }
            if let Some(rows) = self.rows.as_ref().filter(|_| !self.saved_parents && related.obj.name == self.obj.name) {
                sql.push_str(&format!(" LEFT JOIN {rows} r{index} ON r{index}.id = {}", related.column));
                continue;
            }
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
        let (alias, obj, name) = match self.split(path) {
            None => ("t".to_string(), self.obj, path),
            Some((link, name)) => {
                let index = self.related.iter().position(|r| r.link == link)?;
                if self.related[index].values.is_some() {
                    // Право — на всё поле с атрибутами; его же, вместе со ссылками по пути, проверит `values_of`.
                    let values = self.values_of(link)?;
                    let field = self.related[index].obj.field(name)?;
                    return Some((attributes::value_sql(&values, &field.name, &field.field_type), field));
                }
                (format!("r{index}"), &self.related[index].obj, name)
            }
        };
        let field = obj.field(name).filter(|f| self.trusted || !self.access.field_hidden(&obj.name, &f.name))?;
        // Ссылка, скрытая от пользователя, закрывает и поля записи за ней.
        if let Some((link, _)) = path.split_once('.')
            && !self.trusted
            && self.access.field_hidden(&self.obj.name, link)
        {
            return None;
        }
        Some((format!("{alias}.{}", quote_ident(&field.name)), field))
    }

    /// Под каким именем в запросе запись, чьё это поле, и её объект; поле подключено. У атрибута продукта записи нет.
    pub fn record(&self, path: &str) -> Option<(String, &ObjectMeta)> {
        let Some((link, _)) = self.split(path) else { return Some(("t".to_string(), self.obj)) };
        let index = self.related.iter().position(|r| r.link == link)?;
        let related = &self.related[index];
        related.values.is_none().then(|| (format!("r{index}"), &related.obj))
    }

    /// Неизвестен ли путь пользователю только из-за прав на поля: своё скрытое поле,
    /// путь через скрытую ссылку, скрытое поле связанной записи. Путь через ссылку
    /// на объект, который роль не читает, сюда не относится: о нём [`Self::connect`]
    /// скажет `forbidden`, как и без прав на поля. Подключать путь не нужно.
    pub fn hides(&self, path: &str) -> bool {
        let Some((link, name)) = path.split_once('.') else {
            return self.access.field_hidden(&self.obj.name, path);
        };
        let link = if link == attributes::ATTR && attributes::has(self.obj) { attributes::FIELD } else { link };
        if self.access.field_hidden(&self.obj.name, link) {
            return true;
        }
        let name = if name.split_once('.').is_some_and(|(step, _)| step == attributes::ATTR) { attributes::FIELD } else { name };
        let target = self.obj.field(link).and_then(|f| f.references.as_deref());
        target.is_some_and(|target| self.access.can(target, Action::Read) && self.access.field_hidden(target, name))
    }

    /// `ORDER BY` из имени поля с минусом или без. Ссылка сортируется по названию
    /// записи, на которую ведёт: порядок Id никому ничего не говорит.
    pub async fn order_by(&mut self, conn: &mut PgConnection, sort: &str) -> Result<String, ApiError> {
        let (path, direction) = match sort.strip_prefix('-') {
            Some(path) => (path, "DESC"),
            None => (sort, "ASC"),
        };
        self.connect(conn, path).await?;
        self.join(conn, path).await.map_err(|e| e.with_field(path))?;
        self.sort_expression(path, direction)
    }

    /// Колонка, по которой сортирует уже подключённое поле, и её тип.
    fn sort_column(&self, path: &str) -> Result<(String, &str), ApiError> {
        // Ссылка, подключённая в доверенном разборе, сама может быть скрыта.
        let target = self.related.iter().position(|r| r.link == path).filter(|_| self.column(path).is_some());
        Ok(match target {
            Some(index) => (format!("r{index}.name"), "text"),
            None => {
                let (column, field) = self.column(path).ok_or_else(|| {
                    ApiError::bad_request("unknown_field", format!("unknown sort field \"{path}\"")).with_field(path)
                })?;
                (column, field.field_type.as_str())
            }
        })
    }

    /// Выражение сортировки по уже подключённому полю.
    fn sort_expression(&self, path: &str, direction: &str) -> Result<String, ApiError> {
        let (column, field_type) = self.sort_column(path)?;
        // Текст сортируется без учёта регистра, как бы ни была настроена база.
        Ok(match field_type {
            "text" | "textarea" | "picklist" | "autonumber" => {
                // Название есть у каждой записи: без NULLS LAST оба порядка читаются с индекса (миграция 0096).
                let last = if column == "t.\"name\"" { "" } else { " NULLS LAST" };
                format!("lower({column}) {direction}{last}, {column} {direction}")
            }
            // Id — тоже у каждой.
            _ if column == "t.\"id\"" => format!("{column} {direction}"),
            _ => format!("{column} {direction} NULLS LAST"),
        })
    }

    /// Значение, по которому запись стоит в порядке `sort` (подключённом [`Self::order_by`]), — текстом: он без потерь приводится обратно.
    pub fn sort_key(&self, sort: &str) -> Result<String, ApiError> {
        Ok(format!("({})::text", self.sort_column(sort.trim_start_matches('-'))?.0))
    }

    /// Условие «дальше в порядке `sort`, чем запись с этим ключом и Id» — номера параметров; без ключа — он у неё пустой. Порядок —
    /// как у [`Self::sort_expression`] с добором по Id: пустые последние и по возрастанию, и по убыванию.
    pub fn after(&self, sort: &str, key: Option<usize>, id: usize) -> Result<String, ApiError> {
        let (column, field_type) = self.sort_column(sort.trim_start_matches('-'))?;
        let Some(key) = key else { return Ok(format!("({column} IS NULL AND t.id > ${id})")) };
        let further = if sort.starts_with('-') { "<" } else { ">" };
        let sql_type = match field_type {
            "integer" | "decimal" => "numeric",
            "date" => "date",
            "datetime" => "timestamptz",
            "checkbox" => "boolean",
            "multipicklist" => "text[]",
            "attributes" => "jsonb",
            _ => "text",
        };
        let key = format!("${key}::text::{sql_type}");
        // Сравнение пары читается с индекса порядка по названию (0096), поэтому одинаковые отсеяны отдельно.
        let beyond = match field_type {
            "text" | "textarea" | "picklist" | "autonumber" => format!("(lower({column}), {column}) {further}= (lower({key}), {key})"),
            _ => format!("{column} {further}= {key}"),
        };
        let beyond = format!("{beyond} AND ({column} <> {key} OR t.id > ${id})");
        Ok(if column == "t.\"name\"" { format!("({beyond})") } else { format!("({column} IS NULL OR {beyond})") })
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

/// Подзапрос с записями из JSON-массива `$1` — для [`Source::over`]: колонки представления
/// объекта и `"$n"`, номер записи с единицы (`$` в имени поля быть не может). Чего в JSON нет,
/// получает умолчание колонки, как при сохранении: у уже сохранённой записи передавать все поля.
/// Поля-формулы посчитаны по значениям из JSON; всё, что формула берёт по ссылке, — из базы.
/// Id в JSON — настоящий или пустой: другой вид отвергнет сам тип колонки.
pub async fn unsaved_rows(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<String, ApiError> {
    let view = obj.view();
    let defaults = batch::default_values(conn, obj).await?;
    let from = format!(
        "jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x (item, n)
          CROSS JOIN LATERAL jsonb_populate_record(NULL::{view}, {defaults} || x.item) t"
    );
    Ok(match formula::values(conn, &obj.name).await? {
        None => format!("SELECT x.n AS \"$n\", t.* FROM {from}"),
        Some(formulas) => {
            format!("SELECT x.n AS \"$n\", f.* FROM {from} CROSS JOIN LATERAL jsonb_populate_record(t, {formulas}) f")
        }
    })
}

/// Доверенный разбор источника; кончается вместе с этим значением.
pub struct Trusted<'s, 'a>(&'s mut Source<'a>);

impl<'a> Deref for Trusted<'_, 'a> {
    type Target = Source<'a>;

    fn deref(&self) -> &Source<'a> {
        self.0
    }
}

impl<'a> DerefMut for Trusted<'_, 'a> {
    fn deref_mut(&mut self) -> &mut Source<'a> {
        self.0
    }
}

impl Drop for Trusted<'_, '_> {
    fn drop(&mut self) {
        self.0.trusted = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::FieldAccess;
    use crate::meta::FieldMeta;

    fn field(name: &str, references: Option<&str>) -> FieldMeta {
        FieldMeta {
            name: name.to_string(),
            label: name.to_string(),
            field_type: if references.is_some() { "lookup" } else { "text" }.to_string(),
            read_only: false,
            system: false,
            references: references.map(str::to_string),
            external_id: false,
            money: false,
            scale: None,
        }
    }

    fn object(name: &str, fields: Vec<FieldMeta>) -> ObjectMeta {
        ObjectMeta { name: name.to_string(), fields }
    }

    #[test]
    fn hidden_fields_are_unknown_outside_a_trusted_parse() {
        let access = Access::for_tests(
            &["contact", "account"],
            &[("contact", "secret", FieldAccess::None), ("contact", "fax", FieldAccess::Read),
              ("contact", "hidden_link", FieldAccess::None), ("account", "industry", FieldAccess::None)],
        );
        let contact = object(
            "contact",
            vec![field("name", None), field("secret", None), field("fax", None),
                 field("account_id", Some("account")), field("hidden_link", Some("account"))],
        );
        let account = || object("account", vec![field("name", None), field("industry", None)]);
        let mut source = Source::new(&contact, &access);
        // Связанные объекты подключает `connect` из базы; здесь — сразу.
        for link in ["account_id", "hidden_link"] {
            let column = format!("t.{}", quote_ident(link));
            source.related.push(Related { link: link.to_string(), column, obj: account(), readable: "true".into(), values: None });
        }
        let known = |source: &Source, path: &str| source.column(path).is_some();
        assert!(known(&source, "name"));
        assert!(known(&source, "fax"), "a read-only field is known");
        assert!(known(&source, "account_id.name"));
        for path in ["secret", "hidden_link", "hidden_link.name", "account_id.industry", "missing"] {
            assert!(!known(&source, path), "{path}");
        }
        {
            let trusted = source.trusted();
            for path in ["secret", "hidden_link", "hidden_link.name", "account_id.industry"] {
                assert!(known(&trusted, path), "{path} in a trusted parse");
            }
            assert!(!known(&trusted, "missing"));
        }
        for path in ["secret", "hidden_link.name", "account_id.industry"] {
            assert!(!known(&source, path), "{path} after a trusted parse");
        }
        // Скрытое правами на поля — ровно то, что неизвестно, но видно в доверенном разборе.
        for path in ["secret", "hidden_link", "hidden_link.name", "hidden_link.industry", "account_id.industry"] {
            assert!(source.hides(path), "{path}");
        }
        for path in ["name", "fax", "account_id", "account_id.name", "missing", "account_id.missing"] {
            assert!(!source.hides(path), "{path}");
        }
    }

    #[test]
    fn a_link_joined_in_a_trusted_parse_is_not_sortable_outside_it() {
        let access = Access::for_tests(&["contact", "account"], &[("contact", "hidden_link", FieldAccess::None)]);
        let contact = object("contact", vec![field("name", None), field("hidden_link", Some("account"))]);
        let mut source = Source::new(&contact, &access);
        let column = format!("t.{}", quote_ident("hidden_link"));
        let account = object("account", vec![field("name", None)]);
        source.related.push(Related { link: "hidden_link".into(), column, obj: account, readable: "true".into(), values: None });
        let error = source.sort_expression("hidden_link", "ASC").unwrap_err();
        assert_eq!((error.code.as_ref(), error.field.as_deref()), ("unknown_field", Some("hidden_link")));
        assert!(source.sort_expression("name", "ASC").is_ok());
        // В доверенном разборе та же ссылка сортируется по названию записи за ней.
        let trusted = source.trusted();
        assert!(trusted.sort_expression("hidden_link", "ASC").unwrap().contains(".name"));
    }
}
