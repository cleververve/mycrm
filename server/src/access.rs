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
//! Запись можно открыть вручную пользователю, роли или группе — на чтение или на
//! правку (миграции 0030, 0033 и 0038, `docs/record-sharing.md`): для получателя (у роли и
//! группы — для каждого, кто в них входит) и его руководителей она там, где открыта только
//! владельцу, — как своя на этом уровне, кроме удаления. Перечень ведут те, кто
//! вправе ([`Access::share_condition`]). Что открыто пользователю, читается один раз
//! на запрос вместе с правами ролей ([`Access::load`]).
//!
//! Доступ «по связанной записи» (`sharing = related`, миграция 0060, `docs/activities.md`)
//! открывает запись на чтение тому, кто видит хотя бы одну запись, на которую она
//! ссылается; правят её владелец и его руководители. Объект может не давать доступа
//! руководителям (`manager_access`), а запись — иметь свою область видимости
//! (`record_visibility`, поле `visibility`): `Related` — по правилу объекта, `Managers` —
//! владелец и его руководители, `Owner` — только владелец. `Owner` не открывают ни View all,
//! ни Modify all; ручной доступ открывает любую.
//!
//! Записи дочернего объекта master-detail доступны так же, как главная: строку
//! видит тот, кто видит главную запись, а меняет тот, кто может менять главную.
//! Администратору доступно всё. Пользователей, роли и группы видят все, меняет их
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
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::attributes;
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::language;
use crate::meta::{self, ObjectMeta, load_object, quote_ident};
use crate::{AppState, begin_as};

/// Объект пользователей.
pub const USER_OBJECT: &str = "app_user";
/// Объект ролей.
pub const ROLE_OBJECT: &str = "role";

/// Объект групп пользователей (MC-23, `docs/user-groups.md`).
pub const GROUP_OBJECT: &str = "user_group";

/// Объекты, которыми управляет администратор: видят их все, права роли на них не действуют.
pub fn is_admin_object(object: &str) -> bool {
    matches!(object, USER_OBJECT | ROLE_OBJECT | GROUP_OBJECT)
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
    /// Поля-ссылки, открывающие запись при `sharing = related`: (поле, объект). У других
    /// настроек пусто; ссылки на пользователей, роли и группы не в счёт — их видят все.
    links: Vec<(String, String)>,
    /// Получают ли руководители доступ к записям подчинённых и к открытому подчинённым.
    manager_access: bool,
    /// Есть ли у записей поле `visibility`.
    record_visibility: bool,
    permissions: Permissions,
    /// Поля, закрытые для пользователя хотя бы в чём-то. Остальные он видит и задаёт
    /// при любом сохранении. У администратора пусто.
    closed: BTreeMap<String, ClosedField>,
    /// Есть ли в перечнях ручного доступа хоть одна запись объекта, открытая пользователю,
    /// на начало запроса. Нет — условие доступа обходится без ветки перечня.
    shared: bool,
    /// Записи, которые ждут решения пользователя (`crm.approval_levels_of`), — литерал массива Id: пока
    /// ждут, он их читает (`docs/approvals.md`).
    approving: Option<String>,
}

/// Чьи записи и чьи перечни ручного доступа открыты пользователю (`crm.share_recipients`,
/// 0036) — литералами массивов Id для текста условия: константу планировщик видит, а размер
/// массива из подзапроса ему неизвестен.
#[derive(Debug, Default, PartialEq)]
struct Scope {
    /// Сам пользователь и его подчинённые всех уровней.
    users: String,
    /// Роли каждого из них.
    roles: String,
    /// Группы, в которые входят они и их роли, и внешние группы этих групп.
    groups: String,
}

impl Scope {
    fn new(users: &[String], roles: &[String], groups: &[String]) -> Self {
        Scope { users: id_array(users), roles: id_array(roles), groups: id_array(groups) }
    }
}

/// Литерал массива Id. Id записи (`crm.record_id`) — всегда ASCII-буквы и цифры; иное в
/// текст запроса не попадает: такой Id ничего не открывает.
fn id_array(ids: &[String]) -> String {
    let safe: Vec<&str> = ids
        .iter()
        .map(String::as_str)
        .filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric()))
        .collect();
    format!("'{{{}}}'::text[]", safe.join(","))
}

/// Форма условия доступа: что оно даёт, одно и то же, различается только план.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Form {
    /// Отбор многих записей: `t.id IN (свои UNION ALL открытые)` — идёт индексами владельца
    /// и получателей и не перебирает таблицу.
    Set,
    /// Проверка уже найденной записи: владелец строки или `EXISTS` в её перечне. Она же
    /// обязательна в операторе с блокировкой: после ожидания база перепроверяет саму
    /// заблокированную строку, а подзапрос формы `Set` отдал бы прежнего владельца.
    Row,
}

