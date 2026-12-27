//! Формы записей: страница карточки — шаблон раскладки, секции с полями,
//! связанные списки и наборы вкладок, условия видимости.
//!
//! У объекта одна форма на всех. Пока её не настроили, сервер отвечает
//! `"layout": null`, а клиент строит стандартную форму из описания объекта.
//! Настраивает форму администратор, читает всякий, кому видны записи объекта.
//! Общий контракт базы, сервера и клиента — `docs/record-page-tabs.md`.
//!
//! Форма — страница `{"template", "regions": {"header", "main", "side"}}`.
//! Шаблон задаёт области: `one_column` — `main`; `main_side` — `main` и `side`;
//! `header_main_side` и `header_two_columns` — `header`, `main` и `side`.
//! Область, которой в шаблоне нет, сервер отклоняет; хранит в `regions` ровно
//! области шаблона (отсутствующая — пустая). Область — блоки по порядку:
//!
//! - секция `{"type": "section", "label", "columns": 1..3, "visibility",
//!   "fields": [{"field", "visibility"}]}`;
//! - связанный список — записи других объектов, ссылающиеся на эту:
//!   `{"type": "related_list", "object", "field", "label", "columns", "sort",
//!   "rows", "visibility"}`, где `object` и `field` называют связь (поле
//!   дочернего объекта), `columns` и `sort` — поля дочернего объекта
//!   (`columns: null` — стандартные колонки), а `visibility` — условия по
//!   главной записи;
//! - история записи `{"type": "history", "label", "rows", "visibility"}` —
//!   связанный список History (`docs/field-history.md`): `label` — заголовок
//!   (`null` — стандартный), `rows` — сколько событий показывать; не больше
//!   одного на страницу, считается в предел связанных списков;
//! - лента активностей `{"type": "timeline", "label", "rollup", "visibility"}` (`docs/activities.md`):
//!   `rollup` — подчинённые записи `[{"object", "field"}]`, чьи активности она собирает (`null` —
//!   стандартный набор, `[]` — никаких); не больше одной на страницу;
//! - набор вкладок `{"type": "tabs", "default", "tabs": [{"id", "label",
//!   "visibility", "blocks"}]}`; во вкладке — секции, списки, история и лента.
//!
//! `visibility` — условия в формате фильтра списка (см. [`crate::filter`]) по
//! полям самой записи; `null` — показывать всегда. Условия вычисляет клиент —
//! и по сохранённой записи, и по тому, что введено в форму. Это удобство формы,
//! а не защита: значения полей, скрытых условиями, API отдаёт и принимает как
//! обычно. Защита — права на поля (`docs/field-permissions.md`).
//!
//! Поле и связь стоят на странице не более одного раза. Поле, которого на
//! форме нет, в карточке не показывается. База сама держит страницу в согласии
//! со схемой (миграции `0019`, `0026`): новое поле встаёт в первую секцию, новая
//! связь — сразу за последним списком (если на странице меньше
//! `MAX_RELATED_LISTS` списков), удалённые поля и связи пропадают, опустевшие
//! вкладки и наборы — следом. Читающий форму видит только списки объектов, записи которых
//! ему доступны, и только доступные ему по правам на поля поля, колонки и связи; условие
//! видимости по скрытому от него полю для него не выполнено. Вкладки и наборы,
//! опустевшие от этого, ему не показываются (см. [`hide_unavailable`]).

