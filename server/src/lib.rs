//! HTTP API mycrm поверх схемы `crm` в PostgreSQL.
//!
//! Вся работа с записями идёт через модуль [`records`], а пишет их пакетное
//! сохранение [`batch`] — единственное место, где сервер пишет данные объектов, и
//! оттуда же вызываются пользовательские триггеры (модуль [`triggers`], движок
//! скриптов — [`script`]). Права на
//! объекты и записи — модуль [`access`]; база их не проверяет.

pub mod access;
pub mod accounting;
pub mod action_plan_templates;
pub mod action_plans;
pub mod activities;
mod after_write;
pub mod approval_processes;
pub mod approvals;
pub mod apps;
mod attempts;
pub mod attributes;
pub mod auth;
pub mod backups;
pub mod batch;
mod before_flows;
pub mod billing;
pub mod board;
pub mod bundles;
pub mod by_key;
pub mod channels;
pub mod compress;
pub mod condition_logic;
pub mod config_rules;
pub mod configurator;
pub mod counts;
pub mod currencies;
pub mod dashboards;
pub mod embedded_flows;
pub mod error;
pub mod groups;
pub mod filter;
mod flow_condition;
pub mod flow_worker;
mod flow_steps;
pub mod flowman;
pub mod flows;
pub mod forecast;
pub mod formula;
pub mod health;
pub mod history;
pub mod home;
pub mod import;
pub mod invoice_email;
pub mod language;
pub mod layouts;
pub mod leads;
pub mod limits;
pub mod mail;
pub mod meta;
pub mod orders;
pub mod phone;
pub mod picklists;
pub mod price_procedures;
pub mod price_rules;
pub mod pricing;
pub mod print;
pub mod quote_templates;
pub mod quotes;
pub mod records;
pub mod record_flows;
pub mod recycle_bin;
pub mod reminders;
pub mod reports;
pub mod request_log;
pub mod role_assignments;
pub mod rules;
pub mod script;
pub mod search;
pub mod seats;
mod sets;
pub mod shares;
pub mod source;
pub mod subscriptions;
pub mod timeline;
pub mod tokens;
pub mod translations;
pub mod triggers;
pub mod usage;
pub mod user_roles;
pub mod values;
pub mod views;
pub mod web;

use axum::Router;
use axum::extract::DefaultBodyLimit;
use axum::routing::{delete, get, patch, post, put};
use sqlx::migrate::Migrator;
use sqlx::PgPool;

use crate::error::ApiError;
use crate::seats::Tx;

/// Миграции из каталога `migrations/` в корне проекта.
pub static MIGRATOR: Migrator = sqlx::migrate!("../migrations");

#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    /// Ставить cookie сессии с признаком `Secure` (только по HTTPS).
    /// Выключается лишь для работы по обычному HTTP, например при разработке.
    pub secure_cookies: bool,
    /// Сколько времени есть у триггеров одной пачки; у работающего сервера — [`triggers::TIME_LIMIT`].
    pub trigger_time: std::time::Duration,
    /// Исполняемый файл сервера: им же печатают документы ([`print`]).
    pub printer: std::path::PathBuf,
    /// Папка ежедневных копий базы; `None` — за ними не следят ([`backups`]).
    pub backups: Option<std::path::PathBuf>,
    /// Почтовый сервер, через который уходят счета.
    pub mail: mail::Mail,
    pub flowman: flowman::Flowman,
    /// Сколько запросов пишут разом ([`seats`]).
    pub seats: seats::Seats,
    /// Сроки запросов, которые только читают или правят поля и объекты; прочие — у соединений пула ([`limits::Limits::connect`]).
    pub limits: limits::Limits,
    pub health: health::Health,
}