/// Что проверяет условие доступа на всём пути по главным и связанным записям.
#[derive(Debug, Clone, Copy)]
struct Rule {
    action: Action,
    form: Form,
    /// Учитывать ли ручной доступ.
    sharing: bool,
    /// Сколько записей пройдено: псевдоним записи — `t`, следующих — `m1`, `m2`, …
    depth: usize,
    /// Пришли ли сюда по ссылке активности: дальше по ссылкам не идём, иначе два объекта с
    /// доступом «по связанной записи» замкнули бы условие в кольцо.
    linked: bool,
}

impl Rule {
    fn new(action: Action, form: Form, sharing: bool) -> Self {
        Rule { action, form, sharing, depth: 0, linked: false }
    }

    fn alias(self) -> String {
        if self.depth == 0 { "t".to_string() } else { format!("m{}", self.depth) }
    }

    fn next(self, action: Action) -> Self {
        Rule { action, depth: self.depth + 1, ..self }
    }
}

/// Права одного пользователя на все объекты; загружаются на каждый запрос,
/// поэтому смена ролей, их прав, руководителя или ручного доступа действует со
/// следующего запроса. Внутри запроса зафиксированы права ролей, круг «пользователь, его
/// подчинённые, их роли и группы» и то, есть ли у объекта открытые ему записи; сами перечни
/// ручного доступа читает каждый оператор.
#[derive(Debug)]
pub struct Access {
    objects: HashMap<String, ObjectAccess>,
    /// Чьи записи и перечни открыты пользователю; у администратора и системного доступа
    /// триггеров пусто — им и так доступно всё.
    scope: Scope,
    /// То же без подчинённых: сам пользователь, его роли и группы.
    own: Scope,
    /// Id пользователя.
    user_id: String,
    /// Права администратора: описание объекта показывает ему и текст формул.
    admin: bool,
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
    link_columns: Vec<String>,
    link_objects: Vec<String>,
    manager_access: bool,
    record_visibility: bool,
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

/// Запись `alias` принадлежит кому-то из круга.
fn owned(alias: &str, scope: &Scope) -> String {
    format!("{alias}.owner_id = ANY ({})", scope.users)
}

/// Записи `alias`, у которых запись `parent` по ссылке `column` подходит под `condition` —
/// условие над псевдонимом `rule`.
fn through(alias: &str, column: &str, parent: &str, condition: &str, rule: Rule) -> String {
    let (m, column, parent) = (rule.alias(), quote_ident(column), quote_ident(parent));
    match rule.form {
        Form::Set => format!("{alias}.{column} IN (SELECT {m}.id FROM crm.{parent} {m} WHERE {condition})"),
        Form::Row => format!("EXISTS (SELECT 1 FROM crm.{parent} {m} WHERE {m}.id = {alias}.{column} AND {condition})"),
    }
}

/// Хотя бы одно из условий.
fn any(mut parts: Vec<String>) -> String {
    if parts.len() == 1 { parts.remove(0) } else { format!("({})", parts.join(" OR ")) }
}

impl Access {
    /// Смотрит ли администратор.
    pub fn is_admin(&self) -> bool {
        self.admin
    }

