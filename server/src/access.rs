//! Права доступа: что пользователь может делать с объектами и какие записи видит.
//!
//! Права складываются из двух частей (миграция 0013):
//!
//! - роли пользователя — чтение, создание, изменение и удаление по каждому объекту;
//!   у пользователя основная роль и дополнительные (миграция 0031,
//!   `docs/user-roles.md`), их права складываются;
//! - настройка объекта `sharing` — доступны ли записи, которыми владеет кто-то другой.
//!
//! Запись, которой владеет подчинённый пользователя (поле Manager, на любой
//! глубине, миграция 0025), для него — как своя: где настройка открывает запись
//! только владельцу, она открыта и его руководителям (`docs/role-hierarchy.md`).
//! Права роли при этом решают по-прежнему.
//!
//! Запись можно открыть вручную пользователю или роли — на чтение или на правку
//! (миграции 0030 и 0033, `docs/record-sharing.md`): для получателя (у роли — для
//! каждого её пользователя) и его руководителей она там, где открыта только
//! владельцу, — как своя на этом уровне, кроме удаления. Перечень ведут те, кто
//! вправе ([`Access::share_condition`]). Что открыто пользователю, читается один раз
//! на запрос вместе с правами ролей ([`Access::load`]).
//!
//! Записи дочернего объекта master-detail доступны так же, как главная: строку
//! видит тот, кто видит главную запись, а меняет тот, кто может менять главную.
//! Администратору доступно всё. Пользователей и роли видят все, меняет их
//! администратор.
//!
//! Доступ к записям выражен условием SQL ([`Access::condition`]): им же
//! отбираются списки, названия и проверяются ссылки, так что правило одно.
//!
//! Права на поля (миграция 0029, `docs/field-permissions.md`): роль открывает
//! поле для чтения или для правки; поле без настройки скрыто. Некоторые поля
//! открыты всегда (`crm.field_is_open`). Скрытого поля для пользователя нет:
//! все вопросы о нём — к [`Access::field_writable`] и соседним методам.

use std::collections::{BTreeMap, HashMap};

use axum::Json;
use axum::extract::{Path, State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::meta::{self, ObjectMeta, load_object, quote_ident};
use crate::{AppState, begin_as};

/// Объект пользователей.
pub const USER_OBJECT: &str = "app_user";
/// Объект ролей.
pub const ROLE_OBJECT: &str = "role";

/// Объекты, которыми управляет администратор: видят их все, права роли на них не действуют.
pub fn is_admin_object(object: &str) -> bool {
    matches!(object, USER_OBJECT | ROLE_OBJECT)
}

/// Права роли на один объект.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Permissions {
    pub read: bool,
    pub create: bool,
    pub edit: bool,
    pub delete: bool,
    /// Видеть чужие записи независимо от настройки объекта.
    pub view_all: bool,
    /// Менять и удалять чужие записи независимо от настройки объекта.
    pub modify_all: bool,
}

impl Permissions {
    const ALL: Permissions = Permissions {
        read: true,
        create: true,
        edit: true,
        delete: true,
        view_all: true,
        modify_all: true,
    };

    /// Право, которому не хватает другого: `(что, чего)`. Те же правила — в
    /// ограничении `object_permission_implied_check`.
    fn missing(&self) -> Option<(&'static str, &'static str)> {
        [
            (self.create, self.read, ("create", "read")),
            (self.edit, self.read, ("edit", "read")),
            (self.delete, self.edit, ("delete", "edit")),
            (self.view_all, self.read, ("view_all", "read")),
            (self.modify_all, self.edit, ("modify_all", "edit")),
            (self.modify_all, self.delete, ("modify_all", "delete")),
            (self.modify_all, self.view_all, ("modify_all", "view_all")),
        ]
        .into_iter()
        .find_map(|(given, needed, names)| (given && !needed).then_some(names))
    }
}

/// Действие над записями объекта.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Read,
    Create,
    Edit,
    Delete,
}

impl Action {
    fn verb(self) -> &'static str {
        match self {
            Action::Read => "view",
            Action::Create => "create",
            Action::Edit => "edit",
            Action::Delete => "delete",
        }
    }
}

/// Уровень доступа роли к полю: `None` — поля для неё нет, `Read` — видит, но не меняет,
/// `Edit` — видит и меняет (если поле по природе не только для чтения). Что из этого
/// получит пользователь, зависит и от прав роли на объект — [`Access::field_writable`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FieldAccess {
    None,
    Read,
    Edit,
}

/// Какое сохранение: новой записи (право роли Create) или существующей (Edit). От него
/// зависит, какие поля пользователь вправе задать.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Saving {
    New,
    Existing,
}

/// Поле, которое пользователю закрыто хотя бы в чём-то: видит ли он его и вправе ли
/// задать в новой записи и поменять в существующей. Невидимое не задаётся нигде.
#[derive(Debug, Clone, Copy)]
struct ClosedField {
    readable: bool,
    on_create: bool,
    on_edit: bool,
}

#[derive(Debug)]
struct ObjectAccess {
    label: String,
    key_prefix: String,
    sharing: String,
    has_owner: bool,
    /// Поля master-detail: (поле, главный объект).
    masters: Vec<(String, String)>,
    permissions: Permissions,
    /// Поля, закрытые для пользователя хотя бы в чём-то. Остальные он видит и задаёт
    /// при любом сохранении. У администратора пусто.
    closed: BTreeMap<String, ClosedField>,
}

/// Сколько строк перечней, открывающих записи пользователю (по всем объектам вместе),
/// условие доступа подставляет списком Id прямо в текст запроса. Больше — запасная
/// форма: условие читает перечень само (`docs/record-sharing.md`, «Как считается
/// условие»). Предел ограничивает и цену загрузки перечня на каждый запрос.
pub const SHARED_IDS_INLINE: usize = 5000;

/// Записи, открытые пользователю вручную (`crm.shared_records`: ему, его подчинённым
/// и их ролям). Читаются один раз на запрос в [`Access::load`]: как и права ролей,
/// фиксируются на его начало. Ответ сохранения перечитывает их
/// ([`Access::shared_now`]), чтобы `_access` показал ручной доступ на момент ответа.
#[derive(Debug, Default)]
pub struct Shared {
    /// Строк перечней больше [`SHARED_IDS_INLINE`]: Id не загружены, у всех объектов
    /// условие читает перечень само.
    too_many: bool,
    /// По объекту: Id записи → открыта ли она на правку (самый широкий уровень из
    /// строк: запись может быть открыта и пользователю, и его ролям).
    records: HashMap<String, BTreeMap<String, bool>>,
}

impl Shared {
    /// Перечень из строк (объект, Id записи, правка); строк больше `limit` — `too_many`.
    fn from_rows(rows: Vec<(String, String, bool)>, limit: usize) -> Self {
        if rows.len() > limit {
            return Shared { too_many: true, records: HashMap::new() };
        }
        let mut records: HashMap<String, BTreeMap<String, bool>> = HashMap::new();
        for (object, id, can_edit) in rows {
            *records.entry(object).or_default().entry(id).or_default() |= can_edit;
        }
        Shared { too_many: false, records }
    }
}

/// Как условие доступа берёт записи, открытые вручную, у одного объекта.
#[derive(Debug, PartialEq, Eq)]
enum SharedIds {
    /// Ни одной (для правки — ни одной с правкой): ветки перечня в условии нет.
    None,
    /// Литерал массива Id для `t.id = ANY (…)`.
    Literal(String),
    /// Запасная форма: перечень читает сам запрос.
    Query,
}