use std::collections::{BTreeMap, HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::PgConnection;

use crate::condition_logic::Tree;
use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::language;
use crate::filter::Filter;
use crate::meta::{ObjectMeta, load_object};
use crate::source::Source;
use crate::timeline::Timeline;
use crate::{AppState, begin_as};

/// Шаблоны страницы и их области, в порядке обхода.
const TEMPLATES: [(&str, &[&str]); 4] = [
    ("one_column", &["main"]),
    ("main_side", &["main", "side"]),
    ("header_main_side", &["header", "main", "side"]),
    ("header_two_columns", &["header", "main", "side"]),
];

const MAX_SECTIONS: usize = 50;
const MAX_COLUMNS: u8 = 3;

/// Те же пределы в триггерах 0026 (`crm.page_lists_full`): меняя число, менять и миграцию.
const MAX_RELATED_LISTS: usize = 50;
const MAX_LIST_COLUMNS: usize = 15;
const MAX_LIST_ROWS: i64 = 50;
/// Столько записей и в таком порядке показывает список, которому не задали иного.
const DEFAULT_LIST_ROWS: i64 = 10;
const DEFAULT_LIST_SORT: &str = "created_date";

const MAX_TAB_SETS: usize = 10;
/// Те же пределы в триггерах 0026 (`crm.tg_relationship_join_layout`): меняя число, менять и миграцию.
const MAX_TABS: usize = 20;
const MAX_TAB_ID: usize = 40;

const LAYOUT_JSON: &str = "jsonb_build_object(
    'page', l.page,
    'last_modified_date', l.last_modified_date,
    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = l.last_modified_by_id))";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LayoutBody {
    page: PageBody,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PageBody {
    template: String,
    /// Блоки по областям; области нет — она пустая.
    #[serde(default)]
    regions: BTreeMap<String, Vec<Block>>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Block {
    Section(SectionBody),
    RelatedList(RelatedListBody),
    History(HistoryBody),
    Timeline(TimelineBody),
    Tabs(TabsBody),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TabsBody {
    /// Вкладка, открытая, пока не выбрана другая; без неё — первая видимая.
    #[serde(default)]
    default: Option<String>,
    tabs: Vec<TabBody>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TabBody {
    /// Уникален на странице; им вкладка названа в адресе карточки.
    id: String,
    label: String,
    /// Когда вкладка показана; без условий — всегда.
    #[serde(default)]
    visibility: Option<Value>,
    /// Секции, связанные списки, история и лента активностей.
    blocks: Vec<Block>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RelatedListBody {
    /// Дочерний объект и его поле, которое ссылается на объект формы.
    object: String,
    field: String,
    /// Заголовок списка; без него — подпись дочернего объекта.
    #[serde(default)]
    label: Option<String>,
    /// Поля дочернего объекта по порядку; без них — стандартный набор.
    #[serde(default)]
    columns: Option<Vec<String>>,
    /// Поле дочернего объекта; с минусом впереди — по убыванию.
    #[serde(default)]
    sort: Option<String>,
    /// Сколько записей показывать.
    #[serde(default)]
    rows: Option<i64>,
    /// Когда список показан: условия по полям главной записи.
    #[serde(default)]
    visibility: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HistoryBody {
    /// Заголовок; без него — стандартный («History»).
    #[serde(default)]
    label: Option<String>,
    /// Сколько событий показывать.
    #[serde(default)]
    rows: Option<i64>,
    /// Когда история показана: условия по полям записи.
    #[serde(default)]
    visibility: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TimelineBody {
    /// Заголовок; без него — стандартный («Activity»).
    #[serde(default)]
    label: Option<String>,
    /// Подчинённые записи, чьи активности лента собирает; без них — стандартный набор объекта.
    #[serde(default)]
    rollup: Option<Vec<ChildBody>>,
    /// Когда лента показана: условия по полям записи.
    #[serde(default)]
    visibility: Option<Value>,
}

/// Подчинённый объект и его поле, которое ссылается на объект формы.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChildBody {
    object: String,
    field: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SectionBody {
    label: String,
    /// Во сколько колонок идут поля секции на широком экране.
    #[serde(default = "default_columns")]
    columns: u8,
    /// Когда секция показана; без условий — всегда.
    #[serde(default)]
    visibility: Option<Value>,
    fields: Vec<FieldBody>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FieldBody {
    field: String,
    /// Когда поле показано; без условий — всегда.
    #[serde(default)]
    visibility: Option<Value>,
}

fn default_columns() -> u8 {
    2
}

pub(crate) fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::bad_request("validation_failed", message)
}

/// Области шаблона в порядке обхода; `given` — области, названные в странице: лишних быть не должно.
pub(crate) fn template_regions<'a>(
    template: &str,
    mut given: impl Iterator<Item = &'a String>,
) -> Result<&'static [&'static str], ApiError> {
    let Some((_, regions)) = TEMPLATES.iter().find(|(name, _)| *name == template) else {
        let names: Vec<&str> = TEMPLATES.iter().map(|(name, _)| *name).collect();
        return Err(invalid(format!("unknown template \"{template}\": use one of {}", names.join(", "))));
    };
    if let Some(region) = given.find(|region| !regions.contains(&region.as_str())) {
        return Err(invalid(format!("template \"{template}\" has no region \"{region}\"")));
    }
    Ok(regions)
}

/// Имя секции без пробелов по краям; `number` — которая она на странице, с единицы.
pub(crate) fn section_label(label: &str, columns: u8, number: usize) -> Result<&str, ApiError> {
    if number > MAX_SECTIONS {
        return Err(invalid(format!("a form has at most {MAX_SECTIONS} sections")));
    }
    let label = label.trim();
    if !(1..=80).contains(&label.chars().count()) {
        return Err(invalid(format!("section {number}: the name must have 1 to 80 characters")));
    }
    if !(1..=MAX_COLUMNS).contains(&columns) {
        return Err(invalid(format!("section \"{label}\": the number of columns must be from 1 to {MAX_COLUMNS}")));
    }
    Ok(label)
}

/// Набор вкладок номер `number` на странице, в нём `tabs` вкладок.
pub(crate) fn check_tab_set(number: usize, tabs: usize) -> Result<(), ApiError> {
    if number > MAX_TAB_SETS {
        return Err(invalid(format!("a form has at most {MAX_TAB_SETS} sets of tabs")));
    }
    if !(1..=MAX_TABS).contains(&tabs) {
        return Err(invalid(format!("a set of tabs has 1 to {MAX_TABS} tabs")));
    }
    Ok(())
}

/// Вкладка, открытая по умолчанию, — одна из вкладок своего набора.
pub(crate) fn check_default_tab<'a>(default: Option<&str>, mut ids: impl Iterator<Item = &'a String>) -> Result<(), ApiError> {
    match default {
        Some(default) if !ids.any(|id| id == default) => {
            Err(invalid(format!("the default tab \"{default}\" is not in its set of tabs")))
        }
        _ => Ok(()),
    }
}

/// Имя вкладки без пробелов по краям; `taken` — id вкладок, встреченных на странице раньше.
pub(crate) fn tab_label<'a>(id: &str, label: &'a str, taken: &mut HashSet<String>) -> Result<&'a str, ApiError> {
    if !is_tab_id(id) {
        return Err(invalid(format!(
            "tab id \"{id}\" must have 1 to {MAX_TAB_ID} characters: lowercase letters, digits, \"_\" \
             and \"-\", starting with a letter or a digit"
        )));
    }
    if !taken.insert(id.to_string()) {
        return Err(invalid(format!("tab id \"{id}\" is on the form twice")));
    }
    let label = label.trim();
    if !(1..=80).contains(&label.chars().count()) {
        return Err(invalid(format!("tab \"{id}\": the name must have 1 to 80 characters")));
    }
    Ok(label)
}

/// Условия видимости в том виде, в каком они лягут в базу; без условий — `null`.
fn check_visibility(source: &Source, visibility: Option<&Value>) -> Result<Value, ApiError> {
    let Some(value) = visibility else { return Ok(Value::Null) };
    let filter = Filter::conditions_from_json(value.clone())?;
    if filter.is_empty() {
        return Ok(Value::Null);
    }
    for field in filter.fields() {
        // Условия считает клиент по одной записи: связанных записей у него под рукой нет.
        if field.contains('.') {
            return Err(ApiError::bad_request(
                "invalid_filter",
                format!("visibility cannot depend on \"{field}\": only fields of the record itself can be used"),
            )
            .with_field(field));
        }
    }
    // Неизвестное поле или негодная операция обнаружатся сейчас, а не в карточке.
    filter.to_sql(source, "UTC", &mut Vec::new())?;
    filter.check_values(source)?;
    Ok(value.clone())
}

/// `id` вкладки: строчные латинские буквы, цифры, `_` и `-`, не с `_` или `-`, до 40 символов.
fn is_tab_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && id.len() <= MAX_TAB_ID
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// Проверка страницы: что на ней уже встретилось, по порядку обхода.
struct PageCheck<'a> {
    obj: &'a ObjectMeta,
    source: Source<'a>,
    /// Связи объекта: (дочерний объект, поле).
    relationships: Vec<(String, String)>,
    children: HashMap<String, ObjectMeta>,
    fields: HashSet<String>,
    lists: HashSet<(String, String)>,
    /// Блок истории уже встретился.
    history: bool,
    /// Лента активностей уже встретилась.
    timeline: bool,
    tab_ids: HashSet<String>,
    sections: usize,
    tab_sets: usize,
}