    pub async fn load(conn: &mut PgConnection, user: &CurrentUser) -> Result<Self, ApiError> {
        let rows: Vec<AccessRow> = sqlx::query_as(
            "SELECT c.relname::text AS name, o.label, o.key_prefix, o.sharing,
                    crm.has_owner(o.rel) AS has_owner,
                    coalesce(m.columns, '{}') AS master_columns, coalesce(m.objects, '{}') AS master_objects,
                    coalesce(l.columns, '{}') AS link_columns, coalesce(l.objects, '{}') AS link_objects,
                    o.manager_access, o.record_visibility,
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
               LEFT JOIN LATERAL (
                    SELECT array_agg(rl.column_name ORDER BY rl.column_name) AS columns,
                           array_agg(pc.relname::text ORDER BY rl.column_name) AS objects
                      FROM crm.relationship rl
                      JOIN pg_class pc ON pc.oid = rl.parent_rel
                     WHERE o.sharing = 'related' AND rl.child_rel = o.rel AND rl.type = 'lookup'
                       AND rl.parent_rel <> o.rel
                       AND rl.parent_rel NOT IN ('crm.app_user'::regclass, 'crm.role'::regclass, 'crm.user_group'::regclass)
                    ) l ON true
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
                    label: language::object(&row.name, &row.label),
                    key_prefix: row.key_prefix,
                    sharing: row.sharing,
                    has_owner: row.has_owner,
                    masters: row.master_columns.into_iter().zip(row.master_objects).collect(),
                    links: row.link_columns.into_iter().zip(row.link_objects).collect(),
                    manager_access: row.manager_access,
                    record_visibility: row.record_visibility,
                    permissions,
                    closed: BTreeMap::new(),
                    shared: false,
                    approving: None,
                };
                (row.name, access)
            })
            .collect();
        let mut access = Access {
            objects,
            scope: Scope::default(),
            own: Scope::default(),
            user_id: user.id.clone(),
            admin: user.is_admin,
        };
        if !user.is_admin {
            access.load_closed_fields(&mut *conn, user).await?;
            access.load_scope(conn, &user.id).await?;
        }
        Ok(access)
    }

    /// Круг пользователя (`crm.share_recipients`) и объекты, записи которых ему открыты.
    /// Второй запрос — без кэша операторов: общий план после пятого выполнения не знал бы
    /// массивов и мог бы читать `crm.record_share` целиком. По той же причине не `EXISTS` на
    /// каждый объект: планировщик ждёт строку сразу и берёт Seq Scan, а у объекта, где
    /// открытого нет, это вся таблица (замер MC-21: 170–350 мс на каждый запрос).
    async fn load_scope(&mut self, conn: &mut PgConnection, user_id: &str) -> Result<(), ApiError> {
        let (users, roles, groups): (Vec<String>, Vec<String>, Vec<String>) =
            sqlx::query_as("SELECT users, roles, groups FROM crm.share_recipients($1)")
                .bind(user_id)
                .fetch_one(&mut *conn)
                .await?;
        // Без подчинённых круг — сам пользователь: второй раз его не считаем.
        let own_roles_and_groups: Option<(Vec<String>, Vec<String>)> = if users.len() > 1 {
            sqlx::query_as(
                "SELECT r.ids, ARRAY(SELECT g::text FROM crm.groups_of(ARRAY[$1::text], r.ids) g)
                   FROM (SELECT ARRAY(SELECT x::text FROM crm.user_role_ids($1) x)) AS r (ids)",
            )
            .bind(user_id)
            .fetch_optional(&mut *conn)
            .await?
        } else {
            None
        };
        let shared: Vec<String> = sqlx::query_scalar(
            "SELECT c.relname::text
               FROM (SELECT s.object_rel FROM crm.record_share s WHERE s.user_id = ANY ($1::text[]) GROUP BY 1
                     UNION
                     SELECT s.object_rel FROM crm.record_share s WHERE s.role_id = ANY ($2::text[]) GROUP BY 1
                     UNION
                     SELECT s.object_rel FROM crm.record_share s WHERE s.group_id = ANY ($3::text[]) GROUP BY 1) s
               JOIN pg_class c ON c.oid = s.object_rel",
        )
        .persistent(false)
        .bind(&users)
        .bind(&roles)
        .bind(&groups)
        .fetch_all(&mut *conn)
        .await?;
        let approving: Vec<(String, Vec<String>)> = sqlx::query_as(
            "SELECT c.relname::text, array_agg(DISTINCT w.record_id)
               FROM crm.approval_levels_of($1) w JOIN pg_class c ON c.oid = w.object_rel GROUP BY c.relname",
        )
        .bind(user_id)
        .fetch_all(conn)
        .await?;
        for (object, ids) in approving {
            if let Some(o) = self.objects.get_mut(&object) {
                o.approving = Some(id_array(&ids));
            }
        }
        for object in shared {
            if let Some(o) = self.objects.get_mut(&object) {
                o.shared = true;
            }
        }
        self.scope = Scope::new(&users, &roles, &groups);
        self.own = match own_roles_and_groups {
            Some((roles, groups)) => Scope::new(&[user_id.to_string()], &roles, &groups),
            None => Scope::new(&users, &roles, &groups),
        };
        Ok(())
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
        // `attr.ram` закрывает право на всё поле с атрибутами.
        let hidden = |field: &Option<String>| {
            field.as_deref().is_some_and(|f| {
                let attribute = f.split_once('.').is_some_and(|(step, _)| step == attributes::ATTR);
                self.field_hidden(object, if attribute { attributes::FIELD } else { f })
            })
        };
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
        // Целыми фразами: иначе их не перевести.
        Err(ApiError::forbidden(match action {
            Action::Read => format!("your roles do not allow you to view {label} records"),
            Action::Create => format!("your roles do not allow you to create {label} records"),
            Action::Edit => format!("your roles do not allow you to edit {label} records"),
            Action::Delete => format!("your roles do not allow you to delete {label} records"),
        }))
    }

    /// Условие `WHERE` над записями объекта с псевдонимом `t`: к каким из них
    /// пользователь допущен (администратор — ко всем: у него все права). Подходит
    /// и таблице, и представлению объекта. Записи с владельцем, закрытые от
    /// чужих, доступны владельцу и его руководителям, а для чтения и правки — ещё
    /// и тем, кому их открыли вручную (пользователю, его роли или группе), и их руководителям
    /// (`docs/record-sharing.md`): правку даёт строка перечня с `can_edit`, удаление
    /// перечень не даёт.
    ///
    /// Это форма для отбора МНОГИХ записей (списки, поиск, корзина). Проверка найденной
    /// записи, признак в списке выбора и любой оператор с блокировкой строки —
    /// [`Access::row_condition`]. Текст условия у каждого пользователя свой: оператор с
    /// ним — только `.persistent(false)`.
    pub fn condition(&self, object: &str, action: Action) -> String {
        self.record_condition(object, Rule::new(action, Form::Set, true))
    }

    /// То же правило, что [`Access::condition`], для уже найденной строки `t`: по Id, в
    /// признаке списка выбора, под блокировкой, — и для списка с отбором по ссылке.
    pub fn row_condition(&self, object: &str, action: Action) -> String {
        self.record_condition(object, Rule::new(action, Form::Row, true))
    }

    /// То же, что [`Access::row_condition`], но без ручного доступа: так пользователь
    /// допущен к записи как владелец, его руководитель или по правам роли. Сменить
    /// владельца записи может только тот, кто меняет её и так.
    pub fn own_condition(&self, object: &str, action: Action) -> String {
        self.record_condition(object, Rule::new(action, Form::Row, false))
    }

    /// Выражение SQL над строкой `t`: вправе ли пользователь вести перечень ручного
    /// доступа к записи (то же отдаётся в `_access.share`). Ведут его владелец, его
    /// руководители, роль с Modify all и администратор — у объекта с владельцем, не
    /// дочернего master-detail, если запись не открыта всем (`read_write`) и роль читает
    /// объект. Перечень записи с областью видимости `Owner` ведут только владелец и администратор.
    pub fn share_condition(&self, object: &str) -> String {
        let Some(o) = self.objects.get(object) else { return "false".to_string() };
        let open = o.sharing == "read_write";
        if !o.permissions.read || !o.has_owner || !o.masters.is_empty() || (open && !o.record_visibility) {
            return "false".to_string();
        }
        // Modify all включает View all: такой пользователь видит все записи.
        // Делиться можно только записью, у которой есть владелец.
        let everyone = "t.owner_id IS NOT NULL".to_string();
        let circle = if o.permissions.modify_all { everyone.clone() } else { owned("t", self.circle(o)) };
        if !o.record_visibility {
            return circle;
        }
        let allowed = if self.admin {
            everyone
        } else {
            format!("({} OR (t.visibility <> 'Owner' AND {circle}))", owned("t", &self.own))
        };
        if open { format!("(t.visibility <> 'Related' AND {allowed})") } else { allowed }
    }

    /// Вправе ли пользователь сменить область видимости записи с этим владельцем: только сам
    /// владелец и администратор (`docs/activities.md`).
    pub fn may_change_visibility(&self, object: &str, owner: Option<&str>) -> bool {
        self.admin
            || !self.record_visibility(object)
            || owner == Some(self.user_id.as_str())
    }

    /// Есть ли у записей объекта своя область видимости.
    pub fn record_visibility(&self, object: &str) -> bool {
        self.objects.get(object).is_some_and(|o| o.record_visibility)
    }

    /// Условие доступа как значение в списке выбора: у записи без владельца сравнение
    /// `t.owner_id = …` даёт NULL, а ответом должно быть `false`. В `WHERE` оборачивать
    /// не нужно — там NULL и так «нет».
    pub fn flag(condition: &str) -> String {
        format!("coalesce(({condition}), false)")
    }

    /// Чьё владение и чей ручной доступ открывают записи объекта.
    fn circle(&self, o: &ObjectAccess) -> &Scope {
        if o.manager_access { &self.scope } else { &self.own }
    }

    /// Условие доступа к записи объекта. Записи, которые ждут решения пользователя, он читает
    /// при любой настройке.
    fn record_condition(&self, object: &str, rule: Rule) -> String {
        let condition = self.granted_condition(object, rule);
        let approving = self.objects.get(object).and_then(|o| o.approving.as_ref());
        match approving.filter(|_| {
            rule.sharing && rule.action == Action::Read && condition != "true" && self.can(object, rule.action)
        }) {
            Some(ids) => format!("({condition} OR {}.id = ANY ({ids}))", rule.alias()),
            None => condition,
        }
    }

    /// То же без записей, которые ждут решения пользователя.
    fn granted_condition(&self, object: &str, rule: Rule) -> String {
        let Rule { action, form, sharing, .. } = rule;
        let Some(o) = self.objects.get(object).filter(|_| self.can(object, action)) else {
            return "false".to_string();
        };
        let alias = rule.alias();
        let table = format!("crm.{}", quote_ident(object));
        if !o.masters.is_empty() {
            let master = rule.next(if action == Action::Read { Action::Read } else { Action::Edit });
            let parts: Vec<String> = o
                .masters
                .iter()
                .map(|(column, parent)| (column, parent, self.record_condition(parent, master)))
                // Доступны все главные записи — незачем их и перебирать.
                .filter(|(_, _, condition)| condition != "true")
                .map(|(column, parent, condition)| through(&alias, column, parent, &condition, master))
                .collect();
            return if parts.is_empty() { "true".to_string() } else { format!("({})", parts.join(" AND ")) };
        }
        if self.admin {
            return "true".to_string();
        }
        // Право роли на чужие записи и настройка, открывающая записи всем.
        let (all, everyone) = match action {
            Action::Read => (o.permissions.view_all, matches!(o.sharing.as_str(), "read" | "read_write")),
            _ => (o.permissions.modify_all, o.sharing == "read_write"),
        };
        if (all || everyone) && !o.record_visibility {
            return "true".to_string();
        }
        if !o.has_owner {
            return "false".to_string();
        }
        // Связанные записи: (поле, объект, условие); `true` — видны все.
        let linked = rule.next(Action::Read);
        let links: Vec<(&String, &String, String)> = if action == Action::Read && !rule.linked && !all && !everyone {
            o.links
                .iter()
                .map(|(column, parent)| {
                    (column, parent, self.record_condition(parent, Rule { linked: true, ..linked }))
                })
                .filter(|(_, _, condition)| condition != "false")
                .collect()
        } else {
            Vec::new()
        };
        let circle = self.circle(o);
        let shares = sharing && o.shared && action != Action::Delete;
        let edit = if action == Action::Edit { " AND s.can_edit" } else { "" };

        // Почти все записи открыты: отбирать их Id набором дороже, чем проверять строки по порядку.
        let wide = all || everyone || links.iter().any(|(_, _, condition)| condition == "true");
        if form == Form::Row || wide {
            let personal = |scope: &Scope| {
                let own = owned(&alias, scope);
                if !shares {
                    return own;
                }
                let Scope { users, roles, groups } = scope;
                format!(
                    "({own} OR EXISTS (SELECT 1 FROM crm.record_share s WHERE s.record_id = {alias}.id \
                     AND (s.user_id = ANY ({users}) OR s.role_id = ANY ({roles}) OR s.group_id = ANY ({groups})){edit}))"
                )
            };
            let mut related: Vec<String> = links
                .iter()
                .map(|(column, parent, condition)| {
                    if condition == "true" {
                        format!("{alias}.{} IS NOT NULL", quote_ident(column))
                    } else {
                        let row = Rule { form: Form::Row, linked: true, ..linked };
                        let condition = if form == Form::Row { condition.clone() } else { self.record_condition(parent, row) };
                        through(&alias, column, parent, &condition, row)
                    }
                })
                .collect();
            // Дешёвые проверки (ссылка заполнена) — раньше подзапросов.
            related.sort_by_key(|part| part.starts_with("EXISTS"));
            if !o.record_visibility {
                let parts: Vec<String> = std::iter::once(personal(circle)).chain(related).collect();
                return any(parts);
            }
            let mut parts = vec![personal(&self.own)];
            if all {
                parts.push(format!("{alias}.visibility <> 'Owner'"));
                return any(parts);
            }
            if everyone {
                parts.push(format!("{alias}.visibility = 'Related'"));
            }
            if *circle != self.own {
                parts.push(format!("({alias}.visibility <> 'Owner' AND {})", personal(circle)));
            }
            if !related.is_empty() {
                parts.push(format!("({alias}.visibility = 'Related' AND {})", any(related)));
            }
            return any(parts);
        }

        let rel = table.replace('\'', "''");
        // Записи круга и открытые ему вручную; `limit` — условие на саму запись `o`.
        let personal = |scope: &Scope, limit: &str| -> Vec<String> {
            let mut parts = vec![format!("SELECT o.id FROM {table} o WHERE {}{limit}", owned("o", scope))];
            if shares {
                let Scope { users, roles, groups } = scope;
                for recipient in [
                    format!("user_id = ANY ({users})"),
                    format!("role_id = ANY ({roles})"),
                    format!("group_id = ANY ({groups})"),
                ] {
                    parts.push(if limit.is_empty() {
                        format!(
                            "SELECT s.record_id FROM crm.record_share s \
                             WHERE s.object_rel = '{rel}'::regclass AND s.{recipient}{edit}"
                        )
                    } else {
                        format!(
                            "SELECT o.id FROM crm.record_share s JOIN {table} o ON o.id = s.record_id \
                             WHERE s.object_rel = '{rel}'::regclass AND s.{recipient}{edit}{limit}"
                        )
                    });
                }
            }
            parts
        };
        let mut parts = Vec::new();
        if o.record_visibility {
            parts.extend(personal(&self.own, ""));
            if *circle != self.own {
                parts.extend(personal(circle, " AND o.visibility <> 'Owner'"));
            }
        } else {
            parts.extend(personal(circle, ""));
        }
        let limit = if o.record_visibility { " AND o.visibility = 'Related'" } else { "" };
        for (column, parent, condition) in &links {
            parts.push(format!(
                "SELECT o.id FROM {table} o WHERE {}{limit}",
                through("o", column, parent, condition, Rule { linked: true, ..linked })
            ));
        }
        // Только свои записи — сравнение по индексу владельца, без набора Id.
        if parts.len() == 1 {
            return owned(&alias, circle);
        }
        format!("{alias}.id IN ({})", parts.join(" UNION ALL "))
    }

    /// Получают ли руководители доступ к записям подчинённых и есть ли у записей своя
    /// область видимости — для описания объекта.
    pub fn limits(&self, object: &str) -> (bool, bool) {
        self.objects.get(object).map_or((true, false), |o| (o.manager_access, o.record_visibility))
    }

    /// Доступ к записям объекта для клиента: `private`, `related`, `read`, `read_write`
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
                    links: Vec::new(),
                    manager_access: true,
                    record_visibility: false,
                    permissions: Permissions::ALL,
                    closed: BTreeMap::new(),
                    shared: false,
                    approving: None,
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
        Access { objects, scope: Scope::default(), own: Scope::default(), user_id: String::new(), admin: false }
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
                crate::error::FieldError { message: "a".into(), field: Some("industry".into()), authored: false, rule: None },
                crate::error::FieldError { message: "b".into(), field: Some("fax".into()), authored: true, rule: None },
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
        crate::error::FieldError { message: message.into(), field: Some(field.into()), authored, rule: None }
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
                links: Vec::new(),
                manager_access: true,
                record_visibility: false,
                permissions,
                closed: BTreeMap::new(),
                shared: true,
                approving: None,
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
        let access = Access { objects, scope: scope(), own: own(), user_id: ME.to_string(), admin: false };
        for name in ["hidden", "open", "ownerless", "line", "missing"] {
            assert_eq!(access.share_condition(name), "false", "{name}");
        }
        assert_eq!(access.share_condition("all"), "t.owner_id IS NOT NULL");
        assert_eq!(access.share_condition("deal"), owned("t"));
    }

    const USERS: &str = "'{005000000000001AAA,005000000000002AAA}'::text[]";
    const ROLES: &str = "'{00e000000000001AAA}'::text[]";
    const GROUPS: &str = "'{00g000000000001AAA}'::text[]";

    fn scope() -> Scope {
        Scope::new(
            &["005000000000001AAA".into(), "005000000000002AAA".into()],
            &["00e000000000001AAA".into()],
            &["00g000000000001AAA".into()],
        )
    }

    const ME: &str = "005000000000001AAA";

    fn own() -> Scope {
        Scope::new(&[ME.into()], &["00e000000000001AAA".into()], &[])
    }

    fn owned(alias: &str) -> String {
        format!("{alias}.owner_id = ANY ({USERS})")
    }

    /// Закрытые объекты с владельцем `deal` (пользователю открыты его записи) и `memo` (не
    /// открыты), дочерний `line` к `deal` и `part` к `line`; роль может всё, кроме View all
    /// и Modify all.
    fn closed_objects() -> Access {
        let rights = Permissions { view_all: false, modify_all: false, ..Permissions::ALL };
        let object = |master: Option<(&str, &str)>, shared: bool| ObjectAccess {
            label: String::new(),
            key_prefix: String::new(),
            sharing: "private".to_string(),
            has_owner: true,
            masters: master.into_iter().map(|(column, object)| (column.to_string(), object.to_string())).collect(),
            links: Vec::new(),
            manager_access: true,
            record_visibility: false,
            permissions: rights,
            closed: BTreeMap::new(),
            shared,
            approving: None,
        };
        let objects = HashMap::from([
            ("deal".to_string(), object(None, true)),
            ("memo".to_string(), object(None, false)),
            ("line".to_string(), object(Some(("deal_id", "deal")), false)),
            ("part".to_string(), object(Some(("line_id", "line")), false)),
        ]);
        Access { objects, scope: scope(), own: own(), user_id: ME.to_string(), admin: false }
    }

    fn set(alias: &str, edit: &str) -> String {
        let shared = |recipient: String| {
            format!("SELECT s.record_id FROM crm.record_share s WHERE s.object_rel = 'crm.\"deal\"'::regclass AND s.{recipient}{edit}")
        };
        format!(
            "{alias}.id IN (SELECT o.id FROM crm.\"deal\" o WHERE {} UNION ALL {} UNION ALL {} UNION ALL {})",
            owned("o"),
            shared(format!("user_id = ANY ({USERS})")),
            shared(format!("role_id = ANY ({ROLES})")),
            shared(format!("group_id = ANY ({GROUPS})"))
        )
    }

    fn row(alias: &str, edit: &str) -> String {
        format!(
            "({} OR EXISTS (SELECT 1 FROM crm.record_share s WHERE s.record_id = {alias}.id \
             AND (s.user_id = ANY ({USERS}) OR s.role_id = ANY ({ROLES}) OR s.group_id = ANY ({GROUPS})){edit}))",
            owned(alias)
        )
    }

    /// Чтение — любая строка перечня, правка — `can_edit`; удаление, «без ручного доступа» и
    /// объект, где пользователю ничего не открыто, — только владелец.
    #[test]
    fn shared_records_are_read_by_the_condition() {
        let access = closed_objects();
        assert_eq!(access.condition("deal", Action::Read), set("t", ""));
        assert_eq!(access.condition("deal", Action::Edit), set("t", " AND s.can_edit"));
        assert_eq!(access.row_condition("deal", Action::Read), row("t", ""));
        assert_eq!(access.row_condition("deal", Action::Edit), row("t", " AND s.can_edit"));
        for condition in [
            access.condition("deal", Action::Delete),
            access.row_condition("deal", Action::Delete),
            access.own_condition("deal", Action::Read),
            access.own_condition("deal", Action::Edit),
            access.condition("memo", Action::Read),
            access.row_condition("memo", Action::Edit),
        ] {
            assert_eq!(condition, owned("t"));
        }
    }

    /// Дочерний объект — по условию главной записи той же формы, на любую глубину: у каждой
    /// главной свой псевдоним. Удаление дочерней — правка главной, с перечнем.
    #[test]
    fn a_detail_follows_the_shared_records_of_its_master() {
        let access = closed_objects();
        let many = |edit: &str| format!("(t.\"deal_id\" IN (SELECT m1.id FROM crm.\"deal\" m1 WHERE {}))", set("m1", edit));
        assert_eq!(access.condition("line", Action::Read), many(""));
        assert_eq!(access.condition("line", Action::Delete), many(" AND s.can_edit"));
        let one = |alias: &str, m: &str, condition: String| {
            format!("(EXISTS (SELECT 1 FROM crm.\"deal\" {m} WHERE {m}.id = {alias}.\"deal_id\" AND {condition}))")
        };
        assert_eq!(access.row_condition("line", Action::Edit), one("t", "m1", row("m1", " AND s.can_edit")));
        assert_eq!(access.own_condition("line", Action::Edit), one("t", "m1", owned("m1")));
        assert_eq!(
            access.row_condition("part", Action::Read),
            format!(
                "(EXISTS (SELECT 1 FROM crm.\"line\" m1 WHERE m1.id = t.\"line_id\" AND {}))",
                one("m1", "m2", row("m2", ""))
            )
        );
    }

    /// Id не из одних ASCII-букв и цифр в текст запроса не попадает и ничего не открывает.
    #[test]
    fn a_strange_id_does_not_get_into_the_query() {
        let ids = ["005A", "x'); DROP TABLE x; --", "", "00Ä", "0 1", "0\"1", "0,1", "005B"].map(String::from);
        assert_eq!(id_array(&ids), "'{005A,005B}'::text[]");
        assert_eq!(id_array(&[]), "'{}'::text[]");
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
    .bind([USER_OBJECT, ROLE_OBJECT, GROUP_OBJECT])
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
/// настраиваемым после её загрузки. Поля пользователей, ролей и групп и всегда открытые поля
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

/// Блокирует роли, чьи права на поле меняют, в порядке Id. Роли нет или она в корзине —
/// ошибка поля `access`.
pub(crate) async fn lock_roles(conn: &mut PgConnection, ids: impl Iterator<Item = &String>) -> Result<(), ApiError> {
    for id in ids {
        require_role(&mut *conn, id).await.map_err(|e| match e.status {
            StatusCode::NOT_FOUND => ApiError::bad_request("invalid_reference", e.message).with_field("access"),
            _ => e,
        })?;
    }
    Ok(())
}

/// Права названных ролей на одно поле; роли уже заблокированы ([`lock_roles`]).
pub(crate) async fn set_field_access(
    conn: &mut PgConnection,
    object: &str,
    field: &str,
    levels: &BTreeMap<String, FieldAccess>,
) -> Result<(), ApiError> {
    for (role, level) in levels {
        let fields = BTreeMap::from([(object.to_string(), BTreeMap::from([(field.to_string(), *level)]))]);
        set_field_permissions(&mut *conn, role, &fields).await?;
    }
    Ok(())
}

/// Роли не из корзины, которые читают объект, по имени без учёта регистра: `{"id", "name",
/// "edit", "access"}`. `edit` — роль создаёт или меняет записи: без этого право на правку поля
/// не действует. `access` — право роли на поле `field`; поля ещё нет — `none`.
async fn object_roles(conn: &mut PgConnection, obj: &ObjectMeta, field: Option<&str>) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'id', r.id, 'name', r.name, 'edit', p.can_edit OR p.can_create,
                    'access', CASE WHEN fp.role_id IS NULL THEN 'none'
                                   WHEN fp.can_edit AND NOT f.is_read_only THEN 'edit'
                                   ELSE 'read' END)
                    ORDER BY lower(r.name), r.id), '[]'::jsonb)
           FROM crm.role r
           JOIN crm.object_permission p ON p.role_id = r.id AND p.object_rel = $1::regclass AND p.can_read
           LEFT JOIN crm.field f ON f.object_rel = p.object_rel AND f.column_name = $2
           LEFT JOIN crm.field_permission fp
             ON fp.role_id = r.id AND fp.object_rel = f.object_rel AND fp.column_name = f.column_name
          WHERE NOT r.is_deleted",
    )
    .bind(obj.table())
    .bind(field)
    .fetch_one(conn)
    .await?)
}

