-- Проверки связи master-detail.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/master_detail_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

CREATE TABLE crm.t_order () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_order', 'zz1', 'Test order');
CREATE TABLE crm.t_line (qty int) INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_line', 'zz2', 'Test line');
CREATE TABLE crm.t_part () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_part', 'zz3', 'Test part');
CREATE TABLE crm.t_tag () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_tag', 'zz4', 'Test tag');
CREATE TABLE crm.t_line_tag () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_line_tag', 'zz5', 'Test line tag');
CREATE TABLE crm.t_note () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_note', 'zz6', 'Test note');
CREATE TABLE crm.t_plain (x int);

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

-- Сколько записей таблицы живо и сколько в корзине: 'живых/в корзине'.
CREATE FUNCTION pg_temp.state(p_rel regclass) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    v text;
BEGIN
    EXECUTE format('SELECT count(*) FILTER (WHERE NOT is_deleted) || ''/'' ||
                           count(*) FILTER (WHERE is_deleted) FROM %s', p_rel) INTO v;
    RETURN v;
END;
$$;

-- Три уровня: order -> line -> part; связка line_tag с двумя главными; note — lookup на line.
SELECT crm.add_master_detail('crm.t_line', 'order_id', 'crm.t_order');
SELECT crm.add_field('crm.t_part', 'line_id', 'masterdetail', 'Line', p_parent => 'crm.t_line');
SELECT crm.add_master_detail('crm.t_line_tag', 'line_id', 'crm.t_line');
SELECT crm.add_master_detail('crm.t_line_tag', 'tag_id', 'crm.t_tag');
SELECT crm.add_lookup('crm.t_note', 'line_id', 'crm.t_line');

DO $$
DECLARE
    v_sys    text := crm.system_user_id();
    v_alice  text;
    v_bob    text;
    v_o1     text;
    v_o2     text;
    v_l1     text;
    v_l2     text;
    v_l3     text;
    v_gone   text;
    v_p1     text;
    v_p2     text;
    v_t1     text;
    v_t2     text;
    v_j1     text;
    v_j2     text;
    v_note   text;
    r        record;
BEGIN
    -- Реестр, колонка, триггеры.
    ASSERT (SELECT parent_rel FROM crm.relationship
             WHERE child_rel = 'crm.t_line'::regclass AND column_name = 'order_id' AND type = 'masterdetail')
           = 'crm.t_order'::regclass, 'relationship registered';
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.t_part'::regclass AND column_name = 'line_id';
    ASSERT r.type = 'masterdetail' AND r.is_required AND NOT r.is_read_only
           AND r.references_rel = 'crm.t_line'::regclass, 'field registered as required master-detail';
    ASSERT (SELECT attnotnull FROM pg_attribute
             WHERE attrelid = 'crm.t_line'::regclass AND attname = 'order_id'), 'master column is NOT NULL';
    ASSERT (SELECT count(*) FROM pg_trigger
             WHERE tgrelid = 'crm.t_line'::regclass AND tgname = '_cascade_bin') = 1,
           'one cascade trigger on a master of two details';

    -- Ошибки создания связи.
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_master_detail('crm.t_line', 'order_id', 'crm.t_order')$q$, 'already exists');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_master_detail('crm.t_line', 'Bad Name', 'crm.t_order')$q$, 'invalid column name');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_master_detail('crm.t_plain', 'order_id', 'crm.t_order')$q$, 'not a registered object');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_master_detail('crm.t_line', 'plain_id', 'crm.t_plain')$q$, 'not a registered object');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_master_detail('crm.t_order', 'self_id', 'crm.t_order')$q$, 'its own master');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_master_detail('crm.t_order', 'line_id', 'crm.t_line')$q$, 'form a cycle');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_master_detail('crm.t_order', 'part_id', 'crm.t_part')$q$, 'form a cycle');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_field('crm.t_note', 'order_id', 'masterdetail', 'Order')$q$, 'require p_parent');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_field('crm.t_note', 'n', 'integer', 'N', p_parent => 'crm.t_order')$q$, 'require p_parent');

    PERFORM set_config('crm.user_id', v_sys, true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 't_alice') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username) VALUES ('Bob', 't_bob') RETURNING id INTO v_bob;
    PERFORM set_config('crm.user_id', v_alice, true);

    INSERT INTO crm.t_order (name) VALUES ('O1') RETURNING id INTO v_o1;
    INSERT INTO crm.t_order (name) VALUES ('O2') RETURNING id INTO v_o2;
    INSERT INTO crm.t_tag (name) VALUES ('T1') RETURNING id INTO v_t1;
    INSERT INTO crm.t_tag (name) VALUES ('T2') RETURNING id INTO v_t2;

    -- Колонка есть и в представлении; без главной записи дочернюю не создать.
    INSERT INTO crm.v_t_line (name, order_id) VALUES ('L1', v_o1) RETURNING id INTO v_l1;
    INSERT INTO crm.v_t_line (name, order_id) VALUES ('L2', v_o1) RETURNING id INTO v_l2;
    INSERT INTO crm.v_t_line (name, order_id) VALUES ('L3', v_o2) RETURNING id INTO v_l3;
    INSERT INTO crm.v_t_line (name, order_id) VALUES ('Gone', v_o1) RETURNING id INTO v_gone;
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.t_line (name) VALUES ('orphan')$q$, 'order_id');
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.t_line (name, order_id) VALUES ('x', %L)$q$, v_t1), 'master record');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.t_line (name, order_id) VALUES ('x', 'zz100zzzzzzzzz9AAA')$q$, 'master record');

    -- Связь с объектом, у которого уже есть записи (хотя бы в корзине), не добавить.
    INSERT INTO crm.t_note (name, line_id) VALUES ('N', v_l1) RETURNING id INTO v_note;
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_master_detail('crm.t_note', 'order_id', 'crm.t_order')$q$, 'has records');
    PERFORM crm.delete_record(v_note);
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_field('crm.t_note', 'order_id', 'masterdetail', 'Order', p_parent => 'crm.t_order')$q$,
        'has records');
    PERFORM crm.undelete_record(v_note);

    INSERT INTO crm.t_part (name, line_id) VALUES ('P1', v_l1) RETURNING id INTO v_p1;
    INSERT INTO crm.t_part (name, line_id) VALUES ('P2', v_l3) RETURNING id INTO v_p2;
    INSERT INTO crm.t_line_tag (name, line_id, tag_id) VALUES ('J1', v_l1, v_t1) RETURNING id INTO v_j1;
    INSERT INTO crm.t_line_tag (name, line_id, tag_id) VALUES ('J2', v_l3, v_t1) RETURNING id INTO v_j2;

    -- Главную запись сменить нельзя; остальные поля меняются как обычно.
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_line SET order_id = %L WHERE id = %L$q$, v_o2, v_l1), 'cannot be changed');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.v_t_line_tag SET tag_id = %L WHERE id = %L$q$, v_t2, v_j1), 'cannot be changed');
    UPDATE crm.t_line SET qty = 5, order_id = v_o1 WHERE id = v_l1;
    ASSERT (SELECT qty FROM crm.t_line WHERE id = v_l1) = 5, 'ordinary update works';

    -- Главная в корзину: дочерние всех уровней идут следом, чужие не тронуты.
    PERFORM crm.delete_record(v_gone);            -- эта строка удалена сама, до заказа
    PERFORM set_config('crm.user_id', v_bob, true);
    PERFORM crm.delete_record(v_o1);
    ASSERT (SELECT bool_and(is_deleted) FROM crm.t_line WHERE order_id = v_o1), 'lines follow the order';
    ASSERT (SELECT is_deleted FROM crm.t_part WHERE id = v_p1), 'parts follow their line';
    ASSERT (SELECT is_deleted FROM crm.t_line_tag WHERE id = v_j1), 'junction rows follow the line';
    ASSERT pg_temp.state('crm.t_line') = '1/3' AND pg_temp.state('crm.t_part') = '1/1'
           AND pg_temp.state('crm.t_line_tag') = '1/1' AND pg_temp.state('crm.t_tag') = '2/0',
           'only the details of the deleted order moved: ' || pg_temp.state('crm.t_line');
    ASSERT NOT (SELECT is_deleted FROM crm.t_note WHERE id = v_note), 'a lookup child stays';
    ASSERT (SELECT count(*) FROM crm.v_t_line) = 1, 'the view hides cascaded records';
    ASSERT (SELECT last_modified_by_id FROM crm.t_line WHERE id = v_l1) = v_bob, 'deleted by the same user';
    ASSERT (SELECT count(*) FROM crm.cascade_delete) = 4, 'cascaded: L1, L2, P1, J1';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.cascade_delete WHERE record_id = v_gone), 'deleted on its own';

    -- Пока главная в корзине: дочернюю не восстановить и не создать.
    PERFORM pg_temp.expect_error(format($q$SELECT crm.undelete_record(%L)$q$, v_l1), 'master record');
    PERFORM pg_temp.expect_error(format($q$SELECT crm.undelete_record(%L)$q$, v_p1), 'master record');
    PERFORM pg_temp.expect_error(format($q$SELECT crm.undelete_record(%L)$q$, v_gone), 'master record');
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.t_line (name, order_id) VALUES ('late', %L)$q$, v_o1), 'master record');

    -- Восстановление возвращает ровно то, что ушло вместе с главной.
    PERFORM crm.undelete_record(v_o1);
    ASSERT pg_temp.state('crm.t_line') = '3/1' AND pg_temp.state('crm.t_part') = '2/0'
           AND pg_temp.state('crm.t_line_tag') = '2/0', 'details restored: ' || pg_temp.state('crm.t_line');
    ASSERT (SELECT is_deleted FROM crm.t_line WHERE id = v_gone), 'a record deleted on its own stays in the bin';
    ASSERT (SELECT count(*) FROM crm.cascade_delete) = 0, 'nothing left to restore';
    PERFORM crm.undelete_record(v_gone);          -- главная жива: теперь можно
    PERFORM crm.delete_record(v_gone);

    -- Середина цепочки: строка в корзину и обратно, заказ не тронут.
    PERFORM crm.delete_record(v_l1);
    ASSERT (SELECT is_deleted FROM crm.t_part WHERE id = v_p1)
           AND NOT (SELECT is_deleted FROM crm.t_order WHERE id = v_o1), 'cascade goes down only';
    PERFORM crm.undelete_record(v_l1);
    ASSERT NOT (SELECT is_deleted FROM crm.t_part WHERE id = v_p1), 'part restored with its line';

    -- Связка с двумя главными жива, только пока живы обе.
    PERFORM crm.delete_record(v_l1);              -- J1 уходит вслед за строкой
    PERFORM crm.delete_record(v_t1);              -- J1 уже в корзине, J2 уходит вслед за тегом
    ASSERT pg_temp.state('crm.t_line_tag') = '0/2', 'both junction rows are in the bin';
    PERFORM crm.undelete_record(v_l1);
    ASSERT (SELECT is_deleted FROM crm.t_line_tag WHERE id = v_j1), 'waits for the other master';
    ASSERT (SELECT master_id FROM crm.cascade_delete WHERE record_id = v_j1) = v_t1, 'now tied to the tag';
    ASSERT NOT (SELECT is_deleted FROM crm.t_part WHERE id = v_p1), 'single-master details are back';
    PERFORM crm.undelete_record(v_t1);
    ASSERT pg_temp.state('crm.t_line_tag') = '2/0', 'both junction rows restored with the tag';
    ASSERT (SELECT count(*) FROM crm.cascade_delete) = 0, 'cascade records consumed';
    -- Обратный порядок восстановления.
    PERFORM crm.delete_record(v_t1);
    PERFORM crm.delete_record(v_l1);
    PERFORM crm.undelete_record(v_l1);
    ASSERT (SELECT is_deleted FROM crm.t_line_tag WHERE id = v_j1), 'tag is still in the bin';
    PERFORM crm.undelete_record(v_t1);
    ASSERT pg_temp.state('crm.t_line_tag') = '2/0', 'restored in either order';

    -- Окончательное удаление: дочерние всех уровней удаляются, lookup-ссылки на них очищаются.
    PERFORM pg_temp.expect_error(format($q$DELETE FROM crm.t_line WHERE id = %L$q$, v_l1), 'not in the recycle bin');
    PERFORM crm.delete_record(v_o1);
    PERFORM crm.purge_record(v_o1);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.t_line WHERE order_id = v_o1), 'lines purged, including the one deleted earlier';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.t_part WHERE id = v_p1), 'parts purged';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.t_line_tag WHERE id = v_j1), 'junction rows purged';
    ASSERT pg_temp.state('crm.t_line') = '1/0' AND pg_temp.state('crm.t_part') = '1/0'
           AND pg_temp.state('crm.t_line_tag') = '1/0' AND pg_temp.state('crm.t_tag') = '2/0'
           AND pg_temp.state('crm.t_order') = '1/0', 'the other order and the tags are intact';
    ASSERT (SELECT line_id FROM crm.t_note WHERE id = v_note) IS NULL, 'lookup to a purged detail is cleared';
    ASSERT (SELECT count(*) FROM crm.cascade_delete) = 0, 'no cascade records left behind';

    -- Удаление одной из главных связки окончательно убирает и связку.
    PERFORM crm.delete_record(v_t1);
    PERFORM crm.purge_record(v_t1);
    ASSERT pg_temp.state('crm.t_line_tag') = '0/0' AND pg_temp.state('crm.t_line') = '1/0', 'junction purged with the tag';

    -- Страховка: живая дочерняя запись у главной в корзине не мешает окончательному удалению.
    PERFORM crm.delete_record(v_o2);
    PERFORM set_config('crm.set_audit_fields', 'on', true);
    ALTER TABLE crm.t_line DISABLE TRIGGER master_order_id;
    INSERT INTO crm.t_line (name, order_id) VALUES ('raced', v_o2);
    ALTER TABLE crm.t_line ENABLE TRIGGER master_order_id;
    PERFORM set_config('crm.set_audit_fields', 'off', true);
    PERFORM crm.purge_record(v_o2);
    ASSERT pg_temp.state('crm.t_line') = '0/0' AND pg_temp.state('crm.t_part') = '0/0', 'everything under the order is gone';

    RAISE NOTICE 'master-detail: all checks passed';
END;
$$;

ROLLBACK;
