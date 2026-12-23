//! Отчёты (MC-43, `docs/reports.md`): итоги по записям объекта — число, сумма, среднее по группам — и сохранённые
//! определения отчётов.
//!
//! Считает база одним запросом по тем же записям, что отдал бы пользователю список с тем же фильтром: доступ к записям —
//! [`Selection`], права на поля — [`Source`]. Поля, скрытого от пользователя, для отчёта нет, поэтому итог по нему не
//! получить; записи за ссылкой, которую он не читает, — тоже.
//!
//! Общий отчёт, который называет закрытое для пользователя поле, ему не показывается по частям: без одного из условий
//! числа были бы другими. В перечне у такого отчёта `available: false` и нет определения.

use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};
use tokio::sync::Semaphore;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::filter::Filter;
use crate::meta::{FieldMeta, ObjectMeta, load_object, view_name};
use crate::records::Selection;
use crate::rules::{self, ClientTimeZone};
use crate::source::Source;
use crate::{AppState, begin_as, formula};

/// Групп в ответе: сколько по умолчанию и сколько можно попросить.
const DEFAULT_GROUPS: i64 = 50;
const MAX_GROUPS: i64 = 400;
/// Долей круга: столько цветов различимо, остальное — одной долей «остальные».
const MAX_SLICES: i64 = 8;
/// Рядов разбивки: столько цветов различимо на графике. Если значений больше, последний ряд — «остальные».
const MAX_SERIES: i64 = 8;
/// Дольше отчёт не считается: он не должен занимать соединение, пока его ждут другие запросы.
const TIMEOUT: &str = "20s";
/// Сколько отчётов считается сразу. Соединений у сервера десять: отчёты не должны занять их все, а отменённый клиентом
/// расчёт держит своё, пока база его не закончит.
static CALCULATIONS: Semaphore = Semaphore::const_new(3);
/// Сколько отчёт ждёт своей очереди.
const QUEUE: Duration = Duration::from_secs(20);

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
enum Chart {
    Bar,
    HorizontalBar,
    Line,
    Pie,
    Funnel,
    /// Одно число: без групп.
    Number,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
enum Function {
    Count,
    Sum,
    Avg,
    Min,
    Max,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
enum Period {
    Day,
    Week,
    Month,
    Quarter,
    Year,
}

impl Period {
    fn sql(self) -> &'static str {
        match self {
            Period::Day => "day",
            Period::Week => "week",
            Period::Month => "month",
            Period::Quarter => "quarter",
            Period::Year => "year",
        }
    }
}

/// Порядок групп.
#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "snake_case")]
enum Order {
    /// Как у самого поля: пиклист — в порядке значений, дата — по времени, ссылка и текст — по названию.
    #[default]
    Natural,
    Desc,
    Asc,
}

/// По чему делить записи: поле объекта или, через точку, записи за ссылкой.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
struct Grouping {
    field: String,
    /// Отрезок времени; обязателен у дат и только у них.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    by: Option<Period>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
struct Measure {
    function: Function,
    /// Числовое поле; у `count` его нет.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    field: Option<String>,
}

fn no_conditions() -> Value {
    json!({ "conditions": [] })
}

/// Что считать и как показать: тело расчёта, оно же хранится в отчёте.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    object: String,
    chart: Chart,
    measure: Measure,
    #[serde(default)]
    group: Option<Grouping>,
    /// Второе деление: ряды графика.
    #[serde(default)]
    split: Option<Grouping>,
    /// Условия отбора: операции — как у списка записей, соединение — и выражением, как в правилах проверки.
    #[serde(default = "no_conditions")]
    filter: Value,
    #[serde(default)]
    order: Order,
    /// Сколько групп показать; без него — [`DEFAULT_GROUPS`], у дат — [`MAX_GROUPS`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    limit: Option<i64>,
}

fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("invalid_report", message.into()).with_field(field)
}

