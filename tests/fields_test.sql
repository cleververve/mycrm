-- Проверки реестра полей, add_field и пиклистов.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/fields_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

CREATE TABLE crm.t_case () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_case', 'zz1', 'Test case', 'C-{000}');

CREATE TABLE crm.t_item () INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_item', 'zz2', 'Test item');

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

-- Колонки таблицы, не описанные в реестре, и поля реестра без колонки.
CREATE FUNCTION pg_temp.field_mismatch(p_object regclass) RETURNS text
LANGUAGE sql AS $$
    SELECT string_agg(coalesce(a.attname::text, '-') || '/' || coalesce(f.column_name, '-'), ', ')
      FROM (SELECT attname FROM pg_attribute
             WHERE attrelid = p_object AND attnum > 0 AND NOT attisdropped) a
      FULL JOIN (SELECT column_name FROM crm.field
                  WHERE object_rel = p_object
                    AND column_name NOT IN ('last_viewed_date', 'last_referenced_date')) f
        ON f.column_name = a.attname
     WHERE a.attname IS NULL OR f.column_name IS NULL
$$;

SELECT crm.add_field('crm.t_item', 'code',       'text',          'Code', p_required => true, p_length => 10);
SELECT crm.add_field('crm.t_item', 'title',      'text',          'Title');
SELECT crm.add_field('crm.t_item', 'notes',      'textarea',      'Notes');
SELECT crm.add_field('crm.t_item', 'summary',    'textarea',      'Summary', p_length => 500);
SELECT crm.add_field('crm.t_item', 'quantity',   'integer',       'Quantity');
SELECT crm.add_field('crm.t_item', 'price',      'decimal',       'Price');
SELECT crm.add_field('crm.t_item', 'ratio',      'decimal',       'Ratio', p_precision => 5, p_scale => 3);
SELECT crm.add_field('crm.t_item', 'is_active',  'checkbox',      'Active');
SELECT crm.add_field('crm.t_item', 'due_on',     'date',          'Due');
SELECT crm.add_field('crm.t_item', 'shipped_at', 'datetime',      'Shipped');
SELECT crm.add_field('crm.t_item', 'country',    'picklist',      'Country');
SELECT crm.add_field('crm.t_item', 'city',       'picklist',      'City');
SELECT crm.add_field('crm.t_item', 'tags',       'multipicklist', 'Tags');
SELECT crm.add_field('crm.t_item', 'case_id',    'lookup',        'Case', p_parent => 'crm.t_case');
SELECT crm.add_field('crm.t_item', 'owner_id',   'lookup',        'Owner', p_required => true, p_parent => 'crm.app_user');
-- Последним идёт не lookup: представление должно обновиться и после обычного поля.
SELECT crm.add_field('crm.t_item', 'grade',      'integer',       'Grade');

DO $$
DECLARE
    v_sys   text := crm.system_user_id();
    v_case  text;
    v_item  text;
    r       record;
