-- 0038_user_groups.sql
-- Группы пользователей (MC-23, docs/user-groups.md): группа — получатель ручного доступа к
-- записи наравне с пользователем и ролью. В неё входят пользователи, роли (все, у кого роль
-- есть сейчас) и другие группы. Открытое группе открыто всем её участникам и, как у
-- остальных получателей, их руководителям.

-- ---------------------------------------------------------------------------
-- Группа — обычный объект, как роль: карточка, список и выбор в поле достаются даром.
-- Читают её все, меняет администратор; права ролей на неё не действуют, поэтому её поля
-- открыты всегда, а доступ к записям не настраивается.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.user_group () INHERITS (crm.sobject);

-- Как в 0029, и поля групп.
CREATE OR REPLACE FUNCTION crm.field_is_open(f crm.field) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT f.is_system
        OR f.is_required
        OR f.type = 'masterdetail'
        OR (f.column_name = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass)
        OR (f.object_rel = 'crm.lead'::regclass AND f.column_name = 'is_converted')
        OR f.object_rel IN ('crm.app_user'::regclass, 'crm.role'::regclass, 'crm.user_group'::regclass)
$$;

SELECT crm.register_object('crm.user_group', '00g', 'Group');
SELECT crm.add_field('crm.user_group', 'description', 'textarea', 'Description');
COMMENT ON TABLE crm.user_group IS 'Группа пользователей — получатель ручного доступа к записям.';

