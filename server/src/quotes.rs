//! Квота (MC-30, контракт — `docs/quotes.md`): цена строк и расчёт квоты одной операцией.
//!
//! Цену строки ставит путь записи ([`price_lines`]) между before-триггерами и записью в базу —
//! откуда бы строка ни пришла: форма, импорт, `db.insert`, расчёт квоты. Поэтому правила проверки
//! и after-триггеры видят готовую цену, а строка пишется один раз.
//!
//! [`calculate`] сохраняет правки шапки и строк в одной транзакции. Предпросмотр — то же самое с
//! откатом в конце, поэтому показанная и сохранённая цены не расходятся.

use std::collections::{BTreeMap, HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use rust_decimal::{Decimal, RoundingStrategy};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection};

use crate::access::{Access, Action, Saving};
use crate::approvals::{self, Place};
use crate::auth::CurrentUser;
use crate::batch::{self, Entry, Options};
use crate::bundles::{self, Expand, Node};
use crate::error::{ApiError, ApiJson, Work, working};
use crate::language;
use crate::filter::{Filter, Moment};
use crate::meta::{ObjectMeta, load_object, quote_ident};
use crate::price_procedures::{self, Action as StepAction, PriceSource, Procedure};
use crate::price_rules;
use crate::pricing::{self, Amount, Applied, Base, Effect, LineFields, Rule, RuleValue};
use crate::records::{raw_record, require_record, require_visible};
use crate::rules::{self, ClientTimeZone, Saved};
use crate::subscriptions::SUBSCRIPTION_OBJECT;
use crate::triggers::Run;
use crate::values::is_record_id;
use crate::{AppState, QUOTE_TABLES, attributes, begin_as, begin_snapshot, configurator};

pub const QUOTE_OBJECT: &str = "quote";
pub const LINE_OBJECT: &str = "quote_line";
pub const GROUP_OBJECT: &str = "quote_group";

/// Строк в одной квоте; столько же принимает один расчёт.
pub const MAX_LINES: usize = 1000;
/// Групп строк в одной квоте: то же число — в `crm.tg_quote_group`.
const MAX_GROUPS: usize = 100;
/// Знаков у цены за единицу (`quote_line.unit_price`): округляется хранимая цена, но не сумма.
const PRICE_PLACES: u32 = 6;
/// Скидки шапки и группы: действует одна из первых трёх.
const DISCOUNT_FIELDS: [&str; 4] = ["discount_percent", "discount_amount", "target_total", "discount_split"];
/// Поля строки, от которых цена зависит всегда; к ним — те, что читают правила цены
/// ([`price_rules::Active::line_fields`]). Правка остальных цену не трогает.
pub const PRICED_BY: [&str; 12] = [
    "pricebook_entry_id", "quantity", "term", "start_date", "end_date", "discount_percent", "discount_amount", "subscription_id",
    "is_renewal", "attributes", bundles::QUANTITY, "quote_group_id",
];

/// Вид шага в объяснении цены: по нему решают, кому шаг показать ([`shown_steps`]). Он записан вместе с шагом, и имя вида не меняют.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum StepKind {
    List,
    Contracted,
    Subscription,
    FirstPurchase,
    /// Правило цены: подпись у него своя.
    Rule,
    ManualDiscount,
    QuoteDiscount,
    GroupDiscount,
    Floor,
    AddedUnits,
    /// Компонент, который входит в цену бандла.
    Included,
}

impl StepKind {
    fn label(self) -> &'static str {
        match self {
            StepKind::List => "List price",
            StepKind::Contracted => "Contracted price",
            StepKind::Subscription => "Subscription price",
            StepKind::FirstPurchase => "First purchase price",
            StepKind::Rule => "",
            StepKind::ManualDiscount => "Manual discount",
            StepKind::QuoteDiscount => "Quote discount",
            StepKind::GroupDiscount => "Group discount",
            StepKind::Floor => "Lowest price",
            StepKind::AddedUnits => "Added units only",
            StepKind::Included => "Included in the bundle price",
        }
    }
}

/// Что ядру нужно знать о строке квоты. Порог по сроку считается в месяцах.
const LINE_FIELDS: LineFields = LineFields {
    document: "crm.line_period(g.quote_group_id::text, g.quote_id::text)",
    product: "g.product_id",
    quantity: "g.quantity",
    amount: "g.quantity * g.list_price * crm.line_whole_periods(g.selling_model, g.billing_period, g.term, g.start_date,
                                                                g.end_date, g.subscription_id, g.is_renewal)",
    months: "crm.line_months(g.selling_model, g.billing_period, g.term, g.start_date, g.end_date, g.subscription_id, g.is_renewal)",
};

/// Цена строки: колонки для записи и шаги объяснения.
#[derive(Clone)]
pub struct LinePrice {
    pub columns: Map<String, Value>,
    pub steps: Value,
    /// Количество × цена за период, до округления: по этой сумме подписку потом меняют.
    pub period_total: String,
    /// Из чего сложена база производной цены (`crm.quote_line_pricing.sources`).
    pub sources: Option<Value>,
    /// Место для скидки квоты; нет — строка в ней не участвует.
    pub room: Option<Room>,
    /// Квота, которую эта строка заставила пересчитать целиком ([`settle`]). Нет — цена взята готовой (копия
    /// квоты) или посчитана вместе с другими правками.
    pub touched: Option<String>,
}

/// Сколько строка может уступить: [`crate::price_procedures::Action::QuoteDiscount`].
#[derive(Clone, Copy)]
pub struct Room {
    /// Цена, от которой уступают.
    price: Decimal,
    /// Ниже неё цена не опустится.
    floor: Decimal,
    /// На сколько меняется сумма строки, когда цена меняется на единицу: количество × сроки.
    units: Decimal,
}

/// Доля строки в скидке группы или квоты.
#[derive(Clone, Copy)]
struct Cut {
    kind: StepKind,
    /// С единицы: процент либо сумма.
    percent: bool,
    value: Decimal,
}

/// Доли строки по порядку и сумма, которая от них получилась: у доли от общей суммы она известна до копейки.
#[derive(Clone, Default)]
struct Cuts {
    list: Vec<Cut>,
    total: Option<Decimal>,
}

/// Строка перед записью: значения запроса и триггеров, у правки — и Id.
pub struct Draft<'a> {
    pub id: Option<&'a str>,
    pub values: &'a Value,
    /// Строка, с которой эта списана: её цена остаётся в силе.
    pub copy_of: Option<&'a str>,
}

/// Строка квоты, готовая к расчёту. Числа — текстом.
#[derive(sqlx::FromRow, Clone)]
struct Line {
    /// Номер черновика с единицы; у строки из базы — ноль.
    n: i32,
    id: Option<String>,
    name: Option<String>,
    quote_id: Option<String>,
    /// Меняет ли черновик то, от чего зависят цены квоты.
    touched: bool,
    /// Черновик принятой квоты: её не пересчитывают, а чужую правку отвергнет база.
    closed: bool,
    list_price: Option<String>,
    contracted_price: Option<String>,
    /// Цена компонента уже в цене бандла.
    included: bool,
    quantity: Option<String>,
    /// Сколько периодов оплачивает строка: у срока датами — с долей, у изменения подписки — остаток её срока.
    periods: Option<String>,
    /// Весь срок подписки, которую меняет строка, в периодах.
    whole: Option<String>,
    change_type: Option<String>,
    prior_quantity: Option<String>,
    prior_price: Option<String>,
    prior_version: Option<i64>,
    /// Точная сумма подписки за период.
    prior_total: Option<String>,
    /// Прайсовая цена первой покупки.
    first_price: Option<String>,
    /// Сколько вернуть при отмене, со знаком.
    refund: Option<String>,
    /// Почему строке нельзя менять подписку в её нынешнем состоянии, и какое поле тому виной.
    refusal: Option<String>,
    refusal_field: Option<String>,
    discount_percent: Option<String>,
    discount_amount: Option<String>,
    /// Цена исходной строки копии.
    ready: Option<Value>,
    /// Цена в базе.
    unit_price: Option<String>,
    total_price: Option<String>,
    steps: Option<Value>,
    /// Что записано в колонках цены.
    stored: Option<Value>,
    /// Цена — процент от чистых цен других строк; прайсовой до второй волны расчёта нет ([`derive`]).
    derived: bool,
    derived_percent: Option<String>,
    /// Из каких строк: `Quote` или `Bundle`, продукт, класс.
    derived_scope: Option<String>,
    derived_product: Option<String>,
    derived_class: Option<String>,
    subscription_id: Option<String>,
    /// База, от которой посчитана цена подписки, и из чего она складывается сейчас (`crm.subscription_sources`).
    prior_base: Option<String>,
    prior_sources: Option<Value>,
    /// База этого расчёта.
    #[sqlx(default)]
    derived_base: Option<String>,
    /// База уже не та, от которой посчитана подписка.
    #[sqlx(default)]
    moved: bool,
    #[sqlx(default)]
    price_error: Option<String>,
    /// Из чего сложена база этого расчёта; в запросе — записанное в прошлый раз.
    sources: Option<Value>,
    product_id: Option<String>,
    class_id: Option<String>,
    /// Верхняя строка бандла; у строки без бандла — она сама, у новой её ещё нет.
    root_id: Option<String>,
    /// Месяцев в периоде цены; у разовой — ничего.
    months: Option<i32>,
    contracted_discount: Option<String>,
    unit_cost: Option<String>,
    cost_period: Option<String>,
    cost_months: Option<i32>,
    floor_price: Option<String>,
    group_id: Option<String>,
    /// Запись строки, какой её увидят правила: JSON текстом, чтобы числа не потеряли знаков.
    record: String,
}