BEGIN
    -- Существующие объекты описаны полностью: каждая колонка есть в реестре и наоборот.
    ASSERT pg_temp.field_mismatch('crm.app_user') IS NULL, 'app_user: ' || pg_temp.field_mismatch('crm.app_user');
    ASSERT pg_temp.field_mismatch('crm.account') IS NULL, 'account: ' || pg_temp.field_mismatch('crm.account');
    ASSERT pg_temp.field_mismatch('crm.contact') IS NULL, 'contact: ' || pg_temp.field_mismatch('crm.contact');
    ASSERT pg_temp.field_mismatch('crm.t_item') IS NULL, 't_item: ' || pg_temp.field_mismatch('crm.t_item');
    -- Поля-связи реестра (lookup и master-detail) совпадают с реестром связей.
    ASSERT NOT EXISTS (
        SELECT 1 FROM crm.relationship rl
         WHERE NOT EXISTS (SELECT 1 FROM crm.field f
                            WHERE f.object_rel = rl.child_rel AND f.column_name = rl.column_name
                              AND f.type = rl.type AND f.references_rel = rl.parent_rel)),
        'every relationship has a field of its type';
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.contact'::regclass AND column_name = 'name';
    ASSERT r.is_system AND r.is_read_only AND r.type = 'text', 'contact name is read-only';
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.contact'::regclass AND column_name = 'last_name';
    ASSERT r.is_required AND r.length = 80 AND NOT r.is_system, 'contact last_name';

    -- Системные поля попадают в реестр при регистрации объекта.
    ASSERT (SELECT count(*) FROM crm.field WHERE object_rel = 'crm.t_case'::regclass AND is_system) = 10,
           'system fields registered';
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.t_case'::regclass AND column_name = 'name';
    ASSERT r.type = 'autonumber' AND r.is_read_only, 'auto-numbered name';
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'name';
    ASSERT r.type = 'text' AND NOT r.is_read_only AND r.is_required AND r.length = 255, 'text name';
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'created_by_id';
    ASSERT r.type = 'lookup' AND r.references_rel = 'crm.app_user'::regclass AND r.is_read_only, 'created_by_id';

    -- Типы колонок.
    ASSERT (SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod), ' ' ORDER BY attname)
              FROM pg_attribute
             WHERE attrelid = 'crm.t_item'::regclass
               AND attname IN ('code', 'notes', 'quantity', 'price', 'ratio', 'is_active', 'due_on',
                               'shipped_at', 'country', 'tags', 'case_id'))
           = 'case_id:crm.record_id code:text country:text due_on:date is_active:boolean notes:text '
             'price:numeric(18,2) quantity:bigint ratio:numeric(5,3) shipped_at:timestamp with time zone tags:text[]',
           'column types';
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'price';
    ASSERT r.type = 'decimal' AND r.precision = 18 AND r.scale = 2 AND r.label = 'Price', 'decimal defaults';
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'title';
    ASSERT r.length = 255 AND NOT r.is_required, 'text defaults';
    SELECT * INTO r FROM crm.field WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'case_id';
    ASSERT r.type = 'lookup' AND r.references_rel = 'crm.t_case'::regclass, 'lookup field';
    ASSERT EXISTS (SELECT 1 FROM crm.relationship
                    WHERE child_rel = 'crm.t_item'::regclass AND column_name = 'case_id'
                      AND parent_rel = 'crm.t_case'::regclass), 'lookup relationship';

    -- Новые поля работают через представление.
    PERFORM set_config('crm.user_id', v_sys, true);
    INSERT INTO crm.t_case DEFAULT VALUES RETURNING id INTO v_case;
    INSERT INTO crm.v_t_item (name, code, quantity, price, ratio, due_on, country, tags, case_id, owner_id, grade)
    VALUES ('Widget', 'W-1', 3, 10.456, 1.5, '2026-12-31', 'Atlantis', ARRAY['red', 'not in list'], v_case, v_sys, 7)
    RETURNING * INTO r;
    v_item := r.id;
    ASSERT r.price = 10.46 AND r.ratio = 1.5 AND r.quantity = 3 AND r.grade = 7, 'numbers';
    ASSERT r.is_active = false, 'checkbox defaults to false';
    ASSERT r.tags = ARRAY['red', 'not in list'] AND r.due_on = date '2026-12-31', 'multipicklist and date';
    -- Значение пиклиста база не ограничивает: списка значений у country пока нет вовсе.
    ASSERT r.country = 'Atlantis', 'picklist value is not restricted';

    -- Ограничения, которые база всё же держит.
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.t_item (name, owner_id) VALUES ('x', %L)$q$, v_sys), 'null value in column "code"');
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.t_item (name, code) VALUES ('x', 'c')$q$), 'null value in column "owner_id"');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_item SET code = '12345678901' WHERE id = %L$q$, v_item), 't_item_code_length_check');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_item SET summary = repeat('x', 501) WHERE id = %L$q$, v_item), 't_item_summary_length_check');
    UPDATE crm.t_item SET notes = repeat('x', 100000) WHERE id = v_item;
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_item SET ratio = 100 WHERE id = %L$q$, v_item), 'numeric field overflow');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_item SET case_id = %L WHERE id = %L$q$, v_sys, v_item), 't_item_case_id_fkey');

    -- Ошибки создания поля.
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'code', 'text', 'Code')$q$, 'already exists');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'name', 'text', 'Name')$q$, 'already exists');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'Bad Name', 'text', 'x')$q$, 'invalid column name');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'json', 'x')$q$, 'unsupported field type');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'id', 'x')$q$, 'unsupported field type');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_plain', 'f1', 'text', 'x')$q$, 'not a registered object');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'text', 'x', p_length => 256)$q$, 'between 1 and 255');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'integer', 'x', p_length => 5)$q$, 'length applies only');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'text', 'x', p_scale => 2)$q$, 'precision and scale apply only');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'decimal', 'x', p_precision => 4, p_scale => 5)$q$, 'precision 1..38');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'lookup', 'x')$q$, 'require p_parent');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'text', 'x', p_parent => 'crm.t_case')$q$, 'require p_parent');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'checkbox', 'x', p_required => true)$q$, 'cannot be required');
    PERFORM pg_temp.expect_error($q$SELECT crm.add_field('crm.t_item', 'f1', 'text', '  ')$q$, 'field_label_check');
    -- Неудачная попытка не оставляет ни колонки, ни записи в реестре.
    ASSERT pg_temp.field_mismatch('crm.t_item') IS NULL, 'failed add_field leaves no traces';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'f1'),
           'failed add_field leaves no field';

    -- Значения пиклистов.
    INSERT INTO crm.picklist_value (object_rel, column_name, value, label, sort_order)
    VALUES ('crm.t_item', 'country', 'UA', 'Ukraine', 1),
           ('crm.t_item', 'country', 'PL', 'Poland', 2),
           ('crm.t_item', 'city', 'kyiv', 'Kyiv', 1),
           ('crm.t_item', 'city', 'lviv', 'Lviv', 2),
           ('crm.t_item', 'city', 'krakow', 'Kraków', 3),
           ('crm.t_item', 'tags', 'red', 'Red', 1);
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.picklist_value (object_rel, column_name, value, label)
           VALUES ('crm.t_item', 'country', 'UA', 'Dup')$q$, 'duplicate key');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.picklist_value (object_rel, column_name, value, label)
           VALUES ('crm.t_item', 'title', 'a', 'A')$q$, 'is not a picklist');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.picklist_value (object_rel, column_name, value, label)
           VALUES ('crm.t_item', 'nope', 'a', 'A')$q$, 'is not a picklist');

    -- Зависимый пиклист: city зависит от country.
    UPDATE crm.field SET controlling_field = 'country'
     WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'city';
    UPDATE crm.field SET controlling_field = 'is_active'
     WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'tags';
    PERFORM pg_temp.expect_error(
        $q$UPDATE crm.field SET controlling_field = 'title'
            WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'city'$q$, 'must be a picklist or a checkbox');
    PERFORM pg_temp.expect_error(
        $q$UPDATE crm.field SET controlling_field = 'country'
            WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'title'$q$, 'only picklist fields');
    PERFORM pg_temp.expect_error(
        $q$UPDATE crm.field SET controlling_field = 'city'
            WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'city'$q$, 'field_controlling_not_self_check');
    PERFORM pg_temp.expect_error(
        $q$UPDATE crm.field SET controlling_field = 'missing'
            WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'city'$q$, 'field_controlling_field_fkey');

    INSERT INTO crm.picklist_dependency (object_rel, column_name, controlling_value, value)
    VALUES ('crm.t_item', 'city', 'UA', 'kyiv'),
           ('crm.t_item', 'city', 'UA', 'lviv'),
           ('crm.t_item', 'city', 'PL', 'krakow');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.picklist_dependency (object_rel, column_name, controlling_value, value)
           VALUES ('crm.t_item', 'city', 'UA', 'paris')$q$, 'picklist_dependency_value_fkey');
    ASSERT (SELECT string_agg(value, ',' ORDER BY value) FROM crm.picklist_dependency
             WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'city' AND controlling_value = 'UA')
           = 'kyiv,lviv', 'dependent values';
    -- Зависимость — метаданные: база не мешает сохранить «несовместимую» пару.
    UPDATE crm.t_item SET country = 'PL', city = 'kyiv' WHERE id = v_item;
    -- Удаление значения убирает его из зависимостей.
    DELETE FROM crm.picklist_value
     WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'city' AND value = 'lviv';
    ASSERT (SELECT count(*) FROM crm.picklist_dependency
             WHERE object_rel = 'crm.t_item'::regclass AND column_name = 'city') = 2, 'dependency cascade';

    -- Обязательный lookup не очищается, поэтому его родителя нельзя удалить окончательно.
    INSERT INTO crm.app_user (name, username) VALUES ('Temp', 't_temp') RETURNING id INTO r;
    UPDATE crm.t_item SET owner_id = r.id WHERE id = v_item;
    PERFORM crm.delete_record(r.id);
    PERFORM pg_temp.expect_error(format($q$SELECT crm.purge_record(%L)$q$, r.id), 'null value in column "owner_id"');

    RAISE NOTICE 'fields: all checks passed';
END;
$$;

ROLLBACK;
