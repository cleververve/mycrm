-- Убирает тестовые данные из demo/sales.sql — насовсем, мимо корзины (docs/demo-data.md).
--
--   docker compose exec -T db psql -U mycrm -d mycrm -v ON_ERROR_STOP=1 < demo/sales_remove.sql
--
-- Пока к тестовым записям привязано ваше или вы их меняли, скрипт отказывает, перечисляет, что это, и ничего не трогает.
-- Убрать всё равно, вместе с перечисленным (список печатается и тогда):
--
--   docker compose exec -T -e PGOPTIONS='-c demo.everything=on' db psql -U mycrm -d mycrm -v ON_ERROR_STOP=1 < demo/sales_remove.sql
BEGIN;
SELECT set_config('crm.user_id', crm.system_user_id(), true);
DO $$
DECLARE
    v_all     boolean := coalesce(current_setting('demo.everything', true), '') = 'on';
    v_system  text := crm.system_user_id();
    v_tied    text[] := '{}';  -- удержит уборку в любом случае
    v_loose   text[] := '{}';  -- уйдёт или изменится вместе с тестовыми данными
    v_changed text[] := '{}';  -- сами тестовые данные, которые меняли
    v_some    text[];
    v_count   bigint;
    v_grown   boolean := true;
    v_used    boolean;
    r         record;
    f         record;