-- Как в 0013, и группы.
CREATE OR REPLACE FUNCTION crm.set_sharing(p_object regclass, p_sharing text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p_object IN ('crm.app_user'::regclass, 'crm.role'::regclass, 'crm.user_group'::regclass) THEN
        RAISE EXCEPTION 'access to users, roles and groups cannot be changed';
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

-- ---------------------------------------------------------------------------
-- Состав группы: участник — пользователь, роль или другая группа, ровно одно из трёх;
-- одна строка на пару (группа, участник). Участник из корзины остаётся в составе;
-- удалённые насовсем группа и участник уносят свои строки каскадом.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.user_group_member (
    group_id        crm.record_id NOT NULL REFERENCES crm.user_group (id) ON DELETE CASCADE,
    user_id         crm.record_id REFERENCES crm.app_user (id) ON DELETE CASCADE,
    role_id         crm.record_id REFERENCES crm.role (id) ON DELETE CASCADE,
    member_group_id crm.record_id REFERENCES crm.user_group (id) ON DELETE CASCADE,
    -- Кто добавил; ушёл насовсем — строка остаётся, без него.
    created_by_id   crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    created_date    timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT user_group_member_check CHECK (num_nonnulls(user_id, role_id, member_group_id) = 1)
);

COMMENT ON TABLE crm.user_group_member IS 'Состав групп: пользователи, роли и вложенные группы.';

-- Id уникальны между объектами: пользователь, роль и группа с одним Id не совпадут.
CREATE UNIQUE INDEX user_group_member_idx
    ON crm.user_group_member (group_id, (coalesce(user_id, role_id, member_group_id)));
-- В какие группы входит участник: по ним идёт условие доступа; они же — индексы внешних ключей.
CREATE INDEX user_group_member_user_idx ON crm.user_group_member (user_id) INCLUDE (group_id) WHERE user_id IS NOT NULL;
CREATE INDEX user_group_member_role_idx ON crm.user_group_member (role_id) INCLUDE (group_id) WHERE role_id IS NOT NULL;
CREATE INDEX user_group_member_group_idx ON crm.user_group_member (member_group_id) INCLUDE (group_id)
    WHERE member_group_id IS NOT NULL;
CREATE INDEX user_group_member_created_by_idx ON crm.user_group_member (created_by_id) WHERE created_by_id IS NOT NULL;

-- Одна блокировка на все вложения групп: два встречных вложения иначе не увидели бы друг
-- друга и замкнули круг. Сервер берёт её раньше строк групп, триггер — для остальных путей.
CREATE FUNCTION crm.lock_group_nesting() RETURNS void
LANGUAGE sql AS $$
    SELECT pg_advisory_xact_lock(hashtext('crm.user_group_member.member_group_id'))
$$;

-- Группа не входит в саму себя, в том числе через другие. Группы из корзины считаются: их
-- могут вернуть. Перечни состава их не показывают, поэтому отказ называет такие звенья сам.
CREATE FUNCTION crm.tg_group_cycle() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_outer text[];   -- группы, куда входит NEW.group_id, и она сама
    v_binned text;
BEGIN
    PERFORM crm.lock_group_nesting();
    WITH RECURSIVE up (id) AS (
        SELECT NEW.group_id
        UNION
        SELECT m.group_id FROM crm.user_group_member m JOIN up ON m.member_group_id = up.id)
    SELECT array_agg(up.id::text) INTO v_outer FROM up;
    IF NEW.member_group_id = ANY (v_outer) THEN
        WITH RECURSIVE down (id) AS (
            SELECT NEW.member_group_id
            UNION
            SELECT m.member_group_id FROM crm.user_group_member m JOIN down ON m.group_id = down.id
             WHERE m.member_group_id IS NOT NULL)
        SELECT string_agg(format('"%s"', g.name), ', ' ORDER BY g.name, g.id) INTO v_binned
          FROM crm.user_group g
         WHERE g.is_deleted AND g.id = ANY (v_outer) AND g.id IN (SELECT down.id FROM down);
        RAISE EXCEPTION 'a group cannot contain itself, directly or through other groups%',
                coalesce(format(' (in the recycle bin: %s)', v_binned), '')
            USING HINT = 'group_cycle', COLUMN = 'member_group';
    END IF;
    RETURN NEW;
END;
$$;

-- Только вложения: удаление автора строки (SET NULL) блокировку вложений брать не должно.
CREATE TRIGGER group_cycle BEFORE INSERT OR UPDATE OF group_id, member_group_id ON crm.user_group_member
    FOR EACH ROW WHEN (NEW.member_group_id IS NOT NULL) EXECUTE FUNCTION crm.tg_group_cycle();

-- ---------------------------------------------------------------------------
-- В какие группы входят эти пользователи и роли, напрямую и через вложенные группы, —
-- единственное место, где это задано. Группа в корзине не действует: ни сама, ни как
-- звено между вложенной и внешней. Роли даёт вызывающий — уже без корзины (crm.user_role_ids).
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.groups_of(p_users text[], p_roles text[]) RETURNS SETOF crm.record_id
LANGUAGE sql STABLE ROWS 10 AS $$
    WITH RECURSIVE up (id) AS (
        SELECT g.id
          FROM (SELECT m.group_id FROM crm.user_group_member m WHERE m.user_id = ANY (p_users)
                UNION
                SELECT m.group_id FROM crm.user_group_member m WHERE m.role_id = ANY (p_roles)) direct
          JOIN crm.user_group g ON g.id = direct.group_id AND NOT g.is_deleted
        UNION
        SELECT g.id
          FROM up
          JOIN crm.user_group_member m ON m.member_group_id = up.id
          JOIN crm.user_group g ON g.id = m.group_id AND NOT g.is_deleted)
    SELECT up.id FROM up
$$;

-- Обратное: пользователи группы не из корзины — сами, по роли и через вложенные группы.
CREATE FUNCTION crm.group_user_ids(p_group crm.record_id) RETURNS SETOF crm.record_id
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE down (id) AS (
        SELECT g.id FROM crm.user_group g WHERE g.id = p_group AND NOT g.is_deleted
        UNION
        SELECT g.id
          FROM down
          JOIN crm.user_group_member m ON m.group_id = down.id
          JOIN crm.user_group g ON g.id = m.member_group_id AND NOT g.is_deleted),
    member (user_id, role_id) AS (
        SELECT m.user_id, m.role_id FROM down JOIN crm.user_group_member m ON m.group_id = down.id),
    live_role (id) AS (
        SELECT r.id FROM crm.role r WHERE NOT r.is_deleted AND r.id IN (SELECT role_id FROM member))
    SELECT u.id
      FROM crm.app_user u
     WHERE NOT u.is_deleted
       AND u.id IN (SELECT user_id FROM member WHERE user_id IS NOT NULL
                    UNION ALL
                    SELECT x.id FROM crm.app_user x JOIN live_role r ON r.id = x.role_id
                    UNION ALL
                    SELECT ur.user_id FROM crm.user_role ur JOIN live_role r ON r.id = ur.role_id)
$$;

-- ---------------------------------------------------------------------------
-- Группа — получатель ручного доступа (0030, 0033): третий вид, ровно один из трёх.
-- Группа в корзине остаётся в перечне, но доступа не даёт.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.record_share ADD COLUMN group_id crm.record_id REFERENCES crm.user_group (id) ON DELETE CASCADE;
ALTER TABLE crm.record_share DROP CONSTRAINT record_share_recipient_check;
ALTER TABLE crm.record_share ADD CONSTRAINT record_share_recipient_check
    CHECK (num_nonnulls(user_id, role_id, group_id) = 1);
DROP INDEX crm.record_share_recipient_idx;
CREATE UNIQUE INDEX record_share_recipient_idx
    ON crm.record_share (record_id, (coalesce(user_id, role_id, group_id)));
CREATE INDEX record_share_group_idx ON crm.record_share (group_id, object_rel) INCLUDE (record_id, can_edit)
    WHERE group_id IS NOT NULL;

COMMENT ON TABLE crm.record_share IS
    'Ручной доступ к записям: кому (пользователю, роли или группе) открыта запись и можно ли её менять; стирается при смене владельца.';

-- Как в 0036, и группы: groups — группы пользователя и его подчинённых (crm.groups_of).
DROP FUNCTION crm.share_recipients(crm.record_id);
CREATE FUNCTION crm.share_recipients(p_user crm.record_id, OUT users text[], OUT roles text[], OUT groups text[])
LANGUAGE sql STABLE AS $$
    WITH p (id) AS (SELECT p_user UNION SELECT crm.subordinate_ids(p_user)),
         r (users, roles) AS (
             SELECT ARRAY(SELECT p.id::text FROM p), ARRAY(SELECT DISTINCT crm.user_role_ids(p.id)::text FROM p))
    SELECT r.users, r.roles, ARRAY(SELECT g::text FROM crm.groups_of(r.users, r.roles) g) FROM r
$$;
