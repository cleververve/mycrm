-- Проверки системных полей.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/system_fields_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

CREATE TABLE crm.t_account (phone text) INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_account', 'zz1', 'Test account');

CREATE TABLE crm.t_invoice (amount numeric) INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_invoice', 'zz2', 'Test invoice', 'INV-{0000}');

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
    c_past CONSTANT timestamptz := '2000-01-01 00:00:00+00';
    v_sys   text := crm.system_user_id();
    v_alice text;
    v_bob   text;
    v_acc   text;
    v_old   text;
    v_inv   text;
    v_n     bigint;
    r       record;
BEGIN
    -- Id: контрольный суффикс (эталоны — известные Id того же формата), base62, автонумерация.
    ASSERT crm.id_checksum('001D000000IRt53') = 'IAD', 'checksum IAD';
    ASSERT crm.id_checksum('0015000000Gv7qJ') = 'AAR', 'checksum AAR';
    ASSERT crm.base62(61, 9) = '00000000z', 'base62 61';
    ASSERT crm.base62(62, 9) = '000000010', 'base62 62';
    ASSERT crm.format_auto_number('INV-{0000}', 7) = 'INV-0007', 'auto number pad';
    ASSERT crm.format_auto_number('INV-{00}', 12345) = 'INV-12345', 'auto number overflow';

    -- Системный пользователь создан сам собой.
    SELECT * INTO r FROM crm.app_user WHERE id = v_sys;
    ASSERT r.id ~ '^005' AND r.created_by_id = r.id AND r.last_modified_by_id = r.id, 'system user';

    -- Без текущего пользователя запись создать нельзя.
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.t_account (name) VALUES ('x')$q$, 'current user is not set');

    PERFORM set_config('crm.user_id', v_sys, true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 'alice') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username) VALUES ('Bob', 'bob') RETURNING id INTO v_bob;

    -- INSERT: Id с префиксом объекта, аудит от текущего пользователя,
    -- значения системных полей от клиента игнорируются.
    PERFORM set_config('crm.user_id', v_alice, true);
    INSERT INTO crm.t_account (id, name, created_by_id, created_date, is_deleted)
    VALUES ('zz1000000000000AAA', 'Acme', v_bob, c_past, true)
    RETURNING * INTO r;
    v_acc := r.id;
    ASSERT r.id ~ '^zz100[0-9A-Za-z]{13}$' AND r.id <> 'zz1000000000000AAA', 'generated id';
    ASSERT right(r.id, 3) = crm.id_checksum(left(r.id, 15)), 'id checksum';
    ASSERT r.created_by_id = v_alice AND r.last_modified_by_id = v_alice, 'audit users on insert';
    ASSERT r.created_date = now() AND r.last_modified_date = now() AND r.system_modstamp = now(),
           'audit dates on insert';
    ASSERT NOT r.is_deleted, 'is_deleted forced to false';

    -- Name обязателен и не пустой.
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.t_account (phone) VALUES ('1')$q$, 'null value');
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.t_account (name) VALUES ('  ')$q$, 'sobject_name_check');

    -- Импорт: переданные Id и поля аудита сохраняются, system_modstamp всё равно текущий.
    PERFORM set_config('crm.set_audit_fields', 'on', true);
    INSERT INTO crm.t_account (id, name, created_by_id, created_date)
    VALUES ('zz100zzzzzzzzz1AAA', 'Old Corp', v_bob, c_past)
    RETURNING * INTO r;
    PERFORM set_config('crm.set_audit_fields', 'off', true);
    v_old := r.id;
    ASSERT r.id = 'zz100zzzzzzzzz1AAA', 'import keeps id';
    ASSERT r.created_by_id = v_bob AND r.last_modified_by_id = v_bob, 'import keeps users';
    ASSERT r.created_date = c_past AND r.last_modified_date = c_past, 'import keeps dates';
    ASSERT r.system_modstamp = now(), 'system_modstamp is always current';

    -- Чужой префикс в Id не проходит.
    PERFORM set_config('crm.set_audit_fields', 'on', true);
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.t_account (id, name) VALUES ('zz200zzzzzzzzz2AAA', 'x')$q$, 't_account_id_prefix_check');
    PERFORM set_config('crm.set_audit_fields', 'off', true);

    -- Системное обновление двигает только system_modstamp.
    PERFORM set_config('crm.set_audit_fields', 'on', true);
    INSERT INTO crm.t_account (name, created_by_id, created_date) VALUES ('Older Corp', v_bob, c_past)
    RETURNING id INTO v_old;
    PERFORM set_config('crm.set_audit_fields', 'off', true);

    PERFORM set_config('crm.system_update', 'on', true);
    UPDATE crm.t_account SET phone = '222' WHERE id = v_old RETURNING * INTO r;
    PERFORM set_config('crm.system_update', 'off', true);
    ASSERT r.phone = '222', 'system update applied';
    ASSERT r.last_modified_by_id = v_bob AND r.last_modified_date = c_past, 'system update keeps last_modified_*';
    ASSERT r.system_modstamp = now(), 'system update bumps system_modstamp';

    -- Обычный UPDATE: last_modified_* от текущего пользователя, created_* прежние.
    UPDATE crm.t_account SET phone = '333', last_modified_by_id = v_bob, last_modified_date = c_past
     WHERE id = v_old RETURNING * INTO r;
    ASSERT r.last_modified_by_id = v_alice AND r.last_modified_date = now(), 'update sets last_modified_*';
    ASSERT r.created_by_id = v_bob AND r.created_date = c_past, 'update keeps created_*';

    -- Только для чтения: id, created_by_id, created_date.
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_account SET id = 'zz100zzzzzzzzz9AAA' WHERE id = %L$q$, v_acc), 'read-only');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_account SET created_by_id = %L WHERE id = %L$q$, v_bob, v_acc), 'read-only');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_account SET created_date = now() - interval '1 day' WHERE id = %L$q$, v_acc), 'read-only');
    -- Несуществующий пользователь в аудите не проходит.
    PERFORM set_config('crm.user_id', '005zzzzzzzzzzzzAAA', true);
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.t_account (name) VALUES ('x')$q$, 'foreign key');
    PERFORM set_config('crm.user_id', v_alice, true);

    -- Name с автонумерацией: присваивается сам и не редактируется.
    INSERT INTO crm.t_invoice (amount) VALUES (10) RETURNING * INTO r;
    v_inv := r.id;
    ASSERT r.name = 'INV-0001' AND r.id ~ '^zz2', 'auto number 1';
    INSERT INTO crm.t_invoice (name, amount) VALUES ('custom', 20) RETURNING * INTO r;
    ASSERT r.name = 'INV-0002', 'auto number 2 ignores client name';
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_invoice SET name = 'X' WHERE id = %L$q$, v_inv), 'auto-numbered');

    -- Представление: вставка и обновление проходят через те же триггеры.
    INSERT INTO crm.v_t_account (name, phone) VALUES ('Via view', '555') RETURNING * INTO r;
    ASSERT r.id ~ '^zz1' AND r.created_by_id = v_alice, 'insert through view';
    UPDATE crm.v_t_account SET phone = '556' WHERE id = r.id;
    ASSERT (SELECT phone FROM crm.t_account WHERE id = r.id) = '556', 'update through view';

    -- LastViewedDate / LastReferencedDate: у каждого пользователя свои, запись не меняют.
    SELECT * INTO r FROM crm.v_t_account WHERE id = v_old;
    ASSERT r.last_viewed_date IS NULL AND r.last_referenced_date IS NULL, 'not viewed yet';

    PERFORM set_config('crm.user_id', v_bob, true);
    PERFORM crm.mark_referenced(v_old);
    SELECT * INTO r FROM crm.v_t_account WHERE id = v_old;
    ASSERT r.last_viewed_date IS NULL AND r.last_referenced_date = now(), 'referenced only';
    PERFORM crm.mark_viewed(v_old);
    PERFORM crm.mark_referenced(v_old);
    SELECT * INTO r FROM crm.v_t_account WHERE id = v_old;
    ASSERT r.last_viewed_date = now() AND r.last_referenced_date = now(), 'viewed';
    ASSERT r.last_modified_by_id = v_alice, 'viewing does not touch audit fields';

    PERFORM set_config('crm.user_id', v_alice, true);
    SELECT * INTO r FROM crm.v_t_account WHERE id = v_old;
    ASSERT r.last_viewed_date IS NULL, 'views are per user';

    PERFORM set_config('crm.user_id', '', true);
    SELECT * INTO r FROM crm.v_t_account WHERE id = v_old;
    ASSERT r.id = v_old AND r.last_viewed_date IS NULL, 'view readable without current user';
    PERFORM set_config('crm.user_id', v_alice, true);

    PERFORM pg_temp.expect_error($q$SELECT crm.mark_viewed('zz100zzzzzzzzz8AAA')$q$, 'not found');
    PERFORM pg_temp.expect_error($q$SELECT crm.mark_viewed('qq100zzzzzzzzz8AAA')$q$, 'unknown object key prefix');

    -- Корзина.
    PERFORM pg_temp.expect_error(
        format($q$DELETE FROM crm.t_account WHERE id = %L$q$, v_old), 'not in the recycle bin');
    PERFORM set_config('crm.user_id', v_bob, true);
    PERFORM crm.delete_record(v_old);
    SELECT * INTO r FROM crm.t_account WHERE id = v_old;
    ASSERT r.is_deleted AND r.last_modified_by_id = v_bob, 'soft delete is audited';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.v_t_account WHERE id = v_old), 'deleted record hidden from view';
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_account SET phone = '9' WHERE id = %L$q$, v_old), 'recycle bin');
    PERFORM pg_temp.expect_error(format($q$SELECT crm.delete_record(%L)$q$, v_old), 'already in the recycle bin');
    PERFORM pg_temp.expect_error(format($q$SELECT crm.mark_viewed(%L)$q$, v_old), 'not found');

    PERFORM crm.undelete_record(v_old);
    ASSERT EXISTS (SELECT 1 FROM crm.v_t_account WHERE id = v_old), 'undelete';
    PERFORM pg_temp.expect_error(format($q$SELECT crm.purge_record(%L)$q$, v_old), 'not found in the recycle bin');

    PERFORM crm.delete_record(v_old);
    PERFORM crm.purge_record(v_old);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.t_account WHERE id = v_old), 'purge';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.recently_viewed WHERE record_id = v_old), 'purge clears recently_viewed';

    -- Полиморфный доступ: запись любого объекта находится через crm.sobject.
    SELECT count(*) INTO v_n FROM crm.sobject WHERE id IN (v_acc, v_inv, v_alice);
    ASSERT v_n = 3, 'polymorphic select';
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.sobject (id, name, created_by_id, created_date, last_modified_by_id,
                                    last_modified_date, system_modstamp)
           SELECT id, name, created_by_id, created_date, last_modified_by_id,
                  last_modified_date, system_modstamp FROM crm.app_user LIMIT 1$q$,
        'sobject_is_abstract');

    -- Новая колонка появляется в представлении после refresh_object_view.
    ALTER TABLE crm.t_account ADD COLUMN website text;
    PERFORM crm.refresh_object_view('crm.t_account');
    PERFORM website, last_viewed_date FROM crm.v_t_account LIMIT 1;

    -- Таблица без INHERITS не регистрируется.
    CREATE TABLE crm.t_plain (x int);
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.register_object('crm.t_plain', 'zz3', 'Plain')$q$, 'INHERITS');

    RAISE NOTICE 'system fields: all checks passed';
END;
$$;

ROLLBACK;
