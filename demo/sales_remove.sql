-- Убирает тестовые данные из demo/sales.sql — насовсем, мимо корзины (docs/demo-data.md).
--
--   docker compose exec -T db psql -U mycrm -d mycrm -v ON_ERROR_STOP=1 < demo/sales_remove.sql
--
-- Вместе с тестовой сделкой уходят её товары, квоты и заказы. Записи, созданные вами, остаются; если на тестовых людях
-- числится что-то ваше, скрипт отказывает и ничего не меняет: сначала передайте это другому владельцу.
BEGIN;
SELECT set_config('crm.user_id', crm.system_user_id(), true);
DO $$
DECLARE
    r        record;
    v_count  bigint;
BEGIN
    FOR r IN SELECT d.id, d.kind FROM demo.record d
              ORDER BY array_position(ARRAY['dashboard', 'report', 'opportunity', 'contact', 'account', 'pricebook_entry', 'product', 'pricebook', 'app_user'], d.kind), d.id DESC
    LOOP
        IF r.kind IN ('dashboard', 'report') THEN
            EXECUTE format('DELETE FROM crm.%I WHERE id = $1::uuid', r.kind) USING r.id;
            CONTINUE;
        END IF;
        EXECUTE format('SELECT count(*) FROM crm.%I WHERE id = $1', r.kind) INTO v_count USING r.id;
        CONTINUE WHEN v_count = 0;
        EXECUTE format('UPDATE crm.%I SET is_deleted = true WHERE id = $1 AND NOT is_deleted', r.kind) USING r.id;
    END LOOP;
    -- Владельцы — после всех тестовых записей: что ещё числится за ними, создано не скриптом.
    FOR r IN SELECT c.oid::regclass AS rel FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
              WHERE a.attname = 'owner_id' AND NOT a.attisdropped AND c.relkind = 'r' AND c.oid IN (SELECT rel FROM crm.object_type)
    LOOP
        EXECUTE format('SELECT count(*) FROM %s WHERE owner_id IN (SELECT id FROM demo.record WHERE kind = ''app_user'') AND NOT is_deleted', r.rel) INTO v_count;
        IF v_count > 0 THEN
            RAISE EXCEPTION 'the test users own % other records of %: give them another owner first', v_count, r.rel;
        END IF;
    END LOOP;
    FOR r IN SELECT d.id, d.kind FROM demo.record d WHERE d.kind NOT IN ('dashboard', 'report')
              ORDER BY array_position(ARRAY['opportunity', 'contact', 'account', 'pricebook_entry', 'product', 'pricebook', 'app_user'], d.kind), d.id DESC
    LOOP
        EXECUTE format('DELETE FROM crm.%I WHERE id = $1', r.kind) USING r.id;
    END LOOP;
END;
$$;
DROP SCHEMA demo CASCADE;
COMMIT;
