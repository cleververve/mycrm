-- 0029_field_permissions.sql
-- Права на отдельные поля (MC-14, docs/field-permissions.md): роль решает, какие
-- поля объекта пользователь видит и какие меняет.
--
-- Строка crm.field_permission — поле роли читается; can_edit — ещё и меняется.
-- Строки нет — поля для пользователей роли нет: новое поле скрыто от всех ролей,
-- пока администратор не откроет его в карточке роли. Некоторые поля открыты
-- всегда и в роли не настраиваются (crm.field_is_open). Права проверяет сервер
-- (server/src/access.rs); администратору и коду сервера доступны все поля.

CREATE TABLE crm.field_permission (
    role_id     crm.record_id NOT NULL REFERENCES crm.role (id) ON DELETE CASCADE,
    object_rel  regclass      NOT NULL,
    column_name text          NOT NULL,
    can_edit    boolean       NOT NULL DEFAULT false,
    PRIMARY KEY (role_id, object_rel, column_name),
    -- Удалённое поле уносит свои права, удалённый объект — права на все свои поля.
    CONSTRAINT field_permission_field_fkey
        FOREIGN KEY (object_rel, column_name) REFERENCES crm.field (object_rel, column_name) ON DELETE CASCADE
);

-- Под каскад удаления поля: иначе он читал бы таблицу целиком.
CREATE INDEX field_permission_field_idx ON crm.field_permission (object_rel, column_name);

COMMENT ON TABLE crm.field_permission IS
    'Права ролей на поля: строка — поле читается, can_edit — и меняется; нет строки — поле скрыто.';

-- Открыто ли поле всегда, независимо от роли: системные, обязательные, master-detail,
-- владелец записи, признак конвертации лида (по нему клиент узнаёт конвертированный
-- лид) и все поля пользователей и ролей (их права ролей не касаются).
CREATE FUNCTION crm.field_is_open(f crm.field) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT f.is_system
        OR f.is_required
        OR f.type = 'masterdetail'
        OR (f.column_name = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass)
        OR (f.object_rel = 'crm.lead'::regclass AND f.column_name = 'is_converted')
        OR f.object_rel IN ('crm.app_user'::regclass, 'crm.role'::regclass)
$$;

-- ---------------------------------------------------------------------------
-- Поле перестало быть обязательным — оно стало настраиваемым. Чтобы от снятия
-- флажка ничего не пропало, роли без настройки этого поля (включая роли в
-- корзине) получают право его менять; настроенное остаётся как было.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_field_not_required() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT crm.field_is_open(NEW) THEN
        INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
        SELECT r.id, NEW.object_rel, NEW.column_name, true FROM crm.role r
        ON CONFLICT DO NOTHING;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER field_not_required
    AFTER UPDATE OF is_required ON crm.field
    FOR EACH ROW WHEN (OLD.is_required AND NOT NEW.is_required)
    EXECUTE FUNCTION crm.tg_field_not_required();

-- ---------------------------------------------------------------------------
-- До этой миграции роли видели и меняли все поля. Чтобы никто ничего не потерял,
-- все роли, какие есть, получают право менять все настраиваемые поля всех объектов.
-- ---------------------------------------------------------------------------

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, true
  FROM crm.role r
 CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f);
