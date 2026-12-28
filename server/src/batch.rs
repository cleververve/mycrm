//! Пакетное сохранение записей (MC-13, контракт — `docs/bulk-save.md`).
//!
//! Это единственный путь записи данных объектов. Через него идут форма и
//! `POST`/`PATCH` (пачка из одной записи: [`crate::records::insert_record`],
//! [`crate::records::update_record`]), `db.insert`/`db.update` из скриптов, импорт,
//! пакетный API `POST /api/records/{object}/batch` и конвертация лида.
//!
//! Перенос в корзину ([`delete`]) — такая же пачка: те же блокировка, триггеры, попытки и
//! режим «всё или ничего», только без полей и правил проверки. Через неё идут `DELETE`,
//! `db.delete` и `POST /api/records/{object}/batch-delete`.
//!
//! Пачка — до 200 записей одного объекта; запись с Id меняется, без него создаётся.
//! Записи, которые пачка правит, блокируются разом и по порядку Id ([`Attempt::lock`]).
//! Сначала все создания, затем все правки; каждая группа проходит этапы:
//! 1. проверки до триггеров, по записи: права, поля, ссылки;
//! 2. before-триггеры, построчные и пакетные, в порядке `order`;
//! 3. запись одним оператором; если база отказала, — по одной записи; закрытая согласованием
//!    запись отклоняется до неё, а согласование, снятое правкой, — сразу после ([`approvals`]);
//! 4. правила проверки одним запросом: сработало правило — запись выпадает, а
//!    остальные пишутся заново, без повторного вызова before-триггеров;
//! 5. after-триггеры.
//!
//! Отказ после записи (after-триггер), а также отказ записи на этапах 2–4 после
//! изменяющих обращений триггеров (`db.insert`/`update`/`delete`) откатывает попытку,
//! и оставшиеся записи сохраняются заново — не больше двух повторов. Превышенный лимит триггеров роняет
//! попытку целиком. В режиме «всё или ничего» первая же ошибка откатывает всю пачку.

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection};

use crate::access::{Access, Action, Saving, USER_OBJECT};
use crate::approvals::{self, Family, Place};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson, FieldError};
use crate::filter::Moment;
use crate::meta::{FieldMeta, ObjectMeta, load_object, quote_ident};
use crate::picklists::Picklists;
use crate::records::{
    check_known_references, check_own_user, check_role_unused, key_equals, record_not_found, writable_columns,
};
use crate::rules::{self, ClientTimeZone, Saved};
use crate::sets::Known;
use crate::source::FIELDS_PER_CALL;
use crate::triggers::{Event, Run, Subject, Timing};
use crate::quotes::LinePrice;
use crate::{AppState, action_plans, attributes, begin_as, bundles, configurator, formula, quotes};

/// Записей в одной пачке.
pub const MAX_RECORDS: usize = 200;
/// Код ошибки записи, которую не сохранили из-за чужой ошибки в режиме «всё или ничего».
pub const ROLLED_BACK: &str = "rolled_back";
/// Попыток сохранить пачку: первая и два повтора.
const ATTEMPTS: usize = 3;

/// Ключ правки: какими пользователь видел значения полей, которые меняет.
const SEEN: &str = "_seen";

/// Запись пачки: с `id` — правка этой записи, без него — новая.
pub struct Entry {
    pub id: Option<String>,
    pub body: Value,
}

/// Сохранённая запись.
#[derive(Debug, Clone)]
pub struct Done {
    pub id: String,
    pub created: bool,
}

impl Done {
    /// Элемент ответа пакетного API и импорта.
    pub fn to_json(&self) -> Value {
        json!({ "id": self.id, "action": if self.created { "created" } else { "updated" } })
    }
}

/// Как сохранять пачку.
pub struct Options<'a> {
    /// Права, с которыми проверяются записи и ссылки.
    pub access: &'a Access,
    /// Первая же ошибка откатывает всю пачку, без повторов.
    pub all_or_none: bool,
    /// Кто сохраняет: свою учётку он не лишит прав (`check_own_user`). Нет —
    /// это проверил вызывающий.
    pub user: Option<&'a CurrentUser>,
    /// Отметка лида конвертированным: поля конвертации закрыты для записи, поэтому
    /// права и поля не проверяются, а правила проверки, как и в crmsf, — тоже.
    pub conversion: bool,
    /// Записи переносятся в корзину, а не сохраняются ([`delete`]).
    pub deleting: bool,
    /// Взять свежую цену прайс-листа и строкам квоты, которых правка по существу не меняет.
    pub reprice: bool,
    /// Копия квоты: Id исходной строки для каждой записи пачки. Прайсовая цена — её, а не нынешняя.
    pub copy_of: &'a [String],
    /// Поля новых записей, которые ставит сервер, а не пользователь: права на них не проверяются.
    pub given: &'a [&'a str],
    /// Запись сохраняет само согласование ([`crate::approvals`]) с этим состоянием: права проверил оно, а закрытая на
    /// рассмотрении запись для него открыта. Пачка — из одной записи.
    pub approval: Option<&'a approvals::Step<'a>>,
    /// Какие компоненты добавить новой строке квоты, если её продукт — бандл.
    pub expand: bundles::Expand<'a>,
}

impl<'a> Options<'a> {
    pub fn all_or_none(access: &'a Access) -> Self {
        Options {
            access,
            all_or_none: true,
            user: None,
            conversion: false,
            deleting: false,
            reprice: false,
            copy_of: &[],
            given: &[],
            approval: None,
            expand: bundles::Expand::Defaults,
        }
    }

    /// То же, но записи переносятся в корзину; записи пачки — [`deletions`].
    pub fn to_delete(&self) -> Self {
        Options { deleting: true, ..*self }
    }

    pub fn partial(access: &'a Access) -> Self {
        Options { all_or_none: false, ..Options::all_or_none(access) }
    }
}

/// Номера двух записей с одним Id, если такие есть.
pub fn repeated_id(entries: &[Entry]) -> Option<(usize, usize)> {
    let mut seen = HashMap::new();
    for (index, entry) in entries.iter().enumerate() {
        if let Some(id) = &entry.id
            && let Some(first) = seen.insert(id.as_str(), index)
        {
            return Some((first, index));
        }
    }
    None
}

/// Ошибка «один Id дважды»; номера записей — с нуля.
pub fn duplicate_id(first: usize, second: usize) -> ApiError {
    ApiError::bad_request("duplicate_id", format!("record {second} has the same id as record {first}"))
}

fn rolled_back(deleting: bool) -> ApiError {
    let message = if deleting { "not deleted because other records in the batch failed" } else { "not saved because other records in the batch failed" };
    ApiError::bad_request(ROLLED_BACK, message)
}

fn batch_failed(deleting: bool) -> ApiError {
    let message = if deleting {
        "not deleted: the batch failed three times; delete this record again"
    } else {
        "not saved: the batch failed three times; save this record again"
    };
    ApiError::bad_request("batch_failed", message)
}

/// Переносит записи в корзину одной пачкой; этапы, ответ и `Err` — как у [`save`]. Дочерние записи
/// master-detail уходят вместе с ними, их триггеры не вызываются.
pub async fn delete(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    options: &Options<'_>,
    ids: Vec<String>,
) -> Result<Vec<Result<Done, ApiError>>, ApiError> {
    save(conn, run, obj, &options.to_delete(), &deletions(ids)).await
}

/// Записи пачки удаления.
pub fn deletions(ids: Vec<String>) -> Vec<Entry> {
    ids.into_iter().map(|id| Entry { id: Some(id), body: json!({}) }).collect()
}

/// Сохраняет пачку. Ответ — по элементу на запись в порядке `entries`: сохранённая
/// запись или её ошибка. `Err` — ошибка всей пачки: повтор Id, столкновение с другим
/// запросом (`conflict`) или ошибка сервера;
/// тогда пачка не оставляет следов.
pub async fn save(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    options: &Options<'_>,
    entries: &[Entry],
) -> Result<Vec<Result<Done, ApiError>>, ApiError> {
    if let Some((first, second)) = repeated_id(entries) {
        return Err(duplicate_id(first, second));
    }
    let mut results: Vec<Option<Result<Done, ApiError>>> = entries.iter().map(|_| None).collect();
    let mut live: Vec<usize> = (0..entries.len()).collect();
    // Пачка из одной записи — всё или ничего: другой записи, ради которой стоило бы
    // повторять, нет, а ошибка остаётся исходной, как у поштучного сохранения.
    let all_or_none = options.all_or_none || entries.len() == 1;
    let mut attempt = 0;
    while !live.is_empty() {
        attempt += 1;
        if attempt > 1 {
            run.reset_budget();
        }
        let writes = run.writes();
        let mut savepoint = conn.begin().await?;
        let mut state = Attempt {
            options,
            object: &obj.name,
            all_or_none,
            failed: Vec::new(),
            after: false,
            early: false,
            saved: Vec::new(),
            named: entries.iter().filter_map(|entry| entry.id.as_deref()).collect(),
            sent_quantities: HashMap::new(),
        };
        let halt = state.run(&mut savepoint, run, obj, entries, &live).await;
        let mut failed: HashMap<usize, ApiError> = HashMap::new();
        for (index, error) in state.failed {
            failed.entry(index).or_insert(error);
        }
        // Попытка с отказом записи до записи в базу откатывается и повторяется без неё, если
        // триггеры успели изменить данные: упавшая запись не должна оставить следов.
        let retry = state.after || (state.early && run.writes() > writes);
        match halt {
            Err(Halt::Fatal(error)) => {
                let _ = savepoint.rollback().await;
                return Err(error);
            }
            Err(Halt::Limit(limit)) => {
                savepoint.rollback().await?;
                run.rearm_timeout(conn).await?;
                for &i in &live {
                    results[i] = Some(Err(failed.remove(&i).unwrap_or_else(|| limit.clone())));
                }
                live.clear();
            }
            Err(Halt::First) => {
                savepoint.rollback().await?;
                run.rearm_timeout(conn).await?;
                for &i in &live {
                    results[i] = Some(Err(failed.remove(&i).unwrap_or_else(|| rolled_back(options.deleting))));
                }
                live.clear();
            }
            Ok(()) if !retry => {
                savepoint.commit().await?;
                for (i, error) in failed {
                    results[i] = Some(Err(error));
                }
                for (i, done) in state.saved {
                    results[i] = Some(Ok(done));
                }
                live.clear();
            }
            Ok(()) => {
                // Отказ после записи или отказ с побочными действиями триггеров: попытка
                // откатывается, упавшие выпадают, остальные — заново.
                // Новая попытка начинается с нового бюджета: первый скрипт поставит предел сам.
                savepoint.rollback().await?;
                for (i, error) in failed {
                    results[i] = Some(Err(error));
                }
                live.retain(|&i| results[i].is_none());
                if attempt == ATTEMPTS {
                    for &i in &live {
                        results[i] = Some(Err(batch_failed(options.deleting)));
                    }
                    live.clear();
                }
            }
        }
    }
    Ok(results.into_iter().map(|r| r.expect("every record of the batch has a result")).collect())
}

