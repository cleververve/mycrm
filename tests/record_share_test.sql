-- Ручной доступ к записям (MC-15, MC-18, MC-23): перечень записи и когда он стирается,
-- получатель — пользователь, роль или группа, чьи перечни открыты пользователю (crm.share_recipients); доступ по перечню — в server/tests/api.rs.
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

-- ---------------------------------------------------------------------------
-- Доступ на роль (MC-18): получатель — пользователь или роль, ровно один; одна строка
-- на пару (запись, получатель); чьи перечни кому открыты — crm.share_recipients.
-- ---------------------------------------------------------------------------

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

-- Строки перечней, открытые пользователю: его круг (crm.share_recipients) получает их, как в
-- условии доступа сервера. Запись, открытая и ему, и его роли, — дважды.
CREATE FUNCTION pg_temp.shared_records(p_user text)
RETURNS TABLE (object_rel regclass, record_id text, can_edit boolean)
LANGUAGE sql AS $$
    SELECT s.object_rel, s.record_id, s.can_edit
      FROM crm.share_recipients(p_user) r
      JOIN crm.record_share s ON s.user_id = ANY (r.users) OR s.role_id = ANY (r.roles) OR s.group_id = ANY (r.groups)
$$;

-- Счета из них: «название:уровень» через запятую, по названию.
CREATE FUNCTION pg_temp.opened(p_user text) RETURNS text
LANGUAGE sql AS $$
    SELECT coalesce(string_agg(a.name || ':' || CASE WHEN s.can_edit THEN 'edit' ELSE 'read' END, ','
                               ORDER BY a.name, s.can_edit DESC), '')
      FROM pg_temp.shared_records(p_user) s JOIN crm.account a ON a.id = s.record_id
     WHERE s.object_rel = 'crm.account'::regclass
$$;