impl<'a> PageCheck<'a> {
    async fn new(conn: &mut PgConnection, access: &'a Access, obj: &'a ObjectMeta) -> Result<Self, ApiError> {
        let relationships = sqlx::query_as(
            "SELECT c.relname::text, r.column_name
               FROM crm.relationship r
               JOIN pg_class c ON c.oid = r.child_rel
              WHERE r.parent_rel = $1::regclass",
        )
        .bind(obj.table())
        .fetch_all(&mut *conn)
        .await?;
        Ok(PageCheck {
            obj,
            source: Source::new(obj, access),
            relationships,
            children: HashMap::new(),
            fields: HashSet::new(),
            lists: HashSet::new(),
            history: false,
            timeline: false,
            tab_ids: HashSet::new(),
            sections: 0,
            tab_sets: 0,
        })
    }

    /// Проверенная страница, готовая к записи в базу.
    async fn page(&mut self, conn: &mut PgConnection, page: &PageBody) -> Result<Value, ApiError> {
        let regions = template_regions(&page.template, page.regions.keys())?;
        if page.regions.values().all(Vec::is_empty) {
            return Err(invalid("a form has at least one block"));
        }
        let mut checked = Map::new();
        // Порядок обхода — порядок областей шаблона: так «дважды» говорится о втором по порядку.
        for region in regions {
            let mut blocks = Vec::new();
            for block in page.regions.get(*region).into_iter().flatten() {
                blocks.push(self.block(conn, block).await?);
            }
            checked.insert(region.to_string(), Value::Array(blocks));
        }
        Ok(json!({ "template": page.template, "regions": checked }))
    }