impl Definition {
    /// Пути полей, которые называет отчёт. Условия, которых не разобрать, полей не называют: их отвергнет расчёт.
    fn paths(&self) -> Vec<String> {
        let mut paths: Vec<String> = [&self.group, &self.split].into_iter().flatten().map(|g| g.field.clone()).collect();
        paths.extend(self.measure.field.clone());
        if let Ok(filter) = Filter::conditions_from_json(self.filter.clone()) {
            paths.extend(filter.fields().map(str::to_string));
        }
        paths
    }

    /// Может ли пользователь посчитать отчёт: видит ли он все поля и читает ли объекты за ссылками.
    fn is_open(&self, obj: &ObjectMeta, access: &Access) -> bool {
        let source = Source::new(obj, access);
        self.paths().iter().all(|path| {
            let target = path.split_once('.').and_then(|(link, _)| obj.field(link)?.references.as_deref());
            !source.hides(path) && target.is_none_or(|target| access.can(target, Action::Read))
        })
    }

    fn check_shape(&self) -> Result<(), ApiError> {
        if (self.chart == Chart::Number) != self.group.is_none() {
            return Err(match self.group {
                Some(_) => invalid("a single number has no groups", "group"),
                None => invalid("choose what to group the records by", "group"),
            });
        }
        if self.split.is_some() && matches!(self.chart, Chart::Number | Chart::Pie | Chart::Funnel) {
            return Err(invalid("this chart cannot be split into series", "split"));
        }
        if let (Some(group), Some(split)) = (&self.group, &self.split)
            && group.field == split.field
        {
            return Err(invalid("split by another field than the one the records are grouped by", "split"));
        }
        match (self.measure.function, &self.measure.field) {
            (Function::Count, Some(_)) => return Err(invalid("the number of records needs no field", "measure")),
            (Function::Count, None) | (_, Some(_)) => {}
            (_, None) => return Err(invalid("choose the field to calculate", "measure")),
        }
        if matches!(self.chart, Chart::Pie | Chart::Funnel) && !matches!(self.measure.function, Function::Count | Function::Sum) {
            return Err(invalid("this chart shows parts of a whole: a number of records or a sum", "measure"));
        }
        let most = if self.chart == Chart::Pie { MAX_SLICES } else { MAX_GROUPS };
        if self.limit.is_some_and(|limit| !(1..=most).contains(&limit)) {
            return Err(invalid(format!("the number of groups must be between 1 and {most}"), "limit"));
        }
        Ok(())
    }
}

/// Деление записей в запросе.
struct Dimension {
    /// Ключ группы — текст; пустое значение — пустая строка.
    key: String,
    /// Подпись, если ключ сам ею не служит: у текста ключ — без учёта регистра.
    label: String,
    kind: Kind,
}

enum Kind {
    Text,
    Checkbox,
    Date,
    /// Объект и поле, чьи это значения.
    Picklist { object: String, field: String },
    Reference { object: String },
}

/// Расчёт, разобранный под права пользователя.
struct Plan {
    /// `SELECT` с колонками `g`, `gl`, `s`, `sl` (группа, ряд и их подписи) и `v` — значение.
    rows: String,
    binds: Vec<String>,
    value: String,
    group: Option<Dimension>,
    split: Option<Dimension>,
}

async fn known_field<'s>(conn: &mut PgConnection, source: &'s mut Source<'_>, path: &str) -> Result<(String, &'s FieldMeta), ApiError> {
    source.connect(conn, path).await?;
    source.column(path).ok_or_else(|| {
        ApiError::bad_request("unknown_field", format!("unknown field \"{path}\"")).with_field(path)
    })
}