/// Почему попытка остановилась раньше конца.
enum Halt {
    /// Ошибка сервера или столкновение с другим запросом: пачка не сохраняется.
    Fatal(ApiError),
    /// Превышен лимит триггеров или время запроса к базе: попытка падает целиком, без повтора.
    Limit(ApiError),
    /// «Всё или ничего»: первая ошибка.
    First,
}

impl From<ApiError> for Halt {
    /// Истекло время запроса к базе — тоже лимит: продолжать значило бы ждать его на каждой записи.
    fn from(error: ApiError) -> Self {
        if error.code == "trigger_limit" { Halt::Limit(error) } else { Halt::Fatal(error) }
    }
}

impl From<sqlx::Error> for Halt {
    fn from(error: sqlx::Error) -> Self {
        ApiError::from(error).into()
    }
}

/// Оборвала ли ошибка транзакцию: в оборванной не выполнится ничего до отката. Отказ по
/// правам или данным, который дал сам сервер, её не трогает, а после отказа базы её мог спасти
/// откат к точке сохранения.
async fn is_aborted(conn: &mut PgConnection, error: &ApiError) -> bool {
    error.from_base && sqlx::query("SELECT 1").execute(conn).await.is_err()
}

/// Запись не проверена, потому что истекло время запроса: пачка останавливается, а не ждёт
/// тот же срок на каждой следующей.
fn out_of_time(item: &Result<Item, ApiError>) -> Result<(), Halt> {
    match item {
        Err(error) if error.code == "trigger_limit" => Err(Halt::Limit(error.clone())),
        _ => Ok(()),
    }
}

/// Пауза перед повторной блокировкой записей пачки после взаимоблокировки.
const LOCK_PAUSE: std::time::Duration = std::time::Duration::from_millis(100);

/// Одна попытка сохранить пачку.
struct Attempt<'o, 'a> {
    options: &'o Options<'a>,
    /// Объект пачки.
    object: &'o str,
    /// Отказы записей: (номер в пачке, ошибка).
    failed: Vec<(usize, ApiError)>,
    /// «Всё или ничего»: параметр пачки или пачка из одной записи.
    all_or_none: bool,
    /// Был ли отказ после записи в базу.
    after: bool,
    /// Была ли запись, выпавшая на этапах 2–4 (before-триггер, правило, отказ базы).
    early: bool,
    saved: Vec<(usize, Done)>,
    /// Id всех записей пачки, и уже выпавших.
    named: Vec<&'o str>,
    /// Присланные количества компонентов по номеру в пачке ([`Item::sent_quantity`]): что вышло у бандлов, видно лишь
    /// после обеих групп.
    sent_quantities: HashMap<usize, Value>,
}

/// Где выпала запись.
#[derive(Clone, Copy)]
enum Stage {
    /// Этап 1 или разбор значений до триггеров.
    Prepare,
    /// Правило проверки до флоу и триггеров: для записи ещё ничего не запускали, и следов она не оставила.
    Ruled,
    /// Этапы 2–4: before-триггер, правило проверки, отказ базы.
    Early,
    /// Этап 5: after-триггер.
    After,
}

/// Запись пачки на пути в базу.
struct Item {
    index: usize,
    id: Option<String>,
    /// Значения из запроса вместе с тем, что поставили before-триггеры.
    body: Value,
    /// Запись до правки или удаления.
    current: Option<Value>,
    /// Новая цена строки квоты ([`quotes::price_lines`]).
    pricing: Option<LinePrice>,
    /// Чьё согласование задевает запись; ставит [`Attempt::unlocked`].
    family: Family,
    /// Атрибуты в самом запросе, до триггеров.
    sent_attributes: Option<Map<String, Value>>,
    /// Присланное количество компонента: его сверяют с посчитанным ([`bundles::check_quantities`]).
    sent_quantity: Option<Value>,
    /// Строке квоты сменили продукт ([`attributes::leave_behind`]).
    cleared: Option<attributes::Cleared>,
}

impl Item {
    /// Прежние значения для триггера: у удаления их нет, удаляемая запись — сам `record`.
    fn old(&self, event: Event) -> Option<Value> {
        self.current.clone().filter(|_| event != Event::Delete)
    }
}

/// Значения по умолчанию колонок таблицы: имя → (выражение, тип).
type Defaults = HashMap<String, (String, String)>;

impl Attempt<'_, '_> {
    /// Отказ записи. Ошибка сервера останавливает пачку.
    fn fail(&mut self, index: usize, error: ApiError, stage: Stage) -> Result<(), Halt> {
        if error.status.is_server_error() {
            return Err(Halt::Fatal(error));
        }
        let error = match stage {
            // Ошибки первого этапа — о теле, которое прислал сам пользователь.
            Stage::Prepare => error,
            Stage::Ruled => self.options.access.without_hidden_fields(self.object, error),
            // Дальше ошибку дают правила проверки, база и триггеры: поле, скрытое от
            // того, кто сохраняет, она не называет. У системного доступа (вызовы `db.*`)
            // скрытых полей нет — там ошибка как есть.
            Stage::Early => {
                self.early = true;
                self.options.access.without_hidden_fields(self.object, error)
            }
            Stage::After => {
                self.after = true;
                self.options.access.without_hidden_fields(self.object, error)
            }
        };
        self.failed.push((index, error));
        Ok(())
    }

    /// Можно ли продолжать попытку: лимит не превышен, а «всё или ничего» без ошибок.
    fn check(&self, run: &Run) -> Result<(), Halt> {
        if let Some(limit) = run.limit() {
            return Err(Halt::Limit(limit.clone()));
        }
        if self.all_or_none && !self.failed.is_empty() {
            return Err(Halt::First);
        }
        Ok(())
    }

    async fn run(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        entries: &[Entry],
        live: &[usize],
    ) -> Result<(), Halt> {
        let (creates, updates): (Vec<usize>, Vec<usize>) = live.iter().partition(|&&i| entries[i].id.is_none());
        // Пока идут before-триггеры, все записи пачки сохраняются: менять их через db.* нельзя.
        let saving: Vec<String> = updates.iter().filter_map(|&i| entries[i].id.clone()).collect();
        // Сделка — раньше своих квот и строк: их сохранение всё равно до неё дойдёт (итоги, продукты
        // сделки), и взятая последней она замкнула бы круг с расчётом квоты.
        quotes::lock_deals(conn, self.options.access, &obj.name, live.iter().map(|&i| &entries[i])).await?;
        // Одну запись блокирует проверка доступа к ней.
        if live.len() > 1 {
            self.lock(conn, obj, &saving).await?;
        }
        let event = if self.options.deleting { Event::Delete } else { Event::Update };
        // Правила состава смотрят на квоту после обеих групп.
        let mixed = obj.name == quotes::LINE_OBJECT && !creates.is_empty() && !updates.is_empty();
        run.held_rules += usize::from(mixed);
        let mut done = self.group(conn, run, obj, entries, &creates, Event::Insert, &saving).await;
        if done.is_ok() {
            done = self.group(conn, run, obj, entries, &updates, event, &saving).await;
        }
        run.held_rules -= usize::from(mixed);
        done?;
        if mixed && run.held_rules == 0 {
            let quotes: Vec<String> = std::mem::take(&mut run.unruled).into_iter().collect();
            let lines: Vec<String> = self.saved.iter().map(|(_, done)| done.id.clone()).collect();
            let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
            let mut refused = configurator::settle(conn, run, &quotes, false, &lines).await?;
            let refused: Vec<(usize, ApiError)> =
                self.saved.iter().filter_map(|(index, done)| Some((*index, refused.remove(&done.id)?))).collect();
            for (index, error) in refused {
                self.fail(index, error, Stage::After)?;
            }
            self.check(run)?;
        }
        if self.sent_quantities.is_empty() {
            return Ok(());
        }
        let sent: Vec<(&str, &Value)> =
            self.saved.iter().filter_map(|(index, done)| Some((done.id.as_str(), self.sent_quantities.get(index)?))).collect();
        let mut wrong = bundles::check_quantities(conn, &sent).await?;
        let refused: Vec<(usize, ApiError)> =
            self.saved.iter().filter_map(|(index, done)| Some((*index, wrong.remove(&done.id)?))).collect();
        for (index, error) in refused {
            self.fail(index, error, Stage::After)?;
        }
        self.check(run)
    }

    /// Блокирует записи, которые пачка правит или удаляет, разом и в порядке Id: встречные пачки с общими
    /// записями идут по очереди, а не во взаимоблокировку. Берутся только видимые: чужую запись
    /// пользователь не держит. С запросом, который блокирует иначе (импорт, триггеры), круг
    /// возможен; жертва отпускает взятое и пробует ещё раз, второй круг подряд — `conflict` всей пачке.
    /// Повтор — после паузы: без неё пачка тут же забрала бы свободные строки, и круг замкнулся бы
    /// снова раньше, чем соперник возьмёт остальные.
    async fn lock(&self, conn: &mut PgConnection, obj: &ObjectMeta, ids: &[String]) -> Result<(), Halt> {
        // Id другого вида не найти.
        let ids: Vec<&String> = ids.iter().filter(|id| crate::values::is_record_id(id)).collect();
        let action = if self.options.deleting { Action::Delete } else { Action::Edit };
        // Без права на это записи отклонит проверка: держать и ждать чужие строки незачем.
        if ids.is_empty() || self.options.conversion || !self.options.access.can(&obj.name, action) {
            return Ok(());
        }
        let sql = format!(
            "SELECT 1 FROM {} t WHERE t.id = ANY ($1) AND NOT t.is_deleted AND {} ORDER BY t.id FOR NO KEY UPDATE OF t",
            obj.table(),
            self.options.access.row_condition(&obj.name, Action::Read)
        );
        let mut retried = false;
        loop {
            let mut savepoint = conn.begin().await?;
            let locked =
                sqlx::query(AssertSqlSafe(sql.clone())).persistent(false).bind(&ids).execute(&mut *savepoint).await;
            let error = match locked {
                Ok(_) => return Ok(savepoint.commit().await?),
                Err(error) => ApiError::from(error),
            };
            savepoint.rollback().await?;
            if retried || error.code != "conflict" {
                return Err(error.into());
            }
            retried = true;
            tokio::time::sleep(LOCK_PAUSE).await;
        }
    }