/// Цены строк в порядке `drafts`. `None` — цена не меняется, либо строку всё равно не примет база:
/// негодное значение или неизвестную цену прайс-листа назовёт она сама.
///
/// Правило может смотреть на всю квоту, поэтому считается она целиком, вместе со строками, которых
/// правка не касается; их цены запишет [`settle`].
///
/// Цену меняет другое значение, а не само поле в запросе: импорт присылает и то, что осталось прежним.
/// `reprice` — взять свежую цену и так, если она ещё действует.
pub async fn price_lines(
    conn: &mut PgConnection,
    run: &mut Run,
    drafts: &[Draft<'_>],
    reprice: bool,
) -> Result<Vec<Result<Option<LinePrice>, ApiError>>, ApiError> {
    let mut prices: Vec<Result<Option<LinePrice>, ApiError>> = drafts.iter().map(|_| Ok(None)).collect();
    let rules = price_rules::active(conn, run).await?;
    let matters = |draft: &Draft| {
        let mut names = PRICED_BY.iter().copied().chain(rules.line_fields.iter().map(String::as_str));
        draft.id.is_none() || names.any(|name| draft.values.get(name).is_some())
    };
    if !drafts.iter().any(matters) {
        return Ok(prices);
    }
    // Новая строка ещё не видна тому, кто меняет модель продажи её цены: пусть дождётся. Обычной правке цены
    // и сводным полям эта блокировка не мешает.
    let entries: Vec<&str> = drafts
        .iter()
        .filter_map(|draft| draft.values.get("pricebook_entry_id")?.as_str())
        .filter(|id| is_record_id(id))
        .collect();
    sqlx::query("SELECT 1 FROM crm.pricebook_entry WHERE id = ANY ($1) ORDER BY id FOR KEY SHARE")
        .bind(entries)
        .execute(&mut *conn)
        .await?;
    let all: Vec<usize> = (0..drafts.len()).collect();
    let mut lines = match draft_lines(conn, &rules, drafts, &all, reprice).await? {
        Some(lines) => lines,
        // Одно негодное значение роняет общий запрос; остальным строкам цена всё равно нужна.
        None => {
            let mut lines = Vec::new();
            for index in all {
                lines.extend(draft_lines(conn, &rules, drafts, &[index], reprice).await?.unwrap_or_default());
            }
            lines
        }
    };
    lines.retain(|l| !l.closed);
    let touched: HashSet<String> = lines.iter().filter(|l| l.touched).filter_map(|l| l.quote_id.clone()).collect();
    for line in lines.iter().filter(|l| !l.quote_id.as_ref().is_some_and(|quote| touched.contains(quote))) {
        if let Some(Value::Object(ready)) = &line.ready {
            let mut columns = ready.clone();
            let steps = columns.remove("steps").unwrap_or_default();
            let period_total = columns.remove("period_total").and_then(|n| n.as_str().map(str::to_string)).unwrap_or_default();
            let sources = columns.remove("sources").filter(|sources| !sources.is_null());
            prices[line.n as usize - 1] = Ok(Some(LinePrice { columns, steps, period_total, sources, room: None, touched: None }));
        }
    }
    lines.retain(|l| l.quote_id.as_ref().is_none_or(|quote| touched.contains(quote)));
    let known: Vec<&str> = drafts.iter().filter_map(|d| d.id).collect();
    let quotes: Vec<String> = touched.into_iter().collect();
    lines.extend(stored_lines(conn, &quotes, &known, &[]).await?);

    let found = calculate_lines(conn, run, &rules, &lines, &quotes).await?.prices;
    // Ошибка соседней строки не даёт сохранить и ту, что её вызвала.
    let mut spoiled: HashMap<&str, ApiError> = HashMap::new();
    for (line, price) in lines.iter().zip(&found).filter(|(line, _)| line.n == 0) {
        if let (Some(quote), Err(error)) = (&line.quote_id, price) {
            spoiled.entry(quote).or_insert_with(|| line.blame(error.clone()));
        }
    }
    for (line, price) in lines.iter().zip(found).filter(|(line, _)| line.n > 0) {
        let neighbour = line.quote_id.as_deref().and_then(|quote| spoiled.get(quote));
        prices[line.n as usize - 1] = match (price, neighbour) {
            (Ok(_), Some(error)) => Err(error.clone()),
            // И у строки, которой сама правка не касалась: соседа, вместе с которым она посчитана, могут
            // отвергнуть, и тогда цену ей вернёт пересчёт.
            (Ok(Some(price)), None) => Ok(Some(LinePrice { touched: line.quote_id.clone(), ..price })),
            (price, _) => price,
        };
    }
    Ok(prices)
}

/// Черновики `wanted`, наложенные на свои строки в базе. `None` — значение одного из них база не поняла.
async fn draft_lines(
    conn: &mut PgConnection,
    rules: &price_rules::Active,
    drafts: &[Draft<'_>],
    wanted: &[usize],
    reprice: bool,
) -> Result<Option<Vec<Line>>, ApiError> {
    let items: Vec<Value> = wanted
        .iter()
        .map(|&i| json!({ "n": i + 1, "id": drafts[i].id, "values": drafts[i].values, "copy_of": drafts[i].copy_of }))
        .collect();
    let row = |alias: &str| {
        let columns: Vec<String> = rules.line_fields.iter().map(|f| format!("{alias}.{}", quote_ident(f))).collect();
        format!("ROW({})", columns.join(", "))
    };
    let sql = format!(
        "SELECT (x.item ->> 'n')::int AS n, t.id::text, t.name, r.quote_id::text,
                ((s.id IS NULL AND ($2 OR c.fresh OR {} IS DISTINCT FROM {})) OR (t.id IS NULL AND w.message IS NOT NULL)
                    OR (s.id IS NULL AND r.quote_group_id IS DISTINCT FROM t.quote_group_id)) AS touched,
                q.accepted_date IS NOT NULL AS closed,
                l.list_price::text, l.contracted_price::text, coalesce(r.is_included, false) AS included, r.quantity::text,
                crm.line_periods(e.selling_model, e.billing_period, c.term, c.start_date, c.end_date, b.id, r.is_renewal)::text AS periods,
                crm.subscription_periods(b, b.start_date)::text AS whole,
                g.change_type, b.quantity::text AS prior_quantity, b.unit_price::text AS prior_price, b.version AS prior_version,
                v.period_total::text AS prior_total, b.list_price::text AS first_price, v.refund::text,
                w.message AS refusal, w.field AS refusal_field,
                r.discount_percent::text, r.discount_amount::text,
                CASE WHEN s.id IS NOT NULL THEN jsonb_build_object(
                    'list_price', s.list_price::text, 'contracted_price', s.contracted_price::text, 'unit_price', s.unit_price::text,
                    'total_price', s.total_price::text, 'steps', coalesce(p.steps, '[]'),
                    'period_total', coalesce(p.period_total, s.quantity * s.unit_price)::text, 'change_type', s.change_type,
                    'prior_quantity', s.prior_quantity::text, 'prior_price', s.prior_price::text,
                    'prior_version', s.prior_version, 'derived_percent', s.derived_percent::text, 'derived_base', s.derived_base::text,
                    'contracted_discount', s.contracted_discount::text, 'price_error', s.price_error, 'sources', p.sources, 'unit_cost', s.unit_cost::text,
                    'cost_period', s.cost_period, 'total_cost', s.total_cost::text, 'floor_price', s.floor_price::text) END AS ready,
                t.unit_price::text, t.total_price::text, NULL::jsonb AS steps, NULL::jsonb AS stored,
                h.derived, l.derived_percent::text, e.derived_scope, e.derived_product_id::text AS derived_product,
                e.derived_class_id::text AS derived_class, b.derived_base::text AS prior_base, b.id::text AS subscription_id,
                CASE WHEN h.derived THEN crm.subscription_sources(b.id::text, coalesce(r.is_renewal, false), k.start_date) END AS prior_sources,
                NULL::jsonb AS sources, e.product_id::text, u.product_class_id::text AS class_id,
                coalesce((SELECT coalesce(root_line_id, id) FROM crm.quote_line WHERE id = r.parent_line_id), t.id)::text AS root_id,
                crm.period_months(e.billing_period) AS months, l.contracted_discount::text,
                l.unit_cost::text, l.cost_period, crm.period_months(l.cost_period) AS cost_months, l.floor_price::text,
                r.quote_group_id::text AS group_id,
                (coalesce(to_jsonb(t), '{{}}') || (x.item -> 'values') || jsonb_build_object(
                    'product_id', e.product_id, 'selling_model', e.selling_model, 'billing_period', e.billing_period,
                    'term', c.term, 'start_date', c.start_date, 'end_date', c.end_date, 'list_price', l.list_price,
                    'contracted_price', l.contracted_price, 'change_type', g.change_type, 'prior_quantity', b.quantity,
                    'prior_price', b.unit_price, 'prior_version', b.version, 'derived_percent', l.derived_percent, 'derived_base', NULL,
                    'contracted_discount', l.contracted_discount, 'unit_cost', l.unit_cost, 'cost_period', l.cost_period,
                    'floor_price', l.floor_price))::text AS record
           FROM jsonb_array_elements($1::jsonb) AS x (item)
           LEFT JOIN crm.quote_line t ON t.id = x.item ->> 'id'
          CROSS JOIN LATERAL jsonb_populate_record(t, x.item -> 'values') r
           LEFT JOIN crm.pricebook_entry e ON e.id = r.pricebook_entry_id
           LEFT JOIN crm.subscription b ON b.id = r.subscription_id
           LEFT JOIN crm.quote_group y1 ON y1.id = r.quote_group_id
          CROSS JOIN LATERAL crm.group_dates(y1, e.selling_model, b.id IS NOT NULL AND NOT coalesce(r.is_renewal, false)
                                                                  OR crm.part_amends(r.parent_line_id),
                                             r.term, r.start_date, r.end_date, t.term, t.end_date) d
          CROSS JOIN LATERAL crm.line_dates(e.selling_model, d.term, d.start_date, d.end_date, d.old_term, d.old_end,
                                            b, coalesce(r.is_renewal, false)) k
          CROSS JOIN LATERAL (
                SELECT crm.line_change(b, coalesce(r.is_renewal, false), r.quantity, r.discount_percent, r.discount_amount, r.attributes)) AS g (change_type)
           LEFT JOIN LATERAL crm.subscription_state(b, k.start_date) v ON b.id IS NOT NULL
           -- Копия строки, подписку которой удалили, новой продажей не становится.
           LEFT JOIN crm.quote_line y ON y.id = x.item ->> 'copy_of' AND y.subscription_id IS NULL
          CROSS JOIN LATERAL crm.subscription_refusal(b, k.start_date, coalesce(r.is_renewal, false),
                                                      coalesce(t.prior_version, y.prior_version)) w
          CROSS JOIN LATERAL (
                SELECT k.term, k.start_date, k.end_date,
                       t.id IS NULL
                       OR ROW(r.pricebook_entry_id, r.quantity, r.discount_percent, r.discount_amount, k.term, k.start_date, k.end_date)
                          IS DISTINCT FROM ROW(t.pricebook_entry_id, t.quantity, t.discount_percent, t.discount_amount, t.term,
                                               t.start_date, t.end_date)
                       -- У подписки другие атрибуты — это уже новые условия.
                       OR (b.id IS NOT NULL AND r.attributes IS DISTINCT FROM t.attributes)
                       OR ($2 AND coalesce(crm.is_on_sale(e), false))) AS c (term, start_date, end_date, fresh)
           -- Копия со всеми прежними значениями сохраняет и цену.
           LEFT JOIN crm.quote_line s ON s.id = x.item ->> 'copy_of'
                 AND ROW(s.pricebook_entry_id, s.quantity, s.discount_percent, s.discount_amount, s.term, s.start_date, s.end_date,
                         s.subscription_id, s.is_renewal, s.attributes)
                     IS NOT DISTINCT FROM ROW(r.pricebook_entry_id, r.quantity, r.discount_percent, r.discount_amount, k.term,
                                              k.start_date, k.end_date, r.subscription_id, r.is_renewal, coalesce(r.attributes, '{{}}'))
           LEFT JOIN crm.quote_line_pricing p ON p.line_id = s.id
           LEFT JOIN crm.quote_line o ON o.id = x.item ->> 'copy_of' AND o.pricebook_entry_id = e.id
           LEFT JOIN crm.quote q ON q.id = r.quote_id
           LEFT JOIN crm.product u ON u.id = e.product_id
          CROSS JOIN LATERAL (
                SELECT e.derived_percent IS NOT NULL AND NOT coalesce(r.is_included, false),
                       -- Снятую с продажи цену строка сохраняет, что бы в ней ни правили.
                       NOT c.fresh OR (t.pricebook_entry_id = e.id AND NOT crm.is_on_sale(e))) AS h (derived, keeps)
           LEFT JOIN LATERAL crm.contracted_price_of(q.account_id, q.currency, e.product_id, e.selling_model, e.billing_period, r.quantity) a
                  ON c.fresh AND o.id IS NULL
           LEFT JOIN LATERAL crm.product_cost(e.product_id, q.currency) kc ON o.id IS NULL AND h.keeps IS NOT TRUE
          CROSS JOIN LATERAL (
                SELECT CASE WHEN r.is_included THEN 0
                            WHEN NOT h.derived THEN coalesce(o.list_price, CASE WHEN h.keeps THEN t.list_price END, e.unit_price) END,
                       CASE WHEN h.derived THEN coalesce(o.derived_percent, CASE WHEN h.keeps THEN t.derived_percent END, e.derived_percent) END,
                       CASE WHEN r.is_included THEN NULL WHEN o.id IS NOT NULL THEN o.contracted_discount
                            WHEN c.fresh THEN a.discount_percent ELSE t.contracted_discount END,
                       CASE WHEN r.is_included THEN NULL WHEN o.id IS NOT NULL THEN o.contracted_price
                            WHEN c.fresh THEN a.unit_price ELSE t.contracted_price END,
                       CASE WHEN o.id IS NOT NULL THEN o.unit_cost WHEN h.keeps THEN t.unit_cost ELSE kc.unit_cost END,
                       CASE WHEN o.id IS NOT NULL THEN o.cost_period WHEN h.keeps THEN t.cost_period ELSE kc.cost_period END,
                       CASE WHEN r.is_included OR h.derived THEN NULL WHEN o.id IS NOT NULL THEN o.floor_price
                            WHEN h.keeps THEN t.floor_price ELSE e.floor_price END
                ) AS x1 (list_price, derived_percent, contracted_discount, agreed, unit_cost, cost_period, floor_price)
          CROSS JOIN LATERAL (
                -- Скидка клиента действует от прайсовой цены; у производной её ещё нет.
                SELECT x1.*, CASE WHEN x1.contracted_discount IS NULL THEN x1.agreed
                                  ELSE round(x1.list_price * (1 - x1.contracted_discount / 100), 6) END AS contracted_price) AS l
          ORDER BY 1",
        row("r"),
        row("t"),
    );
    let mut savepoint = conn.begin().await?;
    let lines =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(json!(items)).bind(reprice).fetch_all(&mut *savepoint).await;
    match lines {
        Ok(lines) => {
            savepoint.commit().await?;
            Ok(Some(lines))
        }
        Err(error) => {
            savepoint.rollback().await?;
            let error = ApiError::from(error);
            if is_everyones(&error) { Err(error) } else { Ok(None) }
        }
    }
}

/// Строки квот из базы, кроме названных.
///
/// `moved` — квоты, у которых сменился клиент: цена прежнего строкам уже не положена.
async fn stored_lines(
    conn: &mut PgConnection,
    quotes: &[String],
    except: &[&str],
    moved: &[String],
) -> Result<Vec<Line>, ApiError> {
    Ok(sqlx::query_as(
        "SELECT 0 AS n, t.id::text, t.name, t.quote_id::text, false AS touched, false AS closed,
                CASE WHEN NOT z.derived THEN t.list_price END::text AS list_price, c.contracted_price::text,
                t.is_included AS included, t.quantity::text,
                crm.line_periods(t.selling_model, t.billing_period, t.term, t.start_date, t.end_date, b.id, t.is_renewal)::text AS periods,
                crm.subscription_periods(b, b.start_date)::text AS whole,
                g.change_type, b.quantity::text AS prior_quantity, b.unit_price::text AS prior_price, b.version AS prior_version,
                v.period_total::text AS prior_total, b.list_price::text AS first_price, v.refund::text,
                -- Подписка уже такая, какой её сделала эта строка: прежнего состояния, чтобы считать заново, нет.
                CASE WHEN q.accepted_date IS NULL THEN w.message
                     WHEN t.prior_version IS NOT NULL AND NOT t.is_renewal
                     THEN 'this quote is accepted: the change of the subscription is not priced again' END AS refusal, w.field AS refusal_field,
                t.discount_percent::text, t.discount_amount::text, NULL::jsonb AS ready,
                t.unit_price::text, t.total_price::text, p.steps,
                jsonb_build_object('list_price', t.list_price::text, 'contracted_price', t.contracted_price::text,
                    'change_type', t.change_type, 'prior_quantity', t.prior_quantity::text, 'prior_price', t.prior_price::text,
                    'prior_version', t.prior_version, 'derived_percent', t.derived_percent::text, 'derived_base', t.derived_base::text,
                    'contracted_discount', t.contracted_discount::text, 'price_error', t.price_error, 'unit_cost', t.unit_cost::text,
                    'cost_period', t.cost_period, 'total_cost', t.total_cost::text, 'floor_price', t.floor_price::text) AS stored,
                z.derived, t.derived_percent::text, e.derived_scope, e.derived_product_id::text AS derived_product,
                e.derived_class_id::text AS derived_class, b.derived_base::text AS prior_base, b.id::text AS subscription_id,
                CASE WHEN z.derived THEN crm.subscription_sources(b.id::text, t.is_renewal, t.start_date) END AS prior_sources, p.sources, t.product_id::text, u.product_class_id::text AS class_id,
                coalesce(t.root_line_id, t.id)::text AS root_id, crm.period_months(t.billing_period) AS months, c.contracted_discount::text,
                t.unit_cost::text, t.cost_period, crm.period_months(t.cost_period) AS cost_months, t.floor_price::text,
                t.quote_group_id::text AS group_id,
                (to_jsonb(t) || jsonb_build_object('contracted_price', c.contracted_price, 'contracted_discount', c.contracted_discount,
                    'change_type', g.change_type, 'prior_quantity', b.quantity, 'prior_price', b.unit_price, 'prior_version', b.version)
                    -- Свой прошлый результат расчёт не читает.
                    || CASE WHEN z.derived THEN jsonb_build_object('list_price', NULL, 'derived_base', NULL) ELSE '{}' END)::text AS record
           FROM crm.quote_line t
           JOIN crm.quote q ON q.id = t.quote_id
           LEFT JOIN crm.pricebook_entry e ON e.id = t.pricebook_entry_id
           LEFT JOIN crm.product u ON u.id = t.product_id
          CROSS JOIN LATERAL (
                SELECT t.derived_percent IS NOT NULL AND e.derived_percent IS NOT NULL AND NOT t.is_included) AS z (derived)
           LEFT JOIN crm.quote_line_pricing p ON p.line_id = t.id
           LEFT JOIN crm.subscription b ON b.id = t.subscription_id
          CROSS JOIN LATERAL (
                SELECT crm.line_change(b, t.is_renewal, t.quantity, t.discount_percent, t.discount_amount, t.attributes)) AS g (change_type)
           LEFT JOIN LATERAL crm.subscription_state(b, t.start_date) v ON b.id IS NOT NULL
          CROSS JOIN LATERAL crm.subscription_refusal(b, t.start_date, t.is_renewal, t.prior_version) w
          CROSS JOIN LATERAL (
                SELECT m.discount, CASE WHEN m.discount IS NULL THEN m.agreed
                                        WHEN NOT z.derived THEN round(t.list_price * (1 - m.discount / 100), 6) END
                  FROM (SELECT t.quote_id = ANY ($3) AND NOT t.is_included) AS w (moves)
                  LEFT JOIN LATERAL crm.contracted_price_of(q.account_id, q.currency, t.product_id, t.selling_model, t.billing_period, t.quantity) a
                         ON w.moves
                 CROSS JOIN LATERAL (SELECT CASE WHEN w.moves THEN a.discount_percent ELSE t.contracted_discount END,
                                            CASE WHEN w.moves THEN a.unit_price ELSE t.contracted_price END) AS m (discount, agreed)
                ) AS c (contracted_discount, contracted_price)
          WHERE t.quote_id = ANY ($1) AND NOT t.is_deleted AND t.id <> ALL ($2)
          ORDER BY t.quote_id, t.sort_order, t.id",
    )
    .bind(quotes)
    .bind(except)
    .bind(moved)
    .fetch_all(conn)
    .await?)
}

/// Ошибка, которая не о самих строках: сервера, столкновения с другим запросом или времени.
pub fn is_everyones(error: &ApiError) -> bool {
    error.status.is_server_error() || matches!(error.code.as_ref(), "trigger_limit" | "conflict")
}

/// Посчитанные строки и что вышло со скидками их квот и групп.
struct Calculated {
    prices: Vec<Result<Option<LinePrice>, ApiError>>,
    /// Квота и запись для `crm.save_discounts`.
    discounts: Vec<(String, Value)>,
}

/// Чем считали строку: по этому её пересчитывают со скидкой квоты.
struct Basis {
    line: Line,
    applied: Vec<Applied>,
    /// Номер в [`price_rules::Active::procedures`].
    procedure: usize,
    cuts: Cuts,
}

/// Цены строк по правилам и ручным скидкам, в том же порядке; следом — скидки групп и самих квот `quotes`.
async fn calculate_lines(
    conn: &mut PgConnection,
    run: &mut Run,
    rules: &price_rules::Active,
    lines: &[Line],
    quotes: &[String],
) -> Result<Calculated, ApiError> {
    let (mut prices, mut bases) = calculate_waves(conn, run, rules, lines).await?;
    let mut discounts = Vec::new();
    let mut cut = HashSet::new();
    // Беда группы — беда и квоты: по одному её полю видно, можно ли отправлять.
    let mut troubles: HashSet<String> = HashSet::new();
    for discount in discounts_of(conn, quotes).await? {
        let of_scope = |line: &Line| {
            line.quote_id.as_ref() == Some(&discount.quote_id) && (discount.group_id.is_none() || line.group_id == discount.group_id)
        };
        let places: Vec<usize> = (0..lines.len()).filter(|&i| of_scope(&lines[i])).collect();
        // Ошибку строки назовут и без скидки.
        let given = if places.iter().any(|&i| prices[i].is_err()) { None } else { discount.give(rules, lines, &places, &mut prices, &mut bases)? };
        if given.is_some() {
            cut.insert(discount.quote_id.clone());
        }
        let (given, error) = given.unzip();
        let id = discount.group_id.as_ref().unwrap_or(&discount.quote_id);
        let mut error = error.flatten();
        if discount.group_id.is_some() {
            if error.is_some() {
                troubles.insert(discount.quote_id.clone());
            }
        } else if troubles.contains(&discount.quote_id) {
            // Без имени и сумм: группы видят не все, кто видит квоту.
            let text = "The discount of a group could not be given in full.".to_string();
            error = Some(error.map_or(text.clone(), |error| format!("{text}\n{error}")));
        }
        let record = json!({ "id": id, "given": given.map(|given| given.to_string()), "error": error });
        discounts.push((discount.quote_id.clone(), record));
    }
    // Подписка запомнит источники такими, какими их продали, — уже со скидкой квоты.
    for i in 0..lines.len() {
        if !lines[i].derived || !lines[i].quote_id.as_ref().is_some_and(|quote| cut.contains(quote)) || !matches!(prices[i], Ok(Some(_))) {
            continue;
        }
        let mut line = lines[i].clone();
        let sources: Vec<(&Line, Option<&LinePrice>)> = lines
            .iter()
            .zip(&prices)
            .filter(|(other, _)| other.quote_id == line.quote_id)
            .map(|(other, price)| (other, price.as_ref().ok().and_then(Option::as_ref)))
            .collect();
        line.derive(&sources)?;
        if let (Ok(Some(price)), Some(mut sources)) = (&mut prices[i], line.sources) {
            sources["base"] = json!(line.derived_base);
            price.sources = Some(sources);
        }
    }
    Ok(Calculated { prices, discounts })
}

/// Скидка квоты или её группы.
#[derive(sqlx::FromRow)]
struct Discount {
    quote_id: String,
    group_id: Option<String>,
    percent: Option<String>,
    amount: Option<String>,
    target: Option<String>,
    equally: bool,
}

/// Скидки квот: сначала групп, затем самой квоты — она делится по тому, что осталось.
async fn discounts_of(conn: &mut PgConnection, quotes: &[String]) -> Result<Vec<Discount>, ApiError> {
    Ok(sqlx::query_as(
        "SELECT q.id::text AS quote_id, NULL::text AS group_id, q.discount_percent::text AS percent,
                q.discount_amount::text AS amount, q.target_total::text AS target, q.discount_split IS NOT DISTINCT FROM 'Equally' AS equally
           FROM crm.quote q WHERE q.id = ANY ($1)
         UNION ALL
         SELECT g.quote_id::text, g.id::text, g.discount_percent::text, g.discount_amount::text, g.target_total::text,
                g.discount_split IS NOT DISTINCT FROM 'Equally'
           FROM crm.quote_group g WHERE g.quote_id = ANY ($1) AND NOT g.is_deleted
          ORDER BY quote_id, group_id NULLS LAST",
    )
    .bind(quotes)
    .fetch_all(conn)
    .await?)
}

impl Discount {
    /// Снимает скидку с цен строк `places`. Ответ — сколько вышло и почему не столько, сколько просили; `None` — скидки нет.
    #[allow(clippy::type_complexity)]
    fn give(
        &self,
        rules: &price_rules::Active,
        lines: &[Line],
        places: &[usize],
        prices: &mut [Result<Option<LinePrice>, ApiError>],
        bases: &mut [Option<Basis>],
    ) -> Result<Option<(Decimal, Option<String>)>, ApiError> {
        let sum = |prices: &[Result<Option<LinePrice>, ApiError>]| -> Result<Decimal, ApiError> {
            places.iter().try_fold(Decimal::ZERO, |sum, &i| {
                let total = match &prices[i] {
                    Ok(Some(price)) => price.total()?,
                    _ => number(&lines[i].total_price)?.unwrap_or_default(),
                };
                sum.checked_add(total).ok_or_else(|| ApiError::bad_request("price_overflow", "the total price is too large"))
            })
        };
        let percent = number(&self.percent)?.filter(|percent| !percent.is_zero());
        let amount = number(&self.amount)?.filter(|amount| !amount.is_zero());
        let target = number(&self.target)?;
        if places.is_empty() || (percent.is_none() && amount.is_none() && target.is_none()) {
            return Ok(None);
        }
        let before = sum(prices)?;
        let rooms: Vec<(usize, Room)> = places
            .iter()
            .filter_map(|&i| Some((i, prices[i].as_ref().ok()?.as_ref()?.room?)))
            .collect();
        let wanted = match (percent, target) {
            (Some(_), _) => None,
            (None, Some(target)) => Some(before - target),
            (None, None) => amount,
        };
        let kind = if self.group_id.is_some() { StepKind::GroupDiscount } else { StepKind::QuoteDiscount };
        let cuts: Vec<(usize, Cut, Option<Decimal>)> = match (percent, wanted) {
            (Some(value), _) => rooms.iter().map(|(i, _)| (*i, Cut { kind, percent: true, value }, None)).collect(),
            (None, Some(wanted)) if wanted > Decimal::ZERO => {
                let shares: Vec<(Decimal, Decimal)> = rooms.iter().map(|(_, room)| room.share(self.equally)).collect::<Option<_>>().ok_or_else(
                    || ApiError::bad_request("price_overflow", "the total price is too large"),
                )?;
                let mut cuts = Vec::new();
                for ((i, room), share) in rooms.iter().zip(split(wanted, &shares)) {
                    if let (false, Ok(Some(price))) = (share.is_zero(), &prices[*i]) {
                        cuts.push((*i, Cut { kind, percent: false, value: share / room.units }, Some(price.total()? - share)));
                    }
                }
                cuts
            }
            _ => Vec::new(),
        };
        for (i, cut, total) in cuts {
            let Some(basis) = &mut bases[i] else { continue };
            basis.cuts.list.push(cut);
            basis.cuts.total = total;
            prices[i] = basis.line.price(&rules.rules, &basis.applied, &rules.procedures[basis.procedure], &basis.cuts);
        }
        if places.iter().any(|&i| prices[i].is_err()) {
            return Ok(Some((Decimal::ZERO, None)));
        }
        let given = before - sum(prices)?;
        let error = wanted.filter(|wanted| *wanted != given).map(|wanted| {
            if wanted < Decimal::ZERO {
                format!("The lines cost {before:.2} together, less than the target of {:.2}: a target only lowers prices.", before - wanted)
            } else if rooms.is_empty() {
                format!("No line here takes a discount, so {wanted:.2} could not be given.")
            } else {
                format!("Only {given:.2} of {wanted:.2} could be given: the lines are at their lowest prices.")
            }
        });
        Ok(Some((given, error)))
    }
}

impl Room {
    /// Вес строки в скидке и сколько она может отдать, до копейки.
    fn share(&self, equally: bool) -> Option<(Decimal, Decimal)> {
        let whole = self.price.checked_mul(self.units)?;
        let most = to_places(whole, 2) - to_places(self.floor.checked_mul(self.units)?, 2);
        Some((if equally { Decimal::ONE } else { whole }, most.max(Decimal::ZERO)))
    }
}

/// Делит `wanted` по весам, никому не давая больше его предела: `shares` — вес и предел. Чего не взял один, берут остальные;
/// копейки, оставшиеся от деления, — у самой весомой строки, где для них есть место.
fn split(wanted: Decimal, shares: &[(Decimal, Decimal)]) -> Vec<Decimal> {
    let mut given = vec![Decimal::ZERO; shares.len()];
    let mut left = wanted;
    let mut open: Vec<usize> = (0..shares.len()).filter(|&i| !shares[i].0.is_zero() && !shares[i].1.is_zero()).collect();
    loop {
        let weight: Decimal = open.iter().map(|&i| shares[i].0).sum();
        if weight.is_zero() {
            break;
        }
        // Сначала деление: произведение двух больших сумм не влезло бы в число.
        let portion = |i: usize| left * (shares[i].0 / weight);
        let (full, rest): (Vec<usize>, Vec<usize>) = open.iter().partition(|&&i| portion(i) >= shares[i].1);
        if full.is_empty() {
            for &i in &rest {
                // Ровная доля после деления — это 0,99999…: хвост убирают до усечения.
                given[i] = portion(i).round_dp(8).round_dp_with_strategy(2, RoundingStrategy::ToZero);
            }
            break;
        }
        for &i in &full {
            given[i] = shares[i].1;
        }
        left -= full.iter().map(|&i| shares[i].1).sum::<Decimal>();
        open = rest;
    }
    let mut rest = wanted - given.iter().copied().sum::<Decimal>();
    let mut order: Vec<usize> = (0..shares.len()).filter(|&i| !shares[i].0.is_zero()).collect();
    order.sort_by(|&a, &b| shares[b].0.cmp(&shares[a].0).then(a.cmp(&b)));
    for i in order {
        let more = rest.min(shares[i].1 - given[i]);
        given[i] += more;
        rest -= more;
    }
    given
}

/// Цены без скидок квоты. Производные считаются второй волной, когда готовы чистые цены строк, от которых они берут процент;
/// друг от друга они не зависят.
#[allow(clippy::type_complexity)]
async fn calculate_waves(
    conn: &mut PgConnection,
    run: &mut Run,
    rules: &price_rules::Active,
    lines: &[Line],
) -> Result<(Vec<Result<Option<LinePrice>, ApiError>>, Vec<Option<Basis>>), ApiError> {
    let (mut found, mut bases) = calculate_wave(conn, run, rules, lines, false).await?;
    let quotes: HashSet<&String> = lines.iter().filter(|l| l.derived).filter_map(|l| l.quote_id.as_ref()).collect();
    if quotes.is_empty() {
        return Ok((found, bases));
    }
    // Правилам, которые складывают строки, нужны все строки квоты.
    let places: Vec<usize> = (0..lines.len()).filter(|&i| lines[i].quote_id.as_ref().is_some_and(|q| quotes.contains(q))).collect();
    let mut of_quote: HashMap<&String, Vec<usize>> = HashMap::new();
    for &i in &places {
        of_quote.entry(lines[i].quote_id.as_ref().expect("lines without a quote are left out")).or_default().push(i);
    }
    let mut second = Vec::with_capacity(places.len());
    for &i in &places {
        let mut line = lines[i].clone();
        if line.derived && let Some(rest) = line.quote_id.as_ref().and_then(|quote| of_quote.get(quote)) {
            let sources: Vec<(&Line, Option<&LinePrice>)> =
                rest.iter().map(|&n| (&lines[n], found[n].as_ref().ok().and_then(Option::as_ref))).collect();
            if let Err(error) = line.derive(&sources) {
                found[i] = Err(error);
            }
        }
        second.push(line);
    }
    let (prices, second_bases) = calculate_wave(conn, run, rules, &second, true).await?;
    for (((i, line), price), basis) in places.into_iter().zip(&second).zip(prices).zip(second_bases) {
        if line.derived && found[i].is_ok() {
            found[i] = price;
            bases[i] = basis;
        }
    }
    Ok((found, bases))
}

/// Цены строк, прайсовая цена которых известна; у остальных — `None`. Отказ, который дала база, достаётся
/// строкам своей квоты. `derived` — правила нужны только производным строкам: остальные лишь складываются в пороги.
#[allow(clippy::type_complexity)]
async fn calculate_wave(
    conn: &mut PgConnection,
    run: &mut Run,
    rules: &price_rules::Active,
    lines: &[Line],
    derived: bool,
) -> Result<(Vec<Result<Option<LinePrice>, ApiError>>, Vec<Option<Basis>>), ApiError> {
    let every: Vec<&Line> = lines.iter().collect();
    let applied = match applied_to(conn, run, rules, &every, derived).await? {
        Ok(applied) => applied.into_iter().map(Ok).collect(),
        Err(_) => {
            let mut applied: Vec<Result<Vec<Applied>, ApiError>> = lines.iter().map(|_| Ok(Vec::new())).collect();
            let mut quotes: BTreeMap<&Option<String>, Vec<usize>> = BTreeMap::new();
            for (index, line) in lines.iter().enumerate() {
                quotes.entry(&line.quote_id).or_default().push(index);
            }
            for indices in quotes.values() {
                let group: Vec<&Line> = indices.iter().map(|&i| &lines[i]).collect();
                match applied_to(conn, run, rules, &group, derived).await? {
                    Ok(found) => indices.iter().zip(found).for_each(|(&i, found)| applied[i] = Ok(found)),
                    Err(error) => indices.iter().for_each(|&i| applied[i] = Err(error.clone())),
                }
            }
            applied
        }
    };
    let mut quotes: Vec<&str> = lines.iter().filter_map(|l| l.quote_id.as_deref()).collect();
    quotes.sort_unstable();
    quotes.dedup();
    let chosen = price_procedures::choose(conn, run, rules, &quotes).await?;
    let procedure = |line: &Line| {
        let index = line.quote_id.as_ref().and_then(|quote| chosen.get(quote));
        index.copied().unwrap_or(rules.procedures.len() - 1)
    };
    let mut prices = Vec::with_capacity(lines.len());
    let mut bases = Vec::with_capacity(lines.len());
    for (line, applied) in lines.iter().zip(applied) {
        let procedure = procedure(line);
        let (price, basis) = match applied {
            Ok(applied) => {
                let cuts = Cuts::default();
                let price = line.price(&rules.rules, &applied, &rules.procedures[procedure], &cuts);
                (price, Some(Basis { line: line.clone(), applied, procedure, cuts }))
            }
            Err(error) => (Err(error), None),
        };
        prices.push(price);
        bases.push(basis);
    }
    Ok((prices, bases))
}

/// Правила, действующие на строки. Внутренняя ошибка — о значениях этих строк или о самом правиле.
async fn applied_to(
    conn: &mut PgConnection,
    run: &mut Run,
    rules: &price_rules::Active,
    lines: &[&Line],
    derived: bool,
) -> Result<Result<Vec<Vec<Applied>>, ApiError>, ApiError> {
    if rules.rules.is_empty() || lines.is_empty() {
        return Ok(Ok(vec![Vec::new(); lines.len()]));
    }
    let records: Vec<&str> = lines.iter().map(|l| l.record.as_str()).collect();
    let obj = load_object(conn, LINE_OBJECT).await?;
    let mut savepoint = conn.begin().await?;
    let wanted: Vec<usize> = (0..lines.len()).filter(|&i| !derived || lines[i].derived).collect();
    let records = format!("[{}]", records.join(","));
    let found = pricing::applicable_to(&mut savepoint, run, &obj, &LINE_FIELDS, &records, &rules.rules, derived.then_some(&wanted)).await;
    match found {
        Ok(found) => {
            savepoint.commit().await?;
            Ok(Ok(found))
        }
        Err(error) if is_everyones(&error) => Err(error),
        Err(error) => {
            savepoint.rollback().await?;
            // Поле условия — не поле строки: у формы его не показать.
            Ok(Err(error.without_fields()))
        }
    }
}

fn to_places(number: Decimal, places: u32) -> Decimal {
    number.round_dp_with_strategy(places, RoundingStrategy::MidpointAwayFromZero)
}

impl LinePrice {
    fn total(&self) -> Result<Decimal, ApiError> {
        Ok(number(&self.columns["total_price"].as_str().map(str::to_string))?.unwrap_or_default())
    }
}

fn number(text: &Option<String>) -> Result<Option<Decimal>, ApiError> {
    text.as_deref()
        .map(|text| text.parse().map_err(|_| ApiError::bad_request("price_overflow", "the number is too large to price")))
        .transpose()
}

impl Line {
    /// Ошибка чужой строки: пользователь правил не её.
    fn blame(&self, error: ApiError) -> ApiError {
        let name = self.name.as_deref().unwrap_or("of this quote");
        ApiError { message: format!("line {name}: {}", error.message), ..error }.without_fields()
    }

    /// Прайсовая цена производной строки: процент от чистых цен `sources` — строк той же квоты.
    ///
    /// У строки о подписке база своя: разовое, от которого её посчитали, нынешнее состояние подписок-источников и
    /// новые строки квоты. Источник, который квота меняет, берётся таким, каким она его сделает.
    fn derive(&mut self, sources: &[(&Line, Option<&LinePrice>)]) -> Result<(), ApiError> {
        let too_large = || ApiError::bad_request("price_overflow", "the lines this price is a percent of cost too much");
        let own_months = self.months;
        let per_period = |amount: Decimal, months: Option<i32>| match (own_months, months) {
            (Some(own), Some(other)) if own != other => {
                amount.checked_mul(Decimal::from(own)).and_then(|n| n.checked_div(Decimal::from(other))).ok_or_else(too_large)
            }
            _ => Ok(amount),
        };
        let renews = |line: &Line| matches!(line.change_type.as_deref(), Some("Renewal" | "Changed renewal"));
        let mut base = Decimal::ZERO;
        let mut fixed = Decimal::ZERO;
        let mut found = false;
        let (mut lines, mut kept) = (Vec::new(), Vec::new());
        if let Some(prior) = &self.prior_sources {
            fixed = number(&prior["fixed"].as_str().map(str::to_string))?.unwrap_or_default();
            found = !fixed.is_zero();
            for source in prior["sources"].as_array().into_iter().flatten() {
                let line_of = |id: &Value| {
                    sources.iter().find(|(line, _)| line.subscription_id.as_deref().is_some_and(|own| id == own) && (renews(self) || !renews(line)))
                };
                let about = line_of(&source["latest"]).or_else(|| line_of(&source["id"]));
                if let Some((line, Some(price))) = about {
                    base = base.checked_add(per_period(number(&Some(price.period_total.clone()))?.unwrap_or_default(), line.months)?).ok_or_else(too_large)?;
                    found |= number(&line.quantity)?.is_some_and(|quantity| !quantity.is_zero());
                    lines.push(line.id.clone());
                } else {
                    let total = number(&source["total"].as_str().map(str::to_string))?.unwrap_or_default();
                    base = base.checked_add(per_period(total, source["months"].as_i64().map(|months| months as i32))?).ok_or_else(too_large)?;
                    found |= source["active"] == true;
                    kept.push(source["latest"].clone());
                }
            }
        }
        for (line, price) in sources {
            let own = |wanted: &Option<String>, has: &Option<String>| wanted.is_none() || wanted == has;
            if line.derived
                // Строка группы берёт процент от своей группы, строка вне групп — от всей квоты.
                || (self.group_id.is_some() && self.group_id != line.group_id)
                || (self.prior_sources.is_some() && line.subscription_id.is_some() && !(renews(self) && renews(line) && !lines.contains(&line.id)))
                || !own(&self.derived_product, &line.product_id)
                || !own(&self.derived_class, &line.class_id)
                || (self.derived_scope.as_deref() == Some("Bundle") && (self.root_id.is_none() || self.root_id != line.root_id))
            {
                continue;
            }
            found |= number(&line.quantity)?.is_some_and(|quantity| !quantity.is_zero());
            // Цену строки, которую не пересчитали, берут записанной.
            let amount = |column: &str, stored: Option<Decimal>| match price {
                Some(price) if column == "period_total" => number(&Some(price.period_total.clone())),
                Some(price) => number(&price.columns[column].as_str().map(str::to_string)),
                None => Ok(stored),
            };
            if self.months.is_none() {
                // Разовая берёт процент от того, что строка стоит за весь срок.
                base = base.checked_add(amount("total_price", number(&line.total_price)?)?.unwrap_or_default()).ok_or_else(too_large)?;
                continue;
            }
            let stored = match (number(&line.prior_total)?, number(&line.unit_price)?, number(&line.quantity)?) {
                (Some(before), ..) => Some(before),
                (None, Some(price), Some(quantity)) => Some(price.checked_mul(quantity).ok_or_else(too_large)?),
                _ => None,
            };
            let now = amount("period_total", stored)?.unwrap_or_default();
            if line.months.is_none() {
                fixed = fixed.checked_add(now).ok_or_else(too_large)?;
            } else {
                base = base.checked_add(per_period(now, line.months)?).ok_or_else(too_large)?;
                lines.push(line.id.clone());
            }
        }
        let base = base.checked_add(fixed).ok_or_else(too_large)?;
        let mut lines: Vec<String> = lines.into_iter().flatten().collect();
        lines.sort_unstable();
        self.sources = Some(json!({ "fixed": fixed.normalize().to_string(), "lines": lines, "kept": kept }));
        // Возвраты разового в сумме источников бывают больше проданного.
        let base = to_places(base.max(Decimal::ZERO), PRICE_PLACES);
        let percent = number(&self.derived_percent)?.unwrap_or_default();
        let list = base
            .checked_mul(percent)
            .and_then(|n| pricing::total(n, Decimal::new(1, 2), 2))
            // Дальше цена не помещается в колонку.
            .filter(|list| *list < Decimal::from(10_000_000_000_000_000_i64))
            .ok_or_else(too_large)?;
        self.moved = self.prior_sources.is_some() && number(&self.prior_base)? != Some(base);
        // Количество прежнее, а стоит уже другого — это новые условия.
        if self.moved && self.change_type.as_deref() == Some("No change") {
            self.change_type = Some("New terms".to_string());
        }
        // Эти строки стоят по цене подписки: процент им не нужен.
        let priced = !matches!(self.change_type.as_deref(), Some("No change" | "Cancellation"));
        self.list_price = Some(list.to_string());
        self.derived_base = Some(base.normalize().to_string());
        self.price_error = (priced && !found).then(|| "This price is a percent of other lines, and this quote has none of them.".to_string());
        let contracted = self.agreed()?.map(|price| to_places(price, PRICE_PLACES).to_string());
        // Записи дописываются новые значения: в JSON действует последнее, а числа остаются текстом базы.
        let filled = json!({ "list_price": self.list_price, "derived_base": self.derived_base, "contracted_price": contracted, "change_type": self.change_type });
        self.record.truncate(self.record.trim_end().len() - 1);
        self.record.push(',');
        self.record.push_str(&filled.to_string()[1..]);
        Ok(())
    }

    /// Цена, о которой договорились с клиентом: сумма или скидка от прайсовой.
    fn agreed(&self) -> Result<Option<Decimal>, ApiError> {
        let (Some(discount), Some(list)) = (number(&self.contracted_discount)?, number(&self.list_price)?) else {
            return number(&self.contracted_price);
        };
        let rest = (Decimal::ONE_HUNDRED - discount).checked_mul(list).and_then(|n| n.checked_div(Decimal::ONE_HUNDRED));
        rest.map(Some).ok_or_else(|| ApiError::bad_request("price_overflow", "the number is too large to price"))
    }

    /// Себестоимость строки: `units` единиц — у изменения подписки разница — за `periods` периодов цены. `None` — неизвестна.
    fn cost(&self, units: Decimal, periods: Decimal, amends: bool) -> Result<Option<Decimal>, ApiError> {
        if units.is_zero() {
            return Ok(Some(Decimal::ZERO));
        }
        let Some(unit) = number(&self.unit_cost)? else { return Ok(None) };
        let times = match (self.cost_months, self.months) {
            // Потраченное один раз обратно не получить.
            (None, _) if amends && units < Decimal::ZERO => return Ok(Some(Decimal::ZERO)),
            (None, _) => Some(Decimal::ONE),
            (Some(_), None) => return Ok(None),
            (Some(cost), Some(price)) => periods.checked_mul(Decimal::from(price)).and_then(|n| n.checked_div(Decimal::from(cost))),
        };
        times
            .and_then(|times| unit.checked_mul(units)?.checked_mul(times))
            .map(|cost| to_places(cost, 2))
            .filter(|cost| cost.abs() < Decimal::from(10_000_000_000_000_000_i64))
            .map(Some)
            .ok_or_else(|| ApiError::bad_request("price_overflow", "the total cost is too large"))
    }

    /// Цена строки по шагам процедуры.
    fn price(&self, rules: &[Rule], applied: &[Applied], procedure: &Procedure, cuts: &Cuts) -> Result<Option<LinePrice>, ApiError> {
        if let Some(message) = &self.refusal {
            // Соседям такая строка править квоту не мешает: у неё остаётся прежняя цена, а принять её не дадут.
            return if self.touched {
                let error = ApiError::bad_request("validation_failed", message.clone());
                Err(match &self.refusal_field { Some(field) => error.with_field(field), None => error })
            } else {
                Ok(None)
            };
        }
        let (Some(list), Some(quantity)) = (number(&self.list_price)?, number(&self.quantity)?) else { return Ok(None) };
        let named = |kind: StepKind, label: &str, before: Option<Decimal>, after: Decimal| {
            json!({ "kind": kind, "label": label, "before": before.map(|n| n.normalize().to_string()), "after": after.normalize().to_string() })
        };
        let step = |kind: StepKind, before: Option<Decimal>, after: Decimal| named(kind, kind.label(), before, after);
        let listed = |before: Option<Decimal>| {
            let mut step = step(StepKind::List, before, list);
            if self.derived {
                step["percent"] = json!(number(&self.derived_percent).ok().flatten().map(|n| n.normalize().to_string()));
                step["base"] = json!(self.derived_base);
            }
            step
        };
        let mut steps: Vec<Value> = Vec::new();
        let mut price = list;
        let mut periods = Decimal::ONE;
        // За сколько периодов процедура взяла бы плату за весь срок подписки.
        let whole = number(&self.whole)?.filter(|n| !n.is_zero()).unwrap_or(Decimal::ONE);
        let mut charged = Decimal::ONE;
        let mut added_only = false;
        // Начальная цена, цена перед скидкой квоты и граница, до которой её можно опустить.
        let mut starting_price = list;
        let mut open: Option<Decimal> = None;
        let mut floor = Decimal::ZERO;
        // О подписке: её количество, цена и сумма за период. У новой строки и у продления их нет.
        let kept = match self.change_type.as_deref() {
            Some("Increase" | "Decrease" | "New terms" | "No change" | "Cancellation") => {
                match (number(&self.prior_quantity)?, number(&self.prior_price)?, number(&self.prior_total)?) {
                    (Some(quantity), Some(price), Some(total)) => Some((quantity, price, total)),
                    _ => return Err(ApiError::bad_request("invalid_value", "the subscription of this line has no price")),
                }
            }
            _ => None,
        };
        // Отменяют и оставляют как есть по цене подписки: пересчитывать нечего.
        let untouched = matches!(self.change_type.as_deref(), Some("No change" | "Cancellation"));
        if let (true, Some((_, prior, _))) = (untouched, kept) {
            steps.push(step(StepKind::Subscription, None, prior));
            price = prior;
        }
        for part in &procedure.steps {
            if self.included {
                break;
            }
            if part.gate.is_some_and(|gate| !applied.iter().any(|a| a.rule == gate)) {
                continue;
            }
            match &part.action {
                StepAction::Price(_) | StepAction::Rules(_) | StepAction::ManualDiscount | StepAction::QuoteDiscount | StepAction::Floor
                    if untouched => {}
                StepAction::Price(sources) => {
                    let starting = sources.iter().find_map(|source| self.starting(*source, list).transpose()).transpose()?;
                    if let Some((kind, found)) = starting {
                        // Прайс виден и тогда, когда считают не от него.
                        if steps.is_empty() && kind != StepKind::List {
                            steps.push(listed(None));
                        }
                        let before = (!steps.is_empty()).then_some(price);
                        steps.push(if kind == StepKind::List { listed(before) } else { step(kind, before, found) });
                        price = found;
                    }
                    starting_price = price;
                }
                StepAction::Rules(members) => {
                    let own: Vec<Applied> = applied.iter().filter(|a| members.contains(&a.rule)).cloned().collect();
                    let ruled = pricing::price_from(list, price, rules, &own)?;
                    steps.extend(ruled.steps.iter().map(|s| named(StepKind::Rule, &rules[s.rule].label, Some(s.before), s.after)));
                    price = ruled.unit_price;
                }
                StepAction::ManualDiscount => {
                    if let Some(discounted) = self.discounted(price)? {
                        steps.push(step(StepKind::ManualDiscount, Some(price), discounted));
                        price = discounted;
                    }
                }
                StepAction::QuoteDiscount => {
                    for cut in &cuts.list {
                        let after = if cut.percent {
                            price.checked_mul(Decimal::ONE_HUNDRED - cut.value).and_then(|n| n.checked_div(Decimal::ONE_HUNDRED))
                        } else {
                            // Доля посчитана с запасом знаков: цена, снятая до нуля, не уходит за него.
                            price.checked_sub(cut.value).map(|rest| rest.max(Decimal::ZERO))
                        };
                        let after = after.ok_or_else(|| ApiError::bad_request("price_overflow", "the number is too large to price"))?;
                        steps.push(step(cut.kind, Some(price), after));
                        price = after;
                    }
                    open = Some(price);
                }
                StepAction::Floor => {
                    // О цене ниже границы договорились с клиентом заранее: ниже неё — уже нет.
                    let lowest = number(&self.floor_price)?.unwrap_or_default().min(starting_price);
                    if price < lowest {
                        steps.push(step(StepKind::Floor, Some(price), lowest));
                        price = lowest;
                    }
                    if open.is_some() {
                        floor = lowest;
                    }
                }
                StepAction::Amendment { added_only: mode } => added_only = *mode,
                StepAction::Term { whole: ceil } => {
                    let rounded = |n: Decimal| if *ceil { n.ceil() } else { n };
                    periods = rounded(number(&self.periods)?.unwrap_or(Decimal::ONE));
                    charged = rounded(whole);
                }
            }
        }
        if kept.is_some() {
            // Изменение оплачивает оставшуюся долю того, что стоит весь срок: как и возврат при отмене.
            let rest = number(&self.periods)?.unwrap_or(Decimal::ONE);
            periods = if charged == whole {
                rest
            } else {
                rest.checked_mul(charged)
                    .and_then(|n| n.checked_div(whole))
                    .ok_or_else(|| ApiError::bad_request("price_overflow", "the total price is too large"))?
            };
        }
        if self.included {
            steps = vec![step(StepKind::Included, None, Decimal::ZERO)];
            price = Decimal::ZERO;
        }
        // Стандартную не называем: про неё и так все знают.
        if !self.included && !procedure.standard && let Some(first) = steps.first_mut() {
            first["procedure"] = json!(procedure.label);
        }
        let too_large = || ApiError::bad_request("price_overflow", "the total price is too large");
        // Точная сумма за период, когда она не «количество × цена»: средняя цена уже поделена.
        let mut exact = None;
        // У производной строки с новой базой сменилась цена и прежних единиц: «только добавленное» её потеряло бы.
        if let (true, false, false, Some((prior_quantity, prior, prior_total))) = (added_only, untouched, self.moved, kept) {
            // У подписки одна цена за единицу, поэтому прежнее и добавленное сходятся в среднюю.
            let sum = if quantity > prior_quantity {
                (quantity - prior_quantity).checked_mul(price).and_then(|added| prior_total.checked_add(added))
            } else {
                prior_total.checked_mul(quantity).and_then(|sum| sum.checked_div(prior_quantity))
            }
            .ok_or_else(too_large)?;
            let average = if quantity == prior_quantity { prior } else { sum.checked_div(quantity).ok_or_else(too_large)? };
            exact = Some(sum);
            steps.push(step(StepKind::AddedUnits, Some(price), average));
            price = average;
        }
        let period_total = exact.or_else(|| quantity.checked_mul(price)).ok_or_else(too_large)?;
        // Сколько единиц стоят по этой цене: при «только добавленное» — лишь они.
        let repriced = match kept {
            Some((prior_quantity, ..)) if exact.is_some() => (quantity - prior_quantity).max(Decimal::ZERO),
            _ => quantity,
        };
        let room = match open {
            Some(price) if !self.included => repriced
                .checked_mul(periods)
                .filter(|units| *units > Decimal::ZERO)
                .map(|units| Room { price: price.max(floor), floor, units }),
            _ => None,
        };
        let total = match (self.change_type.as_deref(), kept) {
            (Some("No change"), _) => Some(Decimal::ZERO),
            (Some("Cancellation"), Some(_)) => number(&self.refund)?,
            // Прежнее отменяется, новое добавляется; округляется только разница.
            (_, Some((_, _, prior_total))) => {
                period_total.checked_sub(prior_total).and_then(|difference| pricing::total(difference, periods, 2))
            }
            (_, None) => quantity.checked_mul(periods).and_then(|units| pricing::total(price, units, 2)),
        };
        let total = cuts.total.or(total)
            // Дальше сумма не помещается в колонку.
            .filter(|total| total.abs() < Decimal::from(10_000_000_000_000_000_i64))
            .ok_or_else(too_large)?;
        let period_total = if self.change_type.as_deref() == Some("No change") {
            kept.map_or(period_total, |(_, _, total)| total)
        } else {
            period_total
        };
        let units = match kept {
            _ if self.change_type.as_deref() == Some("No change") => Decimal::ZERO,
            Some((prior_quantity, ..)) => quantity - prior_quantity,
            None => quantity,
        };
        let cost = self.cost(units, number(&self.periods)?.unwrap_or(Decimal::ONE), kept.is_some())?;
        let unit_price = price.round_dp_with_strategy(PRICE_PLACES, RoundingStrategy::MidpointAwayFromZero);
        // Числа — текстом: JSON-число потеряло бы знаки после пятнадцатого.
        let columns = json!({
            "list_price": list.to_string(), "contracted_price": self.agreed()?.map(|price| to_places(price, PRICE_PLACES).to_string()), "unit_price": unit_price.to_string(),
            "total_price": total.to_string(), "change_type": self.change_type,
            "prior_quantity": self.prior_quantity, "prior_price": self.prior_price, "prior_version": self.prior_version,
            "derived_percent": self.derived_percent, "derived_base": self.derived_base, "contracted_discount": self.contracted_discount,
            "price_error": self.price_error, "unit_cost": self.unit_cost, "cost_period": self.cost_period,
            "total_cost": cost.map(|cost| cost.to_string()), "floor_price": self.floor_price,
        });
        let Value::Object(columns) = columns else { return Ok(None) };
        Ok(Some(LinePrice { columns, steps: Value::Array(steps), period_total: period_total.to_string(), sources: self.sources.clone(), room, touched: None }))
    }

    /// Исходная цена и её вид в объяснении; `None` — в этом источнике цены для строки нет.
    fn starting(&self, source: PriceSource, list: Decimal) -> Result<Option<(StepKind, Decimal)>, ApiError> {
        Ok(match source {
            PriceSource::List => Some((StepKind::List, list)),
            PriceSource::Subscription => number(&self.prior_price)?.map(|price| (StepKind::Subscription, price)),
            PriceSource::FirstPurchase => number(&self.first_price)?.map(|price| (StepKind::FirstPurchase, price)),
            PriceSource::Contracted => self.agreed()?.map(|price| (StepKind::Contracted, price)),
        })
    }

    /// Цена после ручной скидки; `None` — скидки нет.
    fn discounted(&self, price: Decimal) -> Result<Option<Decimal>, ApiError> {
        // Обе скидки сразу не примет база.
        let (effect, value, field) = match (number(&self.discount_percent)?, number(&self.discount_amount)?) {
            (Some(percent), _) => (Effect::DiscountPercent, percent, "discount_percent"),
            (None, Some(amount)) => (Effect::DiscountAmount, amount, "discount_amount"),
            (None, None) => return Ok(None),
        };
        if value.is_zero() {
            return Ok(None);
        }
        let rule = Rule {
            id: String::new(),
            label: StepKind::ManualDiscount.label().to_string(),
            condition: Filter::default(),
            counts: Vec::new(),
            effect,
            base: Base::Current,
            value: RuleValue::Constant(value),
            group: None,
            last: false,
        };
        let applied = [Applied { rule: 0, amount: Amount::Single(value) }];
        let priced = pricing::price(price, &[rule], &applied).map_err(|error| match error.code.as_ref() {
            "negative_price" => {
                ApiError::bad_request("negative_price", "the discount is larger than the price").with_field(field)
            }
            _ => error,
        })?;
        Ok(Some(priced.unit_price))
    }

    /// Записано ли при той же чистой цене что-то другое: её объяснение, себестоимость, прежняя цена подписки.
    fn outdated(&self, price: &LinePrice) -> bool {
        let same = |now: &Value, stored: &Value| {
            let decimal = |value: &Value| match value {
                Value::String(text) => text.parse::<Decimal>().ok(),
                value => value.to_string().parse().ok(),
            };
            now == stored || decimal(now).is_some_and(|now| Some(now) == decimal(stored))
        };
        let stored = self.stored.as_ref().and_then(Value::as_object);
        self.steps.as_ref() != Some(&price.steps)
            || self.sources != price.sources
            || stored.is_some_and(|stored| stored.iter().any(|(column, value)| !same(&price.columns[column], value)))
    }

    /// Отличается ли посчитанная цена от той, что в базе.
    fn differs(&self, price: &LinePrice) -> Result<bool, ApiError> {
        for (column, stored) in [("unit_price", &self.unit_price), ("total_price", &self.total_price)] {
            let now = price.columns[column].as_str().map(str::to_string);
            if number(stored)? != number(&now)? {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

/// Приводит цены записанных строк к правилам: после правки одной строки у другой может быть другая
/// ступень или набраться условие. Запись — как у сводных полей: без триггеров и правил проверки, автор
/// строки прежний.
///
/// `frozen` — правят не строки, а шапку: правила проверки строк (заморозка отправленной квоты) об этой правке
/// не спросили, поэтому их спрашивают здесь, и правку, от которой сменилась бы замороженная цена, отвергают.
/// Другое объяснение той же цены — не повод для отказа: у замороженной строки оно просто остаётся прежним.
///
/// `moved` — те из квот, у которых сменился клиент. Принятая квота не пересчитывается никогда. Ответ — отказы по Id
/// квоты.
pub async fn settle(
    conn: &mut PgConnection,
    run: &mut Run,
    quotes: &[String],
    moved: &[String],
    frozen: bool,
) -> Result<HashMap<String, ApiError>, ApiError> {
    let mut refused = HashMap::new();
    if quotes.is_empty() {
        return Ok(refused);
    }
    let quotes: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.quote WHERE id = ANY ($1) AND accepted_date IS NULL")
        .bind(quotes)
        .fetch_all(&mut *conn)
        .await?;
    let rules = price_rules::active(conn, run).await?;
    let lines = stored_lines(conn, &quotes, &[], moved).await?;
    let Calculated { prices: found, discounts } = calculate_lines(conn, run, &rules, &lines, &quotes).await?;
    // Строка, её новая цена и отличается ли она от прежней или только объяснена иначе.
    let mut changed: Vec<(&Line, LinePrice, bool)> = Vec::new();
    for (line, price) in lines.iter().zip(found) {
        let differs = match price {
            Ok(Some(price)) => line.differs(&price).map(|differs| {
                (differs || line.outdated(&price)).then_some((price, differs))
            }),
            Ok(None) => Ok(None),
            Err(error) => Err(error),
        };
        match (differs, &line.quote_id) {
            (Ok(Some((price, differs))), _) => changed.push((line, price, differs)),
            (Err(error), Some(quote)) => {
                refused.entry(quote.clone()).or_insert_with(|| line.blame(error));
            }
            _ => {}
        }
    }
    changed.retain(|(line, ..)| !line.quote_id.as_ref().is_some_and(|quote| refused.contains_key(quote)));
    let saved: Vec<&Value> = discounts.iter().filter(|(quote, _)| !refused.contains_key(quote)).map(|(_, record)| record).collect();
    sqlx::query("SELECT crm.save_discounts($1)").bind(json!(saved)).execute(&mut *conn).await?;
    if changed.is_empty() {
        return Ok(refused);
    }
    let ids: Vec<String> = changed.iter().filter_map(|(line, ..)| line.id.clone()).collect();
    let obj = load_object(conn, LINE_OBJECT).await?;
    let olds = if frozen { rules::snapshots(conn, run, &obj, &ids).await? } else { None };
    let prices: Vec<Value> = changed
        .iter()
        .map(|(line, price, _)| {
            let mut item = price.columns.clone();
            item.insert("id".to_string(), json!(line.id));
            item.insert("steps".to_string(), price.steps.clone());
            item.insert("period_total".to_string(), json!(price.period_total));
            item.insert("sources".to_string(), json!(price.sources));
            Value::Object(item)
        })
        .collect();
    sqlx::query("SELECT crm.save_line_prices($1)").bind(json!(prices)).execute(&mut *conn).await?;
    if let Some(olds) = olds {
        let saved: Vec<Saved> =
            ids.iter().map(|id| Saved { id, old: olds.get(id).map(String::as_str), approving: false }).collect();
        let fired = rules::failures(conn, run, &obj, &saved, Moment::Save).await?;
        let mut kept: Vec<(&str, &Value)> = Vec::new();
        for ((line, _, differs), errors) in changed.iter().zip(fired) {
            if errors.is_empty() {
                continue;
            }
            if !differs {
                kept.extend(line.id.as_deref().zip(line.steps.as_ref()));
            } else if let Some(quote) = &line.quote_id {
                refused.entry(quote.clone()).or_insert_with(|| {
                    let error = line.blame(ApiError::several("validation_failed", errors));
                    let message = format!("the change gives this quote new prices, and they cannot change: {}", error.message);
                    ApiError { message, ..error }
                });
            }
        }
        let kept: Vec<Value> = kept.iter().map(|(id, steps)| json!({ "id": id, "steps": steps })).collect();
        sqlx::query(
            "UPDATE crm.quote_line_pricing p SET steps = x -> 'steps'
               FROM jsonb_array_elements($1::jsonb) AS x WHERE p.line_id = x ->> 'id'",
        )
        .bind(json!(kept))
        .execute(conn)
        .await?;
    }
    Ok(refused)
}

/// Квоты, в шапке которых сменилось то, от чего зависят цены, — клиент, скидка или поля, которые читают правила; вторым —
/// сменился ли клиент. `olds` — записи до правки.
pub async fn repriced_headers(
    conn: &mut PgConnection,
    run: &mut Run,
    olds: &[&Value],
) -> Result<Vec<(String, bool)>, ApiError> {
    if olds.is_empty() {
        return Ok(Vec::new());
    }
    let rules = price_rules::active(conn, run).await?;
    let row = |alias: &str| {
        let names = DISCOUNT_FIELDS.into_iter().chain(rules.quote_fields.iter().map(String::as_str));
        let columns: Vec<String> = names.map(|f| format!("{alias}.{}", quote_ident(f))).collect();
        format!("ROW({})", columns.join(", "))
    };
    let sql = format!(
        "SELECT t.id::text, t.account_id IS DISTINCT FROM o.account_id FROM jsonb_array_elements($1::jsonb) AS x (item)
           JOIN crm.quote t ON t.id = x.item ->> 'id'
          CROSS JOIN LATERAL jsonb_populate_record(NULL::crm.quote, x.item) o
          WHERE t.account_id IS DISTINCT FROM o.account_id OR {} IS DISTINCT FROM {}",
        row("t"),
        row("o")
    );
    Ok(sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(json!(olds)).fetch_all(conn).await?)
}

/// Квоты, цены которых задела правка групп: сменились даты, скидка или то, что читают правила цены. `olds` — записи до правки.
pub async fn repriced_groups(conn: &mut PgConnection, run: &mut Run, olds: &[&Value]) -> Result<Vec<String>, ApiError> {
    let rules = price_rules::active(conn, run).await?;
    changed_groups(conn, &rules.group_fields, &DISCOUNT_FIELDS, olds).await
}

/// Квоты групп, у которых сменились даты или поля `read` и `more`.
pub(crate) async fn changed_groups(conn: &mut PgConnection, read: &[String], more: &[&str], olds: &[&Value]) -> Result<Vec<String>, ApiError> {
    let row = |alias: &str| {
        let names = ["start_date", "end_date"].into_iter().chain(more.iter().copied()).chain(read.iter().map(String::as_str));
        let columns: Vec<String> = names.map(|f| format!("{alias}.{}", quote_ident(f))).collect();
        format!("ROW({})", columns.join(", "))
    };
    let sql = format!(
        "SELECT DISTINCT t.quote_id::text FROM jsonb_array_elements($1::jsonb) AS x (item)
           JOIN crm.quote_group t ON t.id = x.item ->> 'id'
          CROSS JOIN LATERAL jsonb_populate_record(NULL::crm.quote_group, x.item) o
          WHERE {} IS DISTINCT FROM {} ORDER BY 1",
        row("t"),
        row("o")
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(json!(olds)).fetch_all(conn).await?)
}

/// Цена строки, как её посчитала бы правка квоты, — ничего не записывая.
pub struct Quoted {
    pub quote_id: String,
    pub line_id: String,
    pub price: Result<Option<LinePrice>, ApiError>,
}

/// Цены всех строк этих квот по правилам, действующим в `run`.
pub async fn quoted(conn: &mut PgConnection, run: &mut Run, quotes: &[String]) -> Result<Vec<Quoted>, ApiError> {
    let rules = price_rules::active(conn, run).await?;
    let lines = stored_lines(conn, quotes, &[], &[]).await?;
    let mut found = calculate_lines(conn, run, &rules, &lines, quotes).await?.prices;
    for (line, price) in lines.iter().zip(&mut found) {
        if let Some(message) = &line.refusal {
            *price = Err(ApiError::bad_request("validation_failed", message.clone()));
        }
    }
    let ids = lines.into_iter().map(|line| (line.quote_id.unwrap_or_default(), line.id.unwrap_or_default()));
    Ok(ids.zip(found).map(|((quote_id, line_id), price)| Quoted { quote_id, line_id, price }).collect())
}

/// Запоминает, из чего сложились цены: по Id строки.
pub async fn save_steps(conn: &mut PgConnection, prices: &[(&str, &LinePrice)]) -> Result<(), ApiError> {
    if prices.is_empty() {
        return Ok(());
    }
    let items: Vec<Value> = prices
        .iter()
        .map(|(id, price)| json!({ "id": id, "steps": price.steps, "period_total": price.period_total, "sources": price.sources }))
        .collect();
    sqlx::query("SELECT crm.save_line_steps($1)").bind(json!(items)).execute(conn).await?;
    Ok(())
}

/// Принимает те из квот, что этого ждут: статус значит «клиент согласился». `quotes` — Id и шапка до правки, у новой её
/// нет. Согласие — это смена статуса или признака «основная»: правка описания у квоты, которая стояла в этом статусе
/// ещё до подписок или до его отметки, подписок не заводит. Ответ — отказы по Id квоты.
pub async fn accept(
    conn: &mut PgConnection,
    run: &mut Run,
    quotes: &[(&str, Option<&Value>)],
) -> Result<HashMap<String, ApiError>, ApiError> {
    let items: Vec<Value> = quotes.iter().map(|(id, old)| json!({ "id": id, "old": old })).collect();
    let waiting: Vec<String> = sqlx::query_scalar(
        "SELECT q.id::text FROM jsonb_array_elements($1::jsonb) AS x (item) JOIN crm.quote q ON q.id = x.item ->> 'id'
          WHERE crm.awaits_acceptance(q)
            AND (jsonb_typeof(x.item -> 'old') = 'null'
                 OR ROW(q.status, q.is_primary) IS DISTINCT FROM
                    ROW(x.item -> 'old' ->> 'status', (x.item -> 'old' ->> 'is_primary')::boolean))
          ORDER BY q.id",
    )
    .bind(json!(items))
    .fetch_all(&mut *conn)
    .await?;
    let mut refused = HashMap::new();
    for quote in waiting {
        let mut savepoint = conn.begin().await?;
        match accept_one(&mut savepoint, run, &quote).await {
            Ok(()) => savepoint.commit().await?,
            Err(error) => {
                savepoint.rollback().await?;
                if is_everyones(&error) {
                    return Err(error);
                }
                refused.insert(quote, error);
            }
        }
    }
    Ok(refused)
}

/// Квоты, принятые этой транзакцией, — о них спрашивают человека, пока её ещё можно откатить: `[{"id", "effective_date",
/// "valid_until"}]`, срок — если он есть. Дни — только у той квоты, которую пользователь видит; `seen` он видел до действия, а после мог и перестать.
pub async fn accepted_here(conn: &mut PgConnection, access: &Access, seen: Option<&str>) -> Result<Vec<Value>, ApiError> {
    // `accepted_date` ставит `crm.accept_quote`: время начала транзакции.
    let sql = format!(
        "SELECT t.id::text, t.effective_date::text, t.valid_until::text, coalesce(t.id = $1, false) OR {} FROM crm.quote t WHERE t.accepted_date = now() ORDER BY t.id",
        Access::flag(&access.row_condition(QUOTE_OBJECT, Action::Read))
    );
    let rows: Vec<(String, Option<String>, Option<String>, bool)> =
        sqlx::query_as(sqlx::AssertSqlSafe(sql)).persistent(false).bind(seen).fetch_all(conn).await?;
    let shown = |name: &str| !access.field_hidden(QUOTE_OBJECT, name);
    let one = |(id, start, until, visible): (String, Option<String>, Option<String>, bool)| {
        let mut quote = json!({ "id": id });
        if visible && shown("effective_date") {
            quote["effective_date"] = json!(start);
        }
        if let Some(until) = until.filter(|_| visible && shown("valid_until")) {
            quote["valid_until"] = json!(until);
        }
        quote
    };
    Ok(rows.into_iter().map(one).collect())
}

/// Принимает одну квоту. Подписки меняет база, мимо пачки, поэтому их согласование проверяется здесь: закрытую не
/// меняет никто, а у согласованной правка его снимает. То же с клиентом, которому подписки принадлежат.
async fn accept_one(conn: &mut PgConnection, run: &mut Run, quote: &str) -> Result<(), ApiError> {
    let (subscriptions, account): (Vec<String>, Option<String>) = sqlx::query_as(
        "SELECT coalesce(array_agg(l.subscription_id::text ORDER BY l.subscription_id)
                             FILTER (WHERE l.subscription_id IS NOT NULL AND NOT l.is_renewal), '{}'),
                min(q.account_id::text) FILTER (WHERE l.subscription_id IS NULL OR l.is_renewal)
           FROM crm.quote_line l JOIN crm.quote q ON q.id = l.quote_id
          WHERE l.quote_id = $1 AND NOT l.is_deleted AND l.selling_model <> 'One-time'
            AND (l.change_type IS DISTINCT FROM 'No change' OR crm.line_changes_usage(l))",
    )
    .bind(quote)
    .fetch_one(&mut *conn)
    .await?;
    let obj = load_object(conn, SUBSCRIPTION_OBJECT).await?;
    // Все сразу, как и `accept_quote`: взять часть до клиента, а остальные после — верный путь к взаимоблокировке.
    sqlx::query(
        "SELECT 1 FROM crm.subscription
          WHERE id IN (SELECT subscription_id FROM crm.quote_line WHERE quote_id = $1 AND NOT is_deleted)
          ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(quote)
    .execute(&mut *conn)
    .await?;
    let created = account.map(|id| json!({ "account_id": id }));
    let places: Vec<Place> = subscriptions
        .iter()
        .map(|id| Place { id: Some(id), values: Vec::new() })
        .chain(created.iter().map(|values| Place { id: None, values: vec![values] }))
        .collect();
    let families = approvals::families(conn, run, &obj, &places).await?;
    let nobody = vec![None; families.len()];
    if let Some(error) = approvals::guard(conn, run, &obj, &families, &nobody, None).await?.into_iter().flatten().next() {
        return Err(error);
    }
    sqlx::query("SELECT crm.accept_and_bill($1)").bind(quote).execute(&mut *conn).await?;
    approvals::withdraw(conn, run, families.iter().flatten(), None).await
}

/// Основные квоты тех же сделок, которые перестанут быть основными: номер сохраняемой записи и Id квоты. `saved` —
/// прежняя шапка, если квота уже есть, и новые значения, какими их прислали: `"true"` и `1` для базы — тоже да. Снимает отметку база (`tg_quote`).
pub async fn replaced_primaries(
    conn: &mut PgConnection,
    saved: &[(Option<&Value>, &Value)],
) -> Result<Vec<(usize, String)>, ApiError> {
    let chosen: Vec<Value> = saved
        .iter()
        .enumerate()
        .filter(|(_, (old, new))| !new["is_primary"].is_null() && old.is_none_or(|old| old["is_primary"] != true))
        .map(|(n, (old, new))| {
            let deal = new.get("opportunity_id").or_else(|| old.as_ref()?.get("opportunity_id"));
            json!({ "n": n, "deal": deal, "chosen": new["is_primary"] })
        })
        .collect();
    if chosen.is_empty() {
        return Ok(Vec::new());
    }
    let rows: Vec<(i32, String)> = sqlx::query_as(
        "SELECT x.n, q.id::text FROM jsonb_to_recordset($1) AS x (n integer, deal text, chosen text)
           JOIN crm.quote q ON q.opportunity_id = x.deal AND q.is_primary AND NOT q.is_deleted
          WHERE CASE WHEN pg_input_is_valid(x.chosen, 'boolean') THEN x.chosen::boolean END
          ORDER BY q.id",
    )
    .bind(json!(chosen))
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().map(|(n, id)| (n as usize, id)).collect())
}

// ---------------------------------------------------------------------------
// POST /api/quotes/{id}/calculate, GET /api/quotes/{id}/lines, POST /api/quotes/{id}/copy
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CalculateRequest {
    /// Правки шапки.
    #[serde(default)]
    quote: Map<String, Value>,
    /// Строки: с `id` — правка, без него — новая.
    #[serde(default)]
    lines: Vec<Map<String, Value>>,
    /// Id удаляемых строк.
    #[serde(default)]
    delete: Vec<String>,
    /// Группы: с `id` — правка, без него — новая, которую строки запроса называют по `key`.
    #[serde(default)]
    groups: Vec<Map<String, Value>>,
    /// Id удаляемых групп.
    #[serde(default)]
    delete_groups: Vec<String>,
    /// Взять свежие цены из прайс-листа и для строк, которых запрос не меняет.
    #[serde(default)]
    reprice: bool,
    /// Посчитать и ничего не сохранять.
    #[serde(default)]
    preview: bool,
    /// Строки и группы, которые видел пользователь: `{Id: last_modified_date}`. Теперь они другие — отказ
    /// `lines_changed`: так повтор запроса, ответ на который потерялся, не добавит строки дважды.
    seen: Option<BTreeMap<String, String>>,
}

/// `POST /api/quotes/{id}/calculate` — правит шапку и строки квоты и считает её; всё или ничего.
///
/// Порядок: удаления строк, группы, строки, удаления групп, шапка. Шапка последняя, чтобы «дописать строку и отправить» было
/// одним запросом: правило заморозки смотрит на статус, который квота имеет к моменту записи строки.
pub async fn calculate(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<CalculateRequest>,
) -> Result<Response, ApiError> {
    if body.lines.len() > MAX_LINES || body.delete.len() > MAX_LINES {
        return Err(too_many_lines());
    }
    if body.groups.len() > MAX_GROUPS || body.delete_groups.len() > MAX_GROUPS {
        return Err(too_many_groups());
    }
    let mut groups = Vec::with_capacity(body.groups.len());
    let mut group_keys: HashMap<String, usize> = HashMap::new();
    for (index, mut values) in body.groups.into_iter().enumerate() {
        let mut text = |name: &str| match values.remove(name) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text)),
            Some(_) => Err(ApiError::bad_request("invalid_body", format!("the {name} of group {index} must be text"))),
        };
        let (id, key) = (text("id")?, text("key")?);
        if values.contains_key("quote_id") {
            return Err(ApiError::bad_request("invalid_body", "the quote of a group is the one being calculated"));
        }
        if let Some(key) = key
            && group_keys.insert(key.clone(), index).is_some()
        {
            return Err(ApiError::bad_request("invalid_body", format!("two groups have the key \"{key}\"")));
        }
        groups.push(Entry { id, body: Value::Object(values) });
    }
    if let Some((first, second)) = batch::repeated_id(&groups) {
        return Err(batch::duplicate_id(first, second));
    }
    let mut lines = Vec::with_capacity(body.lines.len());
    let mut places = Vec::with_capacity(body.lines.len());
    for (index, mut values) in body.lines.into_iter().enumerate() {
        places.push(Spot::take(&mut values, index)?);
        let line = match values.remove("id") {
            None | Some(Value::Null) => None,
            Some(Value::String(line)) => Some(line),
            Some(_) => return Err(ApiError::bad_request("invalid_body", format!("the id of line {index} must be text"))),
        };
        if values.contains_key("quote_id") {
            return Err(ApiError::bad_request("invalid_body", "the quote of a line is the one being calculated"));
        }
        lines.push(Entry { id: line, body: Value::Object(values) });
    }
    if let Some((first, second)) = batch::repeated_id(&lines) {
        return Err(batch::duplicate_id(first, second));
    }

    link_parents(&mut lines, &mut places)?;
    let changes = Changes {
        quote: body.quote,
        lines,
        places,
        delete: body.delete,
        groups,
        group_keys,
        delete_groups: body.delete_groups,
        reprice: body.reprice,
        preview: body.preview,
        seen: body.seen,
    };
    let work = if changes.preview { Work::Rehearses } else { Work::Writes };
    let mut result = working(work, run_changes(&state, &user, &zone, &id, &changes)).await;
    // Столкновение с другим запросом откатило всё: второй раз соперник обычно уже закончил.
    if matches!(&result, Err(refusal) if refusal.error.code == "conflict") {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        result = working(work, run_changes(&state, &user, &zone, &id, &changes)).await;
    }
    match result {
        Ok(answer) => Ok(Json(answer).into_response()),
        Err(Refusal { error, line: None, group: None }) => Err(error),
        Err(Refusal { error, line, group }) => {
            let mut answer = error.body();
            if let Some((number, line)) = line {
                answer["line"] = json!(number);
                answer["line_id"] = json!(line);
            }
            if let Some(group) = group {
                answer["group"] = json!(group);
            }
            Ok(crate::error::answer(error.status, answer))
        }
    }
}

/// Место строки запроса в бандле.
struct Spot {
    /// Имя новой строки в этом запросе.
    key: Option<String>,
    /// Имя или Id строки, частью которой она станет.
    parent: Option<String>,
    /// Номер новой строки, частью которой она станет.
    above: Option<usize>,
    /// Состав, который перечислил запрос; нет — добавить обычный.
    listed: Option<bundles::Listed>,
    /// Имя или Id группы.
    group: Option<String>,
    /// Имя или Id строки прошлого периода.
    continues: Option<String>,
}

impl Spot {
    fn take(values: &mut Map<String, Value>, index: usize) -> Result<Self, ApiError> {
        let mut text = |name: &str| match values.remove(name) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text)),
            Some(_) => Err(ApiError::bad_request("invalid_body", format!("the {name} of line {index} must be text"))),
        };
        let (key, parent, continues) = (text("key")?, text("parent")?, text("continues")?);
        let ungrouped = values.get("group").is_some_and(Value::is_null);
        let mut text = |name: &str| match values.remove(name) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text)),
            Some(_) => Err(ApiError::bad_request("invalid_body", format!("the {name} of line {index} must be text"))),
        };
        let group = text("group")?;
        if ungrouped {
            values.insert("quote_group_id".to_string(), Value::Null);
        }
        let listed = match values.remove("defaults") {
            None | Some(Value::Null) => None,
            Some(Value::Bool(defaults)) => Some(bundles::Listed { defaults, ..Default::default() }),
            Some(_) => return Err(ApiError::bad_request("invalid_body", format!("defaults of line {index} must be true or false"))),
        };
        Ok(Spot { key, parent, above: None, listed, group, continues })
    }
}

