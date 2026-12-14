-- Проверки индекса корзины; сам список — в server/tests/api.rs.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/recycle_bin_test.sql

BEGIN;
SELECT set_config('crm.user_id', crm.system_user_id(), true);

SELECT crm.create_object('bin_probe', 'Bin Probe');

DO $$
DECLARE
    v_missing text;
BEGIN
    -- У прежних объектов и у созданного сейчас.
    SELECT string_agg(o.rel::text, ', ') INTO v_missing
      FROM crm.object_type o
     WHERE NOT EXISTS (SELECT 1 FROM pg_index i
                        WHERE i.indrelid = o.rel
                          AND pg_get_expr(i.indpred, i.indrelid) = 'is_deleted');
    IF v_missing IS NOT NULL THEN
        RAISE EXCEPTION 'no recycle bin index on %', v_missing;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM crm.object_type WHERE rel = 'crm.bin_probe'::regclass) THEN
        RAISE EXCEPTION 'object is not registered';
    END IF;
END;
$$;

ROLLBACK;