    /// Этапы 1–5 для созданий, правок или удалений.
    #[allow(clippy::too_many_arguments)]
    async fn group(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        entries: &[Entry],
        indices: &[usize],
        event: Event,
        saving: &[String],
    ) -> Result<(), Halt> {
        if indices.is_empty() {
            return Ok(());
        }
        let picklists = if event == Event::Insert && !self.options.conversion {
            ClosedPicklists::load(conn, obj, self.options.access).await?
        } else {
            None
        };
        let mut items = Vec::with_capacity(indices.len());
        for (index, prepared) in self.prepare_all(conn, obj, entries, indices, picklists.as_ref()).await? {
            match prepared {
                Ok(mut item) => {
                    if let Some(sent) = item.sent_quantity.take() {
                        self.sent_quantities.insert(index, sent);
                    }
                    items.push(item);
                }
                Err(error) => {
                    self.fail(index, error, Stage::Prepare)?;
                    self.check(run)?;
                }
            }
        }
        if obj.name == quotes::LINE_OBJECT && event == Event::Insert {
            // Триггеры видят у компонента и продукт, и количество.
            items = self.place(conn, items, Stage::Prepare).await?;
            self.check(run)?;
        }
        if !items.is_empty() && run.has(conn, obj, Timing::Before, event).await? {
            let mark = run.hold_saving(saving.iter().cloned());
            let result = self.before(conn, run, obj, event, &mut items).await;
            run.release_saving(mark);
            result?;
        }
        let defaults = if event == Event::Insert { column_defaults(conn, obj).await? } else { Defaults::new() };
        let written = self.write(conn, run, obj, event, &defaults, items).await?;
        self.after(conn, run, obj, event, written).await
    }

    /// Этап 1 для всех записей группы, каждая — со своим номером в пачке.
    ///
    /// Ошибка, которую дала сама база (негодное значение вроде символа NUL, столкновение с
    /// другим запросом), обрывает транзакцию, и остальные записи в ней уже не проверить. Тогда
    /// этап откатывается и проходит заново, каждая запись — в своей точке сохранения: ошибка
    /// достаётся только ей. Записи правок уже заблокированы ([`Self::lock`]), и ждать их заново
    /// не приходится. «Всё или ничего» остановится на первой ошибке.
    async fn prepare_all(
        &self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        entries: &[Entry],
        indices: &[usize],
        picklists: Option<&ClosedPicklists>,
    ) -> Result<Vec<(usize, Result<Item, ApiError>)>, Halt> {
        let mut prepared = Vec::with_capacity(indices.len());
        let known = match self.learn(conn, obj, entries, indices).await? {
            Ok(known) => known,
            Err(error) if self.all_or_none => return Ok(vec![(indices[0], Err(error))]),
            Err(error) => return Err(Halt::Limit(error)),
        };
        if self.all_or_none {
            for &index in indices {
                let item = self.prepare(conn, obj, index, &entries[index], picklists, &known).await;
                let failed = item.is_err();
                prepared.push((index, item));
                if failed {
                    break;
                }
            }
            return Ok(prepared);
        }
        let mut savepoint = conn.begin().await?;
        let mut aborted = false;
        for &index in indices {
            let item = self.prepare(&mut savepoint, obj, index, &entries[index], picklists, &known).await;
            aborted = match &item {
                Err(error) => is_aborted(&mut savepoint, error).await,
                Ok(_) => false,
            };
            if aborted {
                out_of_time(&item)?;
                break;
            }
            prepared.push((index, item));
        }
        if !aborted {
            savepoint.commit().await?;
            return Ok(prepared);
        }
        savepoint.rollback().await?;
        prepared.clear();
        for &index in indices {
            let mut savepoint = conn.begin().await?;
            let item = self.prepare(&mut savepoint, obj, index, &entries[index], picklists, &known).await;
            if item.is_ok() {
                savepoint.commit().await?;
            } else {
                savepoint.rollback().await?;
                out_of_time(&item)?;
            }
            prepared.push((index, item));
        }
        Ok(prepared)
    }

    /// Записи группы с правами на них и записи за их ссылками — одним запросом каждые. Читается заново для каждой
    /// группы: созданное первой меняют её триггеры. Пока идёт этап 1, никто ничего не пишет, и набор не стареет.
    ///
    /// Не прочлось — набор пуст, и отказ получит та запись, чей построчный запрос упадёт. Внутреннее `Err` — истекло время:
    /// ждать тот же срок на каждой записи незачем.
    async fn learn(
        &self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        entries: &[Entry],
        indices: &[usize],
    ) -> Result<Result<Known, ApiError>, Halt> {
        // Одну запись построчные запросы проверяют не дороже. Конвертация и согласование прав не проверяют.
        if indices.len() < 2 || self.options.conversion || self.options.approval.is_some() {
            return Ok(Ok(Known::default()));
        }
        let mut savepoint = conn.begin().await?;
        match self.read(&mut savepoint, obj, entries, indices).await {
            Ok(known) => {
                savepoint.commit().await?;
                Ok(Ok(known))
            }
            Err(error) => {
                savepoint.rollback().await?;
                Ok(if error.code == "trigger_limit" { Err(error) } else { Ok(Known::default()) })
            }
        }
    }

    async fn read(&self, conn: &mut PgConnection, obj: &ObjectMeta, entries: &[Entry], indices: &[usize]) -> Result<Known, ApiError> {
        let access = self.options.access;
        let mut known = Known::default();
        let ids: Vec<&str> = indices.iter().filter_map(|&i| entries[i].id.as_deref()).collect();
        if ids.is_empty() {
            if access.can(&obj.name, Action::Create) {
                known.read_references(conn, access, obj, indices.iter().map(|&i| (&entries[i].body, None))).await?;
            }
            return Ok(known);
        }
        if self.options.deleting {
            known.read_records(conn, access, obj, &ids, Action::Delete, false).await?;
            return Ok(known);
        }
        let owners = indices.iter().any(|&i| entries[i].body.get("owner_id").is_some());
        known.read_records(conn, access, obj, &ids, Action::Edit, owners).await?;
        known.read_references_of(conn, access, obj, indices.iter().map(|&i| &entries[i])).await?;
        Ok(known)
    }

    /// Этап 1: права на объект и запись, поля (и права на них — по телу, которое
    /// прислал пользователь), смена владельца, ссылки, своя учётка. Новой записи затем ставятся
    /// умолчания пиклистов, закрытых для пользователя (`picklists`).
    async fn prepare(
        &self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        index: usize,
        entry: &Entry,
        picklists: Option<&ClosedPicklists>,
        known: &Known,
    ) -> Result<Item, ApiError> {
        let access = self.options.access;
        let mut body = entry.body.clone();
        let seen = body.as_object_mut().and_then(|body| body.remove(SEEN));
        let line = obj.name == quotes::LINE_OBJECT && !self.options.deleting;
        // Копия берёт значения с готовой строки: присланного в ней нет.
        let typed = line && self.options.copy_of.is_empty();
        let sent_attributes = entry.body.get(attributes::FIELD).filter(|_| attributes::has(obj));
        let sent_attributes = sent_attributes.map(|sent| attributes::parse(sent, attributes::FIELD)).transpose()?;
        let Some(id) = &entry.id else {
            if let Some(sent) = &sent_attributes {
                body[attributes::FIELD] = Value::Object(sent.clone());
            }
            access.require(&obj.name, Action::Create)?;
            let mut sent = body.clone();
            if let Some(sent) = sent.as_object_mut() {
                sent.retain(|name, _| !self.options.given.contains(&name.as_str()));
            }
            writable_columns(obj, Some((access, Saving::New)), &sent)?;
            let sent_quantity = if typed { bundles::check_sent(conn, None, &body).await? } else { None };
            check_known_references(conn, access, obj, &sent, None, known).await?;
            // После проверки: умолчание не считается присланным пользователем.
            if let Some(picklists) = picklists {
                picklists.add_defaults(&mut body);
            }
            return Ok(Item { index, id: None, body, current: None, pricing: None, family: Family::new(), sent_attributes, sent_quantity, cleared: None });
        };
        if self.options.deleting {
            access.require(&obj.name, Action::Delete)?;
            if let Some(user) = self.options.user {
                check_own_user(user, obj, id, None)?;
            }
            known.require(conn, access, obj, id, Action::Delete).await?;
            check_role_unused(conn, obj, id).await?;
            let current = known.current(conn, obj, id).await?.ok_or_else(|| record_not_found(id))?;
            return Ok(Item { index, id: Some(id.clone()), body, current: Some(current), pricing: None, family: Family::new(), sent_attributes, sent_quantity: None, cleared: None });
        }
        if let Some(step) = self.options.approval {
            body[approvals::STATUS_FIELD] = step.status.clone();
        } else if !self.options.conversion {
            access.require(&obj.name, Action::Edit)?;
            if let Some(user) = self.options.user {
                check_own_user(user, obj, id, Some(&body))?;
            }
            known.require(conn, access, obj, id, Action::Edit).await?;
            if writable_columns(obj, Some((access, Saving::Existing)), &body)?.is_empty() {
                return Err(ApiError::bad_request("invalid_body", "no fields to update"));
            }
        }
        let current = known.current(conn, obj, id).await?.ok_or_else(|| record_not_found(id))?;
        if let Some(seen) = &seen {
            check_seen(conn, obj, seen, &body, &current).await?;
        }
        let sent_quantity = if typed { bundles::check_sent(conn, Some(&current), &body).await? } else { None };
        if let Some(sent) = &sent_attributes {
            body[attributes::FIELD] = attributes::merge(current.get(attributes::FIELD), sent);
        }
        let cleared = if line { attributes::leave_behind(conn, &current, &mut body).await? } else { None };
        if !self.options.conversion {
            check_owner_change(conn, access, obj, id, &body, &current, known).await?;
            check_visibility_change(access, obj, &body, &current)?;
            check_known_references(conn, access, obj, &body, Some(&current), known).await?;
        }
        Ok(Item { index, id: Some(id.clone()), body, current: Some(current), pricing: None, family: Family::new(), sent_attributes, sent_quantity, cleared })
    }