/// `GET /api/objects/{object}/roles` — `{"roles": […]}` ([`object_roles`]): кому открыть новое поле.
pub async fn list_object_roles(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let roles = object_roles(&mut tx, &obj, None).await?;
    tx.commit().await?;
    Ok(Json(json!({ "roles": roles })))
}

async fn field_access_json(conn: &mut PgConnection, obj: &ObjectMeta, field: &str) -> Result<Value, ApiError> {
    let open: Option<bool> = sqlx::query_scalar(
        "SELECT crm.field_is_open(f) FROM crm.field f WHERE f.object_rel = $1::regclass AND f.column_name = $2",
    )
    .bind(obj.table())
    .bind(field)
    .fetch_optional(&mut *conn)
    .await?;
    let open = open.ok_or_else(|| ApiError::not_found(format!("field \"{field}\" not found")))?;
    Ok(json!({ "open": open, "roles": object_roles(conn, obj, Some(field)).await? }))
}

/// `GET /api/objects/{object}/fields/{field}/access` — `{"open", "roles": […]}`: права ролей на
/// поле; `open` — поле открыто всегда, права ролей на него не действуют.
pub async fn get_field_access(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, field)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let answer = field_access_json(&mut tx, &obj, &field).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FieldAccessBody {
    /// Права по Id роли; не названные роли остаются как были.
    roles: BTreeMap<String, FieldAccess>,
}