/// Id, который можно вписать в литерал: только ASCII-буквы и цифры, не пусто.
/// Id записи (`crm.record_id`) всегда таков; иной в текст запроса не попадает.
fn literal_safe(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Права одного пользователя на все объекты; загружаются на каждый запрос,
/// поэтому смена ролей, их прав, руководителя или ручного доступа действует со
/// следующего запроса. Внутри запроса зафиксированы права ролей, признак «есть
/// подчинённые» и перечень ручного доступа (в пределах `SHARED_IDS_INLINE`); список
/// подчинённых и перечень сверх предела условие читает в каждом операторе. Ответ
/// сохранения перечитывает перечень ([`Access::shared_now`]) для своего `_access`.
#[derive(Debug)]
pub struct Access {
    objects: HashMap<String, ObjectAccess>,
    /// Пользователь — чей-то руководитель: ему доступны и записи подчинённых.
    manages: bool,
    /// Записи, открытые пользователю вручную, на начало запроса; у администратора пусто.
    shared: Shared,
    /// Чей перечень загружен (пользователь запроса); у администратора и системного
    /// доступа триггеров `None` — перечня у них нет, и перечитывать нечего.
    shared_user: Option<String>,
}

#[derive(sqlx::FromRow)]
struct AccessRow {
    name: String,
    label: String,
    key_prefix: String,
    sharing: String,
    has_owner: bool,
    master_columns: Vec<String>,
    master_objects: Vec<String>,
    can_read: bool,
    can_create: bool,
    can_edit: bool,
    can_delete: bool,
    view_all: bool,
    modify_all: bool,
}

#[derive(sqlx::FromRow)]
struct ClosedFieldRow {
    object: String,
    column_name: String,
    readable: bool,
    on_create: bool,
    on_edit: bool,
}

impl Access {
    pub async fn load(conn: &mut PgConnection, user: &CurrentUser) -> Result<Self, ApiError> {
        let rows: Vec<AccessRow> = sqlx::query_as(
            "SELECT c.relname::text AS name, o.label, o.key_prefix, o.sharing,
                    crm.has_owner(o.rel) AS has_owner,
                    coalesce(m.columns, '{}') AS master_columns, coalesce(m.objects, '{}') AS master_objects,
                    coalesce(p.can_read, false) AS can_read, coalesce(p.can_create, false) AS can_create,
                    coalesce(p.can_edit, false) AS can_edit, coalesce(p.can_delete, false) AS can_delete,
                    coalesce(p.view_all, false) AS view_all, coalesce(p.modify_all, false) AS modify_all
               FROM crm.object_type o
               JOIN pg_class c ON c.oid = o.rel
               JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'crm'
               LEFT JOIN LATERAL (
                    SELECT array_agg(rl.column_name ORDER BY rl.column_name) AS columns,
                           array_agg(pc.relname::text ORDER BY rl.column_name) AS objects
                      FROM crm.relationship rl
                      JOIN pg_class pc ON pc.oid = rl.parent_rel
                     WHERE rl.child_rel = o.rel AND rl.type = 'masterdetail') m ON true
               LEFT JOIN (
                    -- Права всех ролей пользователя складываются: право есть, если оно
                    -- есть хотя бы у одной роли (docs/user-roles.md).
                    SELECT op.object_rel, bool_or(op.can_read) AS can_read, bool_or(op.can_create) AS can_create,
                           bool_or(op.can_edit) AS can_edit, bool_or(op.can_delete) AS can_delete,
                           bool_or(op.view_all) AS view_all, bool_or(op.modify_all) AS modify_all
                      FROM crm.object_permission op
                     WHERE op.role_id IN (SELECT crm.user_role_ids($1))
                     GROUP BY op.object_rel) p ON p.object_rel = o.rel",
        )
        .bind(&user.id)
        .fetch_all(&mut *conn)
        .await?;
        let objects = rows
            .into_iter()
            .map(|row| {
                let permissions = if user.is_admin {
                    Permissions::ALL
                } else if is_admin_object(&row.name) {
                    Permissions { read: true, view_all: true, ..Default::default() }
                } else {
                    Permissions {
                        read: row.can_read,
                        create: row.can_create,
                        edit: row.can_edit,
                        delete: row.can_delete,
                        view_all: row.view_all,
                        modify_all: row.modify_all,
                    }
                };
                let access = ObjectAccess {
                    label: row.label,
                    key_prefix: row.key_prefix,
                    sharing: row.sharing,
                    has_owner: row.has_owner,
                    masters: row.master_columns.into_iter().zip(row.master_objects).collect(),
                    permissions,
                    closed: BTreeMap::new(),
                };
                (row.name, access)
            })
            .collect();
        let mut access = Access { objects, manages: false, shared: Shared::default(), shared_user: None };
        if !user.is_admin {
            access.load_closed_fields(&mut *conn, user).await?;
            access.shared = load_shared(&mut *conn, &user.id).await?;
            access.shared_user = Some(user.id.clone());
        }
        // Администратору подчинённые ничего не добавят. Пользователь в корзине —
        // тоже подчинённый: звено цепочки остаётся, пока его не удалят насовсем.
        access.manages = !user.is_admin
            && sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM crm.app_user WHERE manager_id = $1)")
                .bind(&user.id)
                .fetch_one(conn)
                .await?;
        Ok(access)
    }

    /// Записи, открытые пользователю вручную, на момент вызова: перечень читается заново
    /// тем же путём, что в [`Access::load`] (тот же пользователь, тот же предел). Для
    /// ответа сохранения: его `_access` строится обычным условием
    /// ([`Access::condition_with`]) по этому перечню — так, как его построит следующий
    /// запрос, — и запись, которую пользователь потерял этим же запросом (отдал, у неё
    /// сменил владельца триггер, доступ сняли, пока правка ждала блокировки), отвечает
    /// `read: false`. Права ролей и признак «есть подчинённые» остаются на начало
    /// запроса. У администратора и системного доступа перечня нет — пусто без запросов.
    pub async fn shared_now(&self, conn: &mut PgConnection) -> Result<Shared, ApiError> {
        match &self.shared_user {
            Some(user_id) => load_shared(conn, user_id).await,
            None => Ok(Shared::default()),
        }
    }

    /// Поля всех объектов, закрытые для пользователя: не открытые всегда и такие, которые
    /// его роли не дают задать хотя бы в новой записи или в существующей. Права ролей
    /// складываются, но роль даёт полю только то, что даёт сама: чтение — если она читает
    /// объект, значение в новой записи — если создаёт его записи (Create), правку в
    /// существующей — если правит их (Edit); от роли, которая объект только читает, поле
    /// не больше чем читается. Настройки полей объекта, который роль не читает, хранятся,
    /// но не действуют (`docs/field-permissions.md`). Роль в корзине и пользователь без
    /// ролей не открывают ничего. То же правило по ролям показывает обзор прав
    /// ([`user_field_rights`]) — менять вместе.
    async fn load_closed_fields(&mut self, conn: &mut PgConnection, user: &CurrentUser) -> Result<(), ApiError> {
        let rows: Vec<ClosedFieldRow> = sqlx::query_as(
            "SELECT c.relname::text AS object, f.column_name, fp.object_rel IS NOT NULL AS readable,
                    coalesce(fp.on_create, false) AS on_create, coalesce(fp.on_edit, false) AS on_edit
               FROM crm.field f
               JOIN pg_class c ON c.oid = f.object_rel
               LEFT JOIN (
                    SELECT p.object_rel, p.column_name,
                           bool_or(p.can_edit AND op.can_create) AS on_create,
                           bool_or(p.can_edit AND op.can_edit) AS on_edit
                      FROM crm.field_permission p
                      JOIN crm.object_permission op
                        ON op.role_id = p.role_id AND op.object_rel = p.object_rel AND op.can_read
                     WHERE p.role_id IN (SELECT crm.user_role_ids($1))
                     GROUP BY p.object_rel, p.column_name) fp
                 ON fp.object_rel = f.object_rel AND fp.column_name = f.column_name
              WHERE NOT crm.field_is_open(f) AND (fp.on_create AND fp.on_edit) IS DISTINCT FROM true",
        )
        .bind(&user.id)
        .fetch_all(conn)
        .await?;
        for row in rows {
            if let Some(o) = self.objects.get_mut(&row.object) {
                let field = ClosedField { readable: row.readable, on_create: row.on_create, on_edit: row.on_edit };
                o.closed.insert(row.column_name, field);
            }
        }
        Ok(())
    }

    /// Скрыто ли поле от пользователя: для него этого поля нет. О неизвестном поле не
    /// судит: его нет в реестре, и об этом скажет вызывающий.
    pub fn field_hidden(&self, object: &str, field: &str) -> bool {
        self.closed_field(object, field).is_some_and(|f| !f.readable)
    }

    /// Дают ли роли задать поле при этом сохранении: создании записи или правке
    /// существующей. Поле, которое по природе только для чтения, отсекает вызывающий.
    pub fn field_writable(&self, object: &str, field: &str, saving: Saving) -> bool {
        self.closed_field(object, field).is_none_or(|f| match saving {
            Saving::New => f.on_create,
            Saving::Existing => f.on_edit,
        })
    }

    fn closed_field(&self, object: &str, field: &str) -> Option<&ClosedField> {
        self.objects.get(object).and_then(|o| o.closed.get(field))
    }

    /// Скрытые от пользователя поля объекта, по имени.
    pub fn hidden_fields(&self, object: &str) -> Vec<&str> {
        self.objects.get(object).map_or_else(Vec::new, |o| {
            o.closed.iter().filter(|(_, field)| !field.readable).map(|(name, _)| name.as_str()).collect()
        })
    }

    /// Выражение SQL с JSON записи псевдонима `t` без ключей скрытых полей.
    pub fn record_json(&self, object: &str) -> String {
        let hidden = self.hidden_fields(object);
        if hidden.is_empty() {
            return "to_jsonb(t)".to_string();
        }
        let names: Vec<String> = hidden.iter().map(|name| format!("'{}'", name.replace('\'', "''"))).collect();
        format!("(to_jsonb(t) - ARRAY[{}]::text[])", names.join(", "))
    }

    /// Ошибка для пользователя: поле, скрытое от него, она не называет (ошибка правила
    /// проверки и дубль ключа по такому полю показываются без поля).
    pub fn without_hidden_fields(&self, object: &str, error: ApiError) -> ApiError {
        self.redact(object, error, false)
    }

    /// То же, но поле остаётся в ошибке: его видит скрипт триггера, получивший отказ
    /// вложенной операции (`e.field`); пользователю такой текст не уходит, только общий.
    pub fn with_generic_text(&self, object: &str, error: ApiError) -> ApiError {
        self.redact(object, error, true)
    }

    fn redact(&self, object: &str, mut error: ApiError, keep_field: bool) -> ApiError {
        let hidden = |field: &Option<String>| field.as_deref().is_some_and(|f| self.field_hidden(object, f));
        // Текст серверной ошибки подписывает поле и может приводить его значение, поэтому
        // у убранного поля заменяется общим; текст администратора остаётся.
        let generic = |code: &str| {
            if code == "duplicate_value" {
                "another record already has the same value in a field you have no access to"
            } else {
                "a value set automatically was rejected"
            }
        };
        if error.errors.is_empty() {
            if hidden(&error.field) {
                if !keep_field {
                    error.field = None;
                }
                if !error.authored {
                    error.message = generic(&error.code).to_string();
                }
            }
            return error;
        }
        let mut changed = false;
        for e in &mut error.errors {
            if hidden(&e.field) {
                changed = true;
                if !keep_field {
                    e.field = None;
                }
                if !e.authored {
                    e.message = generic(&error.code).to_string();
                }
            }
        }
        if changed {
            error.field = error.errors.first().and_then(|e| e.field.clone());
            error.message = error.errors.iter().map(|e| e.message.as_str()).collect::<Vec<_>>().join("; ");
        }
        error
    }

    /// Разрешают ли роли действие над объектом. Доступ к самой записи —
    /// отдельно, см. [`Access::condition`].
    pub fn can(&self, object: &str, action: Action) -> bool {
        self.objects.get(object).is_some_and(|o| match action {
            Action::Read => o.permissions.read,
            Action::Create => o.permissions.create,
            Action::Edit => o.permissions.edit,
            Action::Delete => o.permissions.delete,
        })
    }

    /// Объекты, с записями которых роль разрешает действие, по имени.
    pub fn objects_allowing(&self, action: Action) -> Vec<&str> {
        let mut names: Vec<&str> =
            self.objects.keys().map(String::as_str).filter(|name| self.can(name, action)).collect();
        names.sort_unstable();
        names
    }

    /// Подпись объекта для сообщений.
    pub fn label<'a>(&'a self, object: &'a str) -> &'a str {
        self.objects.get(object).map_or(object, |o| &o.label)
    }

    pub fn require(&self, object: &str, action: Action) -> Result<(), ApiError> {
        if self.can(object, action) {
            return Ok(());
        }
        if is_admin_object(object) {
            return Err(ApiError::forbidden("administrator rights are required"));
        }
        let label = self.label(object);
        Err(ApiError::forbidden(format!("your roles do not allow you to {} {label} records", action.verb())))
    }

    /// Условие `WHERE` над записями объекта с псевдонимом `t`: к каким из них
    /// пользователь допущен (администратор — ко всем: у него все права). Подходит
    /// и таблице, и представлению объекта. Записи с владельцем, закрытые от
    /// чужих, доступны владельцу и его руководителям, а для чтения и правки — ещё
    /// и тем, кому их открыли вручную (пользователю или его роли), и их руководителям
    /// (`crm.shared_records`, `docs/record-sharing.md`): правку даёт строка перечня с
    /// `can_edit`, удаление перечень не даёт. Список владельцев (он и
    /// `crm.subordinate_ids`) считается один раз на выполнение (InitPlan), записи из
    /// перечня вписаны в текст литералом (загружены в [`Access::load`]), а сверх
    /// [`SHARED_IDS_INLINE`] — подзапросом. Текст условия у каждого пользователя свой:
    /// оператор с ним — только `.persistent(false)`.
    pub fn condition(&self, object: &str, action: Action) -> String {
        self.record_condition(object, action, Some(&self.shared))
    }

    /// То же, что [`Access::condition`], но по перечню ручного доступа `shared`, а не
    /// по загруженному в начале запроса: перечитанному [`Access::shared_now`] для
    /// `_access` ответа сохранения. Форма условия та же (литерал, без перечня, запасная
    /// сверх предела) — ровно та, которой пойдёт следующий запрос пользователя.
    pub fn condition_with(&self, shared: &Shared, object: &str, action: Action) -> String {
        self.record_condition(object, action, Some(shared))
    }

    /// Перечень ручного доступа на начало запроса — тот, по которому строится
    /// [`Access::condition`].
    pub fn shared(&self) -> &Shared {
        &self.shared
    }

    /// То же, что [`Access::condition`], но без ручного доступа: так пользователь
    /// допущен к записи как владелец, его руководитель или по правам роли. Сменить
    /// владельца записи может только тот, кто меняет её и так.
    pub fn own_condition(&self, object: &str, action: Action) -> String {
        self.record_condition(object, action, None)
    }

    /// Выражение SQL над строкой `t`: вправе ли пользователь вести перечень ручного
    /// доступа к записи (то же отдаётся в `_access.share`). Ведут его владелец, его
    /// руководители, роль с Modify all и администратор — у объекта с владельцем, не
    /// дочернего master-detail и не открытого всем (`read_write`), и если роль
    /// читает объект.
    pub fn share_condition(&self, object: &str) -> String {
        let Some(o) = self.objects.get(object) else { return "false".to_string() };
        if !o.permissions.read || !o.has_owner || !o.masters.is_empty() || o.sharing == "read_write" {
            return "false".to_string();
        }
        // Modify all включает View all: такой пользователь видит все записи.
        // Делиться можно только записью, у которой есть владелец.
        if o.permissions.modify_all { "t.owner_id IS NOT NULL".to_string() } else { self.owned() }
    }

    /// Условие доступа как значение в списке выбора: у записи без владельца сравнение
    /// `t.owner_id = …` даёт NULL, а ответом должно быть `false`. В `WHERE` оборачивать
    /// не нужно — там NULL и так «нет».
    pub fn flag(condition: &str) -> String {
        format!("coalesce(({condition}), false)")
    }

    /// Запись принадлежит пользователю или его подчинённому.
    fn owned(&self) -> String {
        format!("t.owner_id = {}", self.me_and_subordinates())
    }

    /// Правая часть сравнения «пользователь или его подчинённый»: у руководителя —
    /// `ANY` по списку, который считается один раз на запрос.
    fn me_and_subordinates(&self) -> &'static str {
        if self.manages {
            "ANY (ARRAY(SELECT crm.current_user_id() UNION ALL SELECT crm.subordinate_ids(crm.current_user_id())))"
        } else {
            "(SELECT crm.current_user_id())"
        }
    }

    /// Условие доступа; `shared` — перечень ручного доступа, `None` — без него.
    fn record_condition(&self, object: &str, action: Action, shared: Option<&Shared>) -> String {
        let Some(o) = self.objects.get(object).filter(|_| self.can(object, action)) else {
            return "false".to_string();
        };
        if !o.masters.is_empty() {
            let master_action = if action == Action::Read { Action::Read } else { Action::Edit };
            let parts: Vec<String> = o
                .masters
                .iter()
                .map(|(column, master)| (column, master, self.record_condition(master, master_action, shared)))
                // Доступны все главные записи — незачем их и перебирать.
                .filter(|(_, _, condition)| condition != "true")
                .map(|(column, master, condition)| {
                    format!(
                        "t.{} IN (SELECT t.id FROM crm.{} t WHERE {condition})",
                        quote_ident(column),
                        quote_ident(master)
                    )
                })
                .collect();
            return if parts.is_empty() { "true".to_string() } else { format!("({})", parts.join(" AND ")) };
        }
        let open = if action == Action::Read {
            o.permissions.view_all || o.sharing != "private"
        } else {
            o.permissions.modify_all || o.sharing == "read_write"
        };
        match (open, o.has_owner, shared) {
            (true, _, _) => "true".to_string(),
            (false, true, None) => self.owned(),
            (false, true, Some(_)) if action == Action::Delete => self.owned(),
            (false, true, Some(shared)) => match shared_ids(shared, object, action == Action::Edit) {
                SharedIds::None => self.owned(),
                // Литерал — константа для планировщика: проверка хешируется, а у
                // `t.id` остаётся индекс первичного ключа.
                SharedIds::Literal(ids) => format!("({} OR t.id = ANY ('{ids}'::text[]))", self.owned()),
                SharedIds::Query => {
                    // Кому что открыто — `crm.shared_records` (0033): перечни пользователя,
                    // его подчинённых и их ролей.
                    let rel = format!("crm.{}", quote_ident(object)).replace('\'', "''");
                    let edit = if action == Action::Edit { " AND s.can_edit" } else { "" };
                    format!(
                        "({} OR t.id IN (SELECT s.record_id FROM crm.shared_records(crm.current_user_id()) s \
                         WHERE s.object_rel = '{rel}'::regclass{edit}))",
                        self.owned()
                    )
                }
            },
            (false, false, _) => "false".to_string(),
        }
    }

    /// Доступ к записям объекта для клиента: `private`, `read`, `read_write`
    /// либо `master` — как у главной записи.
    pub fn sharing(&self, object: &str) -> &str {
        match self.objects.get(object) {
            Some(o) if !o.masters.is_empty() => "master",
            Some(o) => &o.sharing,
            None => "private",
        }
    }

    pub fn permissions(&self, object: &str) -> Permissions {
        self.objects.get(object).map(|o| o.permissions).unwrap_or_default()
    }

    /// Объекты, записям которых могут принадлежать эти Id, если пользователь их читает.
    pub fn readable_objects_of<'a>(&'a self, ids: &[String]) -> Vec<&'a str> {
        let mut names: Vec<&str> = self
            .objects
            .iter()
            .filter(|(_, o)| o.permissions.read && ids.iter().any(|id| id.starts_with(&o.key_prefix)))
            .map(|(name, _)| name.as_str())
            .collect();
        names.sort_unstable();
        names
    }
}