    /// Этап 2: before-триггеры. То, что они поменяли в записи, добавляется к её значениям.
    async fn before(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        event: Event,
        items: &mut Vec<Item>,
    ) -> Result<(), Halt> {
        let records = match event {
            Event::Insert => upcoming_records(conn, obj, items).await?,
            Event::Delete => items.iter().map(|item| Ok(item.current.clone().unwrap_or_default())).collect(),
            _ => edited_records(conn, obj, items).await?,
        };
        let mut kept = Vec::with_capacity(items.len());
        let mut subjects = Vec::with_capacity(items.len());
        for (item, record) in items.drain(..).zip(records) {
            match record {
                Ok(record) => {
                    subjects.push(Subject::new(record, item.old(event)));
                    kept.push(item);
                }
                Err(error) => self.fail(item.index, error, Stage::Prepare)?,
            }
        }
        self.check(run)?;
        let (kept, mut subjects) = self.allowed(conn, run, obj, event, kept, subjects).await?;
        if subjects.is_empty() {
            return Ok(());
        }
        let originals: Vec<Value> = subjects.iter().map(|s| s.record.clone()).collect();
        run.fire_all(conn, obj, Timing::Before, event, &mut subjects, self.all_or_none).await?;
        let mut survivors = Vec::with_capacity(kept.len());
        for ((item, subject), original) in kept.into_iter().zip(subjects).zip(originals) {
            match subject.error {
                Some(error) => self.fail(item.index, error, Stage::Early)?,
                None => survivors.push((item, Value::Object(changed_fields(obj, &original, &subject.record)))),
            }
        }
        self.check(run)?;
        // Проверка ссылок, поставленных триггерами, идёт без точки сохранения.
        let mut known = Known::default();
        if survivors.iter().filter(|(_, changes)| !is_empty(changes)).count() > 1 {
            let system = run.system_access(conn).await?;
            let bodies = survivors.iter().map(|(_, changes)| (changes, None));
            known.read_references(conn, &system, obj, bodies).await?;
        }
        for (item, changes) in survivors {
            match add_changes(conn, run, obj, &item.body, changes, &known).await {
                Ok(body) => items.push(Item { body, ..item }),
                Err(error) if is_aborted(conn, &error).await => return Err(error.into()),
                Err(error) => self.fail(item.index, error, Stage::Early)?,
            }
        }
        self.check(run)
    }

    /// Правила проверки — до флоу и триггеров: запись, которую правило и так отклонит, их не запускает. После записи
    /// правила проверяются снова, уже с тем, что флоу и триггеры поставили.
    async fn allowed(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        event: Event,
        items: Vec<Item>,
        subjects: Vec<Subject>,
    ) -> Result<(Vec<Item>, Vec<Subject>), Halt> {
        if self.options.conversion {
            return Ok((items, subjects));
        }
        let fired = if event == Event::Delete {
            match self.forbidden(conn, run, obj, &items).await {
                Ok(fired) => fired,
                Err(error) if quotes::is_everyones(&error) => return Err(error.into()),
                // Не выполнилось само условие: откажет проверка после триггеров.
                Err(_) => vec![Vec::new(); items.len()],
            }
        } else {
            let records: Vec<(&Value, Option<&Value>)> = subjects.iter().map(|s| (&s.record, s.old.as_ref())).collect();
            rules::failures_before(conn, run, obj, &records).await?
        };
        let (mut kept, mut left) = (Vec::with_capacity(items.len()), Vec::with_capacity(items.len()));
        for ((item, subject), errors) in items.into_iter().zip(subjects).zip(fired) {
            if errors.is_empty() {
                kept.push(item);
                left.push(subject);
            } else {
                self.fail(item.index, ApiError::several("validation_failed", errors), Stage::Ruled)?;
            }
        }
        self.check(run)?;
        Ok((kept, left))
    }

    /// Какие правила запрещают удалить эти записи. Условие не выполнилось — ошибка, её точка сохранения откачена.
    async fn forbidden(
        &self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        items: &[Item],
    ) -> Result<Vec<Vec<FieldError>>, ApiError> {
        let ids = items.iter().filter_map(|item| item.id.as_deref());
        let list: Vec<Saved> = ids.map(|id| Saved { id, old: None, approving: false }).collect();
        let mut savepoint = conn.begin().await?;
        let fired = rules::failures(&mut savepoint, run, obj, &list, Moment::Delete).await;
        match &fired {
            Ok(_) => savepoint.commit().await?,
            Err(_) => savepoint.rollback().await?,
        }
        fired
    }

    /// Этапы 3 и 4: запись и правила проверки. Возвращает записанные записи с их Id.
    async fn write(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        event: Event,
        defaults: &Defaults,
        items: Vec<Item>,
    ) -> Result<Vec<(Item, String)>, Halt> {
        let conversion = self.options.conversion;
        // Сохраняемые значения правила проверяют после записи; удаляемую запись — до неё.
        let unchecked = conversion || event == Event::Delete;
        let mut rows = Vec::with_capacity(items.len());
        for mut item in items {
            // Поля, которые поставили триггеры, тоже должны быть доступны для записи — по
            // своей природе: триггер вправе поставить поле, закрытое пользователю.
            let writable = match (self.options.approval, item.body.as_object_mut()) {
                _ if conversion => Ok(Vec::new()),
                // Состояние ставит согласование: триггер его не подменит.
                (Some(step), Some(body)) => {
                    body.remove(approvals::STATUS_FIELD);
                    let writable = writable_columns(obj, None, &item.body);
                    item.body[approvals::STATUS_FIELD] = step.status.clone();
                    writable
                }
                _ => writable_columns(obj, None, &item.body),
            };
            match writable {
                Ok(_) => rows.push(item),
                Err(error) => self.fail(item.index, error, Stage::Early)?,
            }
        }
        self.check(run)?;
        rows = self.unlocked(conn, run, obj, rows).await?;
        if event == Event::Delete {
            rows = self.deletable(conn, run, obj, rows).await?;
        }
        if obj.name == quotes::LINE_OBJECT && matches!(event, Event::Insert | Event::Update) {
            rows = self.price(conn, run, rows).await?;
        }
        let ids: Vec<String> = rows.iter().filter_map(|item| item.id.clone()).collect();
        let olds = if unchecked || ids.is_empty() { None } else { rules::snapshots(conn, run, obj, &ids).await? };
        loop {
            if event == Event::Delete {
                // Бандл, которому отказали, свои компоненты больше не отпускает.
                rows = self.detached(conn, run, obj, rows).await?;
            }
            if rows.is_empty() {
                return Ok(Vec::new());
            }
            let mut savepoint = conn.begin().await?;
            let written = write_rows(&mut savepoint, obj, event, conversion, defaults, &rows).await?;
            let mut saved = Vec::with_capacity(rows.len());
            let mut refused = Vec::new();
            for (item, result) in rows.into_iter().zip(written) {
                match result {
                    Ok(id) => saved.push((item, id)),
                    Err(error) => refused.push((item.index, error)),
                }
            }
            if event == Event::Delete && obj.name == quotes::LINE_OBJECT && !self.all_or_none && !refused.is_empty() {
                savepoint.rollback().await?;
                for (index, error) in refused {
                    self.fail(index, error, Stage::Early)?;
                }
                rows = saved.into_iter().map(|(item, _)| item).collect();
                continue;
            }
            let stop = self.all_or_none && !refused.is_empty();
            // До пересчёта: он знает, чем кончилось, и пишет шаги поверх.
            let steps: Vec<(&str, &quotes::LinePrice)> =
                saved.iter().filter_map(|(item, id)| Some((id.as_str(), item.pricing.as_ref()?))).collect();
            quotes::save_steps(&mut savepoint, &steps).await?;
            let settled = if saved.is_empty() || stop {
                Ok(HashMap::new())
            } else {
                match self.settle(&mut savepoint, run, obj, event, &saved).await {
                    Ok(unsettled) => {
                        let own = self.options.approval.and(saved.first()).map(|(_, id)| id.as_str());
                        let families = saved.iter().flat_map(|(item, _)| &item.family);
                        let withdrawn = approvals::withdraw(&mut savepoint, run, families, own).await;
                        // До after-триггеров: их правки — уже чужие.
                        let carried = match (withdrawn, self.options.approval, own) {
                            (Ok(()), Some(step), Some(id)) => {
                                approvals::carry(&mut savepoint, run, obj, id, step.request, step.before).await
                            }
                            (withdrawn, ..) => withdrawn,
                        };
                        carried.map(|()| unsettled)
                    }
                    Err(error) => Err(error),
                }
            };
            let fired = if settled.is_err() || unchecked || saved.is_empty() || stop {
                Ok(vec![Vec::new(); saved.len()])
            } else {
                let list: Vec<Saved> = saved
                    .iter()
                    .map(|(item, id)| Saved {
                        id,
                        old: item.id.as_ref().and_then(|i| olds.as_ref()?.get(i)).map(String::as_str),
                        approving: self.options.approval.is_some(),
                    })
                    .collect();
                rules::failures(&mut savepoint, run, obj, &list, Moment::Save).await
            };
            let verdicts = settled.and_then(|unsettled| {
                let verdict = |((item, id), errors): (&(Item, String), Vec<_>)| match quote_of(obj, item, id) {
                    // Бандл, который не собрать.
                    _ if unsettled.contains_key(id) => unsettled.get(id).cloned(),
                    _ if !errors.is_empty() => Some(ApiError::several("validation_failed", errors)),
                    Some(quote) => unsettled.get(&quote).cloned(),
                    None => None,
                };
                Ok(saved.iter().zip(fired?).map(verdict).collect::<Vec<Option<ApiError>>>())
            });
            let verdicts = match verdicts {
                Ok(verdicts) => verdicts,
                Err(error) => {
                    // Не выполнилось само условие правила: ни одна запись группы не проходит.
                    savepoint.rollback().await?;
                    for (index, error) in refused {
                        self.fail(index, error, Stage::Early)?;
                    }
                    for (item, _) in saved {
                        self.fail(item.index, error.clone(), Stage::Early)?;
                    }
                    self.check(run)?;
                    return Ok(Vec::new());
                }
            };
            if verdicts.iter().all(Option::is_none) {
                if stop {
                    savepoint.rollback().await?;
                } else {
                    savepoint.commit().await?;
                }
                for (index, error) in refused {
                    self.fail(index, error, Stage::Early)?;
                }
                self.check(run)?;
                return Ok(saved);
            }
            // Сработало правило: записи с ошибками выпадают, остальные пишутся заново.
            savepoint.rollback().await?;
            for (index, error) in refused {
                self.fail(index, error, Stage::Early)?;
            }
            rows = Vec::with_capacity(saved.len());
            for ((item, _), verdict) in saved.into_iter().zip(verdicts) {
                match verdict {
                    None => rows.push(item),
                    Some(error) => self.fail(item.index, error, Stage::Early)?,
                }
            }
            self.check(run)?;
        }
    }