    /// Блок области: секция, список или набор вкладок.
    async fn block(&mut self, conn: &mut PgConnection, block: &Block) -> Result<Value, ApiError> {
        match block {
            Block::Tabs(tabs) => self.tabs(conn, tabs).await,
            _ => self.leaf(conn, block).await,
        }
    }

    /// Блок, который может стоять и во вкладке: секция, список, история или лента.
    async fn leaf(&mut self, conn: &mut PgConnection, block: &Block) -> Result<Value, ApiError> {
        match block {
            Block::Section(section) => self.section(section),
            Block::RelatedList(list) => self.related_list(conn, list).await,
            Block::History(history) => self.history(history),
            Block::Timeline(timeline) => self.timeline(timeline),
            Block::Tabs(_) => Err(invalid("a set of tabs cannot be placed on a tab")),
        }
    }

    fn section(&mut self, section: &SectionBody) -> Result<Value, ApiError> {
        self.sections += 1;
        let label = section_label(&section.label, section.columns, self.sections)?;
        let visibility = check_visibility(&self.source, section.visibility.as_ref())?;
        let mut fields = Vec::with_capacity(section.fields.len());
        for item in &section.fields {
            if self.obj.field(&item.field).is_none() {
                return Err(ApiError::bad_request("unknown_field", format!("unknown field \"{}\"", item.field))
                    .with_field(&item.field));
            }
            if !self.fields.insert(item.field.clone()) {
                return Err(invalid(format!("field \"{}\" is on the form twice", item.field)).with_field(&item.field));
            }
            let visibility = check_visibility(&self.source, item.visibility.as_ref())?;
            fields.push(json!({ "field": item.field, "visibility": visibility }));
        }
        Ok(json!({
            "type": "section", "label": label, "columns": section.columns, "visibility": visibility, "fields": fields,
        }))
    }

