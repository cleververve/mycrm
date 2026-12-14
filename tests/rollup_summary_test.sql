-- Проверки сводных полей (roll-up summary).
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/rollup_summary_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

CREATE TABLE crm.t_order () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_order', 'zz1', 'Test order');
CREATE TABLE crm.t_line () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_line', 'zz2', 'Test line');
CREATE TABLE crm.t_part () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_part', 'zz3', 'Test part');
CREATE TABLE crm.t_visit () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_visit', 'zz4', 'Test visit');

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

-- order -> line (master-detail) -> part (master-detail); visit -> order двумя lookup-полями.
SELECT crm.add_field('crm.t_line', 'order_id', 'masterdetail', 'Order', p_parent => 'crm.t_order');
SELECT crm.add_field('crm.t_line', 'amount', 'decimal', 'Amount', p_precision => 10, p_scale => 2);
SELECT crm.add_field('crm.t_line', 'qty', 'integer', 'Qty');
SELECT crm.add_field('crm.t_line', 'due', 'date', 'Due');
SELECT crm.add_field('crm.t_line', 'note', 'text', 'Note');
SELECT crm.add_field('crm.t_part', 'line_id', 'masterdetail', 'Line', p_parent => 'crm.t_line');
SELECT crm.add_field('crm.t_part', 'weight', 'integer', 'Weight');
SELECT crm.add_field('crm.t_visit', 'order_id', 'lookup', 'Order', p_parent => 'crm.t_order');
SELECT crm.add_field('crm.t_visit', 'prev_order_id', 'lookup', 'Previous order', p_parent => 'crm.t_order');

DO $$
DECLARE
    v_sys   text := crm.system_user_id();
    v_alice text;
    v_bob   text;
    v_o1    text;
    v_o2    text;
    v_o3    text;
    v_l1    text;
    v_l2    text;
    v_l3    text;
    v_v1    text;
    v_stamp timestamptz;
    r       record;