/// Находит строки, на которые запрос ссылается по имени, и собирает, что в них перечислено.
fn link_parents(lines: &mut [Entry], places: &mut [Spot]) -> Result<(), ApiError> {
    let mut keys: HashMap<String, usize> = HashMap::new();
    for (index, place) in places.iter().enumerate() {
        if let Some(key) = place.key.clone()
            && keys.insert(key.clone(), index).is_some()
        {
            return Err(ApiError::bad_request("invalid_body", format!("two lines have the key \"{key}\"")));
        }
    }
    for index in 0..lines.len() {
        let Some(parent) = places[index].parent.take() else { continue };
        if lines[index].id.is_some() {
            return Err(ApiError::bad_request("invalid_body", format!("line {index} already has its place: only a new line has a parent")));
        }
        let above = keys.get(&parent).copied();
        match above {
            Some(above) if lines[above].id.is_none() => {
                places[index].above = Some(above);
                let component = lines[index].body[bundles::COMPONENT].as_str().map(str::to_string);
                places[above].listed.get_or_insert_default().components.extend(component);
            }
            Some(above) => lines[index].body[bundles::PARENT] = json!(lines[above].id),
            None => lines[index].body[bundles::PARENT] = json!(parent),
        }
    }
    Ok(())
}

struct Changes {
    quote: Map<String, Value>,
    lines: Vec<Entry>,
    /// По одному на строку.
    places: Vec<Spot>,
    delete: Vec<String>,
    groups: Vec<Entry>,
    /// Имена групп запроса — их номера.
    group_keys: HashMap<String, usize>,
    delete_groups: Vec<String>,
    reprice: bool,
    preview: bool,
    seen: Option<BTreeMap<String, String>>,
}