    /// Записи, которые не закрыты согласованием, — вместе с теми, чьё согласование они задевают. После триггеров:
    /// главную запись могли назвать и они.
    async fn unlocked(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        items: Vec<Item>,
    ) -> Result<Vec<Item>, Halt> {
        let places: Vec<Place> = items
            .iter()
            .map(|item| Place { id: item.id.as_deref(), values: item.current.iter().chain([&item.body]).collect() })
            .collect();
        let mut families = approvals::families(conn, run, obj, &places).await?;
        if obj.name == quotes::QUOTE_OBJECT && !self.options.deleting {
            let saved: Vec<(Option<&Value>, &Value)> = items.iter().map(|item| (item.current.as_ref(), &item.body)).collect();
            for (n, rival) in quotes::replaced_primaries(conn, &saved).await? {
                families[n].push((obj.name.clone(), rival));
            }
        }
        let own = self.options.approval.and(items.first()).and_then(|item| item.id.clone());
        let saved: Vec<Option<&str>> = items.iter().map(|item| item.id.as_deref()).collect();
        let refusals = approvals::guard(conn, run, obj, &families, &saved, own.as_deref()).await?;
        let mut kept = Vec::with_capacity(items.len());
        for ((mut item, family), refusal) in items.into_iter().zip(families).zip(refusals) {
            match refusal {
                None => {
                    item.family = family;
                    kept.push(item);
                }
                Some(error) => self.fail(item.index, error, Stage::Early)?,
            }
        }
        self.check(run)?;
        Ok(kept)
    }

    /// Пересчитывает квоты, цены которых задела запись: её строк или шапки. Ответ — отказы по Id квоты.
    async fn settle(
        &self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        event: Event,
        saved: &[(Item, String)],
    ) -> Result<HashMap<String, ApiError>, ApiError> {
        if obj.name == action_plans::TASK && event != Event::Insert {
            let ids: Vec<&str> = saved.iter().map(|(_, id)| id.as_str()).collect();
            action_plans::tasks_changed(conn, run, &ids).await?;
        }
        let header = obj.name == quotes::QUOTE_OBJECT;
        let line = obj.name == quotes::LINE_OBJECT;
        // У новой группы строк ещё нет, у удалённой — уже.
        let group = obj.name == quotes::GROUP_OBJECT && event == Event::Update;
        let mut bundled = bundles::Settled::default();
        if line {
            if event != Event::Delete {
                let fresh: Vec<(usize, &str, Option<&str>)> = saved
                    .iter()
                    .filter(|(item, _)| item.current.is_none() || item.body.get("pricebook_entry_id").is_some())
                    .map(|(item, id)| (item.index, id.as_str(), item.current.as_ref().and_then(|old| old["product_id"].as_str())))
                    .collect();
                let refused = bundles::expand(conn, run, obj, self.options, &fresh).await?;
                if !refused.is_empty() {
                    return Ok(refused);
                }
            }
            let mut quotes: Vec<String> = saved.iter().filter_map(|(item, id)| quote_of(obj, item, id)).collect();
            quotes.sort();
            quotes.dedup();
            let lines: Vec<&str> = saved.iter().map(|(_, id)| id.as_str()).collect();
            bundled = bundles::settle(conn, &quotes, &lines).await?;
            quotes.retain(|quote| !bundled.failed.contains(quote));
            // Удалённую строку правила не убирали: отказывать ей не в чем.
            let kept: &[&str] = if event == Event::Delete { &[] } else { &lines };
            let refused = self.rule(conn, run, &quotes, false, kept).await?;
            if !refused.is_empty() {
                return Ok(refused.into_iter().chain(bundled.refused).collect());
            }
        }
        if header && event == Event::Update {
            let olds: Vec<&Value> = saved.iter().filter_map(|(item, _)| item.current.as_ref()).collect();
            let quotes = configurator::ruled_headers(conn, run, &olds).await?;
            let refused = self.rule(conn, run, &quotes, true, &[]).await?;
            if !refused.is_empty() {
                return Ok(refused);
            }
        }
        let mut moved = Vec::new();
        let mut regrouped: Vec<String> = Vec::new();
        if group {
            let olds: Vec<&Value> = saved.iter().filter_map(|(item, _)| item.current.as_ref()).collect();
            regrouped = quotes::repriced_groups(conn, run, &olds).await?;
            // Даты строк периода — от группы.
            bundled = bundles::settle(conn, &regrouped, &[]).await?;
            regrouped.retain(|quote| !bundled.failed.contains(quote));
            let mut ruled = configurator::ruled_groups(conn, run, &olds).await?;
            ruled.retain(|quote| !bundled.failed.contains(quote));
            let refused = self.rule(conn, run, &ruled, true, &[]).await?;
            if !refused.is_empty() {
                return Ok(refused.into_iter().chain(bundled.refused).collect());
            }
        }
        let mut touched: Vec<String> = match event {
            _ if group => regrouped,
            Event::Update if header => {
                let olds: Vec<&Value> = saved.iter().filter_map(|(item, _)| item.current.as_ref()).collect();
                let changed = quotes::repriced_headers(conn, run, &olds).await?;
                moved.extend(changed.iter().filter(|(_, moved)| *moved).map(|(id, _)| id.clone()));
                changed.into_iter().map(|(id, _)| id).collect()
            }
            Event::Delete if line => {
                saved.iter().filter_map(|(item, id)| quote_of(obj, item, id)).collect()
            }
            _ => saved.iter().filter_map(|(item, _)| item.pricing.as_ref()?.touched.clone()).collect(),
        };
        touched.extend(bundled.changed);
        touched.sort();
        touched.dedup();
        touched.retain(|quote| !bundled.failed.contains(quote));
        let mut refused = quotes::settle(conn, run, &touched, &moved, header || group).await?;
        refused.extend(bundled.refused);
        if header && event != Event::Delete {
            let accepted: Vec<(&str, Option<&Value>)> = saved
                .iter()
                .filter(|(_, id)| !refused.contains_key(id))
                .map(|(item, id)| (id.as_str(), item.current.as_ref()))
                .collect();
            refused.extend(quotes::accept(conn, run, &accepted).await?);
        }
        Ok(refused)
    }

