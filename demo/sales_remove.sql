-- Убирает тестовые данные из demo/sales.sql — насовсем, мимо корзины (docs/demo-data.md).
--
--   docker compose exec -T db psql -U mycrm -d mycrm -v ON_ERROR_STOP=1 < demo/sales_remove.sql
--
-- Пока к тестовым записям привязано ваше или вы их меняли, скрипт отказывает, перечисляет, что это, и ничего не трогает.
-- Убрать всё равно, вместе с перечисленным:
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
    v_some    text[];
    v_count   bigint;
    v_grown   boolean := true;
    r         record;
BEGIN
    -- Что уйдёт: созданное скриптом (made) и то, что на нём выросло.
    CREATE TEMP TABLE swept (id text PRIMARY KEY, rel regclass NOT NULL, made boolean NOT NULL) ON COMMIT DROP;
    FOR r IN SELECT DISTINCT kind FROM demo.record WHERE kind NOT IN ('dashboard', 'report') LOOP
        EXECUTE format('INSERT INTO swept SELECT t.id, %1$L::regclass, true FROM crm.%2$I t JOIN demo.record d ON d.id = t.id::text', 'crm.' || r.kind, r.kind);
    END LOOP;
    -- Записи, которые создали тестовые люди.
    FOR r IN SELECT rel FROM crm.object_type LOOP
        EXECUTE format('INSERT INTO swept SELECT t.id, %L::regclass, false FROM %s t JOIN demo.record d ON d.id = t.created_by_id::text AND d.kind = ''app_user''
                        ON CONFLICT DO NOTHING', r.rel, r.rel);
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
        EXECUTE format('SELECT array_agg(%L || t.name || CASE WHEN s.made THEN '': changed since it was loaded'' ELSE '': goes with the test data'' END)
                          FROM swept s JOIN %s t ON t.id::text = s.id WHERE s.rel = %L::regclass AND (NOT s.made OR t.last_modified_by_id::text <> $1)', r.rel || ' ', r.rel, r.rel)
           INTO v_some USING v_system;
        v_loose := v_loose || coalesce(v_some, '{}');
    END LOOP;
    -- Ссылки ваших записей: необязательная опустеет, обязательная и владелец держат.
    FOR r IN SELECT c.child_rel, c.column_name, c.column_name = 'owner_id' OR a.attnotnull AS held
               FROM (SELECT child_rel, column_name::text FROM crm.relationship WHERE type = 'lookup'
                     UNION SELECT o.rel, 'owner_id' FROM crm.object_type o) AS c (child_rel, column_name)
               JOIN pg_attribute a ON a.attrelid = c.child_rel AND a.attname = c.column_name AND NOT a.attisdropped
    LOOP
        EXECUTE format('SELECT array_agg(%L || t.name || %L) FROM %s t JOIN swept p ON p.id = t.%I::text WHERE NOT EXISTS (SELECT 1 FROM swept s WHERE s.id = t.id::text)',
                       r.child_rel || ' ', ': its ' || r.column_name || ' is test data', r.child_rel, r.column_name) INTO v_some;
        IF r.held THEN
            v_tied := v_tied || coalesce(v_some, '{}');
        ELSE
            v_loose := v_loose || coalesce(v_some, '{}');
        END IF;
    END LOOP;
    SELECT array_agg(DISTINCT 'dashboard ' || b.label || ': shows a test report') INTO v_some
      FROM crm.dashboard_item i JOIN crm.dashboard b ON b.id = i.dashboard_id JOIN demo.record d ON d.id = i.report_id::text
     WHERE NOT EXISTS (SELECT 1 FROM demo.record x WHERE x.id = b.id::text);
    v_loose := v_loose || coalesce(v_some, '{}');
    SELECT array_agg('home page: shows a test report'::text) INTO v_some FROM crm.home_page h
     WHERE EXISTS (SELECT 1 FROM demo.record d WHERE d.kind = 'report' AND strpos(h.page::text, d.id) > 0);
    v_loose := v_loose || coalesce(v_some, '{}');

    IF cardinality(v_tied) > 0 THEN
        RAISE EXCEPTION E'% of your records cannot do without the test data; change or delete them first:\n%', cardinality(v_tied), array_to_string(v_tied[1:30], E'\n');
    ELSIF cardinality(v_loose) > 0 AND NOT v_all THEN
        RAISE EXCEPTION E'% records are tied to the test data:\n%', cardinality(v_loose), array_to_string(v_loose[1:30], E'\n')
            USING HINT = 'To remove the test data together with them, set demo.everything=on: see the head of this script.';
    END IF;

    DELETE FROM crm.dashboard WHERE id IN (SELECT id::uuid FROM demo.record WHERE kind = 'dashboard');
    DELETE FROM crm.report WHERE id IN (SELECT id::uuid FROM demo.record WHERE kind = 'report');
    -- Главные раньше дочерних: строку принятой квоты отдельно от неё не удалить, а с ней она уходит. Люди — последними.
    FOR r IN SELECT id, rel FROM swept WHERE rel <> 'crm.app_user'::regclass
              ORDER BY coalesce(array_position(ARRAY['sales_order', 'opportunity', 'quote', 'account', '', 'contact', 'pricebook_entry', 'product', 'pricebook'],
                                               split_part(rel::text, '.', 2)), 5), id DESC
    LOOP
        EXECUTE format('UPDATE %s SET is_deleted = true WHERE id = $1 AND NOT is_deleted', r.rel) USING r.id;
        EXECUTE format('DELETE FROM %s WHERE id = $1', r.rel) USING r.id;
    END LOOP;
    DELETE FROM crm.sales_plan WHERE user_id::text IN (SELECT id FROM demo.record);
    UPDATE crm.app_user SET manager_id = NULL WHERE manager_id::text IN (SELECT id FROM demo.record);
    FOR r IN SELECT id FROM swept WHERE rel = 'crm.app_user'::regclass LOOP
        BEGIN
            UPDATE crm.app_user SET is_deleted = true WHERE id = r.id AND NOT is_deleted;
            DELETE FROM crm.app_user WHERE id = r.id;
        EXCEPTION WHEN foreign_key_violation THEN
            -- Он правил ваши записи: имя в «Last Modified By» остаётся, войти под ним нельзя.
            UPDATE crm.app_user SET is_active = false, username = username || '.' || lower(r.id) WHERE id = r.id;
            RAISE NOTICE 'user % changed your records: deactivated, not deleted', r.id;
        END;
    END LOOP;
END;
$$;
DROP SCHEMA demo CASCADE;
COMMIT;