/// Отказ расчёта; у ошибки строки — её номер в запросе и Id. Строку, добавленную пересчётом, называет
/// только Id.
struct Refusal {
    error: ApiError,
    line: Option<(Option<usize>, Option<String>)>,
    /// Номер группы в запросе.
    group: Option<usize>,
}

impl<E: Into<ApiError>> From<E> for Refusal {
    fn from(error: E) -> Self {
        Refusal { error: error.into(), line: None, group: None }
    }
}

async fn run_changes(
    state: &AppState,
    user: &CurrentUser,
    zone: &str,
    id: &str,
    changes: &Changes,
) -> Result<Value, Refusal> {
    let Changes { quote: header, delete, .. } = changes;
    let mut lines: Vec<Entry> =
        changes.lines.iter().map(|l| Entry { id: l.id.clone(), body: l.body.clone() }).collect();
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, user).await?;
    let quote = load_object(&mut tx, QUOTE_OBJECT).await?;
    let line = load_object(&mut tx, LINE_OBJECT).await?;
    let group = load_object(&mut tx, GROUP_OBJECT).await?;
    access.require(LINE_OBJECT, Action::Read)?;
    // Держит сделку и квоту: два расчёта одной квоты идут по очереди.
    let this = Entry { id: Some(id.to_string()), body: json!({}) };
    lock_deals(&mut tx, &access, QUOTE_OBJECT, std::iter::once(&this)).await?;
    require_record(&mut tx, &access, &quote, id, Action::Edit, false).await?;
    let existing: Vec<String> =
        sqlx::query_scalar("SELECT id::text FROM crm.quote_line WHERE quote_id = $1 AND NOT is_deleted ORDER BY sort_order, id")
            .bind(&id)
            .fetch_all(&mut *tx)
            .await?;
    if let Some(seen) = &changes.seen {
        // Время — тем же текстом, каким его отдаёт API.
        let now: Vec<(String, String)> = sqlx::query_as(
            "SELECT id::text, to_jsonb(last_modified_date) #>> '{}' FROM crm.quote_line WHERE quote_id = $1 AND NOT is_deleted
             UNION ALL
             SELECT id::text, to_jsonb(last_modified_date) #>> '{}' FROM crm.quote_group
              WHERE quote_id = $1 AND NOT is_deleted AND $2",
        )
        .bind(id)
        // Кому группы закрыты, тот их и не видел.
        .bind(access.can(GROUP_OBJECT, Action::Read))
        .fetch_all(&mut *tx)
        .await?;
        if now.into_iter().collect::<BTreeMap<_, _>>() != *seen {
            return Err(ApiError::conflict("lines_changed", "the lines of this quote have changed since they were read").into());
        }
    }
    let named = lines.iter().filter_map(|l| l.id.as_ref()).chain(delete);
    if let Some(stranger) = named.into_iter().find(|line| !existing.contains(line)) {
        return Err(ApiError::not_found(format!("line \"{stranger}\" not found in this quote")).into());
    }
    if let Some(both) = lines.iter().filter_map(|l| l.id.as_ref()).find(|line| delete.contains(line)) {
        return Err(ApiError::bad_request("invalid_body", format!("line \"{both}\" is both changed and deleted")).into());
    }
    let grouped: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.quote_group WHERE quote_id = $1 AND NOT is_deleted")
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
    let named = changes.groups.iter().filter_map(|group| group.id.as_ref()).chain(&changes.delete_groups);
    if let Some(stranger) = named.into_iter().find(|group| !grouped.contains(group)) {
        return Err(ApiError::not_found(format!("group \"{stranger}\" not found in this quote")).into());
    }
    let new_groups = changes.groups.iter().filter(|group| group.id.is_none()).count();
    if new_groups > 0 && grouped.len() + new_groups > MAX_GROUPS + changes.delete_groups.len() {
        return Err(too_many_groups().into());
    }
    let created = lines.iter().filter(|l| l.id.is_none()).count();
    if created > 0 && existing.len() + created > MAX_LINES + delete.len() {
        return Err(too_many_lines().into());
    }
    for entry in lines.iter_mut().filter(|l| l.id.is_none()) {
        entry.body["quote_id"] = json!(id);
    }
    let sent = lines.len();
    if changes.reprice {
        let prices: Vec<(String, String)> = sqlx::query_as(
            // Цену, срок которой вышел, сменяет та, что продаётся вместо неё сегодня.
            "SELECT l.id::text, coalesce(n.id, l.pricebook_entry_id)::text
               FROM crm.quote_line l
               JOIN crm.pricebook_entry e ON e.id = l.pricebook_entry_id
               LEFT JOIN crm.pricebook_entry n
                      ON NOT crm.is_on_sale(e) AND crm.is_on_sale(n) AND n.pricebook_id = e.pricebook_id
                     AND n.product_id = e.product_id AND n.selling_model = e.selling_model
                     AND n.billing_period IS NOT DISTINCT FROM e.billing_period
              WHERE l.quote_id = $1 AND NOT l.is_deleted ORDER BY l.sort_order, l.id",
        )
        .bind(&id)
        .fetch_all(&mut *tx)
        .await?;
        for (line, entry) in prices {
            if delete.contains(&line) {
                continue;
            }
            match lines.iter_mut().find(|l| l.id.as_deref() == Some(&line)) {
                Some(sent) => {
                    if sent.body.get("pricebook_entry_id").is_none() {
                        sent.body["pricebook_entry_id"] = json!(entry);
                    }
                }
                None => lines.push(Entry { id: Some(line), body: json!({ "pricebook_entry_id": entry }) }),
            }
        }
    }

    let mut run = Run::new(user).in_time_zone(zone);
    let options = Options { user: Some(user), reprice: changes.reprice, ..Options::all_or_none(&access) };
    // Правила состава — один раз, после всех правок строк; шапку, если правят и её, они учтут следом.
    run.held_rules += 1;
    if !delete.is_empty() {
        let results = batch::delete(&mut tx, &mut run, &line, &options, delete.clone()).await?;
        first_error(results).map_err(|(index, error)| Refusal { error, line: Some((None, delete.get(index).cloned())), group: None })?;
    }
    // Группы — до строк: новым строкам нужен их Id.
    let mut group_ids = Vec::new();
    if !changes.groups.is_empty() {
        sqlx::query("SELECT set_config('crm.leaving_groups', $1, true)")
            .bind(changes.delete_groups.len().to_string())
            .execute(&mut *tx)
            .await?;
        let mut entries = Vec::with_capacity(changes.groups.len());
        for entry in &changes.groups {
            let mut body = entry.body.clone();
            if entry.id.is_none() {
                body["quote_id"] = json!(id);
            }
            entries.push(Entry { id: entry.id.clone(), body });
        }
        let results = batch::save(&mut tx, &mut run, &group, &options, &entries).await?;
        group_ids = first_error(results).map_err(|(index, error)| Refusal { error, line: None, group: Some(index) })?;
    }
    for (entry, place) in lines.iter_mut().zip(&changes.places) {
        if let Some(name) = &place.group {
            let known = changes.group_keys.get(name).and_then(|&index| group_ids.get(index));
            entry.body["quote_group_id"] = json!(known.unwrap_or(name));
        }
    }
    let mut ids = Vec::new();
    if !lines.is_empty() {
        let known: Vec<Option<String>> = lines.iter().map(|l| l.id.clone()).collect();
        let nodes = lines
            .into_iter()
            .enumerate()
            .map(|(index, entry)| {
                let place = changes.places.get(index);
                Node { entry, parent: place.and_then(|p| p.above), listed: place.and_then(|p| p.listed.clone()) }
            })
            .collect();
        // Вместе с ценами обновляются и условия использования, которых менеджер не менял (`crm.usage_is_stale`).
        let refresh = "SELECT set_config('crm.refresh_usage', $1, true)";
        if changes.reprice {
            sqlx::query(refresh).bind("on").execute(&mut *tx).await?;
        }
        let saved = bundles::save_tree(&mut tx, &mut run, &line, &options, nodes).await.map_err(|(index, error)| Refusal {
            error,
            line: index.map(|index| ((index < sent).then_some(index), known[index].clone())),
            group: None,
        })?;
        ids = saved.into_iter().take(sent).collect();
        if changes.reprice {
            sqlx::query(refresh).bind("off").execute(&mut *tx).await?;
        }
    }
    let mut links = Map::new();
    for (place, line) in changes.places.iter().zip(&ids) {
        let Some(name) = &place.continues else { continue };
        let known = changes.places.iter().zip(&ids).find(|(other, _)| other.key.as_ref() == Some(name)).map(|(_, id)| id);
        let previous = known.unwrap_or(name);
        if known.is_none() && !existing.contains(name) {
            return Err(ApiError::not_found(format!("line \"{name}\" not found in this quote")).into());
        }
        links.insert(line.clone(), json!(previous));
    }
    if !links.is_empty() {
        sqlx::query("SELECT crm.link_periods($1)").bind(Value::Object(links)).execute(&mut *tx).await?;
    }
    if !changes.delete_groups.is_empty() {
        let results = batch::delete(&mut tx, &mut run, &group, &options, changes.delete_groups.clone()).await?;
        first_error(results).map_err(|(_, error)| error)?;
    }
    run.held_rules -= 1;
    rule(&mut tx, &mut run).await?;
    // Скидка — раньше статуса «отправлена»: с ним цены уже заморожены. Возврат в черновик их, наоборот, открывает.
    let sending = header.get("status").is_some_and(|status| status != "Draft") && DISCOUNT_FIELDS.iter().any(|f| header.contains_key(*f));
    let (status, rest): (Map<String, Value>, Map<String, Value>) =
        header.clone().into_iter().partition(|(name, _)| sending && name == "status");
    for header in [rest, status].into_iter().filter(|header| !header.is_empty()) {
        let header = Entry { id: Some(id.to_string()), body: Value::Object(header) };
        let results = batch::save(&mut tx, &mut run, &quote, &options, &[header]).await?;
        first_error(results).map_err(|(_, error)| error)?;
    }
    let mut answer = read_quote(&mut tx, &access, &quote, id).await?;
    let keys = changes.places.iter().zip(&ids).filter_map(|(place, id)| Some((place.key.clone()?, json!(id))));
    let mut keys: Map<String, Value> = keys.collect();
    for (key, &index) in &changes.group_keys {
        keys.entry(key.clone()).or_insert_with(|| json!(group_ids[index]));
    }
    answer["keys"] = Value::Object(keys);
    answer["line_ids"] = json!(ids);
    answer["group_ids"] = json!(group_ids);
    if changes.preview {
        tx.rollback().await?;
    } else {
        tx.commit().await?;
    }
    Ok(answer)
}

