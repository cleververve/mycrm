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
    v_stamp timestamptz;
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 'alice') RETURNING id INTO v_alice;
    ASSERT (SELECT role_id IS NULL FROM crm.app_user WHERE id = v_alice), 'a new user has no role';

    ASSERT (SELECT count(*) FROM crm.object_permission p JOIN crm.role r ON r.id = p.role_id
             WHERE r.name = 'Standard User' AND can_read AND can_create AND can_edit AND can_delete
               AND NOT view_all AND NOT modify_all)
           = (SELECT count(*) - 2 FROM crm.object_type), 'the standard role covers everything but users and roles';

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

    -- Права уходят вместе с окончательно удалённой ролью.
    INSERT INTO crm.object_permission (role_id, object_rel, can_read) VALUES (v_role, 'crm.lead', true);
    PERFORM crm.delete_record(v_role);
    PERFORM crm.purge_record(v_role);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.object_permission WHERE role_id = v_role), 'permissions are gone';
    RAISE NOTICE 'ok';
END;
$$;

ROLLBACK;