    async fn related_list(&mut self, conn: &mut PgConnection, item: &RelatedListBody) -> Result<Value, ApiError> {
        let name = format!("{}.{}", item.object, item.field);
        if !self.relationships.iter().any(|(object, field)| *object == item.object && *field == item.field) {
            return Err(ApiError::bad_request(
                "unknown_relationship",
                format!("\"{name}\" is not a field that refers to \"{}\"", self.obj.name),
            )
            .with_field(&name));
        }
        if !self.lists.insert((item.object.clone(), item.field.clone())) {
            return Err(invalid(format!("related list \"{name}\" is on the form twice")).with_field(&name));
        }
        if self.related_lists() > MAX_RELATED_LISTS {
            return Err(invalid(format!("a form has at most {MAX_RELATED_LISTS} related lists")));
        }
        let label = item.label.as_deref().map(str::trim).filter(|label| !label.is_empty());
        if label.is_some_and(|label| label.chars().count() > 80) {
            return Err(invalid(format!("related list \"{name}\": the title must have at most 80 characters"))
                .with_field(&name));
        }
        if !self.children.contains_key(&item.object) {
            let child = load_object(conn, &item.object).await?;
            self.children.insert(item.object.clone(), child);
        }
        let child = &self.children[&item.object];
        if let Some(columns) = &item.columns {
            if !(1..=MAX_LIST_COLUMNS).contains(&columns.len()) {
                return Err(invalid(format!("related list \"{name}\": choose 1 to {MAX_LIST_COLUMNS} columns"))
                    .with_field(&name));
            }
            let mut seen = HashSet::new();
            for column in columns {
                if child.field(column).is_none() {
                    return Err(ApiError::bad_request(
                        "unknown_field",
                        format!("related list \"{name}\": unknown column \"{column}\""),
                    )
                    .with_field(column));
                }
                if !seen.insert(column) {
                    return Err(invalid(format!("related list \"{name}\": column \"{column}\" is listed twice"))
                        .with_field(column));
                }
            }
        }
        let sort = item.sort.as_deref().filter(|sort| !sort.is_empty()).unwrap_or(DEFAULT_LIST_SORT);
        let sort_field = sort.strip_prefix('-').unwrap_or(sort);
        if child.field(sort_field).is_none() {
            return Err(ApiError::bad_request(
                "unknown_field",
                format!("related list \"{name}\": unknown sort field \"{sort_field}\""),
            )
            .with_field(sort_field));
        }
        let rows = item.rows.unwrap_or(DEFAULT_LIST_ROWS);
        if !(1..=MAX_LIST_ROWS).contains(&rows) {
            return Err(invalid(format!(
                "related list \"{name}\": the number of rows must be from 1 to {MAX_LIST_ROWS}"
            ))
            .with_field(&name));
        }
        let visibility = check_visibility(&self.source, item.visibility.as_ref())?;
        Ok(json!({
            "type": "related_list", "object": item.object, "field": item.field, "label": label,
            "columns": item.columns, "sort": sort, "rows": rows, "visibility": visibility,
        }))
    }