BEGIN
    PERFORM set_config('crm.user_id', v_sys, true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 't_alice') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username) VALUES ('Bob', 't_bob') RETURNING id INTO v_bob;
    PERFORM set_config('crm.user_id', v_alice, true);

    -- Данные до появления сводных полей: поле считается и по ним.
    INSERT INTO crm.t_order (name) VALUES ('O1') RETURNING id INTO v_o1;
    INSERT INTO crm.t_order (name) VALUES ('O2') RETURNING id INTO v_o2;
    INSERT INTO crm.t_line (name, order_id, amount, qty, due) VALUES ('L1', v_o1, 10.50, 2, '2027-03-01') RETURNING id INTO v_l1;
    INSERT INTO crm.t_line (name, order_id, amount, qty, due) VALUES ('L2', v_o1, 4.25, 3, '2027-01-15') RETURNING id INTO v_l2;

    PERFORM crm.add_rollup('crm.t_order', 'total', 'Total', 'crm.t_line', 'sum', 'amount');
    PERFORM crm.add_rollup('crm.t_order', 'line_count', 'Lines', 'crm.t_line', 'count');
    PERFORM crm.add_rollup('crm.t_order', 'first_due', 'First due', 'crm.t_line', 'min', 'due');
    PERFORM crm.add_rollup('crm.t_order', 'max_qty', 'Max qty', 'crm.t_line', 'max', 'qty', 'order_id');
    PERFORM crm.add_rollup('crm.t_line', 'weight', 'Weight', 'crm.t_part', 'sum', 'weight');
    -- Сводное поле поверх сводного: вес заказа = сумма весов строк.
    PERFORM crm.add_rollup('crm.t_order', 'weight', 'Weight', 'crm.t_line', 'sum', 'weight');
    PERFORM crm.add_rollup('crm.t_order', 'visits', 'Visits', 'crm.t_visit', 'count', p_relationship => 'order_id');

    SELECT * INTO r FROM crm.v_t_order WHERE id = v_o1;
    ASSERT r.total = 14.75 AND r.line_count = 2 AND r.first_due = '2027-01-15' AND r.max_qty = 3,
           'computed for existing records: ' || r.total || ' / ' || r.line_count;
    SELECT * INTO r FROM crm.t_order WHERE id = v_o2;
    ASSERT r.total = 0 AND r.line_count = 0 AND r.first_due IS NULL AND r.max_qty IS NULL AND r.weight = 0,
           'no children: zero for sum and count, empty for min and max';
    ASSERT r.last_modified_date = r.created_date, 'the initial computation is a system update';

    -- Реестр.
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.t_order'::regclass AND column_name = 'total';
    ASSERT r.type = 'decimal' AND r.is_read_only AND NOT r.is_required AND r.precision = 18 AND r.scale = 2,
           'sum of decimal(10,2) is a read-only decimal(18,2)';
    ASSERT (SELECT type FROM crm.field WHERE object_rel = 'crm.t_order'::regclass AND column_name = 'line_count') = 'integer'
       AND (SELECT type FROM crm.field WHERE object_rel = 'crm.t_order'::regclass AND column_name = 'first_due') = 'date',
           'result type follows the function and the source';
    SELECT * INTO r FROM crm.rollup WHERE object_rel = 'crm.t_order'::regclass AND column_name = 'total';
    ASSERT r.child_rel = 'crm.t_line'::regclass AND r.relationship_column = 'order_id'
           AND r.function = 'sum' AND r.summarized_column = 'amount', 'rollup registered, relationship inferred';
    ASSERT (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'crm.t_line'::regclass AND tgname LIKE 'rollup\_%') = 2,
           'one pair of triggers per child object';

    -- Ошибки создания.
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'total', 'T', 'crm.t_line', 'sum', 'amount')$q$, 'already exists');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_line', 'avg', 'amount')$q$, 'unsupported roll-up function');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_line', 'sum')$q$, 'needs a field');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_line', 'sum', 'nope')$q$, 'needs a field');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_line', 'sum', 'note')$q$, 'cannot summarize');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_line', 'sum', 'due')$q$, 'cannot summarize');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_line', 'count', 'amount')$q$, 'does not take a field');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_part', 'count')$q$, 'no relationship');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_visit', 'count')$q$, 'several relationships');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_line', 'count', p_relationship => 'amount')$q$,
        'not a relationship');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'x', 'X', 'crm.t_part', 'count', p_relationship => 'line_id')$q$,
        'not a relationship');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_rollup('crm.t_order', 'Bad', 'X', 'crm.t_line', 'count')$q$, 'invalid column name');

    -- Вставка, в том числе несколькими строками для разных родителей одной командой.
    PERFORM set_config('crm.user_id', v_bob, true);
    SELECT system_modstamp INTO v_stamp FROM crm.t_order WHERE id = v_o1;
    INSERT INTO crm.v_t_line (name, order_id, amount, qty, due)
    VALUES ('L3', v_o1, 100, 1, '2026-12-31'), ('L4', v_o2, 7, 9, NULL), ('L5', v_o2, NULL, NULL, NULL);
    SELECT id INTO v_l3 FROM crm.t_line WHERE name = 'L3';
    SELECT * INTO r FROM crm.t_order WHERE id = v_o1;
    ASSERT r.total = 114.75 AND r.line_count = 3 AND r.first_due = '2026-12-31' AND r.max_qty = 3, 'insert: ' || r.total;
    ASSERT r.last_modified_by_id = v_alice AND r.last_modified_date = r.created_date,
           'recalculation does not touch last_modified_*';
    ASSERT r.system_modstamp >= v_stamp, 'but moves system_modstamp';
    SELECT * INTO r FROM crm.t_order WHERE id = v_o2;
    ASSERT r.total = 7 AND r.line_count = 2 AND r.max_qty = 9, 'second parent of the same statement; NULL adds nothing';

    -- Изменение значения; изменение постороннего поля родителя не трогает.
    UPDATE crm.t_line SET amount = 20 WHERE id = v_l1;
    ASSERT (SELECT total FROM crm.t_order WHERE id = v_o1) = 124.25, 'update of the summarized value';
    SELECT ctid::text AS x INTO r FROM crm.t_order WHERE id = v_o1;
    UPDATE crm.t_line SET note = 'hello' WHERE id = v_l1;
    ASSERT (SELECT ctid::text FROM crm.t_order WHERE id = v_o1) = r.x, 'unrelated update leaves the parent alone';
    UPDATE crm.t_line SET amount = amount WHERE order_id = v_o1;
    ASSERT (SELECT ctid::text FROM crm.t_order WHERE id = v_o1) = r.x, 'same value: nothing to recalculate';
    UPDATE crm.t_line SET qty = 1 WHERE id = v_l1;   -- было 2, максимум по заказу по-прежнему 3
    ASSERT (SELECT ctid::text FROM crm.t_order WHERE id = v_o1) = r.x, 'the total did not change: no write';

    -- Корзина: запись в корзине в итог не входит.
    PERFORM crm.delete_record(v_l3);
    SELECT * INTO r FROM crm.t_order WHERE id = v_o1;
    ASSERT r.total = 24.25 AND r.line_count = 2 AND r.first_due = '2027-01-15', 'deleted child leaves the total';
    PERFORM crm.undelete_record(v_l3);
    ASSERT (SELECT total FROM crm.t_order WHERE id = v_o1) = 124.25, 'restored child is back in the total';
    -- Окончательное удаление записи из корзины итог не меняет и проходит.
    PERFORM crm.delete_record(v_l3);
    PERFORM crm.purge_record(v_l3);
    SELECT * INTO r FROM crm.t_order WHERE id = v_o1;
    ASSERT r.total = 24.25 AND r.line_count = 2, 'purged child';

    -- Два уровня: часть -> строка -> заказ.
    INSERT INTO crm.t_part (name, line_id, weight) VALUES ('P1', v_l1, 5), ('P2', v_l1, 7), ('P3', v_l2, 1);
    ASSERT (SELECT weight FROM crm.t_line WHERE id = v_l1) = 12, 'first level';
    ASSERT (SELECT weight FROM crm.t_order WHERE id = v_o1) = 13, 'a rollup over a rollup';
    UPDATE crm.t_part SET weight = weight * 10 WHERE line_id = v_l1;
    ASSERT (SELECT weight FROM crm.t_order WHERE id = v_o1) = 121, 'change propagates two levels up';

    -- Главная в корзину и обратно: итоги сходятся после каскада.
    PERFORM crm.delete_record(v_l1);
    SELECT * INTO r FROM crm.t_order WHERE id = v_o1;
    ASSERT r.total = 4.25 AND r.weight = 1 AND r.line_count = 1, 'line with its parts left the totals';
    PERFORM crm.undelete_record(v_l1);
    SELECT * INTO r FROM crm.t_order WHERE id = v_o1;
    ASSERT r.total = 24.25 AND r.weight = 121, 'restored with its parts';
    PERFORM crm.delete_record(v_o1);
    PERFORM crm.undelete_record(v_o1);
    SELECT * INTO r FROM crm.t_order WHERE id = v_o1;
    ASSERT r.total = 24.25 AND r.weight = 121 AND r.line_count = 2, 'order through the bin and back';

    -- Сводное поле по lookup: перенос к другому родителю и очистка ссылки.
    INSERT INTO crm.t_order (name) VALUES ('O3') RETURNING id INTO v_o3;
    INSERT INTO crm.t_visit (name, order_id, prev_order_id) VALUES ('V1', v_o1, v_o2) RETURNING id INTO v_v1;
    INSERT INTO crm.t_visit (name, order_id) VALUES ('V2', v_o1), ('V3', NULL);
    ASSERT (SELECT visits FROM crm.t_order WHERE id = v_o1) = 2
       AND (SELECT visits FROM crm.t_order WHERE id = v_o2) = 0, 'counted by the named relationship only';
    UPDATE crm.t_visit SET order_id = v_o3 WHERE id = v_v1;
    ASSERT (SELECT visits FROM crm.t_order WHERE id = v_o1) = 1
       AND (SELECT visits FROM crm.t_order WHERE id = v_o3) = 1, 'moved: both parents recalculated';
    UPDATE crm.t_visit SET order_id = NULL WHERE id = v_v1;
    ASSERT (SELECT visits FROM crm.t_order WHERE id = v_o3) = 0, 'reference cleared';
    UPDATE crm.t_visit SET order_id = v_o3 WHERE id = v_v1;

    -- Окончательное удаление родителя: lookup-ссылки очищаются, каскад master-detail проходит.
    PERFORM crm.delete_record(v_o3);
    PERFORM crm.purge_record(v_o3);
    ASSERT (SELECT order_id FROM crm.t_visit WHERE id = v_v1) IS NULL, 'lookup cleared on purge of a rolled-up parent';
    PERFORM crm.delete_record(v_o1);
    PERFORM crm.purge_record(v_o1);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.t_line WHERE order_id = v_o1)
       AND (SELECT count(*) FROM crm.t_part) = 0, 'purge cascades through rolled-up levels';
    ASSERT coalesce(current_setting('crm.purging', true), '') = '', 'purge marker does not leak';
    ASSERT coalesce(current_setting('crm.system_update', true), '') <> 'on', 'system mode does not leak';

    -- Пересчёт по требованию чинит значение, испорченное в обход.
    PERFORM set_config('crm.system_update', 'on', true);
    UPDATE crm.t_order SET total = 999 WHERE id = v_o2;
    PERFORM set_config('crm.system_update', 'off', true);
    PERFORM crm.recompute_rollup('crm.t_order', 'total');
    ASSERT (SELECT total FROM crm.t_order WHERE id = v_o2) = 7, 'recompute on demand';

    RAISE NOTICE 'rollup summary: all checks passed';
END;
$$;

ROLLBACK;