/// Записи объекта из перечня `shared`: для чтения — все, для правки — открытые на
/// правку. Перечень сверх предела или Id, который нельзя вписать в литерал, — запасная
/// форма для всего объекта.
fn shared_ids(shared: &Shared, object: &str, edit: bool) -> SharedIds {
    if shared.too_many {
        return SharedIds::Query;
    }
    let Some(records) = shared.records.get(object) else { return SharedIds::None };
    if !records.keys().all(|id| literal_safe(id)) {
        return SharedIds::Query;
    }
    let ids: Vec<String> =
        records.iter().filter(|(_, can_edit)| !edit || **can_edit).map(|(id, _)| format!("\"{id}\"")).collect();
    if ids.is_empty() { SharedIds::None } else { SharedIds::Literal(format!("{{{}}}", ids.join(","))) }
}

/// Записи, открытые пользователю вручную (`crm.shared_records`, 0033) — не больше
/// [`SHARED_IDS_INLINE`] строк перечней: на строку больше хватает, чтобы понять,
/// что предел превышен, и дальше перечень не читается.
///
/// Получатели — пользователь, его подчинённые и их роли — читаются первым запросом
/// и уходят во второй массивами (`crm.shared_records_of`): массивы-константы
/// планировщик видит и идёт индексами получателей, а у `crm.shared_records` их
/// размер ему неизвестен, и при немногих получателях с большими перечнями он может
/// читать `crm.record_share` целиком. Без кэша операторов: общий план после пятого
/// выполнения снова не знал бы массивов.
async fn load_shared(conn: &mut PgConnection, user_id: &str) -> Result<Shared, ApiError> {
    // Роли — вызовом в списке выбора, как в `crm.shared_records`: в `FROM` функция
    // встраивается, и планировщик перебирает все роли на каждого получателя.
    let (users, roles): (Vec<String>, Vec<String>) = sqlx::query_as(
        "WITH p (id) AS (SELECT $1::crm.record_id UNION SELECT crm.subordinate_ids($1))
         SELECT ARRAY(SELECT p.id::text FROM p),
                ARRAY(SELECT DISTINCT crm.user_role_ids(p.id)::text FROM p)",
    )
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?;
    let rows: Vec<(String, String, bool)> = sqlx::query_as(
        "SELECT c.relname::text, s.record_id::text, s.can_edit
           FROM crm.shared_records_of($1::text[], $2::text[]) s
           JOIN pg_class c ON c.oid = s.object_rel
          LIMIT $3",
    )
    .persistent(false)
    .bind(&users)
    .bind(&roles)
    .bind(i64::try_from(SHARED_IDS_INLINE + 1).unwrap_or(i64::MAX))
    .fetch_all(conn)
    .await?;
    Ok(Shared::from_rows(rows, SHARED_IDS_INLINE))
}