async fn dimension(
    conn: &mut PgConnection,
    source: &mut Source<'_>,
    obj: &ObjectMeta,
    grouping: &Grouping,
    place: &str,
    zone: &str,
    binds: &mut Vec<String>,
) -> Result<Dimension, ApiError> {
    // Чьё поле: самого объекта или записи за ссылкой.
    let owner = match grouping.field.split_once('.') {
        Some((link, _)) => obj.field(link).and_then(|f| f.references.clone()),
        None => Some(obj.name.clone()),
    };
    let (column, field) = known_field(conn, source, &grouping.field).await?;
    let (kind, dated) = (field.field_type.as_str(), matches!(field.field_type.as_str(), "date" | "datetime"));
    if dated != grouping.by.is_some() {
        return Err(invalid(
            if dated { "choose a period for the date: day, week, month, quarter or year" } else { "only a date is grouped by a period" },
            place,
        ));
    }
    let none = "NULL::text".to_string();
    let text = format!("coalesce({column}::text, '')");
    Ok(match kind {
        "text" | "autonumber" => Dimension { key: format!("coalesce(lower({column}), '')"), label: column, kind: Kind::Text },
        "checkbox" => Dimension { key: text, label: none, kind: Kind::Checkbox },
        // У атрибута продукта значения списком в реестре не лежат: порядок — по самому значению.
        "picklist" => match owner {
            Some(object) => Dimension { key: text, label: none, kind: Kind::Picklist { object, field: field.name.clone() } },
            None => Dimension { key: text, label: column, kind: Kind::Text },
        },
        "lookup" | "masterdetail" => {
            let object = field.references.clone().unwrap_or_default();
            Dimension { key: text, label: none, kind: Kind::Reference { object } }
        }
        "date" | "datetime" => {
            let day = if kind == "datetime" {
                binds.push(zone.to_string());
                format!("({column} AT TIME ZONE ${}::text)::date", binds.len())
            } else {
                column
            };
            let unit = grouping.by.map(Period::sql).unwrap_or_default();
            let key = format!("coalesce(to_char(date_trunc('{unit}', {day}::timestamp), 'YYYY-MM-DD'), '')");
            Dimension { key, label: none, kind: Kind::Date }
        }
        _ => return Err(invalid(format!("records cannot be grouped by \"{}\"", field.label), place)),
    })
}

async fn plan(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    definition: &Definition,
    zone: &str,
) -> Result<Plan, ApiError> {
    definition.check_shape()?;
    let filter = Filter::conditions_from_json(definition.filter.clone())?;
    let selection = Selection::new(obj, access).filter(conn, &filter, zone).await?;
    let (mut source, matches, mut binds) = selection.into_parts();
    filter.check_values(&source)?;

    let (value, number) = match &definition.measure.field {
        None => ("count(*)::numeric".to_string(), "NULL::numeric".to_string()),
        Some(path) => {
            let (column, field) = known_field(conn, &mut source, path).await?;
            if !matches!(field.field_type.as_str(), "integer" | "decimal") {
                return Err(invalid(format!("\"{}\" is not a number", field.label), "measure"));
            }
            let value = match definition.measure.function {
                Function::Sum => "sum(r.v)",
                Function::Avg => "trim_scale(round(avg(r.v), 6))",
                Function::Min => "min(r.v)",
                Function::Max => "max(r.v)",
                Function::Count => unreachable!("checked by check_shape"),
            };
            (value.to_string(), format!("{column}::numeric"))
        }
    };
    let mut dimensions = [None, None];
    for (index, (grouping, place)) in [(&definition.group, "group"), (&definition.split, "split")].into_iter().enumerate() {
        if let Some(grouping) = grouping {
            dimensions[index] = Some(dimension(conn, &mut source, obj, grouping, place, zone, &mut binds).await?);
        }
    }
    if definition.chart == Chart::Line && dimensions[0].as_ref().is_some_and(|d| !matches!(d.kind, Kind::Date)) {
        return Err(invalid("a line shows changes over time: group by a date", "group"));
    }
    let columns = |dimension: &Option<Dimension>| match dimension {
        Some(d) => (d.key.clone(), d.label.clone()),
        None => ("''".to_string(), "NULL::text".to_string()),
    };
    let ((g, gl), (s, sl)) = (columns(&dimensions[0]), columns(&dimensions[1]));
    let rows = format!(
        "SELECT {g} AS g, {gl} AS gl, {s} AS s, {sl} AS sl, {number} AS v FROM {} WHERE {matches}",
        source.from_sql()
    );
    let [group, split] = dimensions;
    Ok(Plan { rows, binds, value, group, split })
}