DO $$
DECLARE
    v_sales  text;
    v_extra  text;
    v_binned text;
    v_alice  text;
    v_boss   text;
    v_mid    text;
    v_sam    text;
    v_xena   text;
    v_olly   text;
    v_a1     text;
    v_a2     text;
    v_a3     text;
    v_a4     text;
    v_lee    text;
    v_tool   text;
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.role (name) VALUES ('Sales') RETURNING id INTO v_sales;
    INSERT INTO crm.role (name) VALUES ('Extra') RETURNING id INTO v_extra;
    INSERT INTO crm.role (name) VALUES ('Binned') RETURNING id INTO v_binned;
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 'alice2') RETURNING id INTO v_alice;
    -- boss ← mid ← sam; у sam роль Sales основная, у xena Extra дополнительная.
    INSERT INTO crm.app_user (name, username) VALUES ('Boss', 'boss2') RETURNING id INTO v_boss;
    INSERT INTO crm.app_user (name, username, manager_id) VALUES ('Mid', 'mid2', v_boss) RETURNING id INTO v_mid;
    INSERT INTO crm.app_user (name, username, manager_id, role_id) VALUES ('Sam', 'sam2', v_mid, v_sales)
        RETURNING id INTO v_sam;
    INSERT INTO crm.app_user (name, username) VALUES ('Xena', 'xena2') RETURNING id INTO v_xena;
    INSERT INTO crm.user_role (user_id, role_id) VALUES (v_xena, v_extra);
    INSERT INTO crm.app_user (name, username) VALUES ('Olly', 'olly2') RETURNING id INTO v_olly;
    INSERT INTO crm.user_role (user_id, role_id) VALUES (v_olly, v_binned);
    PERFORM crm.delete_record(v_binned);

    INSERT INTO crm.account (name, owner_id) VALUES ('A1', v_alice) RETURNING id INTO v_a1;
    INSERT INTO crm.account (name, owner_id) VALUES ('A2', v_alice) RETURNING id INTO v_a2;
    INSERT INTO crm.account (name, owner_id) VALUES ('A3', v_alice) RETURNING id INTO v_a3;
    INSERT INTO crm.account (name, owner_id) VALUES ('A4', v_alice) RETURNING id INTO v_a4;
    INSERT INTO crm.contact (last_name, owner_id) VALUES ('Lee', v_alice) RETURNING id INTO v_lee;
    INSERT INTO crm.record_share (record_id, object_rel, role_id, can_edit)
    VALUES (v_a1, 'crm.account', v_sales, false),
           (v_a2, 'crm.account', v_extra, true),
           (v_a3, 'crm.account', v_sales, true),
           (v_a4, 'crm.account', v_binned, false),
           (v_lee, 'crm.contact', v_sales, false);
    INSERT INTO crm.record_share (record_id, object_rel, user_id) VALUES (v_a3, 'crm.account', v_sam);

    -- Получатель — ровно один из двух; одна строка на пару (запись, получатель).
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.record_share (record_id, object_rel, user_id, role_id) VALUES (%L, ''crm.account'', %L, %L)',
        v_a4, v_sam, v_sales), 'record_share_recipient_check');
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.record_share (record_id, object_rel) VALUES (%L, ''crm.account'')', v_a4),
        'record_share_recipient_check');
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.record_share (record_id, object_rel, role_id, can_edit) VALUES (%L, ''crm.account'', %L, true)',
        v_a1, v_sales), 'record_share_recipient_idx');
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.record_share (record_id, object_rel, user_id) VALUES (%L, ''crm.account'', %L)',
        v_a3, v_sam), 'record_share_recipient_idx');

    -- Кому что открыто: пользователю — его строки и строки его ролей (основной и
    -- дополнительных), руководителям на всех уровнях — то же; роль в корзине — ничего.
    ASSERT pg_temp.opened(v_sam) = 'A1:read,A3:edit,A3:read', 'sam: ' || pg_temp.opened(v_sam);
    ASSERT pg_temp.opened(v_mid) = pg_temp.opened(v_sam), 'mid: ' || pg_temp.opened(v_mid);
    ASSERT pg_temp.opened(v_boss) = pg_temp.opened(v_sam), 'boss: ' || pg_temp.opened(v_boss);
    ASSERT pg_temp.opened(v_xena) = 'A2:edit', 'xena: ' || pg_temp.opened(v_xena);
    ASSERT pg_temp.opened(v_olly) = '', 'a binned role gives nothing: ' || pg_temp.opened(v_olly);
    ASSERT pg_temp.opened(v_alice) = '', 'alice: ' || pg_temp.opened(v_alice);
    ASSERT (SELECT array_agg(s.object_rel::text) FROM pg_temp.shared_records(v_xena) s) = '{crm.account}',
        'only what was shared';
    ASSERT (SELECT s.object_rel FROM pg_temp.shared_records(v_sam) s WHERE s.record_id = v_lee) = 'crm.contact'::regclass,
        'each row names its object';
    -- Каждый в круге один раз, как бы глубоко ни стоял.
    ASSERT (SELECT cardinality(users) FROM crm.share_recipients(v_boss)) = 3, 'boss, mid, sam';
    ASSERT (SELECT users FROM crm.share_recipients(v_alice)) = ARRAY[v_alice], 'alice alone';
    PERFORM crm.undelete_record(v_binned);
    ASSERT pg_temp.opened(v_olly) = 'A4:read', 'a restored role gives access again';
    -- Подчинённым не достаётся открытое руководителю.
    INSERT INTO crm.record_share (record_id, object_rel, user_id) VALUES (v_a2, 'crm.account', v_mid);
    ASSERT pg_temp.opened(v_sam) = 'A1:read,A3:edit,A3:read', 'not down the chain';
    ASSERT pg_temp.opened(v_boss) = 'A1:read,A2:read,A3:edit,A3:read', 'boss gets mid''s too';
    -- Подчинённый в корзине: руководитель по-прежнему получает открытое его ролям
    -- (crm.subordinate_ids корзину не отсеивает); вернули — всё как было.
    PERFORM crm.delete_record(v_sam);
    ASSERT pg_temp.opened(v_mid) = 'A1:read,A2:read,A3:edit,A3:read', 'mid: ' || pg_temp.opened(v_mid);
    ASSERT pg_temp.opened(v_boss) = 'A1:read,A2:read,A3:edit,A3:read', 'boss: ' || pg_temp.opened(v_boss);
    PERFORM crm.undelete_record(v_sam);
    ASSERT pg_temp.opened(v_mid) = 'A1:read,A2:read,A3:edit,A3:read', 'mid after undelete: ' || pg_temp.opened(v_mid);
    -- Роль сняли — её строки пользователю больше ничего не дают.
    DELETE FROM crm.user_role WHERE user_id = v_xena AND role_id = v_extra;
    ASSERT pg_temp.opened(v_xena) = '', 'an unassigned role gives nothing';
    UPDATE crm.app_user SET role_id = v_extra WHERE id = v_xena;
    ASSERT pg_temp.opened(v_xena) = 'A2:edit', 'a main role counts as well';

    -- Смена владельца, окончательное удаление записи и удаление поля владельца
    -- стирают и строки ролей.
    UPDATE crm.account SET owner_id = v_boss WHERE id = v_a1;
    ASSERT pg_temp.shares(v_a1) = 0, 'a new owner clears role shares';
    PERFORM crm.delete_record(v_a2);
    PERFORM crm.purge_record(v_a2);
    ASSERT pg_temp.shares(v_a2) = 0, 'a purged record leaves no role shares';
    PERFORM crm.create_object('tool2', 'Tool2');
    PERFORM crm.add_field('crm.tool2', 'owner_id', 'lookup', 'Keeper', p_parent => 'crm.app_user', p_custom => true);
    EXECUTE 'INSERT INTO crm.tool2 (name, owner_id) VALUES (''Saw'', $1) RETURNING id' INTO v_tool USING v_alice;
    INSERT INTO crm.record_share (record_id, object_rel, role_id) VALUES (v_tool, 'crm.tool2', v_sales);
    PERFORM crm.drop_field('crm.tool2', 'owner_id');
    ASSERT pg_temp.shares(v_tool) = 0, 'role shares go with the owner field';

    -- Роль в корзине остаётся в перечне; удалённая насовсем уносит свои строки.
    PERFORM crm.delete_record(v_sales);
    ASSERT pg_temp.shares(v_a3) = 2, 'a role in the recycle bin stays';
    PERFORM crm.purge_record(v_sales);
    ASSERT pg_temp.shares(v_a3) = 1, 'a purged role is gone';
    ASSERT pg_temp.shares(v_lee) = 0, 'from every object';
    ASSERT (SELECT user_id FROM crm.record_share WHERE record_id = v_a3) = v_sam, 'the user row stays';
    RAISE NOTICE 'ok';
