-- Проверки хранения пользовательских триггеров. Выполняет их сервер, поэтому
-- остальное — в server/src/script.rs и server/tests/api.rs.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/triggers_test.sql

BEGIN;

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

CREATE FUNCTION pg_temp.add(p_label text, p_timing text, p_events text) RETURNS text
LANGUAGE sql AS $$
    SELECT format('INSERT INTO crm.record_trigger (object_rel, label, timing, events, source)
                   VALUES (''crm.account'', %L, %L, %L, '''')', p_label, p_timing, p_events)
$$;

DO $$
BEGIN
    EXECUTE pg_temp.add('First', 'before', '{insert,update,delete}');
    EXECUTE pg_temp.add('Second', 'after', '{undelete}');
    PERFORM pg_temp.expect_error(pg_temp.add('fIRST', 'after', '{insert}'), 'record_trigger_label_key');
    PERFORM pg_temp.expect_error(pg_temp.add(' Padded', 'after', '{insert}'), 'record_trigger_label_check');
    PERFORM pg_temp.expect_error(pg_temp.add('T', 'during', '{insert}'), 'record_trigger_timing_check');
    PERFORM pg_temp.expect_error(pg_temp.add('T', 'after', '{}'), 'record_trigger_events_check');
    PERFORM pg_temp.expect_error(pg_temp.add('T', 'after', '{merge}'), 'record_trigger_events_check');
    PERFORM pg_temp.expect_error(pg_temp.add('T', 'before', '{insert,undelete}'), 'record_trigger_events_check');
    -- То же имя у другого объекта не мешает.
    INSERT INTO crm.record_trigger (object_rel, label, timing, events, source)
    VALUES ('crm.contact', 'First', 'after', '{insert}', '');
    ASSERT (SELECT bool_and(is_active AND sort_order = 0) FROM crm.record_trigger), 'active by default';

    RAISE NOTICE 'triggers: all checks passed';
END;
$$;

ROLLBACK;