    /// Связанные списки страницы, встреченные до сих пор; история — тоже список.
    fn related_lists(&self) -> usize {
        self.lists.len() + usize::from(self.history)
    }

    fn history(&mut self, item: &HistoryBody) -> Result<Value, ApiError> {
        if self.history {
            return Err(invalid("the History list is on the form twice"));
        }
        self.history = true;
        if self.related_lists() > MAX_RELATED_LISTS {
            return Err(invalid(format!("a form has at most {MAX_RELATED_LISTS} related lists")));
        }
        let label = item.label.as_deref().map(str::trim).filter(|label| !label.is_empty());
        if label.is_some_and(|label| label.chars().count() > 80) {
            return Err(invalid("the History list: the title must have at most 80 characters"));
        }
        let rows = item.rows.unwrap_or(DEFAULT_LIST_ROWS);
        if !(1..=MAX_LIST_ROWS).contains(&rows) {
            return Err(invalid(format!("the History list: the number of rows must be from 1 to {MAX_LIST_ROWS}")));
        }
        let visibility = check_visibility(&self.source, item.visibility.as_ref())?;
        Ok(json!({ "type": "history", "label": label, "rows": rows, "visibility": visibility }))
    }

    fn timeline(&mut self, item: &TimelineBody) -> Result<Value, ApiError> {
        if self.timeline {
            return Err(invalid("the activity timeline is on the form twice"));
        }
        self.timeline = true;
        let label = item.label.as_deref().map(str::trim).filter(|label| !label.is_empty());
        if label.is_some_and(|label| label.chars().count() > 80) {
            return Err(invalid("the activity timeline: the title must have at most 80 characters"));
        }
        let mut seen = HashSet::new();
        for child in item.rollup.iter().flatten() {
            let name = format!("{}.{}", child.object, child.field);
            if !self.relationships.iter().any(|(object, field)| *object == child.object && *field == child.field) {
                return Err(ApiError::bad_request(
                    "unknown_relationship",
                    format!("\"{name}\" is not a field that refers to \"{}\"", self.obj.name),
                )
                .with_field(&name));
            }
            if !seen.insert((&child.object, &child.field)) {
                return Err(invalid(format!("the activity timeline names \"{name}\" twice")).with_field(&name));
            }
        }
        let rollup = item.rollup.as_ref().map(|children| {
            children.iter().map(|c| json!({ "object": c.object, "field": c.field })).collect::<Vec<_>>()
        });
        let visibility = check_visibility(&self.source, item.visibility.as_ref())?;
        Ok(json!({ "type": "timeline", "label": label, "rollup": rollup, "visibility": visibility }))
    }

    async fn tabs(&mut self, conn: &mut PgConnection, set: &TabsBody) -> Result<Value, ApiError> {
        self.tab_sets += 1;
        check_tab_set(self.tab_sets, set.tabs.len())?;
        let mut tabs = Vec::with_capacity(set.tabs.len());
        for tab in &set.tabs {
            let label = tab_label(&tab.id, &tab.label, &mut self.tab_ids)?;
            let visibility = check_visibility(&self.source, tab.visibility.as_ref())?;
            if tab.blocks.is_empty() {
                return Err(invalid(format!("tab \"{label}\" has no sections or related lists")));
            }
            let mut blocks = Vec::with_capacity(tab.blocks.len());
            for block in &tab.blocks {
                blocks.push(self.leaf(conn, block).await?);
            }
            tabs.push(json!({ "id": tab.id, "label": label, "visibility": visibility, "blocks": blocks }));
        }
        check_default_tab(set.default.as_deref(), set.tabs.iter().map(|tab| &tab.id))?;
        Ok(json!({ "type": "tabs", "default": set.default, "tabs": tabs }))
    }
}