    /// Приводит квоты к правилам состава — или запоминает их до конца правок, если те ещё идут.
    async fn rule(
        &self,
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

    /// Ставит компонентам бандлов то, что считает сервер: цену по умолчанию, количество, даты.
    async fn place(&mut self, conn: &mut PgConnection, items: Vec<Item>, stage: Stage) -> Result<Vec<Item>, Halt> {
        let drafts: Vec<bundles::Draft> = items
            .iter()
            .map(|item| bundles::Draft {
                id: item.id.as_deref(),
                values: &item.body,
                copy_of: self.options.copy_of.get(item.index).map(String::as_str),
            })
            .collect();
        let placed = bundles::place(conn, &drafts).await?;
        let mut kept = Vec::with_capacity(items.len());
        for (mut item, columns) in items.into_iter().zip(placed) {
            match columns {
                Ok(columns) => {
                    if let Some(body) = item.body.as_object_mut() {
                        // До триггеров — только поля, которые они вправе менять.
                        let hidden = |name: &str| matches!(stage, Stage::Prepare) && matches!(name, "quantity_rule" | "is_included");
                        body.extend(columns.into_iter().filter(|(name, _)| !hidden(name)));
                    }
                    kept.push(item);
                }
                Err(error) => self.fail(item.index, error, stage)?,
            }
        }
        Ok(kept)
    }

    /// Ставит строкам квоты цену: после триггеров, которые могли изменить количество или скидку, и до
    /// записи, чтобы правила проверки видели готовую.
    async fn price(&mut self, conn: &mut PgConnection, run: &mut Run, items: Vec<Item>) -> Result<Vec<Item>, Halt> {
        let items = self.place(conn, items, Stage::Early).await?;
        self.check(run)?;
        // Копию собрал сервер: пользователь её атрибутов не присылал.
        let system = run.is_system(self.options.access) || !self.options.copy_of.is_empty();
        let mut items = items;
        let cleared: Vec<Option<String>> = items
            .iter_mut()
            .map(|item| {
                let sent = item.sent_attributes.as_ref().filter(|_| system);
                item.cleared.as_ref()?.settle(&mut item.body, sent).map(str::to_string)
            })
            .collect();
        let drafts: Vec<attributes::Draft> = items
            .iter()
            .zip(&cleared)
            .map(|(item, cleared)| attributes::Draft {
                id: item.id.as_deref(),
                values: &item.body,
                sent: item.sent_attributes.as_ref().filter(|_| !system),
                copy_of: self.options.copy_of.get(item.index).map(String::as_str),
                cleared: cleared.as_deref(),
            })
            .collect();
        let settled = attributes::settle(conn, &drafts).await?;
        let mut kept = Vec::with_capacity(items.len());
        for (mut item, columns) in items.into_iter().zip(settled) {
            match columns {
                Ok(columns) => {
                    if let Some(body) = item.body.as_object_mut() {
                        body.extend(columns);
                    }
                    kept.push(item);
                }
                Err(error) => self.fail(item.index, error, Stage::Early)?,
            }
        }
        self.check(run)?;
        let items = kept;
        let drafts: Vec<quotes::Draft> = items
            .iter()
            .map(|item| quotes::Draft {
                id: item.id.as_deref(),
                values: &item.body,
                copy_of: self.options.copy_of.get(item.index).map(String::as_str),
            })
            .collect();
        let prices = quotes::price_lines(conn, run, &drafts, self.options.reprice).await?;
        let mut kept = Vec::with_capacity(items.len());
        for (mut item, price) in items.into_iter().zip(prices) {
            match price {
                Ok(None) => kept.push(item),
                Ok(Some(price)) => {
                    if let Some(body) = item.body.as_object_mut() {
                        body.extend(price.columns.clone());
                    }
                    item.pricing = Some(price);
                    kept.push(item);
                }
                Err(error) => self.fail(item.index, error, Stage::Early)?,
            }
        }
        self.check(run)?;
        Ok(kept)
    }

    /// Правила о самом удалении: возвращает записи, которые удалить можно. Проверяются до переноса
    /// в корзину — потом представление записи уже не отдаст.
    async fn deletable(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        items: Vec<Item>,
    ) -> Result<Vec<Item>, Halt> {
        let items = self.detached(conn, run, obj, items).await?;
        let fired = match self.forbidden(conn, run, obj, &items).await {
            Ok(fired) => fired,
            Err(error) => {
                // Не выполнилось само условие правила: ни одна запись не удаляется.
                for item in items {
                    self.fail(item.index, error.clone(), Stage::Early)?;
                }
                self.check(run)?;
                return Ok(Vec::new());
            }
        };
        let mut kept = Vec::with_capacity(items.len());
        for (item, errors) in items.into_iter().zip(fired) {
            if errors.is_empty() {
                kept.push(item);
            } else {
                self.fail(item.index, ApiError::several("validation_failed", errors), Stage::Early)?;
            }
        }
        self.check(run)?;
        Ok(kept)
    }

    /// Удаляемые строки квоты без тех, которые отдельно от своего бандла не удаляют, и без бандлов, часть которых удалить
    /// отказались; сначала верхние. Прочие записи — как есть.
    async fn detached(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        mut items: Vec<Item>,
    ) -> Result<Vec<Item>, Halt> {
        if obj.name != quotes::LINE_OBJECT {
            return Ok(items);
        }
        loop {
            let ids: Vec<&str> = items.iter().filter_map(|item| item.id.as_deref()).collect();
            let left: HashSet<&str> = ids.iter().copied().collect();
            let refused: Vec<&str> = self.named.iter().filter(|id| !left.contains(*id)).copied().collect();
            let mut held = bundles::undeletable(conn, &ids).await?;
            for (id, product) in bundles::holding(conn, &ids, &refused).await? {
                let message = format!("\"{product}\" of this bundle was not deleted, so the bundle stays too");
                held.entry(id).or_insert_with(|| ApiError::bad_request("validation_failed", message));
            }
            if held.is_empty() {
                let levels = bundles::levels(conn, &ids).await?;
                items.sort_by_key(|item| item.id.as_ref().and_then(|id| levels.get(id)).copied());
                return Ok(items);
            }
            let mut free = Vec::with_capacity(items.len());
            for item in items {
                match item.id.as_ref().and_then(|id| held.remove(id)) {
                    Some(error) => self.fail(item.index, error, Stage::Early)?,
                    None => free.push(item),
                }
            }
            self.check(run)?;
            items = free;
        }
    }

    /// Этап 5: after-триггеры. Их отказ — отказ после записи.
    async fn after(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        obj: &ObjectMeta,
        event: Event,
        written: Vec<(Item, String)>,
    ) -> Result<(), Halt> {
        let mut survivors = written;
        if !survivors.is_empty() && run.has(conn, obj, Timing::After, event).await? {
            let ids: Vec<String> = survivors.iter().map(|(_, id)| id.clone()).collect();
            let mut records = if event == Event::Delete {
                // Из корзины представление записи не отдаёт: триггер получает ту, что была.
                survivors.iter().map(|(item, id)| (id.clone(), item.current.clone().unwrap_or_default())).collect()
            } else {
                read_records(conn, obj, &ids).await?
            };
            let mut kept = Vec::with_capacity(survivors.len());
            let mut subjects = Vec::with_capacity(survivors.len());
            for (item, id) in survivors {
                match records.remove(&id) {
                    Some(record) => {
                        subjects.push(Subject::new(record, item.old(event)));
                        kept.push((item, id));
                    }
                    None => self.fail(item.index, record_not_found(&id), Stage::After)?,
                }
            }
            run.fire_all(conn, obj, Timing::After, event, &mut subjects, self.all_or_none).await?;
            survivors = Vec::with_capacity(kept.len());
            for ((item, id), subject) in kept.into_iter().zip(subjects) {
                match subject.error {
                    Some(error) => self.fail(item.index, error, Stage::After)?,
                    None => survivors.push((item, id)),
                }
            }
            self.check(run)?;
        }
        let created = event == Event::Insert;
        self.saved.extend(survivors.into_iter().map(|(item, id)| (item.index, Done { id, created })));
        Ok(())
    }
}

/// Квота, к которой относится запись: сама шапка или квота строки.
fn quote_of(obj: &ObjectMeta, item: &Item, id: &str) -> Option<String> {
    match obj.name.as_str() {
        quotes::QUOTE_OBJECT => Some(id.to_string()),
        quotes::LINE_OBJECT | quotes::GROUP_OBJECT => {
            let quote = item.current.as_ref().or(Some(&item.body))?.get("quote_id")?;
            quote.as_str().map(str::to_string)
        }
        _ => None,
    }
}

/// Владельца записи меняет только тот, кто меняет её и без ручного доступа: иначе
/// получатель с уровнем `edit` забрал бы запись себе (`docs/record-sharing.md`). Тот
/// же владелец в теле — не смена. Строка записи уже заблокирована ([`Known::require`]).
async fn check_owner_change(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    body: &Value,
    current: &Value,
    known: &Known,
) -> Result<(), ApiError> {
    let Some(owner) = body.get("owner_id") else { return Ok(()) };
    if current.get("owner_id") == Some(owner) {
        return Ok(());
    }
    let allowed = match known.record(id).flatten().and_then(|found| found.own) {
        Some(own) => Some(own),
        None => {
            let own = access.own_condition(&obj.name, Action::Edit);
            let sql = format!("SELECT {} FROM {} t WHERE t.id = $1", Access::flag(&own), obj.table());
            sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_optional(conn).await?
        }
    };
    if allowed == Some(true) {
        return Ok(());
    }
    Err(ApiError::forbidden("only the owner of this record, their managers or users with Modify all can change its owner").with_field("owner_id"))
}

/// Равны ли значения: `12.50` из базы и `12.5` из браузера — одно число.
pub(crate) fn same_value(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x == y || x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same_value(x, y)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(key, x)| y.get(key).is_some_and(|y| same_value(x, y))),
        _ => a == b,
    }
}

/// Поле тем временем поменяли: молча затирать чужое нельзя. Правки разных полей друг другу не мешают, одинаковые — тоже.
async fn check_seen(conn: &mut PgConnection, obj: &ObjectMeta, seen: &Value, body: &Value, current: &Value) -> Result<(), ApiError> {
    let seen = seen.as_object().ok_or_else(|| ApiError::bad_request("invalid_body", format!("\"{SEEN}\" must be a JSON object")))?;
    let mut changed: Map<String, Value> = Map::new();
    for name in obj.fields.iter().map(|field| &field.name) {
        if let (Some(seen), Some(sent), Some(now)) = (seen.get(name), body.get(name), current.get(name))
            && !same_value(seen, now)
        {
            changed.insert(name.clone(), sent.clone());
        }
    }
    if changed.is_empty() {
        return Ok(());
    }
    // «13» с формы и 13 в базе — одно и то же. Негодное значение своим отказом ответит дальше.
    let mut savepoint = conn.begin().await?;
    let sent = crate::records::typed(&mut savepoint, obj, &Value::Object(changed.clone())).await.unwrap_or(changed);
    savepoint.rollback().await?;
    let errors: Vec<FieldError> = obj
        .fields
        .iter()
        .filter_map(|field| {
            let (sent, now) = (sent.get(&field.name)?, current.get(&field.name)?);
            if same_value(sent, now) {
                return None;
            }
            let label = &field.label;
            // Фразы — целиком: по ним узнают перевод.
            let shown = match now {
                Value::Number(n) => Some(n.as_f64().map_or_else(|| n.to_string(), |n| n.to_string())),
                Value::String(text) if field.references.is_none() && field.field_type != "datetime" && !text.contains('\n') && text.chars().count() <= 80 => Some(text.clone()),
                _ => None,
            };
            let message = match (now, shown) {
                (Value::Null, _) => format!("{label} has changed since you opened it and is now empty: save again to replace it, or cancel"),
                (Value::Bool(true), _) => format!("{label} has changed since you opened it and is now on: save again to replace it, or cancel"),
                (Value::Bool(false), _) => format!("{label} has changed since you opened it and is now off: save again to replace it, or cancel"),
                (Value::String(_), Some(value)) => {
                    format!("{label} has changed since you opened it and is now \"{value}\": save again to replace it, or cancel")
                }
                (_, Some(value)) => format!("{label} has changed since you opened it and is now {value}: save again to replace it, or cancel"),
                _ => format!("{label} has changed since you opened it: save again to replace it, or cancel"),
            };
            Some(FieldError {
                message,
                field: Some(field.name.clone()),
                authored: false,
                rule: None,
            })
        })
        .collect();
    if errors.is_empty() {
        return Ok(());
    }
    let mut error = ApiError::several("record_changed", errors);
    error.status = StatusCode::CONFLICT;
    Err(error)
}

/// Область видимости записи меняет только её владелец (и администратор), в том числе когда
/// этим же запросом меняется владелец (`docs/activities.md`). Руководитель, забравший запись
/// `Managers` себе, — уже владелец; запись `Owner` ему не видна, и забрать её он не может.
fn check_visibility_change(access: &Access, obj: &ObjectMeta, body: &Value, current: &Value) -> Result<(), ApiError> {
    const FIELD: &str = "visibility";
    match body.get(FIELD) {
        Some(value) if current.get(FIELD) != Some(value) => {}
        _ => return Ok(()),
    }
    if access.may_change_visibility(&obj.name, current.get("owner_id").and_then(Value::as_str)) {
        return Ok(());
    }
    Err(ApiError::forbidden("only the owner of this record can change who sees it").with_field(FIELD))
}

/// Записи по Id, как их видят триггеры: без `_access` и без проверки прав.
pub async fn read_records(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    ids: &[String],
) -> Result<HashMap<String, Value>, ApiError> {
    let sql = format!("SELECT t.id::text, to_jsonb(t) FROM {} t WHERE t.id = ANY($1)", obj.view());
    let rows: Vec<(String, Value)> =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(ids).fetch_all(conn).await?;
    Ok(rows.into_iter().collect())
}

