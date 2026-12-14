-- Проверки объектов Account и Contact.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/account_contact_test.sql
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
    v_sys    text := crm.system_user_id();
    v_alice  text;
    v_bob    text;
    v_acme   text;
    v_child  text;
    v_boss   text;
    v_john   text;
    r        record;
BEGIN
    PERFORM set_config('crm.user_id', v_sys, true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 't_alice') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username) VALUES ('Bob', 't_bob') RETURNING id INTO v_bob;
    PERFORM set_config('crm.user_id', v_alice, true);

    -- Account: префикс 001, системные поля, владелец по умолчанию — текущий пользователь.
    INSERT INTO crm.v_account (name, phone, annual_revenue, number_of_employees)
    VALUES ('Acme', '+1 555 0100', 1234567.89, 42)
    RETURNING * INTO r;
    v_acme := r.id;
    ASSERT r.id ~ '^001' AND length(r.id) = 18, 'account id prefix';
    ASSERT r.owner_id = v_alice AND r.created_by_id = v_alice, 'account owner defaults to current user';
    ASSERT r.annual_revenue = 1234567.89, 'account decimal';

    INSERT INTO crm.account (name, owner_id) VALUES ('Bob''s account', v_bob) RETURNING * INTO r;
    ASSERT r.owner_id = v_bob AND r.created_by_id = v_alice, 'explicit owner is kept';

    PERFORM pg_temp.expect_error($q$INSERT INTO crm.account (phone) VALUES ('1')$q$, 'null value');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.account (name, owner_id) VALUES ('x', '005zzzzzzzzzzzzAAA')$q$, 'account_owner_id_fkey');

    -- Иерархия Account.
    INSERT INTO crm.account (name, parent_id) VALUES ('Acme West', v_acme) RETURNING id INTO v_child;
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.account SET parent_id = id WHERE id = %L$q$, v_child), 'account_parent_id_not_self_check');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.account SET parent_id = %L WHERE id = %L$q$, v_alice, v_child), 'account_parent_id_fkey');

    -- Contact: префикс 003, Name собирается из имени и фамилии.
    INSERT INTO crm.v_contact (first_name, last_name, account_id, email)
    VALUES ('John', 'Smith', v_acme, 'John.Smith@example.com')
    RETURNING * INTO r;
    v_john := r.id;
    ASSERT r.id ~ '^003' AND length(r.id) = 18, 'contact id prefix';
    ASSERT r.name = 'John Smith', 'contact name composed';
    ASSERT r.owner_id = v_alice AND r.account_id = v_acme, 'contact owner and account';

    INSERT INTO crm.contact (name, last_name) VALUES ('ignored', ' Doe ') RETURNING * INTO r;
    v_boss := r.id;
    ASSERT r.name = 'Doe', 'contact name without first name, client name ignored';

    UPDATE crm.contact SET last_name = 'Smythe', name = 'Hacked' WHERE id = v_john RETURNING * INTO r;
    ASSERT r.name = 'John Smythe', 'contact name recomputed on update';

    PERFORM pg_temp.expect_error($q$INSERT INTO crm.contact (first_name) VALUES ('NoLast')$q$, 'null value');
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.contact (last_name) VALUES ('  ')$q$, 'contact_last_name_check');
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.contact (last_name) VALUES (%L)$q$, repeat('x', 81)), 'contact_last_name_check');

    -- Связи Contact: только на Account и на другой Contact.
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.contact (last_name, account_id) VALUES ('x', %L)$q$, v_alice), 'contact_account_id_fkey');
    UPDATE crm.contact SET reports_to_id = v_boss WHERE id = v_john;
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.contact SET reports_to_id = id WHERE id = %L$q$, v_john), 'contact_reports_to_id_not_self_check');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.contact SET reports_to_id = %L WHERE id = %L$q$, v_acme, v_john), 'contact_reports_to_id_fkey');

    -- Контакты аккаунта через представления.
    SELECT c.name AS contact_name, a.name AS account_name INTO r
      FROM crm.v_contact c JOIN crm.v_account a ON a.id = c.account_id
     WHERE c.id = v_john;
    ASSERT r.contact_name = 'John Smythe' AND r.account_name = 'Acme', 'contact joined to account';

    -- Просмотры и корзина работают как у любого объекта.
    PERFORM crm.mark_viewed(v_john);
    ASSERT (SELECT last_viewed_date FROM crm.v_contact WHERE id = v_john) = now(), 'contact viewed';

    -- Account в корзине: контакт остаётся и помнит свой Account.
    PERFORM crm.delete_record(v_acme);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.v_account WHERE id = v_acme), 'account in recycle bin';
    ASSERT (SELECT account_id FROM crm.v_contact WHERE id = v_john) = v_acme, 'contact keeps binned account';
    PERFORM crm.undelete_record(v_acme);

    -- Окончательное удаление очищает lookup-ссылки (делает это Bob, контакт менял Alice).
    PERFORM set_config('crm.user_id', v_bob, true);
    PERFORM crm.delete_record(v_boss);
    PERFORM crm.purge_record(v_boss);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.contact WHERE id = v_boss), 'contact purged';
    ASSERT (SELECT reports_to_id FROM crm.contact WHERE id = v_john) IS NULL, 'reports_to cleared';

    PERFORM crm.delete_record(v_acme);
    PERFORM crm.purge_record(v_acme);
    SELECT * INTO r FROM crm.contact WHERE id = v_john;
    ASSERT r.account_id IS NULL, 'contact account cleared on purge';
    ASSERT r.last_modified_by_id = v_alice, 'clearing does not change last_modified_by_id';
    ASSERT (SELECT parent_id FROM crm.account WHERE id = v_child) IS NULL, 'child account parent cleared';
    v_acme := v_child;

    -- Оба объекта видны в реестре и через crm.sobject.
    ASSERT (SELECT count(*) FROM crm.object_type WHERE key_prefix IN ('001', '003')) = 2, 'objects registered';
    ASSERT (SELECT count(*) FROM crm.sobject WHERE id IN (v_acme, v_john)) = 2, 'polymorphic select';

    RAISE NOTICE 'account & contact: all checks passed';
END;
$$;

ROLLBACK;