#[cfg(test)]
impl Access {
    /// Права для проверок модулей без базы: полные права на объекты `objects` и
    /// закрытые поля `closed` — (объект, поле, уровень).
    pub(crate) fn for_tests(objects: &[&str], closed: &[(&str, &str, FieldAccess)]) -> Self {
        let mut objects: HashMap<String, ObjectAccess> = objects
            .iter()
            .map(|name| {
                let access = ObjectAccess {
                    label: name.to_string(),
                    key_prefix: String::new(),
                    sharing: "read_write".to_string(),
                    has_owner: false,
                    masters: Vec::new(),
                    permissions: Permissions::ALL,
                    closed: BTreeMap::new(),
                };
                (name.to_string(), access)
            })
            .collect();
        for (object, field, level) in closed {
            objects.get_mut(*object).expect("closed fields of a known object").closed.insert(
                field.to_string(),
                ClosedField {
                    readable: *level != FieldAccess::None,
                    on_create: *level == FieldAccess::Edit,
                    on_edit: *level == FieldAccess::Edit,
                },
            );
        }
        Access { objects, manages: false, shared: Shared::default(), shared_user: None }
    }

    /// Те же права с перечнем ручного доступа — строками (объект, Id записи, правка),
    /// как их отдаёт `crm.shared_records`; предел — настоящий.
    pub(crate) fn with_shared(mut self, rows: &[(&str, &str, bool)]) -> Self {
        let rows = rows.iter().map(|(object, id, edit)| (object.to_string(), id.to_string(), *edit)).collect();
        self.shared = Shared::from_rows(rows, SHARED_IDS_INLINE);
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn field_levels_and_record_json() {
        let access = Access::for_tests(
            &["account", "contact"],
            &[("account", "industry", FieldAccess::None), ("account", "it's", FieldAccess::None),
              ("account", "fax", FieldAccess::Read)],
        );
        for (object, field, hidden, writable) in
            [("account", "industry", true, false), ("account", "fax", false, false), ("account", "phone", false, true),
             ("contact", "industry", false, true)]
        {
            assert_eq!(access.field_hidden(object, field), hidden, "{object}.{field}");
            for saving in [Saving::New, Saving::Existing] {
                assert_eq!(access.field_writable(object, field, saving), writable, "{object}.{field} {saving:?}");
            }
        }
        assert_eq!(access.hidden_fields("account"), ["industry", "it's"]);
        assert_eq!(access.record_json("account"), "(to_jsonb(t) - ARRAY['industry', 'it''s']::text[])");
        assert_eq!(access.record_json("contact"), "to_jsonb(t)");
        let error = ApiError::several(
            "validation_failed",
            vec![
                crate::error::FieldError { message: "a".into(), field: Some("industry".into()), authored: false },
                crate::error::FieldError { message: "b".into(), field: Some("fax".into()), authored: true },
            ],
        );
        let error = access.without_hidden_fields("account", error);
        assert_eq!(error.field, None);
        assert_eq!(error.errors.iter().map(|e| e.field.as_deref()).collect::<Vec<_>>(), [None, Some("fax")]);
        // Серверный текст убранного поля заменён, текст администратора остался; сводный согласован.
        assert_eq!(error.errors[0].message, "a value set automatically was rejected");
        assert_eq!(error.errors[1].message, "b");
        assert_eq!(error.message, "a value set automatically was rejected; b");
    }

    fn field_error(message: &str, field: &str, authored: bool) -> crate::error::FieldError {
        crate::error::FieldError { message: message.into(), field: Some(field.into()), authored }
    }

    fn several(errors: Vec<crate::error::FieldError>) -> ApiError {
        ApiError::several("validation_failed", errors)
    }

    fn fields_of(error: &ApiError) -> Vec<Option<&str>> {
        error.errors.iter().map(|e| e.field.as_deref()).collect()
    }

    const GENERIC: &str = "a value set automatically was rejected";

    /// Несколько ошибок: у ошибки по скрытому полю без авторского текста текст общий и поля нет,
    /// сводные `message` и `field` пересобраны по ошибкам после очистки (MC-17).
    #[test]
    fn redact_rebuilds_the_summary_of_several_errors() {
        let access = Access::for_tests(&["account"], &[("account", "industry", FieldAccess::None)]);
        // Скрытая — вторая: поле сводной ошибки — первой, видимой.
        let error = several(vec![
            field_error("Phone is bad", "phone", false),
            field_error("Industry \"Mining\"", "industry", false),
        ]);
        let error = access.without_hidden_fields("account", error);
        assert_eq!(fields_of(&error), [Some("phone"), None]);
        assert_eq!(error.errors[1].message, GENERIC);
        assert_eq!(error.message, format!("Phone is bad; {GENERIC}"));
        assert_eq!(error.field.as_deref(), Some("phone"));
        assert!(!error.message.contains("Mining"), "{}", error.message);

        // Скрытая — первая: у сводной ошибки поля нет, а не поле следующей.
        let error = several(vec![
            field_error("Industry \"Mining\"", "industry", false),
            field_error("Phone is bad", "phone", false),
        ]);
        let error = access.without_hidden_fields("account", error);
        assert_eq!(fields_of(&error), [None, Some("phone")]);
        assert_eq!(error.message, format!("{GENERIC}; Phone is bad"));
        assert_eq!(error.field, None);
        assert_eq!((error.code.as_ref(), error.status), ("validation_failed", axum::http::StatusCode::BAD_REQUEST));
    }

    /// Текст администратора не заменяется, но скрытое поле из ошибки убирается.
    #[test]
    fn redact_keeps_authored_text_but_drops_the_hidden_field() {
        let access = Access::for_tests(&["account"], &[("account", "industry", FieldAccess::None)]);
        let error = several(vec![field_error("No mining", "industry", true), field_error("No mines", "phone", true)]);
        let error = access.without_hidden_fields("account", error);
        assert_eq!(fields_of(&error), [None, Some("phone")]);
        assert_eq!(error.message, "No mining; No mines");
        assert_eq!(error.field, None);
    }

    /// `with_generic_text`: текст общий, поле остаётся (его видит скрипт триггера).
    #[test]
    fn redact_with_generic_text_keeps_the_field() {
        let access = Access::for_tests(&["account"], &[("account", "industry", FieldAccess::None)]);
        let error = several(vec![
            field_error("Industry \"Mining\"", "industry", false),
            field_error("Phone is bad", "phone", false),
        ]);
        let error = access.with_generic_text("account", error);
        assert_eq!(fields_of(&error), [Some("industry"), Some("phone")]);
        assert_eq!(error.message, format!("{GENERIC}; Phone is bad"));
        assert_eq!(error.field.as_deref(), Some("industry"));
    }

    /// Ни одной ошибки по скрытому полю — ошибка не меняется, в том числе сводные `message` и `field`.
    #[test]
    fn redact_leaves_an_error_without_hidden_fields_as_it_is() {
        let access = Access::for_tests(
            &["account"],
            &[("account", "industry", FieldAccess::None), ("account", "fax", FieldAccess::Read)],
        );
        let mut error =
            several(vec![field_error("Fax is bad", "fax", false), field_error("Phone is bad", "phone", false)]);
        error.message = "Two problems".into();
        error.field = Some("phone".into());
        let error = access.without_hidden_fields("account", error);
        assert_eq!(fields_of(&error), [Some("fax"), Some("phone")]);
        assert_eq!(error.errors.iter().map(|e| e.message.as_str()).collect::<Vec<_>>(), ["Fax is bad", "Phone is bad"]);
        assert_eq!((error.message.as_str(), error.field.as_deref()), ("Two problems", Some("phone")));
    }

    /// Вести перечень можно только у записи с владельцем, не дочерней, не открытой
    /// всем и только если роль читает объект; Modify all — у любой такой записи.
    #[test]
    fn share_condition_needs_a_closed_owned_object_the_role_reads() {
        let object = |sharing: &str, has_owner: bool, masters: Vec<(String, String)>, permissions: Permissions| {
            ObjectAccess {
                label: String::new(),
                key_prefix: String::new(),
                sharing: sharing.to_string(),
                has_owner,
                masters,
                permissions,
                closed: BTreeMap::new(),
            }
        };
        let read = Permissions { read: true, ..Default::default() };
        let master = vec![("deal_id".to_string(), "deal".to_string())];
        let objects = HashMap::from([
            ("deal".to_string(), object("private", true, Vec::new(), read)),
            ("hidden".to_string(), object("private", true, Vec::new(), Permissions { read: false, ..read })),
            ("open".to_string(), object("read_write", true, Vec::new(), read)),
            ("ownerless".to_string(), object("read", false, Vec::new(), read)),
            ("line".to_string(), object("private", true, master, read)),
            ("all".to_string(), object("read", true, Vec::new(), Permissions::ALL)),
        ]);
        let access = Access { objects, manages: false, shared: Shared::default(), shared_user: None };
        for name in ["hidden", "open", "ownerless", "line", "missing"] {
            assert_eq!(access.share_condition(name), "false", "{name}");
        }
        assert_eq!(access.share_condition("all"), "t.owner_id IS NOT NULL");
        assert_eq!(access.share_condition("deal"), "t.owner_id = (SELECT crm.current_user_id())");
        let manager = Access { manages: true, ..access };
        assert!(manager.share_condition("deal").contains("crm.subordinate_ids"));
    }

    const OWNED: &str = "t.owner_id = (SELECT crm.current_user_id())";
    const A: &str = "001000000000001AAA";
    const B: &str = "001000000000002AAA";
    const C: &str = "001000000000003AAA";
    const D: &str = "001000000000004AAA";

    /// Закрытые объекты с владельцем `deal` и `memo`, дочерний `line` (master-detail к
    /// `deal`); роль может всё, кроме View all и Modify all.
    fn closed_objects(rows: &[(&str, &str, bool)]) -> Access {
        let rights = Permissions { view_all: false, modify_all: false, ..Permissions::ALL };
        let object = |masters: Vec<(String, String)>| ObjectAccess {
            label: String::new(),
            key_prefix: String::new(),
            sharing: "private".to_string(),
            has_owner: true,
            masters,
            permissions: rights,
            closed: BTreeMap::new(),
        };
        let objects = HashMap::from([
            ("deal".to_string(), object(Vec::new())),
            ("memo".to_string(), object(Vec::new())),
            ("line".to_string(), object(vec![("deal_id".to_string(), "deal".to_string())])),
        ]);
        Access { objects, manages: false, shared: Shared::default(), shared_user: None }.with_shared(rows)
    }

    fn literal(ids: &[&str]) -> String {
        let quoted: Vec<String> = ids.iter().map(|id| format!("\"{id}\"")).collect();
        format!("({OWNED} OR t.id = ANY ('{{{}}}'::text[]))", quoted.join(","))
    }

    fn fallback(object: &str, edit: &str) -> String {
        format!(
            "({OWNED} OR t.id IN (SELECT s.record_id FROM crm.shared_records(crm.current_user_id()) s \
             WHERE s.object_rel = 'crm.\"{object}\"'::regclass{edit}))"
        )
    }

    /// Перечень — литералом: для чтения все Id объекта, для правки — открытые на правку
    /// хотя бы одной строкой (запись открыта и пользователю, и его роли); удаление и
    /// «без ручного доступа» перечня не содержат; объект без Id — одно сравнение с владельцем.
    #[test]
    fn shared_records_go_into_the_condition_as_a_literal() {
        let access = closed_objects(&[
            ("deal", B, true),
            ("deal", A, false),
            ("deal", C, false),
            ("deal", C, true),
            ("deal", A, false),
        ]);
        assert_eq!(access.condition("deal", Action::Read), literal(&[A, B, C]));
        assert_eq!(access.condition("deal", Action::Edit), literal(&[B, C]));
        assert_eq!(access.condition("deal", Action::Delete), OWNED);
        assert_eq!(access.own_condition("deal", Action::Read), OWNED);
        assert_eq!(access.own_condition("deal", Action::Edit), OWNED);
        assert_eq!(access.condition("memo", Action::Read), OWNED);
        assert_eq!(access.condition("memo", Action::Edit), OWNED);

        // Открытое только на чтение не даёт ветки перечня в условии правки.
        let read_only = closed_objects(&[("deal", A, false)]);
        assert_eq!(read_only.condition("deal", Action::Read), literal(&[A]));
        assert_eq!(read_only.condition("deal", Action::Edit), OWNED);

        // Без перечня — как до ручного доступа.
        let nothing = closed_objects(&[]);
        assert_eq!(nothing.condition("deal", Action::Read), OWNED);
        assert_eq!(nothing.condition("deal", Action::Edit), OWNED);
    }

    /// Уровни одного Id сливаются в самый широкий при любом порядке строк: «правка, затем
    /// чтение» не стирает правку (у C порядок обратный).
    #[test]
    fn an_edit_row_is_not_overwritten_by_a_later_read_row() {
        let access = closed_objects(&[("deal", D, true), ("deal", D, false)]);
        assert_eq!(access.condition("deal", Action::Read), literal(&[D]));
        assert_eq!(access.condition("deal", Action::Edit), literal(&[D]));
    }

    /// Перечень сверх предела — запасная форма у всех объектов, в том числе у объекта,
    /// которому ничего не открыто; ровно предел — ещё литерал.
    #[test]
    fn shared_records_over_the_limit_are_read_by_the_query() {
        let ids: Vec<String> = (0..=SHARED_IDS_INLINE).map(|n| format!("001{n:015}")).collect();
        let rows: Vec<(&str, &str, bool)> = ids.iter().map(|id| ("deal", id.as_str(), true)).collect();

        let at_limit = closed_objects(&rows[..SHARED_IDS_INLINE]);
        let condition = at_limit.condition("deal", Action::Edit);
        assert!(condition.starts_with(&format!("({OWNED} OR t.id = ANY ('{{\"{}\",", ids[0])), "{}", &condition[..120]);
        assert!(condition.contains(&ids[SHARED_IDS_INLINE - 1]) && !condition.contains(&ids[SHARED_IDS_INLINE]));

        let over = closed_objects(&rows);
        assert_eq!(over.condition("deal", Action::Read), fallback("deal", ""));
        assert_eq!(over.condition("deal", Action::Edit), fallback("deal", " AND s.can_edit"));
        assert_eq!(over.condition("memo", Action::Read), fallback("memo", ""));
        assert_eq!(over.condition("deal", Action::Delete), OWNED);
        assert_eq!(over.own_condition("deal", Action::Edit), OWNED);
    }

    /// Id не из одних ASCII-букв и цифр в текст запроса не попадает: его объект идёт
    /// запасной формой целиком, у других объектов литерал остаётся.
    #[test]
    fn a_strange_shared_id_sends_its_object_to_the_query() {
        for strange in ["001'); DROP TABLE x; --", "", "00100000000000ÄAAA", "001 00000000001AA", "001\"0000000001AAA"] {
            let access = closed_objects(&[("deal", A, true), ("deal", strange, true), ("memo", B, false)]);
            assert_eq!(access.condition("deal", Action::Read), fallback("deal", ""), "{strange:?}");
            assert_eq!(access.condition("deal", Action::Edit), fallback("deal", " AND s.can_edit"), "{strange:?}");
            assert_eq!(access.condition("memo", Action::Read), literal(&[B]), "{strange:?}");
        }
    }

    fn shared_of(rows: &[(&str, &str, bool)]) -> Shared {
        let rows = rows.iter().map(|(object, id, edit)| (object.to_string(), id.to_string(), *edit)).collect();
        Shared::from_rows(rows, SHARED_IDS_INLINE)
    }

    /// `condition_with` строит условие по переданному перечню, а не по загруженному в
    /// начале запроса, и теми же формами: литерал, без перечня, запасная сверх предела;
    /// удаление — без перечня, дочерний объект — через главную запись.
    #[test]
    fn condition_with_uses_the_given_shared_records() {
        // На начало запроса открыта A; в перечитанном перечне — только B.
        let access = closed_objects(&[("deal", A, true)]);
        let fresh = shared_of(&[("deal", B, false)]);
        assert_eq!(access.condition_with(&fresh, "deal", Action::Read), literal(&[B]));
        assert_eq!(access.condition_with(&fresh, "deal", Action::Edit), OWNED);
        assert_eq!(access.condition_with(&fresh, "deal", Action::Delete), OWNED);
        let via_master = |condition: String| format!("(t.\"deal_id\" IN (SELECT t.id FROM crm.\"deal\" t WHERE {condition}))");
        assert_eq!(access.condition_with(&fresh, "line", Action::Read), via_master(literal(&[B])));
        assert_eq!(access.condition_with(&fresh, "line", Action::Edit), via_master(OWNED.to_string()));
        // Перечня у пользователя больше нет — условие то же, что без ручного доступа.
        let nothing = Shared::default();
        assert_eq!(access.condition_with(&nothing, "deal", Action::Read), OWNED);
        assert_eq!(access.condition_with(&nothing, "line", Action::Edit), via_master(OWNED.to_string()));
        // Сверх предела — запасная форма; загруженный в начале перечень на неё не влияет.
        let ids: Vec<String> = (0..=SHARED_IDS_INLINE).map(|n| format!("001{n:015}")).collect();
        let over: Vec<(&str, &str, bool)> = ids.iter().map(|id| ("deal", id.as_str(), true)).collect();
        let over = shared_of(&over);
        assert_eq!(access.condition_with(&over, "deal", Action::Read), fallback("deal", ""));
        assert_eq!(access.condition_with(&over, "deal", Action::Edit), fallback("deal", " AND s.can_edit"));
        assert_eq!(access.condition_with(&over, "deal", Action::Delete), OWNED);
        // Перечень на начало запроса по-прежнему у `condition`.
        assert_eq!(access.condition("deal", Action::Read), literal(&[A]));
        assert_eq!(access.condition_with(access.shared(), "deal", Action::Edit), literal(&[A]));
    }

    /// Дочерний объект master-detail: `condition` — по условию главной записи с её
    /// перечнем (для правки — открытые на правку), `own_condition` — по условию главной
    /// без перечня: ручной доступ к главной не даёт сменить владельца дочерней.
    #[test]
    fn a_detail_follows_the_shared_records_of_its_master() {
        let access = closed_objects(&[("deal", A, false), ("deal", B, true)]);
        let via_master = |condition: String| format!("(t.\"deal_id\" IN (SELECT t.id FROM crm.\"deal\" t WHERE {condition}))");
        assert_eq!(access.condition("line", Action::Read), via_master(literal(&[A, B])));
        assert_eq!(access.condition("line", Action::Edit), via_master(literal(&[B])));
        // Удаление дочерней — правка главной, с перечнем.
        assert_eq!(access.condition("line", Action::Delete), via_master(literal(&[B])));
        assert_eq!(access.own_condition("line", Action::Read), via_master(OWNED.to_string()));
        assert_eq!(access.own_condition("line", Action::Edit), via_master(OWNED.to_string()));
    }
}

// ---------------------------------------------------------------------------
// Настройка прав; всё — только для администратора
// ---------------------------------------------------------------------------

async fn require_role(conn: &mut PgConnection, id: &str) -> Result<(), ApiError> {
    let found: Option<bool> =
        sqlx::query_scalar("SELECT true FROM crm.role WHERE id = $1 AND NOT is_deleted FOR NO KEY UPDATE")
            .bind(id)
            .fetch_optional(conn)
            .await?;
    found.map(|_| ()).ok_or_else(|| ApiError::not_found(format!("role \"{id}\" not found")))
}

/// Права роли: `{"permissions": {объект: {"read", "create", …}}, "fields": {объект:
/// [{"name", "label", "access", "read_only"}]}}`, по всем объектам, на которые они
/// бывают. В `fields` — настраиваемые поля в порядке описания объекта; `access`
/// поля, которое по природе только для чтения, не выше `read`.
async fn role_permissions(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    let (permissions, fields): (Value, Value) = sqlx::query_as(
        "SELECT coalesce(jsonb_object_agg(c.relname, jsonb_build_object(
                    'read', coalesce(p.can_read, false), 'create', coalesce(p.can_create, false),
                    'edit', coalesce(p.can_edit, false), 'delete', coalesce(p.can_delete, false),
                    'view_all', coalesce(p.view_all, false), 'modify_all', coalesce(p.modify_all, false))),
                    '{}'::jsonb),
                coalesce(jsonb_object_agg(c.relname, coalesce(fl.fields, '[]'::jsonb)), '{}'::jsonb)
           FROM crm.object_type o
           JOIN pg_class c ON c.oid = o.rel
           LEFT JOIN crm.object_permission p ON p.object_rel = o.rel AND p.role_id = $1
           LEFT JOIN LATERAL (
                SELECT jsonb_agg(jsonb_build_object(
                           'name', f.column_name, 'label', f.label,
                           'access', CASE WHEN fp.role_id IS NULL THEN 'none'
                                          WHEN fp.can_edit AND NOT f.is_read_only THEN 'edit'
                                          ELSE 'read' END,
                           'read_only', f.is_read_only)
                           ORDER BY a.attnum NULLS LAST, f.column_name) AS fields
                  FROM crm.field f
                  LEFT JOIN pg_attribute a
                    ON a.attrelid = f.object_rel AND a.attname = f.column_name AND NOT a.attisdropped
                  LEFT JOIN crm.field_permission fp
                    ON fp.role_id = $1 AND fp.object_rel = f.object_rel AND fp.column_name = f.column_name
                 WHERE f.object_rel = o.rel AND NOT crm.field_is_open(f)) fl ON true
          WHERE c.relname <> ALL($2)",
    )
    .bind(id)
    .bind([USER_OBJECT, ROLE_OBJECT])
    .fetch_one(conn)
    .await?;
    Ok(json!({ "permissions": permissions, "fields": fields }))
}

