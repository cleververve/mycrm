//! Домашняя страница (MC-47, `docs/home-page.md`): шаблон, секции и вкладки, как у формы записи ([`crate::layouts`]), но в
//! секциях вместо полей — графики сохранённых отчётов ([`crate::reports`]).
//!
//! Страница одна на всех, настраивает её администратор; пока её нет, приложение открывается списком первого объекта.
//! График считает клиент как отчёт, от имени смотрящего. Показываются только общие отчёты и только те, что смотрящему
//! доступны: остальное, как и закрытые поля на форме записи, ему не показывается вовсе.

use std::collections::{BTreeMap, HashMap, HashSet};

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::access::Access;
use crate::auth::CurrentUser;
use crate::dashboards::{MAX_ITEMS, parse_goal};
use crate::error::{ApiError, ApiJson};
use crate::layouts::{check_tab_set, invalid, section_label, tab_label, template_regions};
use crate::{AppState, begin_as, reports};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HomeBody {
    page: Page,
}

/// Страница: такой она приходит, хранится и, с отчётами, отдаётся.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Page {
    template: String,
    #[serde(default)]
    regions: BTreeMap<String, Vec<Block>>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Block {
    Section(Section),
    Tabs(Tabs),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Section {
    label: String,
    /// Во сколько колонок стоят графики на широком экране.
    columns: u8,
    charts: Vec<Chart>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Chart {
    report_id: String,
    /// Цель показателя, число текстом: показывается у отчёта из одного числа.
    #[serde(default)]
    goal: Option<String>,
    /// Отчёт глазами пользователя; только в ответе.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    report: Option<Value>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Tabs {
    /// Вкладка, открытая, пока не выбрана другая; без неё — первая.
    #[serde(default)]
    default: Option<String>,
    tabs: Vec<Tab>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Tab {
    id: String,
    label: String,
    blocks: Vec<Block>,
}

/// Секции блоков по порядку, и во вкладках тоже.
fn sections(blocks: &mut [Block]) -> Vec<&mut Section> {
    let mut found = Vec::new();
    for block in blocks {
        match block {
            Block::Section(section) => found.push(section),
            Block::Tabs(set) => found.extend(set.tabs.iter_mut().flat_map(|tab| sections(&mut tab.blocks))),
        }
    }
    found
}

impl Page {
    fn charts(&mut self) -> impl Iterator<Item = &mut Chart> {
        self.regions.values_mut().flat_map(|blocks| sections(blocks)).flat_map(|section| section.charts.iter_mut())
    }

    /// Оставляет графики, для которых `keep` истинно.
    fn retain(&mut self, keep: impl Fn(&Chart) -> bool) {
        for section in self.regions.values_mut().flat_map(|blocks| sections(blocks)) {
            section.charts.retain(&keep);
        }
    }

    /// Убирает пустые секции, вкладки и наборы; `false` — на странице ничего не осталось.
    fn prune(&mut self) -> bool {
        fn full(block: &mut Block) -> bool {
            match block {
                Block::Section(section) => !section.charts.is_empty(),
                Block::Tabs(set) => {
                    set.tabs.retain_mut(|tab| {
                        tab.blocks.retain_mut(full);
                        !tab.blocks.is_empty()
                    });
                    if !set.tabs.iter().any(|tab| Some(&tab.id) == set.default.as_ref()) {
                        set.default = None;
                    }
                    !set.tabs.is_empty()
                }
            }
        }
        for blocks in self.regions.values_mut() {
            blocks.retain_mut(full);
        }
        self.regions.values().any(|blocks| !blocks.is_empty())
    }
}

/// Проверка страницы: что на ней уже встретилось, по порядку обхода.
#[derive(Default)]
struct PageCheck {
    sections: usize,
    tab_sets: usize,
    tab_ids: HashSet<String>,
    reports: HashSet<String>,
}

impl PageCheck {
    /// Проверяет страницу и приводит её к виду, в котором она хранится; отчёты проверяет [`check_reports`].
    fn page(&mut self, page: &mut Page) -> Result<(), ApiError> {
        let regions = template_regions(&page.template, page.regions.keys())?;
        if page.regions.values().all(Vec::is_empty) {
            return Err(invalid("a home page has at least one block"));
        }
        for region in regions {
            for block in page.regions.entry(region.to_string()).or_default() {
                match block {
                    Block::Section(section) => self.section(section)?,
                    Block::Tabs(set) => self.tabs(set)?,
                }
            }
        }
        Ok(())
    }

    fn section(&mut self, section: &mut Section) -> Result<(), ApiError> {
        self.sections += 1;
        section.label = section_label(&section.label, section.columns, self.sections)?.to_string();
        for chart in &mut section.charts {
            if !self.reports.insert(chart.report_id.clone()) {
                return Err(invalid("a report is on the home page twice").with_field(&chart.report_id));
            }
            if self.reports.len() > MAX_ITEMS {
                return Err(invalid(format!("a home page has at most {MAX_ITEMS} charts")));
            }
            if let Some(goal) = &mut chart.goal {
                let number = parse_goal(goal).ok_or_else(|| {
                    invalid("the goal must be a number greater than 0 with at most 28 digits").with_field(&chart.report_id)
                })?;
                *goal = number.to_string();
            }
        }
        Ok(())
    }

    fn tabs(&mut self, set: &mut Tabs) -> Result<(), ApiError> {
        self.tab_sets += 1;
        let ids: Vec<&str> = set.tabs.iter().map(|tab| tab.id.as_str()).collect();
        check_tab_set(self.tab_sets, &ids, set.default.as_deref())?;
        for tab in &mut set.tabs {
            tab.label = tab_label(&tab.id, &tab.label, &mut self.tab_ids)?.to_string();
            if tab.blocks.is_empty() {
                return Err(invalid(format!("tab \"{}\" has no sections", tab.label)));
            }
            for block in &mut tab.blocks {
                match block {
                    Block::Section(section) => self.section(section)?,
                    Block::Tabs(_) => return Err(invalid("a set of tabs cannot be placed on a tab")),
                }
            }
        }
        Ok(())
    }
}

async fn stored(conn: &mut PgConnection) -> Result<Option<Page>, ApiError> {
    let page: Option<sqlx::types::Json<Page>> =
        sqlx::query_scalar("SELECT page FROM crm.home_page").fetch_optional(conn).await?;
    Ok(page.map(|page| page.0))
}

/// Ставит к графикам отчёты, какими их видит пользователь; графики удалённых отчётов уходят.
async fn with_reports(conn: &mut PgConnection, user: &CurrentUser, page: &mut Page) -> Result<(), ApiError> {
    let ids: Vec<String> = page.charts().map(|chart| chart.report_id.clone()).collect();
    let existing: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.report WHERE id::text = ANY($1)")
        .bind(&ids)
        .fetch_all(&mut *conn)
        .await?;
    let access = Access::load(&mut *conn, user).await?;
    let mut seen = HashMap::new();
    for id in existing {
        let report = reports::visible(&mut *conn, user, &access, &id).await?;
        seen.insert(id, report.unwrap_or(Value::Null));
    }
    for chart in page.charts() {
        chart.report = seen.remove(&chart.report_id);
    }
    page.retain(|chart| chart.report.is_some());
    Ok(())
}

/// Графики — только общих отчётов: личный отчёт администратора другим не показать. Отчёт, который уже стоит на странице
/// и перестал быть общим, сохранению не мешает: иначе не изменить и остального.
async fn check_reports(conn: &mut PgConnection, user: &CurrentUser, page: &mut Page) -> Result<(), ApiError> {
    let mut standing = HashSet::new();
    if let Some(mut before) = stored(&mut *conn).await? {
        standing.extend(before.charts().map(|chart| chart.report_id.clone()));
    }
    let access = Access::load(&mut *conn, user).await?;
    for chart in page.charts() {
        if standing.contains(&chart.report_id) {
            continue;
        }
        let Some(report) = reports::visible(&mut *conn, user, &access, &chart.report_id).await? else {
            return Err(invalid("a report on the home page is not available").with_field(&chart.report_id));
        };
        if report["shared"] != true {
            let label = report["label"].as_str().unwrap_or_default();
            return Err(invalid(format!("report \"{label}\" is personal: share it first")).with_field(&chart.report_id));
        }
    }
    Ok(())
}

/// `GET /api/home` — страница глазами пользователя; `null` — не настроена или ничего на ней ему не доступно.
pub async fn get(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let mut page = stored(&mut tx).await?;
    if let Some(page) = &mut page {
        with_reports(&mut tx, &user, page).await?;
        page.retain(|chart| {
            chart.report.as_ref().is_some_and(|report| report["shared"] == true && report["available"] == true)
        });
    }
    tx.commit().await?;
    let shown = page.and_then(|mut page| page.prune().then_some(page));
    Ok(Json(json!({ "page": shown })))
}

/// Страница для редактора: со всеми графиками, и с теми, которые никому не видны.
async fn find(conn: &mut PgConnection, user: &CurrentUser) -> Result<Value, ApiError> {
    let Some(mut page) = stored(&mut *conn).await? else { return Ok(json!({ "home": null })) };
    with_reports(&mut *conn, user, &mut page).await?;
    let mut home: Value = sqlx::query_scalar(
        "SELECT jsonb_build_object(
                    'last_modified_date', h.last_modified_date,
                    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = h.last_modified_by_id))
           FROM crm.home_page h",
    )
    .fetch_one(conn)
    .await?;
    home["page"] = json!(page);
    Ok(json!({ "home": home }))
}

/// `GET /api/home/setup` — страница, какой её настроил администратор; `null` — не настроена.
pub async fn setup(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let home = find(&mut tx, &user).await?;
    tx.commit().await?;
    Ok(Json(home))
}

/// `PUT /api/home/setup` — заменяет страницу целиком.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(HomeBody { mut page }): ApiJson<HomeBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    PageCheck::default().page(&mut page)?;
    check_reports(&mut tx, &user, &mut page).await?;
    sqlx::query(
        "INSERT INTO crm.home_page (page, last_modified_by_id) VALUES ($1, $2)
         ON CONFLICT (id) DO UPDATE
            SET page = excluded.page, last_modified_by_id = excluded.last_modified_by_id, last_modified_date = now()",
    )
    .bind(sqlx::types::Json(&page))
    .bind(&user.id)
    .execute(&mut *tx)
    .await?;
    let home = find(&mut tx, &user).await?;
    tx.commit().await?;
    Ok(Json(home))
}

/// `DELETE /api/home/setup` — домашней страницы снова нет.
pub async fn delete(State(state): State<AppState>, user: CurrentUser) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    sqlx::query("DELETE FROM crm.home_page").execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
