-- Ручной доступ к записям (MC-15): перечень записи и когда он стирается; доступ
-- по перечню — в server/tests/api.rs.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/record_share_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

-- Строк перечня у записи.
CREATE FUNCTION pg_temp.shares(p_record text) RETURNS bigint
LANGUAGE sql AS $$ SELECT count(*) FROM crm.record_share WHERE record_id = p_record $$;

CREATE FUNCTION pg_temp.has_owner_trigger(p_object regclass) RETURNS boolean
LANGUAGE sql AS $$ SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = p_object AND tgname = '_owner_change') $$;

DO $$
DECLARE
    v_alice text;
    v_bob   text;
    v_carl  text;
    v_dan   text;
    v_eve   text;
    v_acme  text;
    v_gear  text;
    v_tool  text;
    v_missing text;
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 'alice') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username) VALUES ('Bob', 'bob') RETURNING id INTO v_bob;
    INSERT INTO crm.app_user (name, username) VALUES ('Carl', 'carl') RETURNING id INTO v_carl;
    INSERT INTO crm.app_user (name, username) VALUES ('Dan', 'dan') RETURNING id INTO v_dan;

    -- Триггер смены владельца стоит на каждом объекте с владельцем, и только на них.
    SELECT string_agg(o.rel::text, ', ') INTO v_missing
      FROM crm.object_type o
     WHERE crm.has_owner(o.rel) <> pg_temp.has_owner_trigger(o.rel);
    ASSERT v_missing IS NULL, 'owner trigger mismatch on ' || v_missing;
    ASSERT pg_temp.has_owner_trigger('crm.account') AND pg_temp.has_owner_trigger('crm.lead'),
        'standard objects with an owner have the trigger';
    ASSERT NOT pg_temp.has_owner_trigger('crm.product'), 'an object without an owner has none';

    -- Перечень записи хранится, пока владелец тот же.
    INSERT INTO crm.account (name, owner_id) VALUES ('Acme', v_alice) RETURNING id INTO v_acme;
    INSERT INTO crm.record_share (record_id, object_rel, user_id, can_edit, created_by_id)
    VALUES (v_acme, 'crm.account', v_bob, false, v_alice),
           (v_acme, 'crm.account', v_dan, true, v_carl);
    UPDATE crm.account SET phone = '1' WHERE id = v_acme;
    ASSERT pg_temp.shares(v_acme) = 2, 'a change of another field keeps the shares';
    UPDATE crm.account SET owner_id = v_alice, phone = '2' WHERE id = v_acme;
    ASSERT pg_temp.shares(v_acme) = 2, 'the same owner keeps the shares';

    -- Корзина и возврат перечень хранят.
    PERFORM crm.delete_record(v_acme);
    ASSERT pg_temp.shares(v_acme) = 2, 'the recycle bin keeps the shares';
    PERFORM crm.undelete_record(v_acme);
    ASSERT pg_temp.shares(v_acme) = 2, 'undelete keeps the shares';

    -- Получатель в корзине остаётся в перечне; удалённый насовсем — уходит.
    -- Открывший доступ, удалённый насовсем, остаётся без имени.
    PERFORM crm.delete_record(v_dan);
    ASSERT pg_temp.shares(v_acme) = 2, 'a recipient in the recycle bin stays';
    PERFORM crm.purge_record(v_dan);
    ASSERT pg_temp.shares(v_acme) = 1, 'a purged recipient is gone';
    UPDATE crm.record_share SET created_by_id = v_carl WHERE record_id = v_acme AND user_id = v_bob;
    PERFORM crm.delete_record(v_carl);
    PERFORM crm.purge_record(v_carl);
    ASSERT (SELECT created_by_id IS NULL FROM crm.record_share WHERE record_id = v_acme AND user_id = v_bob),
        'the purged sharer leaves the row without an author';
    INSERT INTO crm.app_user (name, username) VALUES ('Eve', 'eve') RETURNING id INTO v_eve;

    -- Смена владельца стирает весь перечень записи, и только её.
    INSERT INTO crm.contact (last_name, owner_id) VALUES ('Lee', v_alice) RETURNING id INTO v_gear;
    INSERT INTO crm.record_share (record_id, object_rel, user_id) VALUES (v_gear, 'crm.contact', v_bob);
    UPDATE crm.account SET owner_id = v_bob WHERE id = v_acme;
    ASSERT pg_temp.shares(v_acme) = 0, 'a new owner clears the shares';
    ASSERT pg_temp.shares(v_gear) = 1, 'other records keep theirs';

    -- Владельца подменил BEFORE-триггер, а в SET его нет: перечень всё равно стёрт.
    PERFORM set_config('test.new_owner', v_eve, true);
    CREATE FUNCTION pg_temp.tg_swap_owner() RETURNS trigger LANGUAGE plpgsql AS
        'BEGIN NEW.owner_id := current_setting(''test.new_owner''); RETURN NEW; END';
    CREATE TRIGGER swap_owner BEFORE UPDATE ON crm.contact
        FOR EACH ROW EXECUTE FUNCTION pg_temp.tg_swap_owner();
    UPDATE crm.contact SET phone = '3' WHERE id = v_gear;
    ASSERT (SELECT owner_id FROM crm.contact WHERE id = v_gear) = v_eve, 'the trigger changed the owner';
    ASSERT pg_temp.shares(v_gear) = 0, 'an owner changed by a BEFORE trigger clears the shares';
    DROP TRIGGER swap_owner ON crm.contact;
    INSERT INTO crm.record_share (record_id, object_rel, user_id) VALUES (v_gear, 'crm.contact', v_bob);

    -- Окончательное удаление записи стирает её перечень.
    INSERT INTO crm.record_share (record_id, object_rel, user_id) VALUES (v_acme, 'crm.account', v_eve);
    PERFORM crm.delete_record(v_acme);
    PERFORM crm.purge_record(v_acme);
    ASSERT pg_temp.shares(v_acme) = 0, 'a purged record leaves no shares';
    ASSERT pg_temp.shares(v_gear) = 1, 'other records keep theirs';

    -- Объект, получивший владельца после миграции: триггер ставится вместе с полем.
    PERFORM crm.create_object('gear', 'Gear');
    ASSERT NOT pg_temp.has_owner_trigger('crm.gear'), 'no owner, no trigger';
    PERFORM crm.add_owner_field('crm.gear', 'Gear Owner', true);
    ASSERT pg_temp.has_owner_trigger('crm.gear'), 'add_owner_field adds the trigger';
    EXECUTE 'INSERT INTO crm.gear (name, owner_id) VALUES (''Cog'', $1) RETURNING id' INTO v_gear USING v_alice;
    INSERT INTO crm.record_share (record_id, object_rel, user_id) VALUES (v_gear, 'crm.gear', v_bob);
    EXECUTE 'UPDATE crm.gear SET owner_id = $1 WHERE id = $2' USING v_eve, v_gear;
    ASSERT pg_temp.shares(v_gear) = 0, 'the trigger of a new object clears the shares';

    -- Своё поле owner_id со ссылкой на пользователя — тоже владелец.
    PERFORM crm.create_object('tool', 'Tool');
    PERFORM crm.add_field('crm.tool', 'owner_id', 'lookup', 'Keeper', p_parent => 'crm.app_user', p_custom => true);
    ASSERT crm.has_owner('crm.tool') AND pg_temp.has_owner_trigger('crm.tool'), 'a custom owner field adds the trigger';
    EXECUTE 'INSERT INTO crm.tool (name, owner_id) VALUES (''Saw'', $1) RETURNING id' INTO v_tool USING v_alice;
    INSERT INTO crm.record_share (record_id, object_rel, user_id) VALUES (v_tool, 'crm.tool', v_bob);
    -- Поле владельца удаляется вместе с триггером и перечнями объекта.
    PERFORM crm.drop_field('crm.tool', 'owner_id');
    ASSERT NOT pg_temp.has_owner_trigger('crm.tool'), 'the trigger goes with the owner field';
    ASSERT pg_temp.shares(v_tool) = 0, 'the shares go with the owner field';
    -- Поле owner_id со ссылкой не на пользователя — не владелец.
    PERFORM crm.add_field('crm.tool', 'owner_id', 'lookup', 'Holder', p_parent => 'crm.account', p_custom => true);
    ASSERT NOT pg_temp.has_owner_trigger('crm.tool'), 'a lookup to another object is not an owner';
    PERFORM crm.drop_field('crm.tool', 'owner_id');

    -- Удалённый объект уносит перечни своих записей.
    INSERT INTO crm.record_share (record_id, object_rel, user_id) VALUES (v_gear, 'crm.gear', v_bob);
    PERFORM crm.drop_object('crm.gear');
    ASSERT pg_temp.shares(v_gear) = 0, 'gone with the object';
    RAISE NOTICE 'ok';
END;
$$;

ROLLBACK;