/// Правила состава после правок, которые их откладывали.
/// Среди квот бывают и чужие: их строки мог поправить триггер.
pub async fn rule(conn: &mut PgConnection, run: &mut Run) -> Result<(), ApiError> {
    let quotes: Vec<String> = std::mem::take(&mut run.unruled).into_iter().collect();
    if quotes.is_empty() {
        return Ok(());
    }
    let refused = configurator::settle(conn, run, &quotes, false, &[]).await?;
    refused.into_values().next().map_or(Ok(()), Err)
}

fn too_many_groups() -> ApiError {
    ApiError::bad_request("too_many_groups", format!("a quote can have at most {MAX_GROUPS} groups"))
}

fn too_many_lines() -> ApiError {
    ApiError::bad_request("too_many_lines", format!("a quote can have at most {MAX_LINES} lines"))
}

/// Id сохранённых записей либо номер и ошибка той, из-за которой упала пачка.
pub fn first_error(results: Vec<Result<batch::Done, ApiError>>) -> Result<Vec<String>, (usize, ApiError)> {
    let mut ids = Vec::with_capacity(results.len());
    let mut other = None;
    for (index, result) in results.into_iter().enumerate() {
        match result {
            Ok(done) => ids.push(done.id),
            // Остальные записи пачки отвечают лишь, что их откатила чужая ошибка.
            Err(error) if error.code != batch::ROLLED_BACK => return Err((index, error)),
            Err(error) => other = other.or(Some((index, error))),
        }
    }
    other.map_or(Ok(ids), Err)
}