END;
$$;

-- ---------------------------------------------------------------------------
-- Доступ на группу (MC-23): состав, вложенность, корзина, круги, удаление.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
    v_alice text;
    v_boss  text;
    v_sam   text;
    v_role  text;
    v_a     text;
    v_b     text;
    v_c     text;
    v_acct  text;
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 'alice3') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username) VALUES ('Boss', 'boss3') RETURNING id INTO v_boss;
    INSERT INTO crm.role (name) VALUES ('Group role') RETURNING id INTO v_role;
    INSERT INTO crm.app_user (name, username, manager_id, role_id) VALUES ('Sam', 'sam3', v_boss, v_role)
        RETURNING id INTO v_sam;
    INSERT INTO crm.user_group (name) VALUES ('A') RETURNING id INTO v_a;
    INSERT INTO crm.user_group (name) VALUES ('B') RETURNING id INTO v_b;
    INSERT INTO crm.user_group (name) VALUES ('C') RETURNING id INTO v_c;
    -- A ⊃ B ⊃ C ⊃ роль Sam.
    INSERT INTO crm.user_group_member (group_id, member_group_id) VALUES (v_a, v_b), (v_b, v_c);
    INSERT INTO crm.user_group_member (group_id, role_id) VALUES (v_c, v_role);

    -- Ровно один участник; одна строка на пару; круг не замыкается ни вставкой, ни правкой.
    PERFORM pg_temp.expect_error(format('INSERT INTO crm.user_group_member (group_id) VALUES (%L)', v_a), 'user_group_member_check');
    PERFORM pg_temp.expect_error(format('INSERT INTO crm.user_group_member (group_id, user_id, role_id) VALUES (%L, %L, %L)',
        v_a, v_sam, v_role), 'user_group_member_check');
    PERFORM pg_temp.expect_error(format('INSERT INTO crm.user_group_member (group_id, role_id) VALUES (%L, %L)', v_c, v_role),
        'user_group_member_idx');
    PERFORM pg_temp.expect_error(format('INSERT INTO crm.user_group_member (group_id, member_group_id) VALUES (%L, %L)', v_c, v_a),
        'cannot contain itself');
    PERFORM pg_temp.expect_error(format('UPDATE crm.user_group_member SET group_id = %L WHERE group_id = %L', v_c, v_a),
        'cannot contain itself');

    INSERT INTO crm.account (name, owner_id) VALUES ('G1', v_alice) RETURNING id INTO v_acct;
    INSERT INTO crm.record_share (record_id, object_rel, group_id) VALUES (v_acct, 'crm.account', v_a);
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.record_share (record_id, object_rel, group_id, role_id) VALUES (%L, ''crm.account'', %L, %L)',
        v_acct, v_b, v_role), 'record_share_recipient_check');
    PERFORM pg_temp.expect_error(format(
        'INSERT INTO crm.record_share (record_id, object_rel, group_id) VALUES (%L, ''crm.account'', %L)', v_acct, v_a),
        'record_share_recipient_idx');

    -- Каждому — все группы вверх по цепочке, руководителю — группы подчинённых, остальным — ничего.
    ASSERT (SELECT array_agg(g ORDER BY g) FROM (SELECT unnest(groups) g FROM crm.share_recipients(v_sam)) x)
           = ARRAY[v_a, v_b, v_c], 'sam is in all three';
    ASSERT pg_temp.opened(v_sam) = 'G1:read' AND pg_temp.opened(v_boss) = 'G1:read', 'sam and the manager';
    ASSERT (SELECT groups FROM crm.share_recipients(v_alice)) = '{}', 'alice is in none';
    ASSERT (SELECT array_agg(u) FROM crm.group_user_ids(v_a) u) = ARRAY[v_sam]::crm.record_id[], 'the only user of A';
    -- Звено в корзине рвёт цепочку, вернули — доступ на месте.
    PERFORM crm.delete_record(v_b);
    ASSERT pg_temp.opened(v_sam) = '', 'a binned link gives nothing';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.group_user_ids(v_a)), 'nobody in A meanwhile';
    PERFORM crm.undelete_record(v_b);
    ASSERT pg_temp.opened(v_sam) = 'G1:read', 'restored';

    -- Смена владельца стирает и строки групп; удалённая насовсем группа — свои перечни и состав.
    UPDATE crm.account SET owner_id = v_boss WHERE id = v_acct;
    ASSERT pg_temp.shares(v_acct) = 0, 'a new owner clears group shares';
    INSERT INTO crm.record_share (record_id, object_rel, group_id) VALUES (v_acct, 'crm.account', v_b);
    PERFORM crm.delete_record(v_b);
    PERFORM crm.purge_record(v_b);
    ASSERT pg_temp.shares(v_acct) = 0, 'a purged group leaves no shares';
    ASSERT (SELECT count(*) FROM crm.user_group_member) = 1, 'only the role in C is left';
    PERFORM crm.delete_record(v_sam);
    PERFORM crm.purge_record(v_sam);
    PERFORM crm.delete_record(v_role);
    PERFORM crm.purge_record(v_role);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.user_group_member), 'a purged role leaves its groups';
    RAISE NOTICE 'ok';
END;
$$;

ROLLBACK;
