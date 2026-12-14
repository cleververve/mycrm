-- Проверки той части конвертации Lead, что живёт в базе: сторож полей и значения
-- новых записей. Сама конвертация — на сервере, её проверки в server/tests/api.rs.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/lead_conversion_test.sql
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
    v_sys   text := crm.system_user_id();
    v_alice text;
    v_bob   text;
    v_l1    text;
    v_l2    text;
    v_acme  text;
    v_john  text;
    v_deal  text;
    vals    jsonb;
    r       record;
BEGIN
    PERFORM set_config('crm.user_id', v_sys, true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 't_alice') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username) VALUES ('Bob', 't_bob') RETURNING id INTO v_bob;

    -- Реестр: поля конвертации есть и только для чтения.
    ASSERT (SELECT count(*) FROM crm.field
             WHERE object_rel = 'crm.lead'::regclass AND is_read_only
               AND column_name IN ('is_converted', 'converted_date', 'converted_account_id',
                                   'converted_contact_id', 'converted_opportunity_id')) = 5, 'conversion fields are read-only';

    -- Лид Алисы со всеми переносимыми полями.
    PERFORM set_config('crm.user_id', v_alice, true);
    INSERT INTO crm.lead (salutation, first_name, last_name, company, title, email, phone, mobile_phone, website,
                          lead_source, industry, rating, annual_revenue, number_of_employees,
                          street, city, state, postal_code, country, description)
    VALUES ('Ms.', 'Ann', 'Lee', 'Globex', 'CTO', 'ann@globex.test', '+1 555 0100', '+1 555 0101', 'globex.test',
            'Web', 'Technology', 'Hot', 1500000.50, 120,
            '1 Main St', 'Springfield', 'IL', '62701', 'USA', 'Met at the expo')
    RETURNING id INTO v_l1;
    ASSERT NOT (SELECT is_converted FROM crm.lead WHERE id = v_l1), 'a new lead is not converted';

    -- Поля конвертации руками не ставятся.
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.lead SET is_converted = true WHERE id = %L$q$, v_l1), 'set by lead conversion');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.lead SET converted_date = current_date WHERE id = %L$q$, v_l1), 'set by lead conversion');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.lead (last_name, company, is_converted) VALUES ('X', 'Y', true)$q$, 'set by lead conversion');

    -- Значения будущих записей.
    vals := crm.lead_conversion_values(v_l1);
    ASSERT vals -> 'account' = jsonb_build_object(
        'name', 'Globex', 'owner_id', v_alice, 'phone', '+1 555 0100', 'website', 'globex.test',
        'industry', 'Technology', 'annual_revenue', 1500000.50, 'number_of_employees', 120,
        'billing_street', '1 Main St', 'billing_city', 'Springfield', 'billing_state', 'IL',
        'billing_postal_code', '62701', 'billing_country', 'USA'), 'account: ' || (vals -> 'account');
    ASSERT vals -> 'contact' = jsonb_build_object(
        'owner_id', v_alice, 'salutation', 'Ms.', 'first_name', 'Ann', 'last_name', 'Lee', 'title', 'CTO',
        'email', 'ann@globex.test', 'phone', '+1 555 0100', 'mobile_phone', '+1 555 0101',
        'description', 'Met at the expo', 'mailing_street', '1 Main St', 'mailing_city', 'Springfield',
        'mailing_state', 'IL', 'mailing_postal_code', '62701', 'mailing_country', 'USA'),
        'contact: ' || (vals -> 'contact');
    ASSERT vals -> 'opportunity' = jsonb_build_object(
        'name', 'Globex-', 'owner_id', v_alice, 'lead_source', 'Web', 'stage', 'Prospecting',
        'close_date', (date_trunc('quarter', current_date) + interval '3 months' - interval '1 day')::date),
        'opportunity: ' || (vals -> 'opportunity');
    ASSERT (vals #>> '{opportunity,close_date}')::date >= current_date, 'closes at the end of this quarter';
    -- Стадия — значение по умолчанию из метаданных, а не зашитая в код.
    UPDATE crm.picklist_value SET is_default = (value = 'Qualification')
     WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'stage';
    ASSERT crm.lead_conversion_values(v_l1) #>> '{opportunity,stage}' = 'Qualification', 'default stage from metadata';

    -- Конвертация, как её делает сервер: режим включён только на время правки.
    INSERT INTO crm.account (name) VALUES ('Acme') RETURNING id INTO v_acme;
    INSERT INTO crm.contact (last_name, account_id) VALUES ('Smith', v_acme) RETURNING id INTO v_john;
    INSERT INTO crm.opportunity (name, account_id, stage, close_date)
    VALUES ('Deal', v_acme, 'Prospecting', current_date) RETURNING id INTO v_deal;
    PERFORM set_config('crm.lead_conversion', 'on', true);
    UPDATE crm.lead
       SET is_converted = true, converted_date = current_date, converted_account_id = v_acme,
           converted_contact_id = v_john, converted_opportunity_id = v_deal, status = 'Closed - Converted'
     WHERE id = v_l1;
    PERFORM set_config('crm.lead_conversion', 'off', true);

    -- Правка конвертированного лида запрещена.
    PERFORM pg_temp.expect_error(format($q$UPDATE crm.lead SET title = 'CEO' WHERE id = %L$q$, v_l1), 'cannot be changed');
    PERFORM pg_temp.expect_error(format($q$UPDATE crm.v_lead SET status = 'Working - Contacted' WHERE id = %L$q$, v_l1), 'cannot be changed');
    PERFORM pg_temp.expect_error(format($q$UPDATE crm.lead SET is_converted = false WHERE id = %L$q$, v_l1), 'cannot be changed');
    PERFORM pg_temp.expect_error(format($q$UPDATE crm.lead SET converted_account_id = NULL WHERE id = %L$q$, v_l1), 'cannot be changed');
    PERFORM pg_temp.expect_error(format($q$UPDATE crm.lead SET owner_id = %L WHERE id = %L$q$, v_bob, v_l1), 'cannot be changed');
    -- Пустая правка и корзина разрешены.
    UPDATE crm.lead SET title = title WHERE id = v_l1;
    PERFORM crm.delete_record(v_l1);
    PERFORM crm.undelete_record(v_l1);
    ASSERT (SELECT is_converted AND NOT is_deleted FROM crm.lead WHERE id = v_l1), 'converted lead through the bin and back';

    -- Окончательное удаление полученной записи очищает ссылку у конвертированного лида.
    PERFORM crm.delete_record(v_deal);
    PERFORM crm.purge_record(v_deal);
    SELECT * INTO r FROM crm.lead WHERE id = v_l1;
    ASSERT r.is_converted AND r.converted_opportunity_id IS NULL AND r.converted_account_id IS NOT NULL,
           'purged opportunity leaves the converted lead';

    -- Импорт может завести уже конвертированный лид.
    PERFORM set_config('crm.set_audit_fields', 'on', true);
    INSERT INTO crm.lead (last_name, company, is_converted, converted_account_id) VALUES ('Old', 'Legacy', true, v_acme);
    PERFORM set_config('crm.set_audit_fields', 'off', true);
    ASSERT (SELECT is_converted AND converted_account_id = v_acme FROM crm.lead WHERE company = 'Legacy'), 'imported as converted';
    -- После конвертаций и импорта сторож по-прежнему на месте.
    ASSERT coalesce(current_setting('crm.lead_conversion', true), '') <> 'on', 'conversion mode does not leak';
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.lead (last_name, company, converted_account_id) VALUES ('X', 'Y', %L)$q$, v_acme),
        'set by lead conversion');
    INSERT INTO crm.lead (last_name, company) VALUES ('Last', 'One') RETURNING id INTO v_l2;
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.lead SET converted_contact_id = %L WHERE id = %L$q$, v_john, v_l2), 'set by lead conversion');
    UPDATE crm.lead SET title = 'Still editable' WHERE id = v_l2;

    RAISE NOTICE 'lead conversion: all checks passed';
END;
$$;

ROLLBACK;