/// Открыты ли пользователю поля, чьи цены называют шаги объяснения; прайсовую и чистую цену и скидку вызывающий проверяет
/// сам. Шаг незнакомого вида закрывает объяснение: что он называет, неизвестно.
pub fn shown_steps(access: &Access, steps: &Value) -> bool {
    let derived = ["derived_percent", "derived_base"].iter().any(|field| access.field_hidden(LINE_OBJECT, field));
    let given = |object: &str| {
        access.can(object, Action::Read) && !DISCOUNT_FIELDS.iter().chain(&["discount_given"]).any(|field| access.field_hidden(object, field))
    };
    steps.as_array().into_iter().flatten().all(|step| match StepKind::deserialize(&step["kind"]) {
        _ if derived && step.get("base").is_some() => false,
        Err(_) => false,
        Ok(StepKind::QuoteDiscount) => given(QUOTE_OBJECT),
        Ok(StepKind::GroupDiscount) => given(GROUP_OBJECT),
        Ok(StepKind::Floor) => !access.field_hidden(LINE_OBJECT, "floor_price"),
        Ok(StepKind::Contracted) => !access.field_hidden(LINE_OBJECT, "contracted_price"),
        Ok(StepKind::Subscription) => !access.field_hidden(LINE_OBJECT, "prior_price"),
        Ok(StepKind::FirstPurchase) => {
            access.can(SUBSCRIPTION_OBJECT, Action::Read) && !access.field_hidden(SUBSCRIPTION_OBJECT, "list_price")
        }
        Ok(StepKind::List | StepKind::Rule | StepKind::ManualDiscount | StepKind::AddedUnits | StepKind::Included) => true,
    })
}