impl Dimension {
    /// Таблица с подписью и местом ключа `k` — `(подключение, подпись, порядок)`. Пустая группа — в конце.
    fn named(&self, access: &Access, binds: &mut Vec<String>) -> (String, &'static str, String) {
        let last = |order: &str| format!("x.k = '', {order}, x.k");
        match &self.kind {
            Kind::Text => (String::new(), "x.label", last("lower(x.label)")),
            Kind::Checkbox => (String::new(), "NULL::text", "x.k = '', x.k DESC".to_string()),
            Kind::Date => (String::new(), "NULL::text", last("0")),
            Kind::Picklist { object, field } => {
                binds.push(crate::meta::quote_ident(object));
                binds.push(field.clone());
                let (object, field) = (binds.len() - 1, binds.len());
                (
                    format!(
                        " LEFT JOIN crm.picklist_value n
                            ON n.object_rel = ('crm.' || ${object}::text)::regclass AND n.column_name = ${field}::text AND n.value = x.k"
                    ),
                    // Значение, которого в пиклисте уже нет, подписано собой.
                    "coalesce(n.label, nullif(x.k, ''))",
                    last("n.value IS NULL, n.sort_order"),
                )
            }
            // Название — только у записи, которую пользователь видит, как в списке.
            Kind::Reference { object } if access.can(object, Action::Read) => (
                format!(
                    " LEFT JOIN (SELECT t.id, t.name FROM {} t WHERE {}) n ON n.id = nullif(x.k, '')::crm.record_id",
                    view_name(object),
                    access.condition(object, Action::Read)
                ),
                "n.name",
                last("n.name IS NULL, lower(n.name)"),
            ),
            Kind::Reference { .. } => (String::new(), "NULL::text", last("0")),
        }
    }
}

