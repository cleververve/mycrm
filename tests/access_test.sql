-- Проверки ролей и доступа к записям.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/access_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

-- Ожидает, что p_sql упадёт с ошибкой, текст которой содержит p_like.
CREATE FUNCTION pg_temp.expect_error(p_sql text, p_like text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    BEGIN
        EXECUTE p_sql;
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM NOT LIKE '%' || p_like || '%' THEN
            RAISE EXCEPTION 'expected error like "%", got "%"', p_like, SQLERRM;
        END IF;
        RETURN;
    END;
    RAISE EXCEPTION 'expected error like "%", but statement succeeded: %', p_like, p_sql;
END;
$$;

DO $$
DECLARE
    v_alice text;
    v_role  text;
    v_gear  text;
    v_bin   text;
    v_closed text;
    v_later  text;
    v_latest text;
    v_stamp timestamptz;
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 'alice') RETURNING id INTO v_alice;
    ASSERT (SELECT role_id IS NULL FROM crm.app_user WHERE id = v_alice), 'a new user has no role';

    ASSERT (SELECT count(*) FROM crm.object_permission p JOIN crm.role r ON r.id = p.role_id
             WHERE r.name = 'Standard User' AND can_read AND can_create AND can_edit AND can_delete
               AND NOT view_all AND NOT modify_all)
           = (SELECT count(*) - 10 FROM crm.object_type), 'the standard role covers everything but users, roles, groups, subscriptions, orders, invoices and usage records';
    ASSERT (SELECT can_read AND can_edit AND NOT can_create AND NOT can_delete
              FROM crm.object_permission p JOIN crm.role r ON r.id = p.role_id
             WHERE r.name = 'Standard User' AND object_rel = 'crm.subscription'::regclass), 'subscriptions are made by quotes only';

    -- Права, без которых другие не имеют смысла.
    INSERT INTO crm.role (name) VALUES ('Test') RETURNING id INTO v_role;
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.object_permission (role_id, object_rel, can_edit) VALUES (%L, ''crm.lead'', true)', v_role),
        'object_permission_implied_check');
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_delete) VALUES (%L, ''crm.lead'', true, true)', v_role),
        'object_permission_implied_check');
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_edit, can_delete, modify_all)
         VALUES (%L, ''crm.lead'', true, true, true, true)', v_role),
        'object_permission_implied_check');

    -- Доступ к чужим записям.
    PERFORM crm.set_sharing('crm.account', 'private');
    ASSERT (SELECT sharing FROM crm.object_type WHERE rel = 'crm.account'::regclass) = 'private', 'sharing is stored';
    PERFORM pg_temp.expect_error('SELECT crm.set_sharing(''crm.product'', ''private'')', 'needs an owner field');
    PERFORM crm.set_sharing('crm.product', 'read');
    PERFORM pg_temp.expect_error('SELECT crm.set_sharing(''crm.account'', ''nobody'')', 'object_type_sharing_check');
    PERFORM pg_temp.expect_error('SELECT crm.set_sharing(''crm.opportunity_product'', ''read'')', 'follows their master');
    PERFORM pg_temp.expect_error('SELECT crm.set_sharing(''crm.app_user'', ''read'')', 'cannot be changed');
    PERFORM pg_temp.expect_error('SELECT crm.set_sharing(''crm.role'', ''read'')', 'cannot be changed');
    PERFORM pg_temp.expect_error('SELECT crm.set_sharing(''crm.user_group'', ''read'')', 'cannot be changed');

    -- Владелец у объекта, в котором записи уже есть, в том числе в корзине.
    PERFORM crm.create_object('gear', 'Gear');
    PERFORM pg_temp.expect_error('SELECT crm.set_sharing(''crm.gear'', ''private'')', 'needs an owner field');
    PERFORM set_config('crm.user_id', v_alice, true);
    EXECUTE 'INSERT INTO crm.gear (name) VALUES (''Live'') RETURNING id' INTO v_gear;
    EXECUTE 'INSERT INTO crm.gear (name) VALUES (''Binned'') RETURNING id' INTO v_bin;
    PERFORM crm.delete_record(v_bin);
    EXECUTE 'SELECT system_modstamp FROM crm.gear WHERE id = $1' INTO v_stamp USING v_gear;
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    PERFORM crm.add_owner_field('crm.gear', 'Gear Owner');
    EXECUTE 'SELECT count(*) FROM crm.gear WHERE owner_id = $1 AND last_modified_by_id = $1' INTO STRICT v_bin USING v_alice;
    ASSERT v_bin = '2', 'the creator became the owner';
    ASSERT (SELECT is_required FROM crm.field WHERE object_rel = 'crm.gear'::regclass AND column_name = 'owner_id'),
        'the owner is required';
    EXECUTE 'INSERT INTO crm.gear (name) VALUES (''New'') RETURNING owner_id' INTO v_bin;
    ASSERT v_bin = crm.system_user_id(), 'the owner of a new record is the current user';
    PERFORM pg_temp.expect_error('UPDATE crm.gear SET is_deleted = true WHERE name = ''Binned''', 'recycle bin');
    PERFORM crm.set_sharing('crm.gear', 'private');
    PERFORM pg_temp.expect_error('SELECT crm.add_owner_field(''crm.opportunity_product'', ''Owner'')', 'no owner of their own');

    -- Права на поля (0029): какие поля открыты всегда.
    PERFORM crm.add_field('crm.gear', 'code', 'text', 'Code', p_custom => true);
    ASSERT (SELECT array_agg(f.object_rel::text || '.' || f.column_name ORDER BY f.object_rel::text, f.column_name)
              FROM crm.field f
             WHERE crm.field_is_open(f)
               AND (f.object_rel, f.column_name) IN (
                   ('crm.gear'::regclass, 'code'), ('crm.gear'::regclass, 'name'), ('crm.gear'::regclass, 'owner_id'),
                   ('crm.lead'::regclass, 'is_converted'), ('crm.lead'::regclass, 'converted_date'),
                   ('crm.opportunity'::regclass, 'stage'), ('crm.opportunity_product'::regclass, 'opportunity_id'),
                   ('crm.account'::regclass, 'industry'), ('crm.app_user'::regclass, 'manager_id'),
                   ('crm.role'::regclass, 'description'), ('crm.user_group'::regclass, 'description')))
           = ARRAY['crm.app_user.manager_id', 'crm.gear.name', 'crm.gear.owner_id', 'crm.lead.is_converted',
                   'crm.opportunity.stage', 'crm.opportunity_product.opportunity_id', 'crm.role.description',
                   'crm.user_group.description'],
        'system, required, master-detail, owner, lead conversion flag, users, roles and groups are always open';

    -- Миграция открыла роли, какие были, все настраиваемые поля; новое поле и новая роль — без прав.
    ASSERT (SELECT fp.can_edit FROM crm.field_permission fp JOIN crm.role r ON r.id = fp.role_id
             WHERE r.name = 'Standard User' AND fp.object_rel = 'crm.account'::regclass AND fp.column_name = 'industry'),
        'the standard role edits standard fields';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field_permission WHERE role_id = v_role), 'a new role sees no fields';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field_permission WHERE object_rel = 'crm.gear'::regclass),
        'a new field is hidden from every role';
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.field_permission (role_id, object_rel, column_name) VALUES (%L, ''crm.gear'', ''nope'')', v_role),
        'field_permission_field_fkey');

    -- Снятие обязательности (0032): поле, которое уже было настраиваемым, возвращается ровно с
    -- сохранёнными строками — роль без строки, в том числе созданная за время обязательности, без поля.
    INSERT INTO crm.role (name) VALUES ('Binned') RETURNING id INTO v_bin;
    PERFORM crm.delete_record(v_bin);
    INSERT INTO crm.role (name) VALUES ('Closed') RETURNING id INTO v_closed;
    ASSERT (SELECT was_configurable FROM crm.field WHERE object_rel = 'crm.gear'::regclass AND column_name = 'code'),
        'a field created configurable is marked';
    ASSERT NOT (SELECT was_configurable FROM crm.field WHERE object_rel = 'crm.gear'::regclass AND column_name = 'owner_id'),
        'the owner field, created not required and made required next, is not marked';
    ASSERT NOT (SELECT was_configurable FROM crm.field WHERE object_rel = 'crm.gear'::regclass AND column_name = 'name'),
        'a system field is not marked';
    INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
    VALUES (v_role, 'crm.gear', 'code', true);
    UPDATE crm.field SET is_required = true WHERE object_rel = 'crm.gear'::regclass AND column_name = 'code';
    ASSERT (SELECT count(*) FROM crm.field_permission WHERE object_rel = 'crm.gear'::regclass) = 1,
        'making a field required gives nothing';
    ASSERT (SELECT was_configurable FROM crm.field WHERE object_rel = 'crm.gear'::regclass AND column_name = 'code'),
        'a required field remembers it was configurable';
    UPDATE crm.field SET was_configurable = false WHERE object_rel = 'crm.gear'::regclass AND column_name = 'code';
    ASSERT (SELECT was_configurable FROM crm.field WHERE object_rel = 'crm.gear'::regclass AND column_name = 'code'),
        'the mark is never taken back';
    INSERT INTO crm.role (name) VALUES ('Later') RETURNING id INTO v_later;
    UPDATE crm.field SET is_required = false WHERE object_rel = 'crm.gear'::regclass AND column_name = 'code';
    ASSERT (SELECT array_agg(role_id::text || ':' || can_edit ORDER BY role_id)
              FROM crm.field_permission WHERE object_rel = 'crm.gear'::regclass AND column_name = 'code')
           = ARRAY[v_role || ':true'], 'the stored rows come back as they were, and nothing else';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field_permission
                        WHERE role_id IN (v_closed, v_later, v_bin) AND column_name = 'code'),
        'a role the field was closed to and a role created meanwhile stay without it';

    -- Поле, созданное обязательным: первое снятие обязательности выдаёт edit ролям без настройки,
    -- в том числе в корзине; дальше поле помнит, что было настраиваемым.
    PERFORM crm.create_object('tool', 'Tool');
    PERFORM crm.add_field('crm.tool', 'serial', 'text', 'Serial', p_required => true, p_custom => true);
    ASSERT NOT (SELECT was_configurable FROM crm.field WHERE object_rel = 'crm.tool'::regclass AND column_name = 'serial'),
        'a field created required is not marked';
    INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
    VALUES (v_closed, 'crm.tool', 'serial', false);
    UPDATE crm.field SET is_required = false WHERE object_rel = 'crm.tool'::regclass AND column_name = 'serial';
    ASSERT (SELECT count(*) FROM crm.field_permission WHERE object_rel = 'crm.tool'::regclass AND column_name = 'serial')
           = (SELECT count(*) FROM crm.role), 'every role has the field';
    ASSERT NOT (SELECT can_edit FROM crm.field_permission WHERE role_id = v_closed AND column_name = 'serial'),
        'a set level stays';
    ASSERT (SELECT can_edit FROM crm.field_permission WHERE role_id = v_bin AND column_name = 'serial'),
        'a role in the recycle bin gets edit';
    ASSERT (SELECT was_configurable FROM crm.field WHERE object_rel = 'crm.tool'::regclass AND column_name = 'serial'),
        'the field is marked once it is configurable';
    DELETE FROM crm.field_permission WHERE role_id = v_later AND column_name = 'serial';
    UPDATE crm.field SET is_required = true WHERE object_rel = 'crm.tool'::regclass AND column_name = 'serial';
    INSERT INTO crm.role (name) VALUES ('Latest') RETURNING id INTO v_latest;
    UPDATE crm.field SET is_required = false WHERE object_rel = 'crm.tool'::regclass AND column_name = 'serial';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field_permission
                        WHERE role_id IN (v_later, v_latest) AND column_name = 'serial'),
        'the second time a role closed meanwhile and a role created meanwhile get nothing';
    ASSERT (SELECT count(*) FROM crm.field_permission WHERE object_rel = 'crm.tool'::regclass AND column_name = 'serial')
           = (SELECT count(*) FROM crm.role) - 2, 'the other roles keep their rows';

    UPDATE crm.field SET is_required = false WHERE object_rel = 'crm.gear'::regclass AND column_name = 'owner_id';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field_permission
                        WHERE object_rel = 'crm.gear'::regclass AND column_name = 'owner_id'),
        'an always open field gets no rows';
    UPDATE crm.field SET is_required = true WHERE object_rel = 'crm.gear'::regclass AND column_name = 'owner_id';

    -- Права уходят вместе с полем и объектом.
    PERFORM crm.drop_field('crm.gear', 'code');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field_permission WHERE object_rel = 'crm.gear'::regclass), 'gone with the field';
    PERFORM crm.create_object('widget', 'Widget');
    PERFORM crm.add_field('crm.widget', 'size', 'integer', 'Size');
    INSERT INTO crm.field_permission (role_id, object_rel, column_name) VALUES (v_role, 'crm.widget', 'size');
    PERFORM crm.drop_object('crm.widget');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field_permission fp WHERE NOT EXISTS (
               SELECT 1 FROM crm.object_type o WHERE o.rel = fp.object_rel)), 'gone with the object';

    -- Права уходят вместе с окончательно удалённой ролью.
    INSERT INTO crm.object_permission (role_id, object_rel, can_read) VALUES (v_role, 'crm.lead', true);
    INSERT INTO crm.field_permission (role_id, object_rel, column_name) VALUES (v_role, 'crm.account', 'industry');
    PERFORM crm.delete_record(v_role);
    PERFORM crm.purge_record(v_role);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.object_permission WHERE role_id = v_role), 'permissions are gone';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field_permission WHERE role_id = v_role), 'field permissions are gone';
    RAISE NOTICE 'ok';
END;
$$;

ROLLBACK;