/// Что CRM сама записала о неполном и невозможном — на языке пользователя.
fn problems(record: &mut Value, authored: &[String]) {
    for field in ["discount_error", "rule_error", "bundle_error", "configuration_error", "price_error"] {
        language::put(record, field, |text| language::problems(text, authored));
    }
}

/// Квота глазами пользователя: шапка, строки по порядку, шаги цен по Id строки.
pub(crate) async fn read_quote(conn: &mut PgConnection, access: &Access, quote: &ObjectMeta, id: &str) -> Result<Value, ApiError> {
    let sql = format!("SELECT {} FROM {} t WHERE t.id = $1", access.record_json(QUOTE_OBJECT), quote.view());
    let mut header: Option<Value> =
        sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_optional(&mut *conn).await?;
    let authored = configurator::authored(conn).await?;
    header.iter_mut().for_each(|header| problems(header, &authored));
    // Шаги показывают прайсовую цену и скидку: кому закрыто хоть одно из этих полей, тому закрыты и они.
    let open = !["list_price", "contracted_price", "unit_price", "discount_percent", "discount_amount"]
        .iter()
        .any(|field| access.field_hidden(LINE_OBJECT, field));
    let sql = format!(
        "SELECT {}, CASE WHEN $2 THEN p.steps END, coalesce(crm.is_on_sale(e), false), t.id::text, t.parent_line_id::text
           FROM crm.v_quote_line t
           LEFT JOIN crm.quote_line_pricing p ON p.line_id = t.id
           LEFT JOIN crm.pricebook_entry e ON e.id = t.pricebook_entry_id
          WHERE t.quote_id = $1 ORDER BY t.sort_order, t.id",
        access.record_json(LINE_OBJECT)
    );
    let rows: Vec<(Value, Option<Value>, bool, String, Option<String>)> =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(id).bind(open).fetch_all(&mut *conn).await?;
    let mut lines = Vec::with_capacity(rows.len());
    let mut pricing = Map::new();
    let mut withdrawn = Vec::new();
    let rows = bundles::in_tree_order(rows, |(_, _, _, id, parent)| (id.clone(), parent.clone()));
    let mut products: Vec<(String, Option<String>)> = Vec::new();
    for (mut line, steps, sold, _, _) in rows {
        problems(&mut line, &authored);
        products.extend(line["product_id"].as_str().map(|product| {
            (product.to_string(), line[bundles::COMPONENT].as_str().map(str::to_string))
        }));
        if !sold {
            withdrawn.push(line["id"].clone());
        }
        if let (Some(id), Some(mut steps)) = (line["id"].as_str(), steps.filter(|steps| shown_steps(access, steps))) {
            steps.as_array_mut().into_iter().flatten().for_each(|step| language::put(step, "label", language::message));
            pricing.insert(id.to_string(), steps);
        }
        lines.push(line);
    }
    let mut classes = json!({});
    if !access.field_hidden(LINE_OBJECT, attributes::FIELD) {
        let lines: Vec<(&str, Option<&str>)> = products.iter().map(|(product, part)| (product.as_str(), part.as_deref())).collect();
        classes = attributes::classes(conn, &lines).await?;
    }
    let sold: Vec<&str> = products.iter().map(|(product, _)| product.as_str()).collect();
    let pricebook: Option<String> =
        sqlx::query_scalar("SELECT pricebook_id::text FROM crm.quote WHERE id = $1").bind(id).fetch_optional(&mut *conn).await?;
    let offers = bundles::offers(conn, access, &sold, pricebook.as_deref()).await?;
    let rules = configurator::shown(conn, access, id).await?;
    let usage = crate::usage::of_quote(conn, access, id).await?;
    let mut groups: Vec<Value> = if access.can(GROUP_OBJECT, Action::Read) {
        let sql = format!(
            "SELECT {} FROM crm.v_quote_group t WHERE t.quote_id = $1 ORDER BY t.sort_order, t.id",
            access.record_json(GROUP_OBJECT)
        );
        sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_all(&mut *conn).await?
    } else {
        Vec::new()
    };
    groups.iter_mut().for_each(|group| problems(group, &authored));
    Ok(json!({ "quote": header, "groups": groups, "lines": lines, "pricing": pricing, "withdrawn": withdrawn, "classes": classes, "bundles": offers, "rules": rules, "usage": usage }))
}