/// Настраиваемые поля объекта `table` и роли пользователя, которые их ему открывают:
/// `[{"name", "label", "read_only", "read", "create", "edit": [Id роли, …]}]` в порядке
/// описания объекта. Правило — то же, что в [`Access::load_closed_fields`], только без
/// сложения ролей; менять вместе (равенство закреплено тестом
/// `rights_overview_agrees_with_what_the_user_gets`).
pub async fn user_field_rights(conn: &mut PgConnection, user_id: &str, table: &str) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'name', f.column_name, 'label', f.label, 'read_only', f.is_read_only,
                    'read', g.on_read, 'create', g.on_create, 'edit', g.on_edit)
                    ORDER BY a.attnum NULLS LAST, f.column_name), '[]'::jsonb)
           FROM crm.field f
           LEFT JOIN pg_attribute a
             ON a.attrelid = f.object_rel AND a.attname = f.column_name AND NOT a.attisdropped
          CROSS JOIN LATERAL (
                SELECT coalesce(jsonb_agg(p.role_id ORDER BY p.role_id), '[]') AS on_read,
                       coalesce(jsonb_agg(p.role_id ORDER BY p.role_id)
                                FILTER (WHERE p.can_edit AND op.can_create AND NOT f.is_read_only), '[]') AS on_create,
                       coalesce(jsonb_agg(p.role_id ORDER BY p.role_id)
                                FILTER (WHERE p.can_edit AND op.can_edit AND NOT f.is_read_only), '[]') AS on_edit
                  FROM crm.field_permission p
                  JOIN crm.object_permission op
                    ON op.role_id = p.role_id AND op.object_rel = p.object_rel AND op.can_read
                 WHERE p.object_rel = f.object_rel AND p.column_name = f.column_name
                   AND p.role_id IN (SELECT crm.user_role_ids($1))) g
          WHERE f.object_rel = $2::regclass AND NOT crm.field_is_open(f)",
    )
    .bind(user_id)
    .bind(table)
    .fetch_one(conn)
    .await?)
}

