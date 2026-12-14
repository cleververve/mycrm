-- 0013_access.sql
-- Права доступа: роли и доступ к записям.
--
-- Роль (crm.role) говорит, что пользователь может делать с объектами: читать,
-- создавать, менять, удалять. Пользователь без роли записей не видит.
-- Администратору (app_user.is_admin) роль не нужна: ему доступно всё.
--
-- Настройка объекта (object_type.sharing) говорит, что доступно в записях,
-- которыми владеет кто-то другой:
--   private     не видны;
--   read        видны, менять нельзя;
--   read_write  видны, менять можно.
-- У дочерних объектов master-detail она не действует: их записи доступны так же,
-- как главная. Права роли view_all и modify_all открывают чужие записи поверх
-- этой настройки.
--
-- Проверяет права сервер (server/src/access.rs): функции и триггеры схемы
-- работают с полным доступом, поэтому сводные поля считают все записи.

-- ---------------------------------------------------------------------------
-- Роли. Роль — обычный объект: карточка, список и выбор в поле достаются даром.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.role () INHERITS (crm.sobject);
SELECT crm.register_object('crm.role', '00e', 'Role');
SELECT crm.add_field('crm.role', 'description', 'textarea', 'Description');
COMMENT ON TABLE crm.role IS 'Role — набор прав на объекты; назначается пользователю.';

SELECT crm.add_field('crm.app_user', 'role_id', 'lookup', 'Role', p_parent => 'crm.role');

-- Нет строки — нет доступа.
CREATE TABLE crm.object_permission (
    role_id    crm.record_id NOT NULL REFERENCES crm.role (id) ON DELETE CASCADE,
    object_rel regclass      NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    can_read   boolean       NOT NULL DEFAULT false,
    can_create boolean       NOT NULL DEFAULT false,
    can_edit   boolean       NOT NULL DEFAULT false,
    can_delete boolean       NOT NULL DEFAULT false,
    -- Все записи объекта, чьи бы они ни были.
    view_all   boolean       NOT NULL DEFAULT false,
    modify_all boolean       NOT NULL DEFAULT false,
    PRIMARY KEY (role_id, object_rel),
    CONSTRAINT object_permission_implied_check CHECK (
        (can_read OR NOT (can_create OR can_edit OR view_all))
        AND (can_edit OR NOT can_delete)
        AND (NOT modify_all OR (can_edit AND can_delete AND view_all))
    )
);

COMMENT ON TABLE crm.object_permission IS 'Права ролей на объекты.';

-- ---------------------------------------------------------------------------
-- Доступ к чужим записям
-- ---------------------------------------------------------------------------

ALTER TABLE crm.object_type
    ADD COLUMN sharing text NOT NULL DEFAULT 'read_write'
        CONSTRAINT object_type_sharing_check CHECK (sharing IN ('private', 'read', 'read_write'));

-- Есть ли у записей объекта владелец: поле owner_id, ссылающееся на пользователя.
CREATE FUNCTION crm.has_owner(p_object regclass) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.field
                    WHERE object_rel = p_object AND column_name = 'owner_id'
                      AND references_rel = 'crm.app_user'::regclass)
$$;

CREATE FUNCTION crm.is_detail(p_object regclass) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.relationship WHERE child_rel = p_object AND type = 'masterdetail')
$$;

CREATE FUNCTION crm.set_sharing(p_object regclass, p_sharing text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p_object IN ('crm.app_user'::regclass, 'crm.role'::regclass) THEN
        RAISE EXCEPTION 'access to users and roles cannot be changed';
    END IF;
    IF crm.is_detail(p_object) THEN
        RAISE EXCEPTION 'access to detail records follows their master record';
    END IF;
    IF p_sharing = 'private' AND NOT crm.has_owner(p_object) THEN
        RAISE EXCEPTION 'private access needs an owner field: without it nobody would see the records';
    END IF;
    UPDATE crm.object_type SET sharing = p_sharing WHERE rel = p_object;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'table % is not a registered object', p_object;
    END IF;
END;
$$;

-- Прежняя версия (0010) работала только на пустом объекте. Теперь владельцем уже
-- созданных записей, включая корзину, становится тот, кто их создал.
CREATE OR REPLACE FUNCTION crm.add_owner_field(p_object regclass, p_label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF crm.is_detail(p_object) THEN
        RAISE EXCEPTION 'detail records have no owner of their own: they follow their master record';
    END IF;
    PERFORM crm.add_field(p_object, 'owner_id', 'lookup', p_label, p_parent => 'crm.app_user');
    -- Это не правка записей: даты изменения остаются прежними, корзина не мешает.
    EXECUTE format('ALTER TABLE %s DISABLE TRIGGER USER', p_object);
    EXECUTE format('UPDATE %s SET owner_id = created_by_id', p_object);
    EXECUTE format('ALTER TABLE %s ENABLE TRIGGER USER', p_object);
    EXECUTE format('ALTER TABLE %s ALTER COLUMN owner_id SET NOT NULL, '
                   'ALTER COLUMN owner_id SET DEFAULT crm.current_user_id()', p_object);
    UPDATE crm.field SET is_required = true WHERE object_rel = p_object AND column_name = 'owner_id';
END;
$$;

-- ---------------------------------------------------------------------------
-- До этой миграции любой пользователь работал со всеми записями. Чтобы никто не
-- потерял доступ, уже заведённые пользователи получают роль с теми же правами.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
    v_role crm.record_id;
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.role (name, description)
    VALUES ('Standard User', 'Reads, creates, edits and deletes records of the standard objects.')
    RETURNING id INTO v_role;

    INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete)
    SELECT v_role, rel, true, true, true, true
      FROM crm.object_type
     WHERE rel NOT IN ('crm.app_user'::regclass, 'crm.role'::regclass);

    UPDATE crm.app_user SET role_id = v_role WHERE NOT is_deleted AND id <> crm.system_user_id();
END;
$$;