pub fn app(state: AppState) -> Router {
    let texts = language::Cache::default();
    Router::new()
        .route("/api/objects", get(meta::list_objects).post(meta::create_object))
        .route(
            "/api/objects/{object}",
            get(meta::describe_object).patch(meta::update_object).delete(meta::delete_object),
        )
        .route("/api/objects/{object}/usage", get(meta::object_usage))
        .route("/api/objects/{object}/fields", post(meta::create_field))
        .route(
            "/api/objects/{object}/fields/{field}",
            patch(meta::update_field).delete(meta::delete_field),
        )
        .route("/api/objects/{object}/fields/{field}/usage", get(meta::field_usage))
        .route("/api/objects/{object}/formula-check", post(meta::check_formula))
        .route("/api/objects/{object}/roles", get(access::list_object_roles))
        .route(
            "/api/objects/{object}/fields/{field}/access",
            get(access::get_field_access).put(access::change_field_access),
        )
        .route(
            "/api/objects/{object}/fields/{field}/picklist-values",
            put(meta::replace_picklist_values),
        )
        .route("/api/objects/{object}/sharing", put(access::set_sharing))
        .route("/api/objects/{object}/owner", post(access::add_owner))
        .route("/api/objects/{object}/shares", get(shares::of_object))
        .route("/api/roles/{id}/permissions", get(access::get_permissions).put(access::change_permissions))
        .route("/api/objects/{object}/timeline", get(timeline::describe))
        .route("/api/objects/{object}/timeline/filter", put(timeline::save_filter).delete(timeline::delete_filter))
        .route("/api/objects/{object}/triggers", get(triggers::list).post(triggers::create))
        .route("/api/objects/{object}/triggers/test", post(triggers::test))
        .route("/api/objects/{object}/triggers/{id}", put(triggers::replace).delete(triggers::delete))
        .route(
            "/api/objects/{object}/layout",
            get(layouts::get).put(layouts::replace).delete(layouts::delete),
        )
        .route("/api/objects/{object}/rules", get(rules::list).post(rules::create))
        .route("/api/objects/{object}/rules/{id}", put(rules::replace).delete(rules::delete))
        .route(
            "/api/objects/{object}/approval-processes",
            get(approval_processes::list).post(approval_processes::create),
        )
        .route("/api/objects/{object}/approval-processes/order", put(approval_processes::reorder))
        .route(
            "/api/objects/{object}/approval-processes/{id}",
            put(approval_processes::replace).delete(approval_processes::delete),
        )
        .route("/api/objects/{object}/flows", get(flows::list).post(flows::create))
        .route("/api/objects/{object}/flows/{id}", put(flows::replace).delete(flows::delete))
        .route("/api/objects/{object}/flows/{id}/deliveries", get(flows::deliveries))
        .route("/api/objects/{object}/flows/{id}/deliveries/{delivery}/retry", post(flows::retry))
        .route("/api/objects/{object}/flows/{id}/retry-failed", post(flows::retry_failed))
        .route("/api/objects/{object}/views", get(views::list).post(views::create))
        .route("/api/objects/{object}/views/{id}", put(views::replace).delete(views::delete))
        .route("/api/records/{object}", get(records::list).post(records::create))
        .route("/api/records/{object}/columns", get(records::columns))
        .route("/api/records/{object}/import", post(import::import))
        .route("/api/records/{object}/batch", post(batch::save_records).layer(record_batch()))
        .route("/api/records/{object}/batch-delete", post(batch::delete_records))
        .route(
            "/api/records/{object}/{id}",
            get(records::get_one).patch(records::update).delete(records::delete),
        )
        .route("/api/records/{object}/by/{field}/{value}", put(by_key::put))
        .route("/api/records/{object}/by/{field}/", put(by_key::put))
        .route("/api/records/{object}/{id}/undelete", post(records::undelete))
        .route("/api/records/{object}/{id}/history", get(history::list))
        .route("/api/records/{object}/{id}/timeline", get(timeline::list))
        .route("/api/records/{object}/{id}/shares", get(shares::list))
        .route("/api/records/{object}/{id}/shares/{recipient_id}", put(shares::put).delete(shares::delete))
        .route("/api/records/{object}/{id}/approval", get(approvals::of_record).post(approvals::submit))
        .route("/api/records/{object}/{id}/flows", get(record_flows::of_record))
        .route("/api/records/{object}/{id}/flows/{button}", post(record_flows::press))
        .route("/api/flow-runs/{call}", post(record_flows::ended))
        .route("/api/flowman", get(flowman::get).put(flowman::put).delete(flowman::delete))
        .route("/api/flowman/flows", get(flowman::flows))
        .route("/api/approvals", get(approvals::list))
        .route("/api/approvals/count", get(approvals::count))
        .route("/api/approvals/{id}/decision", post(approvals::decide))
        .route("/api/approvals/{id}/recall", post(approvals::recall))
        .route("/api/approvals/{id}/reassign", post(approvals::reassign))
        .route(
            "/api/objects/{object}/action-plan-templates",
            get(action_plan_templates::list).post(action_plan_templates::create),
        )
        .route("/api/objects/{object}/action-plan-templates/preview", post(action_plan_templates::preview))
        .route(
            "/api/objects/{object}/action-plan-templates/{id}",
            put(action_plan_templates::replace).delete(action_plan_templates::delete),
        )
        .route("/api/records/{object}/{id}/action-plans", get(action_plans::of_record).post(action_plans::start))
        .route("/api/records/{object}/{id}/action-plans/preview", get(action_plans::preview))
        .route("/api/action-plans/{id}/stop", post(action_plans::stop))
        .route("/api/action-plans/{id}/retry", post(action_plans::retry))
        .route("/api/activity-kinds", get(activities::list))
        .route("/api/activity-kinds/{key}", put(activities::put).delete(activities::delete))
        .route("/api/recycle-bin", get(recycle_bin::list))
        .route("/api/recycle-bin/deleted-by", get(recycle_bin::deleted_by))
        .route("/api/leads/{id}/convert", post(leads::convert))
        .route("/api/leads/{id}/conversion", get(leads::conversion))
        .route("/api/quotes/{id}/lines", get(quotes::lines))
        .route("/api/quotes/{id}/calculate", post(quotes::calculate))
        .route("/api/quotes/{id}/copy", post(quotes::copy))
        .route("/api/quotes/{id}/pdf", get(quote_templates::pdf))
        .route("/api/quote-templates", get(quote_templates::list).post(quote_templates::create))
        .route("/api/quote-templates/preview", post(quote_templates::preview))
        .route("/api/quote-templates/{id}", put(quote_templates::replace).delete(quote_templates::delete))
        .route("/api/quote-templates/{id}/logo", put(quote_templates::put_logo))
        .route("/api/products/{id}/attributes", get(attributes::of_product))
        .route("/api/products/{id}/bundle", get(bundles::of_product))
        .route("/api/bundle-components/{id}/attributes", get(attributes::of_component))
        .route("/api/config-rules", get(config_rules::list).post(config_rules::create).layer(price_table()))
        .route("/api/config-rules/order", put(config_rules::reorder))
        .route("/api/config-rules/{id}", put(config_rules::replace).delete(config_rules::delete).layer(price_table()))
        .route("/api/config-rules/{id}/rows", get(config_rules::rows))
        .route("/api/price-rules", get(price_rules::list).post(price_rules::create).layer(price_table()))
        .route("/api/price-rules/order", put(price_rules::reorder))
        .route("/api/price-rules/try", post(price_rules::try_out).layer(price_table()))
        .route("/api/price-rules/{id}", put(price_rules::replace).delete(price_rules::delete).layer(price_table()))
        .route("/api/price-rules/{id}/rows", get(price_rules::rows))
        .route("/api/accounts/{id}/billing", get(billing::of_account))
        .route("/api/invoices/{id}/pdf", get(billing::pdf))
        .route("/api/invoices/{id}/issue", post(billing::issue))
        .route("/api/invoices/{id}/credit", post(billing::credit))
        .route("/api/invoices/{id}/apply-credit", post(billing::apply_credit))
        .route("/api/invoices/{id}/email", get(invoice_email::draft).post(invoice_email::send))
        .route("/api/mail", get(mail::settings))
        .route("/api/mail/check", post(mail::check))
        .route("/api/unsent-invoices", get(invoice_email::unsent))
        .route("/api/overdue", get(reminders::list))
        .route("/api/accounts/{id}/reminder", get(reminders::draft).post(reminders::send))
        .route("/api/accounting-exports", get(accounting::list).post(accounting::create))
        .route("/api/accounting-exports/preview", get(accounting::preview))
        .route("/api/accounting-exports/{number}", delete(accounting::take_back))
        .route("/api/accounting-exports/{number}/{file}", get(accounting::file))
        .route("/api/billing-settings", get(billing::settings).put(billing::save_settings))
        .route("/api/products/{id}/order-plans", get(orders::plans).put(orders::set_plans))
        .route("/api/subscriptions/quote", post(subscriptions::quote))
        .route("/api/subscriptions/{id}/changes", get(subscriptions::changes))
        .route("/api/subscriptions/{id}/usage", get(usage::of_subscription))
        .route("/api/accounts/{id}/usage", get(usage::of_account))
        .route("/api/price-procedures", get(price_procedures::list).post(price_procedures::create))
        .route("/api/price-procedures/order", put(price_procedures::reorder))
        .route("/api/price-procedures/try", post(price_procedures::try_out))
        .route("/api/price-procedures/{id}", put(price_procedures::replace).delete(price_procedures::delete))
        .route("/api/dashboards", get(dashboards::list).post(dashboards::create))
        .route(
            "/api/dashboards/{id}",
            get(dashboards::get).put(dashboards::replace).delete(dashboards::delete),
        )
        .route("/api/backups", get(backups::state))
        .route("/api/apps", get(apps::list).post(apps::create))
        .route("/api/apps/setup", get(apps::setup))
        .route("/api/apps/order", put(apps::reorder))
        .route("/api/apps/{id}", get(apps::get).put(apps::replace).delete(apps::delete))
        .route("/api/home", get(home::get))
        .route("/api/home/setup", get(home::setup).put(home::replace).delete(home::delete))
        .route("/api/forecast", get(forecast::get))
        .route("/api/sales-plans", get(forecast::plans).put(forecast::change_plans))
        .route("/api/reports", get(reports::list).post(reports::create))
        .route("/api/reports/run", post(reports::run))
        .route("/api/reports/{id}", get(reports::get).put(reports::replace).delete(reports::delete))
        .route("/api/names", post(records::names))
        .route("/api/search", get(search::search))
        .route("/api/phone-matches", get(phone::matches))
        .route("/api/channels", get(channels::list))
        .route("/api/channels/{key}", put(channels::change))
        .route("/api/me", get(auth::me))
        .route("/api/me/currency", put(currencies::set_own))
        .route("/api/me/language", put(translations::set_own))
        .route("/api/language", get(translations::mine))
        .route("/api/languages", get(translations::list))
        .route("/api/languages/company", put(translations::set_company))
        .route("/api/languages/{code}", put(translations::save).delete(translations::delete))
        .route("/api/translations/{code}", get(translations::items).put(translations::change).layer(price_table()))
        .route("/api/records/{object}/{id}/translations", get(translations::of_record).put(translations::change_record))
        .route("/api/custom-labels", get(translations::custom_labels))
        .route("/api/custom-labels/{name}", put(translations::save_label).delete(translations::delete_label))
        .route("/api/currencies", get(currencies::list))
        .route("/api/currencies/company", put(currencies::set_company))
        .route("/api/exchange-rates", get(currencies::rates).post(currencies::change_rates))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/logout", post(auth::logout))
        .route("/api/auth/password", post(auth::change_password))
        .route("/api/users/{id}/password", put(auth::set_user_password))
        .route("/api/users/{id}/tokens", get(tokens::list).post(tokens::create))
        .route("/api/users/{id}/tokens/{token_id}", delete(tokens::revoke))
        .route("/api/users/{id}/roles", get(user_roles::list_roles))
        .route("/api/users/{id}/access", get(user_roles::object_rights))
        .route("/api/users/{id}/access/{object}", get(user_roles::field_rights))
        .route("/api/users/{id}/shares", get(shares::of_user))
        .route("/api/roles/{id}/shares", get(shares::of_role))
        .route("/api/users/{id}/roles/{role_id}", put(user_roles::put).delete(user_roles::delete))
        .route("/api/roles/{id}/users", get(user_roles::list_users))
        .route("/api/groups/{id}/members", get(groups::list))
        .route("/api/groups/{id}/members/{member_id}", put(groups::put).delete(groups::delete))
        .route("/api/groups/{id}/shares", get(shares::of_group))
        .route("/api/group-members", get(groups::export).post(groups::change))
        .route("/api/group-members/users", get(groups::users))
        .route("/api/role-assignments", get(role_assignments::list).post(role_assignments::change))
        .route("/api/role-assignments/history", get(role_assignments::history))
        .route("/api/health", get(health::show))
        .layer(axum::middleware::from_fn(rules::with_time_zone))
        .layer(axum::middleware::from_fn_with_state(state.limits, limits::with_limits))
        // Внутри входа программ: места у них свои.
        .layer(axum::middleware::from_fn_with_state(state.seats.clone(), seats::with_seats))
        // Внутри языка запроса: отказы токену переводятся, как и прочие.
        .layer(axum::middleware::from_fn_with_state(state.db.clone(), tokens::admit))
        .layer(axum::middleware::from_fn_with_state((state.db.clone(), texts.clone()), language::with_language))
        // Снаружи обоих: базу спрашивают и они.
        .layer(axum::middleware::from_fn(error::with_work))
        .layer(axum::Extension(texts))
        .layer(axum::middleware::from_fn_with_state(state.trigger_time, triggers::with_time_limit))
        .layer(axum::middleware::from_fn_with_state(state.flowman.clone(), flowman::with_flowman))
        .layer(axum::middleware::from_fn(auth::reject_cross_site))
        .layer(axum::middleware::from_fn(auth::security_headers))
        .layer(axum::Extension(attempts::Attempts::default()))
        .layer(axum::middleware::from_fn(compress::compressed))
        // Снаружи всех: номер есть и у отказа любого слоя.
        .layer(axum::middleware::from_fn(request_log::with_id))
        .with_state(state)
}