/// `PUT /api/objects/{object}/fields/{field}/access` — меняет права названных ролей на поле;
/// ответ — как у `GET`.
pub async fn change_field_access(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, field)): Path<(String, String)>,
    ApiJson(body): ApiJson<FieldAccessBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    lock_roles(&mut tx, body.roles.keys()).await?;
    let obj = load_object(&mut tx, &object).await?;
    set_field_access(&mut tx, &obj.name, &field, &body.roles).await?;
    let answer = field_access_json(&mut tx, &obj, &field).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SharingBody {
    /// `private`, `related`, `read` или `read_write`.
    sharing: Option<String>,
    /// Дают ли записи подчинённых доступ руководителям.
    manager_access: Option<bool>,
    /// Есть ли у записи своя область видимости (поле `visibility`).
    record_visibility: Option<bool>,
}

/// `PUT /api/objects/{object}/sharing` — доступ к чужим записям объекта; меняются только
/// названные настройки.
pub async fn set_sharing(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<SharingBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    if body.sharing.is_none() && body.manager_access.is_none() && body.record_visibility.is_none() {
        return Err(ApiError::bad_request("validation_failed", "name at least one access setting to change"));
    }
    if let Some(sharing) = &body.sharing {
        if !matches!(sharing.as_str(), "private" | "related" | "read" | "read_write") {
            return Err(ApiError::bad_request(
                "invalid_value",
                "sharing must be \"private\", \"related\", \"read\" or \"read_write\"",
            )
            .with_field("sharing"));
        }
        sqlx::query("SELECT crm.set_sharing($1::regclass, $2)")
            .bind(obj.table())
            .bind(sharing)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(on) = body.manager_access {
        sqlx::query("SELECT crm.set_manager_access($1::regclass, $2)").bind(obj.table()).bind(on).execute(&mut *tx).await?;
    }
    if let Some(on) = body.record_visibility {
        sqlx::query("SELECT crm.set_record_visibility($1::regclass, $2)")
            .bind(obj.table())
            .bind(on)
            .execute(&mut *tx)
            .await?;
    }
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
        return Err(ApiError::bad_request("validation_failed", "users, roles and groups have no owner"));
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