/// Итоги отчёта. Числа — текстом: дробные не теряют точности.
async fn calculate(conn: &mut PgConnection, access: &Access, definition: &Definition, plan: Plan) -> Result<Value, ApiError> {
    let Plan { rows, mut binds, value, group, split } = plan;
    let total = format!("(SELECT jsonb_build_object('value', ({value})::text, 'count', count(*)) FROM rows r)");
    let sql = match &group {
        None => format!(
            "WITH rows AS MATERIALIZED ({rows})
             SELECT jsonb_build_object('total', {total}, 'rest', NULL, 'group_count', 0, 'groups', '[]'::jsonb, 'series', '[]'::jsonb)"
        ),
        Some(group) => {
            let dated = matches!(group.kind, Kind::Date);
            let limit = definition.limit.unwrap_or(match definition.chart {
                Chart::Pie => MAX_SLICES,
                _ if dated => MAX_GROUPS,
                _ => DEFAULT_GROUPS,
            });
            let (join, label, natural) = group.named(access, &mut binds);
            // Что не влезло: у дат — самое старое, у прочих — конец порядка.
            let (picked, shown) = match definition.order {
                Order::Natural if dated => ("x.k = '', x.k DESC".to_string(), "x.k = '', x.k".to_string()),
                Order::Natural => (natural.clone(), natural),
                Order::Desc => (format!("x.value DESC NULLS LAST, {natural}"), format!("x.value DESC NULLS LAST, {natural}")),
                Order::Asc => (format!("x.value ASC NULLS LAST, {natural}"), format!("x.value ASC NULLS LAST, {natural}")),
            };
            let series = split.as_ref().map(|split| split.named(access, &mut binds));
            // Ряды — самые большие из показанных групп; без разбивки ряд один и без имени.
            let (series_join, series_label, series_order) =
                series.unwrap_or((String::new(), "NULL::text", "x.k".to_string()));
            format!(
                "WITH rows AS MATERIALIZED ({rows}),
                 grouped AS (
                     SELECT r.g AS k, min(r.gl) AS label, {value} AS value, count(*) AS n FROM rows r GROUP BY r.g),
                 picked AS (
                     SELECT x.k, {label} AS label, x.value, x.n,
                            row_number() OVER (ORDER BY {picked}) AS place, row_number() OVER (ORDER BY {shown}) AS i
                       FROM grouped x{join}),
                 shown AS (SELECT * FROM picked WHERE place <= {limit}),
                 split AS (
                     SELECT r.s AS k, min(r.sl) AS label, {value} AS value, count(*) AS n
                       FROM rows r JOIN shown p ON p.k = r.g GROUP BY r.s),
                 ranked AS (
                     SELECT x.k, {series_label} AS label, row_number() OVER (ORDER BY {series_order}) AS j,
                            row_number() OVER (ORDER BY abs(x.value) DESC NULLS LAST, x.k) AS size, count(*) OVER () AS total
                       FROM split x{series_join}),
                 -- Номер ряда; 0 — остальные.
                 series AS (
                     SELECT k, label, CASE WHEN total <= {MAX_SERIES} OR size < {MAX_SERIES} THEN j ELSE 0 END AS j FROM ranked),
                 cells AS (
                     SELECT p.k, q.j, {value} AS value, count(*) AS n
                       FROM rows r JOIN shown p ON p.k = r.g JOIN series q ON q.k = r.s GROUP BY p.k, q.j),
                 lines AS (
                     SELECT k, jsonb_object_agg(j::text, jsonb_build_object('value', value::text, 'count', n)) AS cells
                       FROM cells GROUP BY k)
                 SELECT jsonb_build_object(
                     'total', {total},
                     -- Группы, которые не показаны, — одним итогом по их записям.
                     'rest', (SELECT jsonb_build_object('value', ({value})::text, 'count', count(*))
                                FROM rows r JOIN picked p ON p.k = r.g AND p.place > {limit} HAVING count(*) > 0),
                     'group_count', (SELECT count(*) FROM grouped),
                     'groups', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                           'key', nullif(p.k, ''), 'label', p.label, 'value', p.value::text, 'count', p.n,
                                           'cells', l.cells) ORDER BY p.i), '[]'::jsonb)
                                  FROM shown p JOIN lines l ON l.k = p.k),
                     'series', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                           'id', q.j::text, 'key', q.k, 'label', q.label, 'other', q.j = 0)
                                           ORDER BY q.j = 0, q.j), '[]'::jsonb)
                                  FROM (SELECT j, CASE WHEN j <> 0 THEN nullif(min(k), '') END AS k,
                                               CASE WHEN j <> 0 THEN min(label) END AS label
                                          FROM series GROUP BY j) q
                                 WHERE {has_split}))",
                has_split = split.is_some(),
            )
        }
    };
    sqlx::query("SELECT set_config('statement_timeout', $1, true)").bind(TIMEOUT).execute(&mut *conn).await?;
    let mut query = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false);
    for value in &binds {
        query = query.bind(value);
    }
    query.fetch_one(conn).await.map_err(|e| {
        let canceled = e.as_database_error().and_then(|e| e.code()).is_some_and(|code| code == "57014");
        if canceled {
            return ApiError::bad_request("report_too_slow", "the report takes too long: narrow it down with conditions");
        }
        e.into()
    })
}

/// `POST /api/reports/run` — считает отчёт по определению, сохранённому или нет.
pub async fn run(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    ApiJson(definition): ApiJson<Definition>,
) -> Result<Json<Value>, ApiError> {
    // Очередь — до соединения: ожидающий его не занимает.
    let place = tokio::time::timeout(QUEUE, CALCULATIONS.acquire()).await.ok().and_then(Result::ok).ok_or_else(|| {
        ApiError::bad_request("reports_busy", "too many reports are being calculated: try again in a minute")
    })?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &definition.object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    let zone = rules::known_zone(&mut tx, &zone).await?.to_string();
    let plan = plan(&mut tx, &access, &obj, &definition, &zone).await?;
    // Отдельной задачей: клиент, который ушёл, расчёта в базе не прерывает, и место в очереди занято, пока он идёт.
    let calculation = tokio::spawn(async move {
        let _place = place;
        let result = calculate(&mut tx, &access, &definition, plan).await?;
        tx.commit().await?;
        Ok::<_, ApiError>(result)
    });
    let result = calculation.await.map_err(|e| ApiError::from(sqlx::Error::Protocol(format!("report task: {e}"))))??;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Сохранённые отчёты
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportBody {
    label: String,
    /// Общий отчёт: его видят все; заводит и меняет администратор.
    #[serde(default)]
    shared: bool,
    definition: Definition,
}

#[derive(sqlx::FromRow)]
struct Stored {
    id: String,
    label: String,
    shared: bool,
    object: String,
    definition: Value,
    last_modified_date: String,
}

const STORED: &str = "SELECT r.id::text, r.label, r.owner_id IS NULL AS shared, c.relname::text AS object, r.definition,
           to_char(r.last_modified_date AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS last_modified_date
      FROM crm.report r JOIN pg_class c ON c.oid = r.object_rel";

fn report_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("report \"{id}\" not found"))
}

