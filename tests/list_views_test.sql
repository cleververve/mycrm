-- Проверки сохранённых представлений списков.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/list_views_test.sql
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
    v_bob   text;
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 'alice') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username) VALUES ('Bob', 'bob') RETURNING id INTO v_bob;

    ASSERT (SELECT label || '/' || (filter #>> '{conditions,0,field}') FROM crm.list_view
             WHERE object_rel = 'crm.lead'::regclass AND is_default AND owner_id IS NULL)
           = 'Open Leads/is_converted', 'the lead list opens without converted leads';

    -- Умолчания: все записи, по названию, стандартные колонки.
    INSERT INTO crm.list_view (object_rel, label) VALUES ('crm.account', 'Everything');
    ASSERT (SELECT filter = '{"conditions": []}' AND sort = 'name' AND columns IS NULL AND NOT is_default
              FROM crm.list_view WHERE label = 'Everything'), 'defaults';

    -- Имя не повторяется среди общих и у одного владельца, регистр не важен.
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.list_view (object_rel, label) VALUES ('crm.account', 'EVERYTHING')$q$, 'list_view_label_key');
    INSERT INTO crm.list_view (object_rel, label, owner_id) VALUES
        ('crm.account', 'Everything', v_alice), ('crm.account', 'Everything', v_bob), ('crm.contact', 'Everything', v_bob);
    PERFORM pg_temp.expect_error(
        format('INSERT INTO crm.list_view (object_rel, label, owner_id) VALUES (''crm.account'', ''everything'', %L)', v_bob),
        'list_view_label_key');

    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.list_view (object_rel, label) VALUES ('crm.account', '')$q$, 'list_view_label_check');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.list_view (object_rel, label) VALUES ('crm.account', ' x')$q$, 'list_view_label_check');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.list_view (object_rel, label, columns) VALUES ('crm.account', 'x', '{}')$q$, 'list_view_columns_check');

    -- По умолчанию открывается не больше одного представления, и только общее.
    PERFORM pg_temp.expect_error(
        format('INSERT INTO crm.list_view (object_rel, label, owner_id, is_default) VALUES (''crm.account'', ''x'', %L, true)', v_bob),
        'list_view_default_is_shared_check');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.list_view (object_rel, label, is_default) VALUES ('crm.lead', 'x', true)$q$, 'list_view_default_key');

    -- Способ фильтрации: по умолчанию строка, других, кроме строки и панели, нет.
    ASSERT (SELECT filter_mode FROM crm.list_view WHERE label = 'Everything' LIMIT 1) = 'row', 'row by default';
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.list_view (object_rel, label, filter_mode) VALUES ('crm.lead', 'x', 'columns')$q$,
        'list_view_filter_mode_check');

    -- Вместе с пользователем окончательно удаляются его представления, и только они.
    PERFORM crm.delete_record(v_bob);
    ASSERT (SELECT count(*) FROM crm.list_view WHERE owner_id = v_bob) = 2, 'kept while the user is in the bin';
    PERFORM crm.purge_record(v_bob);
    ASSERT (SELECT count(*) FROM crm.list_view WHERE label = 'Everything') = 2, 'views of others are kept';
    RAISE NOTICE 'ok';
END;
$$;

ROLLBACK;