/// Условия видимости элемента глазами читающего; `hidden` — скрыто ли от него поле
/// записи. Условие по скрытому полю для него не выполнено: при логике `and` элемент
/// не показывается никогда (`false`), при `or` убирается само условие, а если других
/// не осталось — тоже `false`. В выражении по номерам скрытое условие неизвестно: элемент
/// показывается, только когда показался бы при любом его исходе, — и под `NOT` тоже
/// ([`Tree::without_unknown`]). Без условий — `true`.
fn visible(visibility: Option<&mut Value>, hidden: &impl Fn(&str) -> bool) -> bool {
    let Some(visibility) = visibility else { return true };
    let or = visibility["logic"] == "or";
    let expression = visibility["expression"].as_str().map(str::to_string);
    let Some(conditions) = visibility.get_mut("conditions").and_then(Value::as_array_mut) else { return true };
    let before = conditions.len();
    let unknown: Vec<bool> = conditions.iter().map(|c| c["field"].as_str().is_some_and(hidden)).collect();
    if !unknown.contains(&true) {
        return true;
    }
    if let Some(expression) = expression {
        let known = Tree::parse(&expression, before).ok().and_then(|t| t.without_unknown(&|n| unknown[n - 1]));
        let Some(tree) = known else { return false };
        // Уходят и условия, от которых исход больше не зависит.
        let numbers = tree.numbers();
        let mut number = 0;
        conditions.retain(|_| {
            number += 1;
            numbers.contains(&number)
        });
        visibility["expression"] = json!(tree.renumbered(&numbers).to_string());
        return true;
    }
    conditions.retain(|condition| !condition["field"].as_str().is_some_and(hidden));
    or && !conditions.is_empty()
}

/// Секция, список или история глазами читающего; `false` — блок убрать. Списка нет,
/// если роль не читает дочерний объект или у него скрыто поле-ссылка; скрытые колонки
/// списка убраны (не осталось ни одной — стандартный набор, `null`), сортировка по
/// скрытому полю — стандартная. Из секции убраны скрытые поля и поля, чьё условие
/// видимости для читающего не выполнено; секция, оставшаяся без полей, остаётся, как
/// у клиента (`withoutUnknown` в `web/src/lib/page.ts`): пустую не покажет сам показ.
fn keep_leaf(block: &mut Value, access: &Access, object: &str, activities: bool) -> bool {
    let hidden = |field: &str| access.field_hidden(object, field);
    if !visible(block.get_mut("visibility"), &hidden) {
        return false;
    }
    match block["type"].as_str() {
        Some("related_list") => {
            let child = block["object"].as_str().unwrap_or_default().to_string();
            let link = block["field"].as_str().unwrap_or_default();
            if !access.can(&child, Action::Read) || access.field_hidden(&child, link) {
                return false;
            }
            let hidden_column = |field: &str| access.field_hidden(&child, field);
            if let Some(columns) = block.get_mut("columns").and_then(Value::as_array_mut) {
                columns.retain(|column| !column.as_str().is_some_and(hidden_column));
                if columns.is_empty() {
                    block["columns"] = Value::Null;
                }
            }
            let sort = block["sort"].as_str().map(|sort| sort.strip_prefix('-').unwrap_or(sort));
            if sort.is_some_and(hidden_column) {
                block["sort"] = json!(DEFAULT_LIST_SORT);
            }
            true
        }
        Some("timeline") => {
            // `[]` — не собирать ничего, `null` — стандартный набор: пустой список им не становится.
            if let Some(children) = block.get_mut("rollup").and_then(Value::as_array_mut) {
                children.retain(|child| {
                    let object = child["object"].as_str().unwrap_or_default();
                    access.can(object, Action::Read)
                        && !access.field_hidden(object, child["field"].as_str().unwrap_or_default())
                });
            }
            activities
        }
        Some("section") => {
            if let Some(fields) = block.get_mut("fields").and_then(Value::as_array_mut) {
                fields.retain_mut(|item| {
                    !item["field"].as_str().is_some_and(hidden) && visible(item.get_mut("visibility"), &hidden)
                });
            }
            true
        }
        _ => true,
    }
}