/// Правило цены приходит со всей своей таблицей: двадцать тысяч строк не влезают в обычные 2 МБ.
fn price_table() -> DefaultBodyLimit {
    DefaultBodyLimit::max(16 << 20)
}

/// Флоу получает до 4 МБ записей одним вызовом и пишет их обратно одной пачкой; мегабайт — на обёртку и прочие поля.
fn record_batch() -> DefaultBodyLimit {
    DefaultBodyLimit::max(RECORD_BATCH)
}

const RECORD_BATCH: usize = 5 << 20;

/// До конца транзакции пишет сама CRM: «кто и когда изменил» у записей остаётся прежним, и отметку получает даже запись в корзине.
pub async fn system_update(conn: &mut sqlx::PgConnection) -> Result<(), ApiError> {
    sqlx::query("SELECT set_config('crm.system_update', 'on', true)").execute(conn).await?;
    Ok(())
}

/// Открывает транзакцию от имени пользователя: триггеры схемы `crm` берут из
/// настройки `crm.user_id` автора изменений, представления — «чьи» просмотры, а
/// формулы из `crm.time_zone` — пояс, в котором считать «сегодня», `crm.record_text` из
/// `crm.language` — язык названий продуктов, `crm.entry_text` из `crm.entry_words` — слова названий записей прайс-листа.
///
/// Запрос, который пишет, сначала ждёт места ([`seats`]); второй транзакции рядом с первой он не открывает. Кто только читает, получает
/// свои сроки ([`limits`]).
pub async fn begin_as(
    db: &PgPool,
    user_id: &str,
) -> Result<Tx, ApiError> {
    prepared(seats::begin(db, "BEGIN").await?, user_id).await
}

