-- Несколько ролей у пользователя (MC-16): перечень дополнительных ролей, уход новой
-- основной роли из перечня, каскады и набор ролей crm.user_role_ids; права по ролям и
-- API — в server/tests/api.rs.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/user_role_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

-- Дополнительные роли пользователя, через запятую по названию.
CREATE FUNCTION pg_temp.extra(p_user text) RETURNS text
LANGUAGE sql AS $$
    SELECT coalesce(string_agg(r.name, ',' ORDER BY r.name), '')
      FROM crm.user_role ur JOIN crm.role r ON r.id = ur.role_id
     WHERE ur.user_id = p_user
$$;

-- Роли пользователя по crm.user_role_ids, через запятую по названию.
CREATE FUNCTION pg_temp.roles(p_user text) RETURNS text
LANGUAGE sql AS $$
    SELECT coalesce(string_agg(r.name, ',' ORDER BY r.name), '')
      FROM crm.role r WHERE r.id IN (SELECT crm.user_role_ids(p_user))
$$;

DO $$
DECLARE
    v_alice text;
    v_bob   text;
    v_carl  text;
    v_a     text;
    v_b     text;
    v_c     text;
    v_d     text;
    v_hint  text;
    v_event bigint;
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.role (name) VALUES ('A') RETURNING id INTO v_a;
    INSERT INTO crm.role (name) VALUES ('B') RETURNING id INTO v_b;
    INSERT INTO crm.role (name) VALUES ('C') RETURNING id INTO v_c;
    INSERT INTO crm.role (name) VALUES ('D') RETURNING id INTO v_d;
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 'alice') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username, role_id) VALUES ('Bob', 'bob', v_a) RETURNING id INTO v_bob;
    INSERT INTO crm.app_user (name, username) VALUES ('Carl', 'carl') RETURNING id INTO v_carl;

    -- Роли пользователя: основная и дополнительные, без ролей из корзины.
    ASSERT pg_temp.roles(v_alice) = '', 'no roles';
    ASSERT pg_temp.roles(v_bob) = 'A', 'the main role';
    INSERT INTO crm.user_role (user_id, role_id, created_by_id)
    VALUES (v_alice, v_b, v_carl), (v_alice, v_c, v_carl), (v_alice, v_d, v_carl), (v_bob, v_b, v_carl);
    ASSERT pg_temp.roles(v_alice) = 'B,C,D', 'only additional roles';
    ASSERT pg_temp.roles(v_bob) = 'A,B', 'main and additional';
    PERFORM crm.delete_record(v_b);
    ASSERT pg_temp.roles(v_alice) = 'C,D' AND pg_temp.roles(v_bob) = 'A', 'an additional role in the bin gives nothing';
    ASSERT pg_temp.extra(v_alice) = 'B,C,D', 'but stays assigned';
    PERFORM crm.delete_record(v_a);
    ASSERT pg_temp.roles(v_bob) = '', 'a main role in the bin gives nothing';
    PERFORM crm.undelete_record(v_a);
    PERFORM crm.undelete_record(v_b);

    -- Новая основная роль уходит из дополнительных; прежняя туда не попадает.
    UPDATE crm.app_user SET role_id = v_b WHERE id = v_alice;
    ASSERT pg_temp.extra(v_alice) = 'C,D', 'the new main role left the list';
    ASSERT pg_temp.extra(v_bob) = 'B', 'other users keep theirs';
    UPDATE crm.app_user SET role_id = v_c WHERE id = v_alice;
    ASSERT pg_temp.extra(v_alice) = 'D', 'the former main role is not added back';
    -- Правка без смены роли и снятие основной роли перечень не трогают.
    INSERT INTO crm.user_role (user_id, role_id) VALUES (v_alice, v_a);
    UPDATE crm.app_user SET email = 'alice@example.com', role_id = v_c WHERE id = v_alice;
    UPDATE crm.app_user SET role_id = NULL WHERE id = v_alice;
    ASSERT pg_temp.extra(v_alice) = 'A,D', 'no change of the main role, no change of the list';

    -- Роль подменил BEFORE-триггер, а в SET её нет: из перечня она всё равно ушла.
    PERFORM set_config('test.new_role', v_d, true);
    CREATE FUNCTION pg_temp.tg_swap_role() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN NEW.role_id := current_setting(''test.new_role''); RETURN NEW; END';
    CREATE TRIGGER swap_role BEFORE UPDATE ON crm.app_user
        FOR EACH ROW EXECUTE FUNCTION pg_temp.tg_swap_role();
    UPDATE crm.app_user SET email = 'a@example.com' WHERE id = v_alice;
    DROP TRIGGER swap_role ON crm.app_user;
    ASSERT (SELECT role_id FROM crm.app_user WHERE id = v_alice) = v_d, 'the trigger changed the role';
    ASSERT pg_temp.extra(v_alice) = 'A', 'a role set by a BEFORE trigger left the list';
    ASSERT EXISTS (SELECT 1 FROM crm.role_assignment_history
                    WHERE user_id = v_alice AND role_id = v_d AND event = 'assigned' AND is_main),
        'and is in the history (0037)';

    -- Пользователь в корзине и вернувшийся сохраняет назначения.
    PERFORM crm.delete_record(v_bob);
    ASSERT pg_temp.extra(v_bob) = 'B', 'the recycle bin keeps the assignments';
    PERFORM crm.undelete_record(v_bob);
    ASSERT pg_temp.extra(v_bob) = 'B', 'undelete keeps them';

    -- Окончательно удалённые пользователь и роль уносят свои строки; назначивший —
    -- оставляет строки без автора.
    -- Событие, которое вёл Carl, — снятие роли у Alice.
    PERFORM set_config('crm.user_id', v_carl, true);
    DELETE FROM crm.user_role WHERE user_id = v_alice AND role_id = v_a;
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.user_role (user_id, role_id) VALUES (v_alice, v_a);
    SELECT id INTO v_event FROM crm.role_assignment_history WHERE created_by_id = v_carl;
    ASSERT v_event IS NOT NULL, 'the author is recorded';
    PERFORM crm.delete_record(v_carl);
    PERFORM crm.purge_record(v_carl);
    ASSERT (SELECT created_by_id IS NULL AND event = 'unassigned' FROM crm.role_assignment_history WHERE id = v_event),
        'the event stays without its author';
    ASSERT (SELECT count(*) FROM crm.user_role WHERE created_by_id IS NOT NULL) = 0, 'the purged author is gone';
    ASSERT pg_temp.extra(v_bob) = 'B', 'the rows stay';
    PERFORM crm.delete_record(v_bob);
    PERFORM crm.purge_record(v_bob);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.user_role WHERE user_id = v_bob), 'a purged user leaves no assignments';
    PERFORM crm.delete_record(v_a);
    PERFORM crm.purge_record(v_a);
    ASSERT pg_temp.extra(v_alice) = '', 'a purged role leaves no assignments';
    -- И свою историю назначений (0037).
    ASSERT NOT EXISTS (SELECT 1 FROM crm.role_assignment_history WHERE user_id IN (v_bob, v_carl) OR role_id = v_a),
        'a purged user and role leave no history';
    ASSERT EXISTS (SELECT 1 FROM crm.role_assignment_history WHERE user_id = v_alice), 'the history of others stays';

    -- Роль из корзины основной не ставится ни новой строке, ни правкой; та, что
    -- уже стоит, правке остальных полей не мешает.
    UPDATE crm.app_user SET role_id = v_c WHERE id = v_alice;
    UPDATE crm.role SET is_deleted = true WHERE id = v_c;
    UPDATE crm.app_user SET email = 'b@example.com', role_id = v_c WHERE id = v_alice;
    UPDATE crm.app_user SET role_id = v_d WHERE id = v_alice;
    BEGIN
        UPDATE crm.app_user SET role_id = v_c WHERE id = v_alice;
        ASSERT false, 'a binned role became the main one';
    EXCEPTION WHEN raise_exception THEN
        GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
        ASSERT v_hint = 'invalid_reference', v_hint;
    END;
    BEGIN
        INSERT INTO crm.app_user (name, username, role_id) VALUES ('Zoe', 'zoe', v_c);
        ASSERT false, 'a new user got a binned role';
    EXCEPTION WHEN raise_exception THEN NULL;
    END;
    RAISE NOTICE 'ok';
END;
$$;

ROLLBACK;