/// Форма глазами читающего (`docs/field-permissions.md`): без того, что ему
/// недоступно, — см. [`keep_leaf`] и [`visible`]; вкладка, чьё условие видимости для
/// него не выполнено, тоже убрана. Вкладки и наборы вкладок, оставшиеся от этого
/// пустыми, убраны; `default`, указывавший на убранную вкладку, становится `null`.
/// История остаётся: она о самой записи, а запись читающему видна. Администратору
/// доступно всё — форма ему отдаётся как есть. `activities` — видит ли читающий хоть один вид
/// активностей записи: без них лента, а с ней и её вкладка, убрана.
fn hide_unavailable(page: &mut Value, access: &Access, object: &str, activities: bool) {
    let hidden = |field: &str| access.field_hidden(object, field);
    let Some(regions) = page.get_mut("regions").and_then(Value::as_object_mut) else { return };
    for blocks in regions.values_mut().filter_map(Value::as_array_mut) {
        blocks.retain_mut(|block| {
            if block["type"] != "tabs" {
                return keep_leaf(block, access, object, activities);
            }
            let default = block["default"].clone();
            let Some(tabs) = block.get_mut("tabs").and_then(Value::as_array_mut) else { return true };
            let before = tabs.len();
            tabs.retain_mut(|tab| {
                if !visible(tab.get_mut("visibility"), &hidden) {
                    return false;
                }
                let Some(inner) = tab.get_mut("blocks").and_then(Value::as_array_mut) else { return true };
                let before = inner.len();
                inner.retain_mut(|block| keep_leaf(block, access, object, activities));
                !(inner.is_empty() && inner.len() < before)
            });
            if tabs.is_empty() && tabs.len() < before {
                return false;
            }
            if !tabs.iter().any(|tab| tab["id"] == default) {
                block["default"] = Value::Null;
            }
            true
        });
    }
}

/// Настроенная форма объекта; `"layout": null` — форма стандартная.
pub async fn get(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    let mut layout: Option<Value> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT {LAYOUT_JSON} FROM crm.record_layout l WHERE l.object_rel = $1::regclass"
    )))
    .bind(obj.table())
    .fetch_optional(&mut *tx)
    .await?;
    // Администратор блок видит и без видов: иначе редактор формы молча его потерял бы.
    let activities = access.is_admin() || !Timeline::load(&mut tx, &access, &obj.name).await?.objects().is_empty();
    tx.commit().await?;
    // Как и в описании объекта: о связях с объектами, которые роль читать не
    // разрешает, и о скрытых от него полях пользователь не узнаёт.
    if let Some(page) = layout.as_mut().and_then(|l| l.get_mut("page")) {
        hide_unavailable(page, &access, &obj.name, activities);
        language::page(&obj.name, page);
    }
    Ok(Json(json!({ "layout": layout })))
}

/// Заменяет форму объекта целиком.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<LayoutBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    let page = PageCheck::new(&mut tx, &access, &obj).await?.page(&mut tx, &body.page).await?;
    let layout: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "INSERT INTO crm.record_layout AS l (object_rel, page, last_modified_by_id)
         VALUES ($1::regclass, $2, $3)
         ON CONFLICT (object_rel) DO UPDATE
            SET page = excluded.page,
                last_modified_by_id = excluded.last_modified_by_id, last_modified_date = now()
         RETURNING {LAYOUT_JSON}"
    )))
    .bind(obj.table())
    .bind(&page)
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "layout": layout })))
}

/// Возвращает объекту стандартную форму.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    sqlx::query("DELETE FROM crm.record_layout WHERE object_rel = $1::regclass")
        .bind(obj.table())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