/// Отчёт глазами пользователя: без определения, если посчитать его он не может.
fn seen(report: Stored, user: &CurrentUser, access: &Access, obj: &ObjectMeta) -> Value {
    let definition = serde_json::from_value::<Definition>(report.definition).ok().filter(|d| d.is_open(obj, access));
    json!({
        "id": report.id,
        "label": report.label,
        "shared": report.shared,
        "editable": !report.shared || user.is_admin,
        "object": report.object,
        "available": definition.is_some(),
        "definition": definition,
        "last_modified_date": report.last_modified_date,
    })
}

/// Отчёт глазами пользователя; `None` — для него такого нет: удалён, чужой или по объекту, который он не читает.
pub(crate) async fn visible(
    conn: &mut PgConnection,
    user: &CurrentUser,
    access: &Access,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!("{STORED} WHERE r.id::text = $1 AND (r.owner_id IS NULL OR r.owner_id = $2)");
    let found: Option<Stored> =
        sqlx::query_as(AssertSqlSafe(sql)).bind(id).bind(&user.id).fetch_optional(&mut *conn).await?;
    let Some(report) = found.filter(|r| access.can(&r.object, Action::Read)) else { return Ok(None) };
    let obj = load_object(conn, &report.object).await?;
    Ok(Some(seen(report, user, access, &obj)))
}

async fn find(conn: &mut PgConnection, user: &CurrentUser, access: &Access, id: &str) -> Result<Value, ApiError> {
    visible(conn, user, access, id).await?.ok_or_else(|| report_not_found(id))
}

/// `GET /api/reports` — общие отчёты и свои.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let sql = format!(
        "{STORED} WHERE r.owner_id IS NULL OR r.owner_id = $1 ORDER BY r.owner_id IS NOT NULL, lower(r.label), r.id"
    );
    let stored: Vec<Stored> = sqlx::query_as(AssertSqlSafe(sql)).bind(&user.id).fetch_all(&mut *tx).await?;
    let mut objects: std::collections::HashMap<String, ObjectMeta> = std::collections::HashMap::new();
    let mut reports = Vec::with_capacity(stored.len());
    for report in stored {
        if !access.can(&report.object, Action::Read) {
            continue;
        }
        if !objects.contains_key(&report.object) {
            objects.insert(report.object.clone(), load_object(&mut tx, &report.object).await?);
        }
        let obj = &objects[&report.object];
        reports.push(seen(report, &user, &access, obj));
    }
    tx.commit().await?;
    Ok(Json(json!({ "reports": reports })))
}

/// `GET /api/reports/{id}`.
pub async fn get(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let report = find(&mut tx, &user, &access, &id).await?;
    tx.commit().await?;
    Ok(Json(report))
}

/// Проверяет отчёт целиком, как перед расчётом; возвращает имя и объект.
async fn checked(
    conn: &mut PgConnection,
    user: &CurrentUser,
    access: &Access,
    body: &ReportBody,
) -> Result<(String, ObjectMeta), ApiError> {
    if body.shared {
        user.require_admin()?;
    }
    let label = body.label.trim().to_string();
    if !(1..=80).contains(&label.chars().count()) {
        return Err(ApiError::bad_request("validation_failed", "the name must have 1 to 80 characters").with_field("label"));
    }
    let obj = load_object(conn, &body.definition.object).await?;
    access.require(&obj.name, Action::Read)?;
    plan(conn, access, &obj, &body.definition, "UTC").await?;
    Ok((label, obj))
}