/// Запрос по всем записям разом: `$1` — массив их значений, ответ — пары (номер с
/// единицы, значение). Если база отказала из-за значений одной из записей, — по
/// одной, каждая в своей точке сохранения: ошибка достаётся только ей. Нет строки
/// ответа — `None`.
async fn each_or_all(
    conn: &mut PgConnection,
    sql: &str,
    items: Vec<Value>,
) -> Result<Vec<Result<Option<Value>, ApiError>>, ApiError> {
    let mut savepoint = conn.begin().await?;
    match numbered(&mut savepoint, sql, Value::Array(items.clone())).await {
        Ok(rows) => {
            savepoint.commit().await?;
            let mut found = vec![Ok(None); items.len()];
            for (n, value) in rows {
                if let Some(slot) = usize::try_from(n - 1).ok().and_then(|i| found.get_mut(i)) {
                    *slot = Ok(Some(value));
                }
            }
            return Ok(found);
        }
        Err(error) if items.len() == 1 => {
            savepoint.rollback().await?;
            return Ok(vec![Err(error.into())]);
        }
        Err(_) => savepoint.rollback().await?,
    }
    let mut found = Vec::with_capacity(items.len());
    for item in items {
        let mut savepoint = conn.begin().await?;
        match numbered(&mut savepoint, sql, json!([item])).await {
            Ok(rows) => {
                savepoint.commit().await?;
                found.push(Ok(rows.into_iter().next().map(|(_, value)| value)));
            }
            Err(error) => {
                savepoint.rollback().await?;
                found.push(Err(error.into()));
            }
        }
    }
    Ok(found)
}

async fn numbered(conn: &mut PgConnection, sql: &str, items: Value) -> Result<Vec<(i32, Value)>, sqlx::Error> {
    sqlx::query_as(AssertSqlSafe(sql.to_string())).persistent(false).bind(items).fetch_all(conn).await
}

/// Умолчания пиклистов, закрытых для того, кто создаёт запись (`docs/field-permissions.md`:
/// «новая запись: поле, закрытое для правки, получает значение по умолчанию»).
/// Умолчание пиклиста ставит не база, а форма новой записи и импорт — по описанию
/// объекта глазами пользователя, где закрытого поля нет или оно только для чтения.
/// Поэтому закрытому полю его ставит пачка, по общему с импортом правилу
/// ([`crate::picklists`]); у пачки известны все поля.
struct ClosedPicklists {
    /// Закрытые пиклисты.
    closed: Vec<String>,
    rule: Picklists,
}

impl ClosedPicklists {
    /// `None` — закрытых пиклистов, которые пользователь не вправе менять, а по природе
    /// они меняются, у объекта нет (у администратора и системного доступа — всегда).
    async fn load(conn: &mut PgConnection, obj: &ObjectMeta, access: &Access) -> Result<Option<Self>, ApiError> {
        let closed: Vec<String> = obj
            .fields
            .iter()
            .filter(|f| {
                matches!(f.field_type.as_str(), "picklist" | "multipicklist")
                    && !f.read_only
                    && !access.field_writable(&obj.name, &f.name, Saving::New)
            })
            .map(|f| f.name.clone())
            .collect();
        if closed.is_empty() {
            return Ok(None);
        }
        Ok(Some(ClosedPicklists { closed, rule: Picklists::load(conn, obj).await? }))
    }

    /// Ставит умолчания закрытым пиклистам, которых нет в теле новой записи.
    fn add_defaults(&self, body: &mut Value) {
        self.rule.add_defaults(body, self.closed.iter().map(String::as_str), |_| true);
    }
}

/// Значения по умолчанию колонок таблицы объекта.
async fn column_defaults(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<Defaults, ApiError> {
    let rows: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT a.attname::text, pg_get_expr(d.adbin, d.adrelid), format_type(a.atttypid, a.atttypmod)
           FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          WHERE d.adrelid = $1::regclass",
    )
    .bind(obj.table())
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().map(|(name, expr, sql_type)| (name, (expr, sql_type))).collect())
}