/// Таблицы, из записей которых собраны страница квоты и её документ, — подчинённые раньше главных, как их запирает удаление поля.
pub const QUOTE_TABLES: &str = "crm.quote_line, crm.quote_group, crm.quote, crm.pricebook_entry, crm.bundle_component, crm.bundle_group, crm.usage_type,
    crm.class_attribute, crm.attribute, crm.product, crm.product_class, crm.opportunity, crm.contact, crm.account";
/// И документы счёта с письмами о нём.
pub const INVOICE_TABLES: &str = "crm.invoice_line, crm.invoice, crm.product, crm.contact, crm.account";

/// То же для страницы квоты, документа и письма: их собирают много запросов, а показать они должны одно сохранение. Все читают один снимок
/// базы: ни чужого сохранения он не ждёт, ни его не задерживает; писать и запирать записи в нём нельзя.
///
/// Таблицы — до снимка: правка числа знаков у поля переписывает таблицу, и снимок, сделанный раньше, увидел бы её пустой.
pub(crate) async fn begin_snapshot(db: &PgPool, user_id: &str, tables: &'static str) -> Result<Tx, ApiError> {
    let (_, lock) = limits::of_request();
    let patience = if lock.is_empty() { String::new() } else { format!("SET LOCAL lock_timeout = {lock};") };
    let begin = format!("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY; {patience} LOCK TABLE {tables} IN ACCESS SHARE MODE");
    prepared(seats::begin(db, sqlx::AssertSqlSafe(begin)).await?, user_id).await
}

async fn prepared(mut tx: Tx, user_id: &str) -> Result<Tx, ApiError> {
    let zone = rules::request_zone();
    let zone = rules::known_zone(&mut tx, &zone).await?;
    let (statement, lock) = limits::of_request();
    sqlx::query("SELECT set_config('crm.flow_chain', $7, true), set_config('crm.user_id', $1, true), set_config('crm.time_zone', $2, true), set_config('crm.language', $3, true),
                 set_config('crm.entry_words', $4, true),
                 CASE WHEN $5 <> '' THEN set_config('statement_timeout', $5, true) END, CASE WHEN $6 <> '' THEN set_config('lock_timeout', $6, true) END")
        .bind(user_id)
        .bind(zone)
        .bind(language::code().unwrap_or_default())
        .bind(language::entry_words())
        .bind(statement)
        .bind(lock)
        .bind(flowman::Flowman::current().chain().text())
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}