BEGIN
    -- Между проверкой и удалением никто ничего не привяжет; читать можно.
    FOR r IN SELECT rel::text FROM crm.object_type UNION ALL SELECT unnest(ARRAY['crm.report', 'crm.dashboard', 'crm.dashboard_item', 'crm.home_page', 'crm.list_view', 'crm.sales_plan']) LOOP
        EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE', r.rel);
    END LOOP;

    -- Что уйдёт: созданное скриптом (made) и то, что на нём выросло. Созданное тестовыми людьми сюда не входит: это может
    -- быть и строка вашей сделки.
    CREATE TEMP TABLE swept (id text PRIMARY KEY, rel regclass NOT NULL, made boolean NOT NULL) ON COMMIT DROP;
    FOR r IN SELECT DISTINCT kind FROM demo.record WHERE kind NOT IN ('dashboard', 'report') LOOP
        EXECUTE format('INSERT INTO swept SELECT t.id, %1$L::regclass, true FROM crm.%2$I t JOIN demo.record d ON d.id = t.id::text', 'crm.' || r.kind, r.kind);
    END LOOP;
    WHILE v_grown LOOP
        v_grown := false;
        -- Дочерние записи; заказы тестовых сделок; задачи и события о тестовых записях.
        FOR r IN SELECT child_rel, column_name, parent_rel FROM crm.relationship
                  WHERE type = 'masterdetail'
                     OR (child_rel = 'crm.sales_order'::regclass AND parent_rel = 'crm.opportunity'::regclass)
                     OR (child_rel IN ('crm.task'::regclass, 'crm.event'::regclass) AND parent_rel <> 'crm.app_user'::regclass)
        LOOP
            EXECUTE format('INSERT INTO swept SELECT t.id, %L::regclass, false FROM %s t JOIN swept p ON p.id = t.%I::text AND p.rel = %L::regclass ON CONFLICT DO NOTHING',
                           r.child_rel, r.child_rel, r.column_name, r.parent_rel);
            GET DIAGNOSTICS v_count = ROW_COUNT;
            v_grown := v_grown OR v_count > 0;
        END LOOP;
    END LOOP;

    FOR r IN SELECT DISTINCT rel FROM swept LOOP
        EXECUTE format('SELECT array_agg(%L || t.name || '': goes with the test data'' ORDER BY t.name) FILTER (WHERE NOT s.made),
                               count(*) FILTER (WHERE s.made AND t.last_modified_by_id::text <> $1)
                          FROM swept s JOIN %s t ON t.id::text = s.id WHERE s.rel = %L::regclass', r.rel || ' ', r.rel, r.rel)
           INTO v_some, v_count USING v_system;
        v_loose := v_loose || coalesce(v_some, '{}');
        IF v_count > 0 THEN
            v_changed := v_changed || format('%s: %s changed since the test data was loaded', r.rel, v_count);
        END IF;
    END LOOP;
    -- Ссылки ваших записей: необязательная опустеет, обязательная и владелец держат.
    FOR r IN SELECT c.child_rel, c.column_name,
                    a.attnotnull OR c.column_name = 'owner_id' OR (c.child_rel = 'crm.contracted_price'::regclass AND c.column_name = 'product_id') AS held
               FROM (SELECT child_rel, column_name::text FROM crm.relationship WHERE type = 'lookup'
                     UNION SELECT o.rel, 'owner_id' FROM crm.object_type o) AS c (child_rel, column_name)
               JOIN pg_attribute a ON a.attrelid = c.child_rel AND a.attname = c.column_name AND NOT a.attisdropped
    LOOP
        EXECUTE format('SELECT array_agg(%L || t.name || %L ORDER BY t.name) FROM %s t JOIN swept p ON p.id = t.%I::text WHERE NOT EXISTS (SELECT 1 FROM swept s WHERE s.id = t.id::text)',
                       r.child_rel || ' ', ': its ' || r.column_name || ' is test data', r.child_rel, r.column_name) INTO v_some;
        IF r.held THEN
            v_tied := v_tied || coalesce(v_some, '{}');
        ELSE
            v_loose := v_loose || coalesce(v_some, '{}');
        END IF;
    END LOOP;
    -- Отчёты, дашборды, списки и планы: их дата и автор правки хранятся иначе, чем у записей.
    SELECT array_agg(x.said ORDER BY x.said) INTO v_some FROM (
        SELECT DISTINCT 'dashboard ' || b.label || ': shows a test report'
          FROM crm.dashboard_item i JOIN crm.dashboard b ON b.id = i.dashboard_id JOIN demo.record d ON d.id = i.report_id::text
         WHERE NOT EXISTS (SELECT 1 FROM demo.record x WHERE x.id = b.id::text)
        UNION ALL SELECT 'home page' || coalesce(' of ' || p.label, '') || ': shows a test report' FROM crm.home_page h LEFT JOIN crm.app p ON p.id = h.app_id
         WHERE EXISTS (SELECT 1 FROM demo.record d WHERE d.kind = 'report' AND strpos(h.page::text, d.id) > 0)
        UNION ALL SELECT 'report ' || t.label || ': changed since it was loaded' FROM crm.report t JOIN demo.record d ON d.id = t.id::text WHERE t.last_modified_date <> d.loaded
        UNION ALL SELECT 'dashboard ' || t.label || ': changed since it was loaded' FROM crm.dashboard t JOIN demo.record d ON d.id = t.id::text WHERE t.last_modified_date <> d.loaded
        UNION ALL SELECT 'report ' || t.label || ': belongs to a test user' FROM crm.report t JOIN swept s ON s.id = t.owner_id::text
        UNION ALL SELECT 'dashboard ' || t.label || ': belongs to a test user' FROM crm.dashboard t JOIN swept s ON s.id = t.owner_id::text
        UNION ALL SELECT 'list view ' || t.label || ': belongs to a test user' FROM crm.list_view t JOIN swept s ON s.id = t.owner_id::text
        UNION ALL SELECT format('sales plan of %s: %s months set since it was loaded', u.name, count(*))
          FROM crm.sales_plan p JOIN swept s ON s.id = p.user_id::text JOIN crm.app_user u ON u.id = p.user_id
         WHERE p.last_modified_by_id::text IS DISTINCT FROM v_system GROUP BY u.id, u.name
    ) AS x (said);
    v_loose := v_loose || coalesce(v_some, '{}') || v_changed;

    IF cardinality(v_tied) > 0 THEN
        RAISE EXCEPTION E'% of your records cannot do without the test data; change or delete them first:\n%', cardinality(v_tied), array_to_string(v_tied, E'\n');
    ELSIF cardinality(v_loose) > 0 AND NOT v_all THEN
        RAISE EXCEPTION E'something of yours is tied to the test data:\n%', array_to_string(v_loose, E'\n')
            USING HINT = 'To remove the test data together with it, set demo.everything=on: see the head of this script.';
    ELSIF cardinality(v_loose) > 0 THEN
        RAISE NOTICE E'removed or emptied together with the test data:\n%', array_to_string(v_loose, E'\n');
    END IF;

    DELETE FROM crm.dashboard WHERE id::text IN (SELECT id FROM demo.record) OR owner_id::text IN (SELECT id FROM swept);
    DELETE FROM crm.report WHERE id::text IN (SELECT id FROM demo.record) OR owner_id::text IN (SELECT id FROM swept);
    DELETE FROM crm.list_view WHERE owner_id::text IN (SELECT id FROM swept);
    -- Главные раньше дочерних: строку принятой квоты отдельно от неё не удалить, а с ней она уходит. Люди — последними.
    FOR r IN SELECT id, rel FROM swept WHERE rel <> 'crm.app_user'::regclass
              ORDER BY coalesce(array_position(ARRAY['sales_order', 'opportunity', 'quote', 'account', '', 'contact', 'pricebook_entry', 'product', 'pricebook'],
                                               split_part(rel::text, '.', 2)), 5), id DESC
    LOOP
        EXECUTE format('UPDATE %s SET is_deleted = true WHERE id = $1 AND NOT is_deleted', r.rel) USING r.id;
        EXECUTE format('DELETE FROM %s WHERE id = $1', r.rel) USING r.id;
    END LOOP;
    DELETE FROM crm.sales_plan WHERE user_id::text IN (SELECT id FROM swept);
    -- Ваш сотрудник остаётся без руководителя, но не «изменён сегодня системой».
    PERFORM set_config('crm.system_update', 'on', true);
    UPDATE crm.app_user SET manager_id = NULL WHERE manager_id::text IN (SELECT id FROM swept);
    PERFORM set_config('crm.system_update', 'off', true);
    FOR r IN SELECT u.id, u.name FROM crm.app_user u JOIN swept s ON s.id = u.id::text LOOP
        -- Его имя стоит в вашем: в авторе записи, в истории полей, в решении согласования.
        v_used := false;
        FOR f IN SELECT c.conrelid::regclass AS rel, a.attname FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
                  WHERE c.contype = 'f' AND c.confrelid = 'crm.app_user'::regclass AND c.confdeltype <> 'c'
        LOOP
            EXECUTE format('SELECT $2 OR EXISTS (SELECT 1 FROM %s t WHERE t.%I = $1 %s)', f.rel, f.attname,
                           CASE WHEN f.rel = 'crm.app_user'::regclass THEN 'AND t.id::text NOT IN (SELECT id FROM swept)' ELSE '' END) INTO v_used USING r.id, v_used;
        END LOOP;
        IF v_used THEN
            UPDATE crm.app_user SET is_active = false, username = username || '.' || lower(id) WHERE id = r.id;
            RAISE NOTICE '% worked on your records: deactivated, not deleted', r.name;
        ELSE
            UPDATE crm.app_user SET is_deleted = true WHERE id = r.id AND NOT is_deleted;
            DELETE FROM crm.app_user WHERE id = r.id;
        END IF;
    END LOOP;
END;
$$;
DROP SCHEMA demo CASCADE;
COMMIT;