/// Общий отчёт сохраняют и поля удаляют по очереди ([`crate::meta::delete_field`]): иначе поле ушло бы между проверкой
/// отчёта и его записью.
async fn hold_fields(conn: &mut PgConnection, body: &ReportBody) -> Result<(), ApiError> {
    if body.shared { formula::lock(conn).await } else { Ok(()) }
}

fn save_error(err: sqlx::Error, label: &str) -> ApiError {
    if err.as_database_error().and_then(|e| e.constraint()) == Some("report_label_key") {
        return ApiError::conflict("duplicate_value", format!("a report named \"{label}\" already exists")).with_field("label");
    }
    err.into()
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<ReportBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    hold_fields(&mut tx, &body).await?;
    let access = Access::load(&mut tx, &user).await?;
    let (label, obj) = checked(&mut tx, &user, &access, &body).await?;
    let id: String = sqlx::query_scalar(
        "INSERT INTO crm.report (object_rel, label, owner_id, definition) VALUES ($1::regclass, $2, $3, $4) RETURNING id::text",
    )
    .bind(obj.table())
    .bind(&label)
    .bind((!body.shared).then_some(&user.id))
    .bind(json!(body.definition))
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| save_error(e, &label))?;
    let report = find(&mut tx, &user, &access, &id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(report)))
}

/// Отчёт, который пользователь видит, под блокировкой; общий меняет и удаляет только администратор.
async fn require_editable(conn: &mut PgConnection, user: &CurrentUser, access: &Access, id: &str) -> Result<(), ApiError> {
    let found: Option<(bool, String)> = sqlx::query_as(
        "SELECT r.owner_id IS NULL, c.relname::text FROM crm.report r JOIN pg_class c ON c.oid = r.object_rel
          WHERE r.id::text = $1 AND (r.owner_id IS NULL OR r.owner_id = $2) FOR UPDATE OF r",
    )
    .bind(id)
    .bind(&user.id)
    .fetch_optional(conn)
    .await?;
    let (shared, object) = found.ok_or_else(|| report_not_found(id))?;
    if shared {
        // Чего пользователь не видит, о том ему и не сообщают.
        if !access.can(&object, Action::Read) {
            return Err(report_not_found(id));
        }
        user.require_admin()?;
    }
    Ok(())
}

/// `PUT /api/reports/{id}` — заменяет отчёт целиком. Общий, который перестал им быть, становится личным администратора.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<ReportBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    hold_fields(&mut tx, &body).await?;
    let access = Access::load(&mut tx, &user).await?;
    require_editable(&mut tx, &user, &access, &id).await?;
    let (label, obj) = checked(&mut tx, &user, &access, &body).await?;
    sqlx::query(
        "UPDATE crm.report SET object_rel = $2::regclass, label = $3, owner_id = $4, definition = $5, last_modified_date = now()
          WHERE id::text = $1",
    )
    .bind(&id)
    .bind(obj.table())
    .bind(&label)
    .bind((!body.shared).then_some(&user.id))
    .bind(json!(body.definition))
    .execute(&mut *tx)
    .await
    .map_err(|e| save_error(e, &label))?;
    let report = find(&mut tx, &user, &access, &id).await?;
    tx.commit().await?;
    Ok(Json(report))
}

pub async fn delete(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    require_editable(&mut tx, &user, &access, &id).await?;
    sqlx::query("DELETE FROM crm.report WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Общие отчёты, которые называют поле: пока они есть, его не удалить.
pub async fn users_of(conn: &mut PgConnection, table: &str, field: &str) -> Result<Vec<String>, ApiError> {
    Ok(sqlx::query_scalar("SELECT crm.reports_with_field($1::regclass, $2)").bind(table).bind(field).fetch_one(conn).await?)
}