/// `GET /api/quotes/{id}/lines` — квота, её строки и объяснение цен, как в ответе расчёта.
pub async fn lines(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    // Ответ собирают восемь запросов, и двух сохранений он смешать не должен.
    let mut tx = begin_snapshot(&state.db, &user.id, QUOTE_TABLES).await?;
    let access = Access::load(&mut tx, &user).await?;
    let quote = load_object(&mut tx, QUOTE_OBJECT).await?;
    access.require(LINE_OBJECT, Action::Read)?;
    require_visible(&mut tx, &access, &quote, &id, Action::Read).await?;
    Ok(Json(read_quote(&mut tx, &access, &quote, &id).await?))
}

/// Блокирует сделки, которых коснётся сохранение квот, их строк или продуктов сделки, — раньше самих
/// записей и по порядку Id. Берутся только видимые: чужую сделку пользователь не держит.
pub async fn lock_deals<'e>(
    conn: &mut PgConnection,
    access: &Access,
    object: &str,
    entries: impl Iterator<Item = &'e Entry>,
) -> Result<(), ApiError> {
    // Где найти сделку по Id записи и по ссылке новой.
    let (own, link, by_link) = match object {
        "opportunity" => ("SELECT unnest($1::text[])", "id", "SELECT unnest($2::text[])"),
        QUOTE_OBJECT => ("SELECT opportunity_id FROM crm.quote WHERE id = ANY ($1)", "opportunity_id", "SELECT unnest($2::text[])"),
        LINE_OBJECT => (
            "SELECT q.opportunity_id FROM crm.quote_line l JOIN crm.quote q ON q.id = l.quote_id WHERE l.id = ANY ($1)",
            "quote_id",
            "SELECT opportunity_id FROM crm.quote WHERE id = ANY ($2)",
        ),
        GROUP_OBJECT => (
            "SELECT q.opportunity_id FROM crm.quote_group g JOIN crm.quote q ON q.id = g.quote_id WHERE g.id = ANY ($1)",
            "quote_id",
            "SELECT opportunity_id FROM crm.quote WHERE id = ANY ($2)",
        ),
        "opportunity_product" => (
            "SELECT opportunity_id FROM crm.opportunity_product WHERE id = ANY ($1)",
            "opportunity_id",
            "SELECT unnest($2::text[])",
        ),
        _ => return Ok(()),
    };
    let (mut ids, mut links) = (Vec::new(), Vec::new());
    for entry in entries {
        ids.extend(entry.id.as_deref().filter(|id| is_record_id(id)));
        links.extend(entry.body.get(link).and_then(Value::as_str).filter(|id| is_record_id(id)));
    }
    let sql = format!(
        "SELECT 1 FROM crm.opportunity t WHERE t.id IN ({own} UNION {by_link}) AND NOT t.is_deleted AND {}
          ORDER BY t.id FOR NO KEY UPDATE OF t",
        access.row_condition("opportunity", Action::Read)
    );
    sqlx::query(AssertSqlSafe(sql)).persistent(false).bind(ids).bind(links).execute(conn).await?;
    Ok(())
}

/// Id записей, на которые ссылаются эти записи и которые пользователь видит.
async fn visible_links(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    records: &[Value],
) -> Result<HashSet<String>, ApiError> {
    let mut visible = HashSet::new();
    for field in &obj.fields {
        let Some(object) = &field.references else { continue };
        let ids: Vec<&str> = records.iter().filter_map(|r| r.get(&field.name)?.as_str()).collect();
        if ids.is_empty() {
            continue;
        }
        let sql = format!(
            "SELECT t.id::text FROM crm.{} t WHERE t.id = ANY ($1) AND NOT t.is_deleted AND {}",
            quote_ident(object),
            access.row_condition(object, Action::Read)
        );
        let found: Vec<String> =
            sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(ids).fetch_all(&mut *conn).await?;
        visible.extend(found);
    }
    Ok(visible)
}

/// `POST /api/quotes/{id}/copy` — новая квота той же сделки с теми же строками и прежними ценами: в
/// черновике и не основная. Всё, от чего зависит цена, переносится и закрытым для пользователя: иначе
/// сумма молча стала бы другой. Остальное — только то, что он мог бы заполнить сам, чтобы с копией не
/// ушла, например, чужая отметка о согласовании.
pub async fn copy(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let quote = load_object(&mut tx, QUOTE_OBJECT).await?;
    let line = load_object(&mut tx, LINE_OBJECT).await?;
    access.require(LINE_OBJECT, Action::Read)?;
    let this = Entry { id: Some(id.clone()), body: json!({}) };
    lock_deals(&mut tx, &access, QUOTE_OBJECT, std::iter::once(&this)).await?;
    require_record(&mut tx, &access, &quote, &id, Action::Read, false).await?;
    let source = raw_record(&mut tx, &quote, &id).await?.unwrap_or_default();
    let old: Vec<Value> = sqlx::query_scalar(
        "SELECT to_jsonb(t) FROM crm.v_quote_line t WHERE t.quote_id = $1 ORDER BY t.sort_order, t.id",
    )
    .bind(&id)
    .fetch_all(&mut *tx)
    .await?;
    let gone: Option<String> = sqlx::query_scalar(
        "SELECT l.name FROM crm.quote_line l JOIN crm.pricebook_entry e ON e.id = l.pricebook_entry_id
          WHERE l.quote_id = $1 AND NOT l.is_deleted AND e.is_deleted ORDER BY l.sort_order LIMIT 1",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(name) = gone {
        let text = format!("the price of line {name} was deleted from the price book: this quote cannot be copied");
        return Err(ApiError::conflict("price_deleted", text));
    }
    // Продление сверяют с докупленным по дате строки, а у копии она новая.
    let bought: Option<(String, Option<String>)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT l.name, CASE WHEN {} THEN t.name END FROM crm.quote_line l
           JOIN crm.subscription t ON t.parent_subscription_id = l.subscription_id AND NOT t.is_deleted AND t.status = 'Active'
                AND t.created_date > l.created_date
          WHERE l.quote_id = $1 AND NOT l.is_deleted AND l.is_renewal
            AND NOT EXISTS (SELECT 1 FROM crm.quote_line WHERE quote_id = $1 AND subscription_id = t.id AND NOT is_deleted)
          ORDER BY l.sort_order, t.name LIMIT 1",
        access.row_condition(SUBSCRIPTION_OBJECT, Action::Read)
    )))
    .persistent(false)
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some((line, component)) = bought {
        let component = component.map(|name| format!("component {name}")).unwrap_or_else(|| "a component".to_string());
        let text = format!("line {line}: {component} was bought after this quote was made: renew the subscription again");
        return Err(ApiError::conflict("subscription_changed", text));
    }
    let mut visible = visible_links(&mut tx, &access, &quote, std::slice::from_ref(&source)).await?;
    visible.extend(visible_links(&mut tx, &access, &line, &old).await?);
    let copied = |obj: &ObjectMeta, record: &Value, except: &[&str], given: &[&str]| -> Map<String, Value> {
        obj.fields
            .iter()
            // Свой ключ у каждой записи один.
            .filter(|f| !f.read_only && !f.external_id && !except.contains(&f.name.as_str()))
            .filter(|f| given.contains(&f.name.as_str()) || access.field_writable(&obj.name, &f.name, Saving::New))
            .filter_map(|f| {
                let value = record.get(&f.name).filter(|v| !v.is_null())?;
                // Ссылку на запись, которой пользователь не видит, он бы не поставил.
                let link = f.references.is_some() && f.field_type != "masterdetail" && !given.contains(&f.name.as_str());
                (!link || value.as_str().is_some_and(|id| visible.contains(id))).then(|| (f.name.clone(), value.clone()))
            })
            .collect()
    };
    let mut run = Run::new(&user).in_time_zone(&zone);
    // Клиент и прайс-лист — от исходной квоты, даже если их записи пользователю не видны.
    let rules = price_rules::active(&mut tx, &mut run).await?;
    let mut from_quote = vec!["account_id", "pricebook_id", "effective_date"];
    from_quote.extend(DISCOUNT_FIELDS);
    from_quote.extend(rules.quote_fields.iter().map(String::as_str));
    let mut from_line = PRICED_BY.to_vec();
    from_line.push(bundles::COMPONENT);
    from_line.extend(crate::usage::TERMS.map(|(field, _)| field));
    from_line.extend(rules.line_fields.iter().map(String::as_str));
    let options = Options { user: Some(&user), given: &from_quote, ..Options::all_or_none(&access) };
    let mut header = copied(&quote, &source, &["status", "is_primary", "name"], &from_quote);
    // Прошедший срок сделал бы и новую квоту просроченной. Поле, от которого зависит цена, остаётся каким было.
    if !from_quote.contains(&"valid_until") {
        // Обязательное поле пустым не оставить.
        let passed: Option<bool> = sqlx::query_scalar(
            "SELECT valid_until < crm.local_date(now())
                    AND NOT (SELECT is_required FROM crm.field WHERE object_rel = 'crm.quote'::regclass AND column_name = 'valid_until')
               FROM crm.quote WHERE id = $1",
        )
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
        if passed == Some(true) {
            header.remove("valid_until");
        }
    }
    let header = Value::Object(header);
    let results = batch::save(&mut tx, &mut run, &quote, &options, &[Entry { id: None, body: header }]).await?;
    let made = first_error(results).map_err(|(_, error)| error)?.swap_remove(0);
    if source["effective_date"].is_null() {
        // Новой квоте день начала ставит база, а у исходной он — день принятия.
        sqlx::query("UPDATE crm.quote SET effective_date = NULL WHERE id = $1").bind(&made).execute(&mut *tx).await?;
    }
    let group = load_object(&mut tx, GROUP_OBJECT).await?;
    let old_groups: Vec<Value> =
        sqlx::query_scalar("SELECT to_jsonb(t) FROM crm.v_quote_group t WHERE t.quote_id = $1 ORDER BY t.sort_order, t.id")
            .bind(&id)
            .fetch_all(&mut *tx)
            .await?;
    let mut groups = Map::new();
    if !old_groups.is_empty() {
        let mut from_group = vec!["name", "sort_order", "start_date", "end_date", "quote_id"];
        from_group.extend(DISCOUNT_FIELDS);
        let entries: Vec<Entry> = old_groups
            .iter()
            .map(|record| {
                let mut body = copied(&group, record, &["quote_id"], &from_group);
                body.insert("quote_id".to_string(), json!(made));
                Entry { id: None, body: Value::Object(body) }
            })
            .collect();
        // Копию составляет сервер, поэтому права на сами группы не спрашивает: без них сумма стала бы другой.
        let system = run.system_access(&mut tx).await?;
        let options = Options { user: Some(&user), given: &from_group, ..Options::all_or_none(&system) };
        let results = batch::save(&mut tx, &mut run, &group, &options, &entries).await?;
        let ids = first_error(results).map_err(|(_, error)| error)?;
        groups = old_groups.iter().zip(ids).filter_map(|(old, new)| Some((old["id"].as_str()?.to_string(), json!(new)))).collect();
    }
    let origins: Vec<String> = old.iter().filter_map(|l| l["id"].as_str()).map(str::to_string).collect();
    let nodes: Vec<Node> = old
        .iter()
        .map(|record| {
            let mut body = copied(&line, record, &["name", "quote_id", bundles::PARENT], &from_line);
            body.insert("quote_id".to_string(), json!(made));
            if let Some(group) = record["quote_group_id"].as_str().and_then(|group| groups.get(group)) {
                body.insert("quote_group_id".to_string(), group.clone());
            }
            let parent = record[bundles::PARENT].as_str().and_then(|id| origins.iter().position(|origin| origin == id));
            Node { entry: Entry { id: None, body: Value::Object(body) }, parent, listed: None }
        })
        .collect();
    from_line.push(bundles::PARENT);
    let mut copies = Map::new();
    if !nodes.is_empty() {
        let options = Options { copy_of: &origins, given: &from_line, expand: Expand::Nothing, ..options };
        // Копия дословна: правила её не меняют, но помнит она то же, что исходная.
        run.held_rules += 1;
        let made_lines = bundles::save_tree(&mut tx, &mut run, &line, &options, nodes).await.map_err(|(_, error)| error)?;
        let lines: Vec<(&str, &str)> = origins.iter().map(String::as_str).zip(made_lines.iter().map(String::as_str)).collect();
        configurator::carry(&mut tx, &id, &made, &lines, &groups).await?;
        copies = lines.iter().map(|(old, new)| (old.to_string(), json!(new))).collect();
        sqlx::query("SELECT crm.carry_sources($1)").bind(Value::Object(copies.clone())).execute(&mut *tx).await?;
        sqlx::query("SELECT crm.carry_usage($1)").bind(Value::Object(copies.clone())).execute(&mut *tx).await?;
    }
    sqlx::query("SELECT crm.carry_groups($1, $2, $3, $4)")
        .bind(&id)
        .bind(&made)
        .bind(Value::Object(groups))
        .bind(Value::Object(copies))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "id": made })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shares(wanted: &str, lines: &[(&str, &str)]) -> Vec<String> {
        let number = |text: &str| text.parse::<Decimal>().unwrap();
        let lines: Vec<(Decimal, Decimal)> = lines.iter().map(|(weight, most)| (number(weight), number(most))).collect();
        split(number(wanted), &lines).iter().map(|share| format!("{share:.2}")).collect()
    }

    #[test]
    fn a_discount_is_split_to_the_cent() {
        assert_eq!(shares("100", &[("1", "100"), ("1", "100"), ("1", "100")]), ["33.34", "33.33", "33.33"]);
        assert_eq!(shares("41", &[("2000", "2000"), ("50", "50")]), ["40.00", "1.00"]);
        assert_eq!(shares("0.01", &[("10", "10"), ("30", "30")]), ["0.00", "0.01"]);
        // Чего не взяла дешёвая строка, берут остальные; больше всех вместе не взять.
        assert_eq!(shares("100", &[("1", "10"), ("1", "100"), ("1", "50")]), ["10.00", "45.00", "45.00"]);
        assert_eq!(shares("100", &[("1", "10"), ("5", "20")]), ["10.00", "20.00"]);
        // Копейке не место у строки, которая уже на границе.
        assert_eq!(shares("20.01", &[("100", "10"), ("50", "10.01")]), ["10.00", "10.01"]);
        assert_eq!(shares("5", &[("0", "10"), ("1", "0")]), ["0.00", "0.00"]);
        assert_eq!(shares("5", &[]), Vec::<String>::new());
        // Суммы у предела колонки.
        let huge = "9999999999999999.99";
        assert_eq!(shares(huge, &[(huge, huge), (huge, huge)]), ["5000000000000000.00", "4999999999999999.99"]);
    }
}