/// Выражение SQL: JSON со значениями по умолчанию полей, которые можно записать.
pub(crate) async fn default_values(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<String, ApiError> {
    let given: Vec<String> = column_defaults(conn, obj)
        .await?
        .iter()
        .filter(|(name, _)| obj.field(name).is_some_and(|f| !f.read_only))
        .map(|(name, (default, _))| format!("{}, {default}", literal(name)))
        .collect();
    if given.is_empty() {
        return Ok("'{}'::jsonb".to_string());
    }
    let parts: Vec<String> =
        given.chunks(FIELDS_PER_CALL).map(|part| format!("jsonb_build_object({})", part.join(", "))).collect();
    Ok(format!("({})", parts.join(" || ")))
}

/// Будущие записи для before-триггеров вставки: значения из запроса, остальное — по
/// умолчанию. Чего до вставки ещё нет (Id, номер, даты), пусто; формулы — по этим значениям.
async fn upcoming_records(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    items: &[Item],
) -> Result<Vec<Result<Value, ApiError>>, ApiError> {
    let sql = format!(
        "SELECT x.n::int, to_jsonb(t){} FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x (item, n)
          CROSS JOIN LATERAL jsonb_populate_record(NULL::{}, {} || x.item) t",
        formula::recalculated(conn, &obj.name).await?,
        obj.view(),
        default_values(conn, obj).await?
    );
    let found = each_or_all(conn, &sql, items.iter().map(|item| item.body.clone()).collect()).await?;
    Ok(found.into_iter().map(|r| r.map(|v| v.unwrap_or_default())).collect())
}

/// Записи с новыми значениями для before-триггеров правки.
async fn edited_records(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    items: &[Item],
) -> Result<Vec<Result<Value, ApiError>>, ApiError> {
    let sql = format!(
        "SELECT x.n::int, to_jsonb(t){} FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x (item, n)
           JOIN {} o ON o.id = x.item ->> 'id'
          CROSS JOIN LATERAL jsonb_populate_record(o, x.item -> 'values') t",
        formula::recalculated(conn, &obj.name).await?,
        obj.view()
    );
    let list = items.iter().map(|item| json!({ "id": item.id, "values": item.body })).collect();
    let found = each_or_all(conn, &sql, list).await?;
    Ok(items
        .iter()
        .zip(found)
        .map(|(item, r)| r.and_then(|v| v.ok_or_else(|| record_not_found(item.id.as_deref().unwrap_or_default()))))
        .collect())
}

/// Поля, которые before-триггеры изменили в записи.
fn changed_fields(obj: &ObjectMeta, before: &Value, after: &Value) -> Map<String, Value> {
    obj.fields
        .iter()
        .filter(|f| before.get(&f.name) != after.get(&f.name))
        .map(|f| (f.name.clone(), after[&f.name].clone()))
        .collect()
}

fn is_empty(changes: &Value) -> bool {
    changes.as_object().is_none_or(Map::is_empty)
}

/// Добавляет к значениям записи то, что поставили триггеры. Ссылки проверяются: они
/// должны вести на существующие записи.
async fn add_changes(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    body: &Value,
    changes: Value,
    known: &Known,
) -> Result<Value, ApiError> {
    if is_empty(&changes) {
        return Ok(body.clone());
    }
    let system = run.system_access(conn).await?;
    check_known_references(conn, &system, obj, &changes, None, known).await?;
    let mut body = body.clone();
    if let (Some(body), Value::Object(changes)) = (body.as_object_mut(), changes) {
        body.extend(changes);
    }
    Ok(body)
}

/// Колонки записей по порядку первого появления.
fn columns_of(bodies: &[&Map<String, Value>]) -> Vec<String> {
    let mut columns: Vec<String> = Vec::new();
    for body in bodies {
        for name in body.keys() {
            if !columns.contains(name) {
                columns.push(name.clone());
            }
        }
    }
    columns
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// Пишет записи одним оператором; если база отказала, — по одной, каждую в своей
/// точке сохранения: упавшая получает свою ошибку, остальные остаются записанными.
async fn write_rows(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    event: Event,
    conversion: bool,
    defaults: &Defaults,
    items: &[Item],
) -> Result<Vec<Result<String, ApiError>>, ApiError> {
    let mut savepoint = conn.begin().await?;
    let error = match write_statement(&mut savepoint, obj, event, conversion, defaults, items).await {
        Ok(ids) => {
            savepoint.commit().await?;
            return Ok(ids);
        }
        Err(error) => error,
    };
    savepoint.rollback().await?;
    if let [item] = items {
        return Ok(vec![Err(write_error(conn, obj, error, item).await?)]);
    }
    let mut results = Vec::with_capacity(items.len());
    for item in items {
        let mut savepoint = conn.begin().await?;
        match write_statement(&mut savepoint, obj, event, conversion, defaults, std::slice::from_ref(item)).await {
            Ok(ids) => {
                savepoint.commit().await?;
                results.extend(ids);
            }
            Err(error) => {
                savepoint.rollback().await?;
                let error = write_error(conn, obj, error, item).await?;
                // Сервер, время или другой запрос, а не данные: остальные записи не пишутся, пачка падает. Ждать
                // взаимоблокировку на каждой записи — по секунде, а взятые блокировки держат остальных.
                if error.code == "conflict" || error.status.is_server_error() || error.code == "trigger_limit" {
                    return Err(error);
                }
                results.push(Err(error));
            }
        }
    }
    Ok(results)
}

/// Один INSERT или UPDATE на все записи; удаление — UPDATE, как в `crm.delete_record`. Значения разбирает база: записи передаются
/// JSON-массивом, `jsonb_populate_record` раскладывает их по колонкам представления.
async fn write_statement(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    event: Event,
    conversion: bool,
    defaults: &Defaults,
    items: &[Item],
) -> Result<Vec<Result<String, ApiError>>, sqlx::Error> {
    if event == Event::Delete {
        let line = obj.name == quotes::LINE_OBJECT;
        // Компоненты уносит с собой их бандл: иначе из корзины он вернулся бы без них.
        let sql = format!(
            "UPDATE {} SET is_deleted = true WHERE id = ANY ({}) AND NOT is_deleted RETURNING id::text",
            obj.table(),
            if line { "ARRAY(SELECT crm.top_lines($1))" } else { "$1" }
        );
        let ids: Vec<&str> = items.iter().filter_map(|item| item.id.as_deref()).collect();
        let mut deleted: Vec<String> =
            sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(&ids).fetch_all(&mut *conn).await?;
        if line {
            let carried: Vec<String> = sqlx::query_scalar("SELECT record_id::text FROM crm.cascade_delete WHERE record_id = ANY ($1)")
                .bind(&ids)
                .fetch_all(conn)
                .await?;
            deleted.extend(carried);
        }
        return Ok(ids
            .into_iter()
            .map(|id| match deleted.iter().any(|d| d == id) {
                true => Ok(id.to_string()),
                false => Err(ApiError::bad_request("trigger_failed", "a trigger deleted this record while it was being deleted")),
            })
            .collect());
    }
    let view = obj.view();
    let bodies: Vec<&Map<String, Value>> = items.iter().filter_map(|item| item.body.as_object()).collect();
    let columns = columns_of(&bodies);
    // Поле, которого у записи нет, получает значение по умолчанию (у правки — остаётся как было).
    let everywhere = |name: &String| bodies.iter().all(|body| body.contains_key(name));
    if event == Event::Insert {
        let values: Vec<String> = columns
            .iter()
            .map(|name| {
                let column = quote_ident(name);
                if everywhere(name) {
                    return format!("r.{column}");
                }
                let default = defaults
                    .get(name)
                    .map_or("NULL".to_string(), |(expr, sql_type)| format!("CAST(({expr}) AS {sql_type})"));
                format!("CASE WHEN x.item ? {} THEN r.{column} ELSE {default} END", literal(name))
            })
            .collect();
        // Строки вставляются по порядку x.n, и Id возвращаются в том же порядке. Допущение:
        // Postgres порядок RETURNING не документирует, но ModifyTable отдаёт строки по мере
        // вставки, а параллельного INSERT … SELECT нет, поэтому порядок ORDER BY x.n
        // сохраняется. Проверка длины ниже ловит потерю строки, но не перестановку.
        let (target, values, populate) = if columns.is_empty() {
            (String::new(), String::new(), String::new())
        } else {
            let list = columns.iter().map(|c| quote_ident(c)).collect::<Vec<_>>().join(", ");
            let populate = format!("CROSS JOIN LATERAL jsonb_populate_record(NULL::{view}, x.item) r");
            (format!(" ({list})"), values.join(", "), populate)
        };
        let sql = format!(
            "INSERT INTO {view} AS t{target}
             SELECT {values} FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x (item, n) {populate}
              ORDER BY x.n
             RETURNING t.id::text"
        );
        let list: Vec<&Value> = items.iter().map(|item| &item.body).collect();
        let ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(json!(list)).fetch_all(conn).await?;
        if ids.len() != items.len() {
            return Err(sqlx::Error::Protocol(format!("{} records inserted instead of {}", ids.len(), items.len())));
        }
        return Ok(ids.into_iter().map(Ok).collect());
    }
    let ids: Vec<String> = if columns.is_empty() {
        items.iter().filter_map(|item| item.id.clone()).collect()
    } else {
        let sets: Vec<String> = columns
            .iter()
            .map(|name| {
                let column = quote_ident(name);
                if everywhere(name) {
                    format!("{column} = r.{column}")
                } else {
                    format!("{column} = CASE WHEN x.item -> 'values' ? {} THEN r.{column} ELSE t.{column} END", literal(name))
                }
            })
            .collect();
        let sql = format!(
            "UPDATE {view} AS t SET {}
               FROM jsonb_array_elements($1::jsonb) AS x (item)
              CROSS JOIN LATERAL jsonb_populate_record(NULL::{view}, x.item -> 'values') r
             WHERE t.id = x.item ->> 'id'
             RETURNING t.id::text",
            sets.join(", ")
        );
        let list: Vec<Value> = items.iter().map(|item| json!({ "id": item.id, "values": item.body })).collect();
        if conversion {
            sqlx::query("SELECT set_config('crm.lead_conversion', 'on', true)").execute(&mut *conn).await?;
        }
        let ids = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(json!(list)).fetch_all(&mut *conn).await?;
        if conversion {
            sqlx::query("SELECT set_config('crm.lead_conversion', 'off', true)").execute(&mut *conn).await?;
        }
        ids
    };
    Ok(items
        .iter()
        .map(|item| {
            let id = item.id.clone().unwrap_or_default();
            if ids.contains(&id) {
                Ok(id)
            } else {
                Err(ApiError::bad_request("trigger_failed", "a trigger deleted this record while it was being saved"))
            }
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Дубль своего ключа (External ID, docs/import-by-key.md). Уникальность ключа
// держит индекс базы; его нарушение прерывает оператор, а чтобы назвать поле и
// сказать, не в корзине ли запись с этим ключом, нужен ещё запрос — после отката
// точки сохранения записи.
// ---------------------------------------------------------------------------

/// Ошибка записи одной записи: нарушение индекса ключа — 409 `duplicate_value` с
/// полем-ключом, остальное — по общему правилу (`error.rs`).
async fn write_error(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    error: sqlx::Error,
    item: &Item,
) -> Result<ApiError, ApiError> {
    let index = match &error {
        sqlx::Error::Database(db) if db.code().as_deref() == Some("23505") => db.constraint().map(str::to_string),
        _ => None,
    };
    let Some(index) = index.filter(|_| obj.external_ids().next().is_some()) else { return Ok(error.into()) };
    // Колонку называет сам индекс (crm.external_id_index), а не его имя: после
    // pg_dump/restore имена и номера колонок расходятся.
    let column: Option<String> = sqlx::query_scalar(
        "SELECT f.column_name FROM crm.field f
           JOIN pg_class t ON t.oid = f.object_rel
           JOIN pg_class ic ON ic.relnamespace = t.relnamespace AND ic.relname = $2
          WHERE f.object_rel = $1::regclass AND f.is_external_id
            AND crm.external_id_index(f.object_rel, f.column_name) = ic.oid",
    )
    .bind(obj.table())
    .bind(&index)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(field) = column.as_deref().and_then(|c| obj.field(c)) else { return Ok(error.into()) };
    duplicate_key(conn, obj, field, &item.body, item.id.as_deref()).await
}

/// Ошибка «ключ уже занят»: значение, которое пытались записать, и где лежит запись
/// с этим ключом.
async fn duplicate_key(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    field: &FieldMeta,
    body: &Value,
    id: Option<&str>,
) -> Result<ApiError, ApiError> {
    let column = quote_ident(&field.name);
    let matches = key_equals(&field.field_type, &format!("o.{column}"), &format!("r.{column}"));
    let sql = format!(
        "SELECT r.{column}::text, o.is_deleted
           FROM jsonb_populate_record(NULL::{view}, $1) r
           LEFT JOIN {table} o ON {matches} AND o.id IS DISTINCT FROM $2
          LIMIT 1",
        view = obj.view(),
        table = obj.table(),
    );
    let found: Option<(Option<String>, Option<bool>)> = sqlx::query_as(AssertSqlSafe(sql))
        .persistent(false)
        .bind(body)
        .bind(id)
        .fetch_optional(conn)
        .await?;
    let (value, deleted) = found.unwrap_or_default();
    let label = &field.label;
    let message = match (value, deleted == Some(true)) {
        (Some(value), false) => format!("another record already has this {label}: \"{value}\""),
        (Some(value), true) => format!("another record already has this {label}: \"{value}\" (it is in the Recycle Bin)"),
        (None, false) => format!("another record already has this {label}"),
        (None, true) => format!("another record already has this {label} (it is in the Recycle Bin)"),
    };
    Ok(ApiError::conflict("duplicate_value", message).with_field(&field.name))
}

// ---------------------------------------------------------------------------
// POST /api/records/{object}/batch
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BatchRequest {
    /// Первая же ошибка отменяет всю пачку; по умолчанию сохраняется всё, что можно.
    #[serde(default)]
    all_or_none: bool,
    /// Записи: с `id` — правка, без него — создание. Значения — как в `POST`/`PATCH`.
    records: Vec<Value>,
}

/// `POST /api/records/{object}/batch` — сохраняет до 200 записей. Ответ —
/// `{"results": [{"id", "action"} | {"error": {…}}]}` в порядке запроса.
pub async fn save_records(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<BatchRequest>,
) -> Result<Json<Value>, ApiError> {
    if body.records.is_empty() || body.records.len() > MAX_RECORDS {
        return Err(ApiError::bad_request("invalid_body", format!("send from 1 to {MAX_RECORDS} records")));
    }
    let mut entries = Vec::with_capacity(body.records.len());
    for (index, record) in body.records.into_iter().enumerate() {
        let Value::Object(mut values) = record else {
            return Err(ApiError::bad_request("invalid_body", format!("record {index} must be a JSON object")));
        };
        let id = match values.remove("id") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) => Some(id),
            Some(_) => {
                return Err(ApiError::bad_request("invalid_body", format!("the id of record {index} must be text"))
                    .with_field("id"));
            }
        };
        entries.push(Entry { id, body: Value::Object(values) });
    }
    if let Some((first, second)) = repeated_id(&entries) {
        return Err(duplicate_id(first, second));
    }

    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    // Смены руководителей идут под одной блокировкой; пачка берёт её заранее, до блокировок строк.
    if obj.name == USER_OBJECT && entries.iter().any(|e| e.body.get("manager_id").is_some()) {
        sqlx::query("SELECT crm.lock_manager_hierarchy()").execute(&mut *tx).await?;
    }
    let mut run = Run::new(&user).in_time_zone(&zone);
    let options = Options { all_or_none: body.all_or_none, user: Some(&user), ..Options::all_or_none(&access) };
    let results = save(&mut tx, &mut run, &obj, &options, &entries).await?;
    tx.commit().await?;
    let results: Vec<Value> = results
        .into_iter()
        .map(|result| match result {
            Ok(done) => done.to_json(),
            Err(error) => json!({ "error": error.body() }),
        })
        .collect();
    Ok(Json(json!({ "results": results })))
}

// ---------------------------------------------------------------------------
// POST /api/records/{object}/batch-delete
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeleteRequest {
    /// Первая же ошибка отменяет всю пачку; по умолчанию удаляется всё, что можно.
    #[serde(default)]
    all_or_none: bool,
    ids: Vec<String>,
}

/// `POST /api/records/{object}/batch-delete` — переносит в корзину до 200 записей. Ответ —
/// `{"results": [{"id", "action": "deleted"} | {"error": {…}}]}` в порядке запроса.
pub async fn delete_records(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<DeleteRequest>,
) -> Result<Json<Value>, ApiError> {
    if body.ids.is_empty() || body.ids.len() > MAX_RECORDS {
        return Err(ApiError::bad_request("invalid_body", format!("send from 1 to {MAX_RECORDS} ids")));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    let mut run = Run::new(&user).in_time_zone(&zone);
    let options = Options { all_or_none: body.all_or_none, user: Some(&user), ..Options::all_or_none(&access) };
    let results = delete(&mut tx, &mut run, &obj, &options, body.ids).await?;
    tx.commit().await?;
    let results: Vec<Value> = results
        .into_iter()
        .map(|result| match result {
            Ok(done) => json!({ "id": done.id, "action": "deleted" }),
            Err(error) => json!({ "error": error.body() }),
        })
        .collect();
    Ok(Json(json!({ "results": results })))
}