/// `GET /api/roles/{id}/permissions`
pub async fn get_permissions(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_role(&mut tx, &id).await?;
    let permissions = role_permissions(&mut tx, &id).await?;
    tx.commit().await?;
    Ok(Json(permissions))
}

/// Права на объект в теле сохранения роли: меняются только названные, `None` — право
/// остаётся как было (MC-20).
#[derive(Debug, Default, Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields, default)]
struct PermissionsPatch {
    read: Option<bool>,
    create: Option<bool>,
    edit: Option<bool>,
    delete: Option<bool>,
    view_all: Option<bool>,
    modify_all: Option<bool>,
}

impl PermissionsPatch {
    fn over(self, p: Permissions) -> Permissions {
        Permissions {
            read: self.read.unwrap_or(p.read),
            create: self.create.unwrap_or(p.create),
            edit: self.edit.unwrap_or(p.edit),
            delete: self.delete.unwrap_or(p.delete),
            view_all: self.view_all.unwrap_or(p.view_all),
            modify_all: self.modify_all.unwrap_or(p.modify_all),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionsBody {
    /// Названные права на названные объекты: `{объект: {"edit": true, …}}`; остальные не меняются.
    #[serde(default)]
    permissions: BTreeMap<String, PermissionsPatch>,
    /// Права на названные поля: `{объект: {поле: "none" | "read" | "edit"}}`; права на
    /// остальные поля не меняются. Нет — права на поля не меняются.
    fields: Option<BTreeMap<String, BTreeMap<String, FieldAccess>>>,
}

/// `PUT /api/roles/{id}/permissions` — меняет только названные права на объекты (MC-20) и
/// на поля (MC-17); не названное остаётся как было. Правила между правами
/// ([`Permissions::missing`]) проверяются на итоге. Правки одной роли идут по очереди: её
/// строку блокирует [`require_role`].
pub async fn change_permissions(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<PermissionsBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_role(&mut tx, &id).await?;
    for (object, patch) in &body.permissions {
        set_object_permissions(&mut tx, &id, object, *patch).await?;
    }
    if let Some(fields) = &body.fields {
        set_field_permissions(&mut tx, &id, fields).await?;
    }
    let permissions = role_permissions(&mut tx, &id).await?;
    tx.commit().await?;
    Ok(Json(permissions))
}

/// Объект, права на который меняют, — до конца транзакции не удаляемый. Удаление, которое
/// уже идёт, дожидается, и объекта тогда нет: `404` с его именем в `field`, а не ошибка
/// внешнего ключа при вставке.
async fn lock_object(conn: &mut PgConnection, name: &str) -> Result<ObjectMeta, ApiError> {
    let gone = || ApiError::not_found(format!("object \"{name}\" not found")).with_field(name);
    sqlx::query_scalar::<_, bool>(
        "SELECT true FROM crm.object_type WHERE rel = to_regclass('crm.' || quote_ident($1)) FOR KEY SHARE",
    )
    .bind(name)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or_else(gone)?;
    load_object(conn, name).await
}

/// Меняет названные права роли на объект `object`. Объект в ошибке назван в `field`: по нему
/// карточка роли узнаёт, что её права устарели.
async fn set_object_permissions(
    conn: &mut PgConnection,
    id: &str,
    object: &str,
    patch: PermissionsPatch,
) -> Result<(), ApiError> {
    let refused = |message: String| ApiError::bad_request("validation_failed", message).with_field(object);
    if is_admin_object(object) {
        return Err(refused(format!("permissions on \"{object}\" cannot be changed")));
    }
    let obj = lock_object(&mut *conn, object).await?;
    let current: Option<(bool, bool, bool, bool, bool, bool)> = sqlx::query_as(
        "SELECT can_read, can_create, can_edit, can_delete, view_all, modify_all
           FROM crm.object_permission WHERE role_id = $1 AND object_rel = $2::regclass",
    )
    .bind(id)
    .bind(obj.table())
    .fetch_optional(&mut *conn)
    .await?;
    let current = current.map_or_else(Permissions::default, |(read, create, edit, delete, view_all, modify_all)| {
        Permissions { read, create, edit, delete, view_all, modify_all }
    });
    let p = patch.over(current);
    if let Some((given, needed)) = p.missing() {
        return Err(refused(format!("{object}: \"{given}\" needs \"{needed}\"")));
    }
    if !p.read {
        sqlx::query("DELETE FROM crm.object_permission WHERE role_id = $1 AND object_rel = $2::regclass")
            .bind(id)
            .bind(obj.table())
            .execute(conn)
            .await?;
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO crm.object_permission
                (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
         VALUES ($1, $2::regclass, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (role_id, object_rel) DO UPDATE
            SET can_read = EXCLUDED.can_read, can_create = EXCLUDED.can_create, can_edit = EXCLUDED.can_edit,
                can_delete = EXCLUDED.can_delete, view_all = EXCLUDED.view_all, modify_all = EXCLUDED.modify_all",
    )
    .bind(id)
    .bind(obj.table())
    .bind(p.read)
    .bind(p.create)
    .bind(p.edit)
    .bind(p.delete)
    .bind(p.view_all)
    .bind(p.modify_all)
    .execute(conn)
    .await?;
    Ok(())
}

/// Меняет права роли на названные поля: `none` удаляет строку права, `read` и `edit`
/// ставят её. Не названные поля и объекты остаются как были (MC-17): карточка роли,
/// открытая давно, шлёт только то, что в ней изменили, и не закрывает поле, ставшее
/// настраиваемым после её загрузки. Поля пользователей и ролей и всегда открытые поля
/// не настраиваются; их строки (настройка поля, пока оно обязательно) не трогаются.
async fn set_field_permissions(
    conn: &mut PgConnection,
    id: &str,
    fields: &BTreeMap<String, BTreeMap<String, FieldAccess>>,
) -> Result<(), ApiError> {
    for (object, levels) in fields {
        if is_admin_object(object) {
            return Err(ApiError::bad_request(
                "validation_failed",
                format!("fields of \"{object}\" are always open"),
            ));
        }
        let obj = lock_object(&mut *conn, object).await?;
        // Названные поля блокируются: поле, которое сейчас удаляют, — неизвестное, а не ошибка
        // внешнего ключа при вставке права.
        let open: HashMap<String, bool> = sqlx::query_as(
            "SELECT f.column_name, crm.field_is_open(f) FROM crm.field f
              WHERE f.object_rel = $1::regclass AND f.column_name = ANY($2)
              ORDER BY f.column_name FOR KEY SHARE OF f",
        )
        .bind(obj.table())
        .bind(levels.keys().collect::<Vec<_>>())
        .fetch_all(&mut *conn)
        .await?
        .into_iter()
        .collect();
        for (field, level) in levels {
            match open.get(field) {
                None => {
                    return Err(ApiError::bad_request("unknown_field", format!("unknown field \"{field}\""))
                        .with_field(field));
                }
                Some(true) => {
                    return Err(ApiError::bad_request(
                        "validation_failed",
                        format!("{object}: field \"{field}\" is always open"),
                    )
                    .with_field(field));
                }
                Some(false) => {}
            }
            if *level == FieldAccess::None {
                sqlx::query(
                    "DELETE FROM crm.field_permission
                      WHERE role_id = $1 AND object_rel = $2::regclass AND column_name = $3",
                )
                .bind(id)
                .bind(obj.table())
                .bind(field)
                .execute(&mut *conn)
                .await?;
                continue;
            }
            sqlx::query(
                "INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
                 VALUES ($1, $2::regclass, $3, $4)
                 ON CONFLICT (role_id, object_rel, column_name) DO UPDATE SET can_edit = EXCLUDED.can_edit",
            )
            .bind(id)
            .bind(obj.table())
            .bind(field)
            .bind(*level == FieldAccess::Edit)
            .execute(&mut *conn)
            .await?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SharingBody {
    /// `private`, `read` или `read_write`.
    sharing: String,
}

/// `PUT /api/objects/{object}/sharing` — доступ к чужим записям объекта.
pub async fn set_sharing(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<SharingBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    if !matches!(body.sharing.as_str(), "private" | "read" | "read_write") {
        return Err(ApiError::bad_request(
            "invalid_value",
            "sharing must be \"private\", \"read\" or \"read_write\"",
        )
        .with_field("sharing"));
    }
    sqlx::query("SELECT crm.set_sharing($1::regclass, $2)")
        .bind(obj.table())
        .bind(&body.sharing)
        .execute(&mut *tx)
        .await?;
    let described = meta::describe(&mut tx, &user, &obj.name).await?;
    tx.commit().await?;
    Ok(Json(described))
}

/// `POST /api/objects/{object}/owner` — даёт записям объекта владельца; у уже
/// созданных им становится автор записи.
pub async fn add_owner(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    if is_admin_object(&obj.name) {
        return Err(ApiError::bad_request("validation_failed", "users and roles have no owner"));
    }
    add_owner_field(&mut tx, &obj.table()).await?;
    let described = meta::describe(&mut tx, &user, &obj.name).await?;
    tx.commit().await?;
    Ok(Json(described))
}

/// Добавляет объекту поле владельца с подписью «<объект> Owner». Поле своё:
/// появилось в менеджере объектов, там же его можно удалить.
pub async fn add_owner_field(conn: &mut PgConnection, table: &str) -> Result<(), ApiError> {
    sqlx::query("SELECT crm.add_owner_field(rel, label || ' Owner', true) FROM crm.object_type WHERE rel = $1::regclass")
        .bind(table)
        .execute(conn)
        .await?;
    Ok(())
}
