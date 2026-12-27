-- Проверки правки и удаления полей и объектов (миграция 0017).
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/schema_changes_test.sql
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

-- Свои колонки таблицы объекта (без унаследованных системных): «a, b».
CREATE FUNCTION pg_temp.columns(p_rel regclass) RETURNS text
LANGUAGE sql AS $$
    SELECT coalesce(string_agg(attname, ', ' ORDER BY attnum), '')
      FROM pg_attribute
     WHERE attrelid = p_rel AND attnum > 0 AND NOT attisdropped AND attinhcount = 0
$$;

-- Представление списка одной строкой: «поля условий | сортировка | колонки».
CREATE FUNCTION pg_temp.view(p_label text) RETURNS text
LANGUAGE sql AS $$
    SELECT coalesce((SELECT string_agg(c ->> 'field', ',' ORDER BY n)
                       FROM jsonb_array_elements(v.filter -> 'conditions') WITH ORDINALITY AS x (c, n)), '')
           || ' | ' || v.sort || ' | ' || coalesce(array_to_string(v.columns, ','), '-')
      FROM crm.list_view v
     WHERE v.label = p_label
$$;

-- Подписи, собранные из списка JSON: «a, b».
CREATE FUNCTION pg_temp.labels(p_items jsonb) RETURNS text
LANGUAGE sql AS $$
    SELECT coalesce(string_agg(e ->> 'label', ', ' ORDER BY n), '')
      FROM jsonb_array_elements(p_items) WITH ORDINALITY AS x (e, n)
$$;

DO $$
DECLARE
    v_sys    text := crm.system_user_id();
    v_proj   oid;
    v_task   oid;
    v_prefix text;
    v_p1     text;
    v_p2     text;
    v_p3     text;
    v_t1     text;
    v_t2     text;
    v_tag    text;
    v_link   text;
    v_name   text;
    v_usage  jsonb;
BEGIN
    PERFORM set_config('crm.user_id', v_sys, true);

    -- -----------------------------------------------------------------------
    -- Стандартное и своё.
    -- -----------------------------------------------------------------------
    PERFORM crm.create_object('t_proj', 'Project');
    PERFORM crm.create_object('t_task', 'Task', 'TSK-{000}');
    v_proj := 'crm.t_proj'::regclass::oid;
    v_task := 'crm.t_task'::regclass::oid;
    ASSERT (SELECT is_custom FROM crm.object_type WHERE rel = 'crm.t_proj'::regclass), 'a created object is custom';
    ASSERT NOT (SELECT bool_or(is_custom) FROM crm.object_type
                 WHERE rel IN ('crm.account'::regclass, 'crm.app_user'::regclass, 'crm.opportunity_product'::regclass)),
           'objects from migrations are standard';
    ASSERT NOT (SELECT bool_or(is_custom) FROM crm.field
                 WHERE (object_rel, column_name) IN (('crm.account'::regclass, 'industry'),
                                                     ('crm.lead'::regclass, 'converted_account_id'),
                                                     ('crm.opportunity'::regclass, 'amount'),
                                                     ('crm.app_user'::regclass, 'role_id'),
                                                     ('crm.account'::regclass, 'name'))),
           'fields from migrations are standard';

    PERFORM crm.add_field('crm.t_proj', 'code', 'text', 'Code', p_length => 8, p_custom => true);
    PERFORM crm.add_field('crm.t_proj', 'budget', 'decimal', 'Budget', p_precision => 10, p_scale => 2, p_custom => true);
    PERFORM crm.add_field('crm.t_proj', 'stage', 'picklist', 'Stage', p_custom => true);
    PERFORM crm.add_field('crm.t_proj', 'sub_stage', 'picklist', 'Sub-stage', p_custom => true);
    PERFORM crm.add_field('crm.t_proj', 'notes', 'textarea', 'Notes', p_custom => true);
    PERFORM crm.add_field('crm.t_proj', 'is_internal', 'checkbox', 'Internal', p_custom => true);
    PERFORM crm.add_field('crm.t_proj', 'parent_id', 'lookup', 'Parent', p_parent => 'crm.t_proj', p_custom => true);
    -- Без p_custom поле стандартное, как добавленное миграцией.
    PERFORM crm.add_field('crm.t_proj', 'legacy', 'text', 'Legacy');
    PERFORM crm.add_owner_field('crm.t_proj', 'Project Owner', true);
    PERFORM crm.add_field('crm.t_task', 'proj_id', 'masterdetail', 'Project', p_parent => 'crm.t_proj', p_custom => true);
    PERFORM crm.add_field('crm.t_task', 'hours', 'decimal', 'Hours', p_precision => 6, p_scale => 1, p_custom => true);
    PERFORM crm.add_rollup('crm.t_proj', 'total_hours', 'Total hours', 'crm.t_task', 'sum', 'hours', p_custom => true);
    PERFORM crm.add_rollup('crm.t_proj', 'task_count', 'Tasks', 'crm.t_task', 'count', p_custom => true);
    PERFORM crm.set_picklist_values('crm.t_proj', 'stage', ARRAY['new', 'done']);
    UPDATE crm.field SET controlling_field = 'stage'
     WHERE object_rel = 'crm.t_proj'::regclass AND column_name = 'sub_stage';
    ASSERT (SELECT string_agg(column_name, ',' ORDER BY column_name) FROM crm.field
             WHERE object_rel = 'crm.t_proj'::regclass AND NOT is_custom AND NOT is_system) = 'legacy',
           'only fields created with p_custom are custom';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field WHERE is_custom AND is_system), 'system fields are never custom';

    INSERT INTO crm.t_proj (name, code, budget, notes) VALUES ('P1', 'ALPHA', 1500.55, 'long note text')
    RETURNING id INTO v_p1;
    INSERT INTO crm.t_proj (name, budget, parent_id) VALUES ('P2', 99999999.99, v_p1) RETURNING id INTO v_p2;
    INSERT INTO crm.t_task (proj_id, hours) VALUES (v_p1, 2.5) RETURNING id INTO v_t1;
    INSERT INTO crm.t_task (proj_id, hours) VALUES (v_p1, 4) RETURNING id INTO v_t2;

    -- -----------------------------------------------------------------------
    -- Правка поля: подпись.
    -- -----------------------------------------------------------------------
    PERFORM crm.alter_field('crm.t_proj', 'code', p_label => '  Project Code ');
    ASSERT (SELECT label FROM crm.field WHERE object_rel = 'crm.t_proj'::regclass AND column_name = 'code')
           = 'Project Code', 'the label is trimmed';
    -- Системному, стандартному и сводному полю можно сменить подпись — и только её.
    PERFORM crm.alter_field('crm.t_proj', 'name', p_label => 'Project Name');
    PERFORM crm.alter_field('crm.t_proj', 'legacy', p_label => 'Old Code', p_required => false, p_length => 255);
    PERFORM crm.alter_field('crm.t_proj', 'total_hours', p_label => 'Hours spent');
    ASSERT (SELECT string_agg(label, ',' ORDER BY label) FROM crm.field
             WHERE object_rel = 'crm.t_proj'::regclass AND column_name IN ('name', 'legacy', 'total_hours'))
           = 'Hours spent,Old Code,Project Name', 'labels of protected fields change';
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'code', p_label => '  ')$q$, 'label is required');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'nope', p_label => 'X')$q$, 'not found');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'name', p_required => false)$q$, 'a system field');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'legacy', p_length => 10)$q$, 'a standard field');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.account', 'phone', p_required => true)$q$, 'a standard field');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_proj', 'total_hours', p_precision => 12)$q$, 'a roll-up summary field');

    -- -----------------------------------------------------------------------
    -- Правка поля: обязательность.
    -- -----------------------------------------------------------------------
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_proj', 'code', p_required => true)$q$, '1 record without a value (out of 2');
    UPDATE crm.t_proj SET code = 'BETA' WHERE id = v_p2;
    PERFORM crm.alter_field('crm.t_proj', 'code', p_required => true);
    ASSERT (SELECT is_required FROM crm.field WHERE object_rel = 'crm.t_proj'::regclass AND column_name = 'code'),
           'the registry knows the field is required';
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.t_proj (name) VALUES ('P3')$q$, 'null value');
    PERFORM crm.alter_field('crm.t_proj', 'code', p_required => false);
    INSERT INTO crm.t_proj (name) VALUES ('P3') RETURNING id INTO v_p3;
    ASSERT NOT (SELECT is_required FROM crm.field WHERE object_rel = 'crm.t_proj'::regclass AND column_name = 'code'),
           'the field is optional again';
    -- Записи в корзине тоже должны быть заполнены.
    PERFORM crm.delete_record(v_p3);
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_proj', 'code', p_required => true)$q$, '1 record without a value (out of 3');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_proj', 'is_internal', p_required => true)$q$, 'checkbox field cannot be required');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_task', 'proj_id', p_required => false)$q$, 'always required');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_proj', 'owner_id', p_required => false)$q$, 'always has an owner');

    -- -----------------------------------------------------------------------
    -- Правка поля: длина текста.
    -- -----------------------------------------------------------------------
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_proj', 'code', p_length => 4)$q$, '1 record with longer text');
    PERFORM crm.alter_field('crm.t_proj', 'code', p_length => 5);
    PERFORM pg_temp.expect_error($q$UPDATE crm.t_proj SET code = 'ALPHA1' WHERE name = 'P1'$q$, 't_proj_code_length_check');
    PERFORM crm.alter_field('crm.t_proj', 'code', p_length => 40);
    UPDATE crm.t_proj SET code = 'ALPHA-LONGER' WHERE id = v_p1;
    ASSERT (SELECT length FROM crm.field WHERE object_rel = 'crm.t_proj'::regclass AND column_name = 'code') = 40,
           'the registry knows the new length';
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'code', p_length => 0)$q$, 'between 1 and 255');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'code', p_length => 256)$q$, 'between 1 and 255');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'budget', p_length => 5)$q$, 'only to text');
    -- Текстовая область: ограничение можно поставить и снять.
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_proj', 'notes', p_length => 5)$q$, '1 record with longer text');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'notes', p_length => -1)$q$, 'must be positive');
    PERFORM crm.alter_field('crm.t_proj', 'notes', p_length => 100);
    PERFORM pg_temp.expect_error(
        $q$UPDATE crm.t_proj SET notes = repeat('x', 101) WHERE name = 'P1'$q$, 't_proj_notes_length_check');
    PERFORM crm.alter_field('crm.t_proj', 'notes', p_length => 0);
    UPDATE crm.t_proj SET notes = repeat('x', 500) WHERE id = v_p1;
    ASSERT (SELECT length FROM crm.field WHERE object_rel = 'crm.t_proj'::regclass AND column_name = 'notes') IS NULL,
           'no limit any more';

    -- -----------------------------------------------------------------------
    -- Правка поля: разрядность числа.
    -- -----------------------------------------------------------------------
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'code', p_precision => 5)$q$, 'only to decimal');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'budget', p_precision => 40)$q$, 'precision 1..38');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_field('crm.t_proj', 'budget', p_scale => 11)$q$, 'scale 0..precision');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_task', 'hours', p_scale => 2)$q$,
        'roll-up summary field "Hours spent" of Project is calculated from it');
    -- Уже введённое не округляется и не обрезается.
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_proj', 'budget', p_scale => 1)$q$, '2 records with values that do not fit');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_field('crm.t_proj', 'budget', p_precision => 9)$q$, '1 record with values that do not fit');
    PERFORM crm.alter_field('crm.t_proj', 'budget', p_precision => 14, p_scale => 4);
    ASSERT (SELECT format_type(atttypid, atttypmod) FROM pg_attribute
             WHERE attrelid = 'crm.t_proj'::regclass AND attname = 'budget') = 'numeric(14,4)', 'the column type changed';
    ASSERT (SELECT precision = 14 AND scale = 4 FROM crm.field
             WHERE object_rel = 'crm.t_proj'::regclass AND column_name = 'budget'), 'the registry knows the digits';
    ASSERT (SELECT budget FROM crm.v_t_proj WHERE id = v_p1) = 1500.55, 'the view is rebuilt and the value kept';

    -- -----------------------------------------------------------------------
    -- Что затронет удаление поля.
    -- -----------------------------------------------------------------------
    INSERT INTO crm.record_layout (object_rel, page) VALUES ('crm.t_proj', $j${"template": "one_column", "regions": {"main": [
        {"type": "section", "label": "Main", "columns": 2, "visibility": null, "fields": [
            {"field": "name", "visibility": null},
            {"field": "code", "visibility": {"conditions": [{"field": "stage", "op": "eq", "value": "new"}]}},
            {"field": "stage", "visibility": {"logic": "or", "conditions": [
                {"field": "code", "op": "not_empty"}, {"field": "budget", "op": "gt", "value": 10}]}},
            {"field": "budget", "visibility": {"conditions": [{"field": "code", "op": "empty"}]}}]},
        {"type": "tabs", "default": "more", "tabs": [
            {"id": "more", "label": "More", "visibility": {"conditions": [{"field": "code", "op": "eq", "value": "A"}]},
             "blocks": [
                {"type": "section", "label": "Coded", "columns": 1,
                 "visibility": {"conditions": [{"field": "code", "op": "not_empty"}]},
                 "fields": [{"field": "notes", "visibility": null}]}]}]}]}}$j$);
    INSERT INTO crm.list_view (object_rel, label, filter, sort, columns) VALUES
        ('crm.t_proj', 'T17 own',
         '{"logic": "or", "conditions": [{"field": "code", "op": "eq", "value": "A"}, {"field": "stage", "op": "eq", "value": "new"}]}',
         '-code', ARRAY['name', 'code', 'stage']),
        ('crm.t_proj', 'T17 only', '{"conditions": []}', 'name', ARRAY['code']),
        ('crm.t_proj', 'T17 self',
         '{"conditions": [{"field": "parent_id.code", "op": "eq", "value": "A"}, {"field": "parent_id.stage", "op": "eq", "value": "new"}]}',
         'parent_id.code', ARRAY['name', 'parent_id.code', 'parent_id']),
        ('crm.t_proj', 'T17 other', '{"conditions": [{"field": "stage", "op": "eq", "value": "new"}]}',
         '-budget', ARRAY['name', 'budget']),
        ('crm.t_task', 'T17 task',
         '{"conditions": [{"field": "proj_id.code", "op": "contains", "value": "A"}, {"field": "hours", "op": "gt", "value": 1}]}',
         '-proj_id.code', ARRAY['name', 'proj_id.code', 'hours']);
    INSERT INTO crm.list_view (object_rel, label, owner_id, columns)
    VALUES ('crm.t_proj', 'T17 mine', v_sys, ARRAY['code', 'name']);
    INSERT INTO crm.record_trigger (object_rel, label, timing, events, source) VALUES
        ('crm.t_proj', 'T17 uses code', 'before', ARRAY['insert'], 'record.code = record.code ?? "X";'),
        ('crm.t_proj', 'T17 lookalike', 'before', ARRAY['insert'], 'record.codename = 1; // barcode'),
        ('crm.t_task', 'T17 far', 'after', ARRAY['insert'], 'const p = crm.get("t_proj", record.proj_id); log(p.code);'),
        ('crm.t_task', 'T17 near', 'after', ARRAY['insert'], 'log(record.code);');

    v_usage := crm.field_usage('crm.t_proj', 'code');
    ASSERT v_usage -> 'records' = '2', v_usage::text;
    ASSERT v_usage -> 'blockers' = '[]', v_usage::text;
    ASSERT v_usage -> 'layout' = '{"placed": true, "conditions": 4}', v_usage::text;
    ASSERT (SELECT string_agg(format('%s/%s:%s%s%s', e ->> 'object', e ->> 'label', (e ->> 'filter')::boolean::int,
                                     (e ->> 'sort')::boolean::int, (e ->> 'columns')::boolean::int), ' ' ORDER BY n)
              FROM jsonb_array_elements(v_usage -> 'views') WITH ORDINALITY AS x (e, n))
           = 't_proj/T17 only:001 t_proj/T17 own:111 t_proj/T17 self:111 t_task/T17 task:111', v_usage::text;
    ASSERT v_usage -> 'personal_views' = '1', v_usage::text;
    -- Триггер другого объекта назван, только если в нём есть и имя объекта.
    ASSERT pg_temp.labels(v_usage -> 'triggers') = 'T17 uses code, T17 far', v_usage::text;

    UPDATE crm.t_proj SET is_internal = true WHERE id = v_p1;
    ASSERT crm.field_usage('crm.t_proj', 'is_internal') -> 'records' = '1', 'a checkbox counts when it is checked';
    v_usage := crm.field_usage('crm.t_proj', 'total_hours');
    ASSERT v_usage -> 'records' = 'null' AND v_usage -> 'layout' = '{"placed": false, "conditions": 0}',
           v_usage::text;
    ASSERT crm.field_usage('crm.t_task', 'hours') -> 'layout' = 'null', 'no customized form — nothing to say';

    -- Что удалить не даёт.
    ASSERT crm.field_blockers('crm.t_proj', 'name') = ARRAY['it is a system field'], 'system field';
    ASSERT crm.field_blockers('crm.t_proj', 'legacy') = ARRAY['it is a standard field'], 'standard field';
    ASSERT crm.field_blockers('crm.t_task', 'hours')
           = ARRAY['roll-up summary field "Hours spent" of Project is calculated from it'], 'summarized field';
    ASSERT crm.field_blockers('crm.t_task', 'proj_id')
           = ARRAY['roll-up summary field "Hours spent" of Project is calculated from it',
                   'roll-up summary field "Tasks" of Project is calculated from it'], 'relationship of roll-ups';
    ASSERT crm.field_blockers('crm.t_proj', 'stage') = ARRAY['picklist "Sub-stage" depends on it'], 'controlling field';
    ASSERT crm.field_blockers('crm.t_proj', 'owner_id') = '{}', 'the owner can go while access is open';
    PERFORM crm.set_sharing('crm.t_proj', 'private');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.drop_field('crm.t_proj', 'owner_id')$q$,
        'field "Project Owner" cannot be deleted: records of other users are private');
    PERFORM crm.set_sharing('crm.t_proj', 'read');
    PERFORM pg_temp.expect_error($q$SELECT crm.drop_field('crm.t_proj', 'name')$q$, 'it is a system field');
    PERFORM pg_temp.expect_error($q$SELECT crm.drop_field('crm.t_proj', 'nope')$q$, 'not found');
    PERFORM pg_temp.expect_error($q$SELECT crm.drop_field('crm.account', 'industry')$q$, 'it is a standard field');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.drop_field('crm.t_task', 'hours')$q$, 'field "Hours" cannot be deleted: roll-up summary field');

    -- -----------------------------------------------------------------------
    -- Удаление поля.
    -- -----------------------------------------------------------------------
    PERFORM crm.drop_field('crm.t_proj', 'code');
    ASSERT pg_temp.columns('crm.t_proj')
           = 'budget, stage, sub_stage, notes, is_internal, parent_id, legacy, owner_id, total_hours, task_count',
           pg_temp.columns('crm.t_proj');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field WHERE object_rel = 'crm.t_proj'::regclass AND column_name = 'code'),
           'the field left the registry';
    ASSERT NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'crm.v_t_proj'::regclass AND attname = 'code'),
           'the view lost the column';
    ASSERT (SELECT count(*) FROM crm.v_t_proj) = 2, 'the view works';
    ASSERT NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'crm.t_proj'::regclass AND conname LIKE '%code%'),
           'constraints went with the column';
    -- Представления: условия, сортировка и колонки без поля; остальное на месте.
    ASSERT pg_temp.view('T17 own') = 'stage | name | name,stage', pg_temp.view('T17 own');
    ASSERT (SELECT filter ->> 'logic' FROM crm.list_view WHERE label = 'T17 own') = 'or', 'the logic is kept';
    ASSERT pg_temp.view('T17 only') = ' | name | -', pg_temp.view('T17 only');
    ASSERT pg_temp.view('T17 self') = 'parent_id.stage | name | name,parent_id', pg_temp.view('T17 self');
    ASSERT pg_temp.view('T17 other') = 'stage | -budget | name,budget', pg_temp.view('T17 other');
    ASSERT pg_temp.view('T17 task') = 'hours | name | name,hours', pg_temp.view('T17 task');
    ASSERT pg_temp.view('T17 mine') = ' | name | name', pg_temp.view('T17 mine');
    -- Форма: поля нет, условия по нему убраны (и у вкладки), опустевшие условия —
    -- «показывать всегда».
    ASSERT (SELECT page FROM crm.record_layout WHERE object_rel = 'crm.t_proj'::regclass)
           = $j${"template": "one_column", "regions": {"main": [
        {"type": "section", "label": "Main", "columns": 2, "visibility": null, "fields": [
            {"field": "name", "visibility": null},
            {"field": "stage", "visibility": {"logic": "or", "conditions": [{"field": "budget", "op": "gt", "value": 10}]}},
            {"field": "budget", "visibility": null}]},
        {"type": "tabs", "default": "more", "tabs": [
            {"id": "more", "label": "More", "visibility": null, "blocks": [
                {"type": "section", "label": "Coded", "columns": 1, "visibility": null,
                 "fields": [{"field": "notes", "visibility": null}]}]}]}]}}$j$::jsonb,
           (SELECT page::text FROM crm.record_layout WHERE object_rel = 'crm.t_proj'::regclass);
    ASSERT (SELECT count(*) FROM crm.record_trigger WHERE label LIKE 'T17 %') = 4, 'trigger code is left alone';

    -- Имя свободно: поле можно создать заново, и это другое поле.
    PERFORM crm.add_field('crm.t_proj', 'code', 'integer', 'Code', p_custom => true);
    ASSERT (SELECT code IS NULL FROM crm.t_proj WHERE id = v_p1), 'old values are gone';
    PERFORM crm.drop_field('crm.t_proj', 'code');

    -- Пиклист: сначала зависимый, потом управляющий; значения уходят с полем.
    PERFORM crm.drop_field('crm.t_proj', 'sub_stage');
    PERFORM crm.drop_field('crm.t_proj', 'stage');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.picklist_value WHERE object_rel = 'crm.t_proj'::regclass),
           'picklist values went with the field';
    ASSERT pg_temp.view('T17 own') = ' | name | name', pg_temp.view('T17 own');

    -- Ссылка на свой же объект: связь, ключ и проверка «не на себя» уходят.
    PERFORM crm.drop_field('crm.t_proj', 'parent_id');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.relationship
                        WHERE child_rel = 'crm.t_proj'::regclass AND column_name = 'parent_id'),
           'the relationship is gone';
    ASSERT pg_temp.view('T17 self') = ' | name | name', pg_temp.view('T17 self');

    -- Сводные поля: без них освобождаются и поле-источник, и связь.
    PERFORM crm.drop_field('crm.t_proj', 'total_hours');
    ASSERT crm.field_blockers('crm.t_task', 'hours') = '{}', 'the summarized field is free';
    PERFORM crm.drop_field('crm.t_proj', 'task_count');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.rollup WHERE object_rel = 'crm.t_proj'::regclass), 'roll-ups left the registry';
    UPDATE crm.t_task SET hours = 3 WHERE id = v_t1;

    -- Master-detail: дочерние записи, ушедшие в корзину за главной, остаются там сами по себе.
    PERFORM crm.delete_record(v_p1);
    ASSERT (SELECT count(*) FROM crm.cascade_delete WHERE master_id = v_p1) = 2, 'tasks followed the project';
    ASSERT crm.is_detail('crm.t_task'), 'a detail object';
    PERFORM crm.drop_field('crm.t_task', 'proj_id');
    ASSERT NOT crm.is_detail('crm.t_task'), 'no master any more';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.cascade_delete WHERE master_id = v_p1), 'the bin forgot the master';
    ASSERT NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'crm.t_task'::regclass AND tgname = 'master_proj_id'),
           'the guard trigger is gone';
    ASSERT pg_temp.columns('crm.t_task') = 'hours', pg_temp.columns('crm.t_task');
    PERFORM crm.undelete_record(v_t1);
    PERFORM crm.undelete_record(v_p1);
    ASSERT (SELECT NOT is_deleted FROM crm.t_task WHERE id = v_t1)
           AND (SELECT is_deleted FROM crm.t_task WHERE id = v_t2), 'tasks are restored one by one';

    -- Объект-связка: запись в корзине ждёт вторую главную, если та тоже там.
    PERFORM crm.create_object('t_tag', 'Tag');
    PERFORM crm.create_object('t_link', 'Link', 'L-{0}');
    PERFORM crm.add_field('crm.t_link', 'a_id', 'masterdetail', 'Project', p_parent => 'crm.t_proj', p_custom => true);
    PERFORM crm.add_field('crm.t_link', 'b_id', 'masterdetail', 'Tag', p_parent => 'crm.t_tag', p_custom => true);
    INSERT INTO crm.t_tag (name) VALUES ('red') RETURNING id INTO v_tag;
    INSERT INTO crm.t_link (a_id, b_id) VALUES (v_p2, v_tag) RETURNING id INTO v_link;
    PERFORM crm.delete_record(v_p2);
    PERFORM crm.delete_record(v_tag);
    ASSERT (SELECT master_id FROM crm.cascade_delete WHERE record_id = v_link) = v_p2, 'the link followed the project';
    PERFORM crm.drop_field('crm.t_link', 'a_id');
    ASSERT (SELECT master_id FROM crm.cascade_delete WHERE record_id = v_link) = v_tag, 'now it waits for the tag';
    PERFORM crm.undelete_record(v_tag);
    ASSERT (SELECT NOT is_deleted FROM crm.t_link WHERE id = v_link), 'and comes back with it';

    -- -----------------------------------------------------------------------
    -- Правка объекта.
    -- -----------------------------------------------------------------------
    PERFORM crm.alter_object('crm.t_proj', p_label => ' Initiative ');
    ASSERT (SELECT label FROM crm.object_type WHERE rel = 'crm.t_proj'::regclass) = 'Initiative', 'the label is trimmed';
    PERFORM crm.alter_object('crm.account', p_label => 'Company');
    ASSERT (SELECT label FROM crm.object_type WHERE rel = 'crm.account'::regclass) = 'Company',
           'a standard object can be renamed';
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_object('crm.t_proj', p_label => ' ')$q$, 'label is required');
    PERFORM pg_temp.expect_error($q$SELECT crm.alter_object('crm.field', p_label => 'X')$q$, 'not a registered object');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_object('crm.t_proj', p_name_format => 'P-{00}')$q$, 'named by hand');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.alter_object('crm.t_task', p_name_format => 'TASK')$q$, 'place for the number');
    -- Новый формат — для новых записей; счётчик продолжается.
    PERFORM crm.alter_object('crm.t_task', p_name_format => 'TASK-{00000}');
    INSERT INTO crm.t_task (hours) VALUES (1) RETURNING name INTO v_name;
    ASSERT v_name = 'TASK-00003', v_name;
    ASSERT (SELECT name FROM crm.t_task WHERE id = v_t1) = 'TSK-001', 'existing names stay';

    -- -----------------------------------------------------------------------
    -- Удаление объекта.
    -- -----------------------------------------------------------------------
    ASSERT crm.object_blockers('crm.account') = ARRAY['it is a standard object'], 'standard object';
    PERFORM pg_temp.expect_error($q$SELECT crm.drop_object('crm.account')$q$, 'it is a standard object');
    PERFORM pg_temp.expect_error($q$SELECT crm.drop_object('crm.field')$q$, 'not a registered object');

    PERFORM crm.add_field('crm.t_task', 'proj_id', 'lookup', 'Project', p_parent => 'crm.t_proj', p_custom => true);
    PERFORM crm.add_rollup('crm.t_proj', 'task_count', 'Tasks', 'crm.t_task', 'count', p_custom => true);
    -- Ссылка на себя и сводное поле по своим же записям удалению не мешают.
    PERFORM crm.add_field('crm.t_proj', 'parent_id', 'lookup', 'Parent', p_parent => 'crm.t_proj', p_custom => true);
    PERFORM crm.add_rollup('crm.t_proj', 'child_count', 'Children', 'crm.t_proj', 'count', p_custom => true);
    ASSERT crm.object_blockers('crm.t_proj') = ARRAY['field "Project" of Task refers to it'],
           array_to_string(crm.object_blockers('crm.t_proj'), '; ');
    ASSERT crm.object_blockers('crm.t_task')
           = ARRAY['roll-up summary field "Tasks" of Initiative is calculated from its records'],
           array_to_string(crm.object_blockers('crm.t_task'), '; ');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.drop_object('crm.t_task')$q$, 'object "Task" cannot be deleted: roll-up summary field "Tasks"');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.drop_object('crm.t_proj')$q$, 'object "Initiative" cannot be deleted: field "Project" of Task');

    INSERT INTO crm.object_permission (role_id, object_rel, can_read)
    SELECT id, 'crm.t_task'::regclass, true FROM crm.role WHERE name = 'Standard User';
    PERFORM crm.mark_viewed(v_t1);
    v_usage := crm.object_usage('crm.t_task');
    ASSERT v_usage - 'mentions' = '{"records": 2, "deleted_records": 1, "blockers":
               ["roll-up summary field \"Tasks\" of Initiative is calculated from its records"],
               "fields": 2, "views": 1, "triggers": 2, "flows": 0, "roles": 1, "layout": false,
               "reports": 0, "validation_rules": 0, "approval_processes": 0, "approval_requests": 0, "action_plan_templates": 0, "action_plans": 0,
               "activity_kinds": 0, "translations": 0, "apps": 0, "dashboards": 0, "home_pages": 0, "related_forms": 1}'::jsonb, v_usage::text;
    ASSERT v_usage -> 'mentions' = '[]', v_usage::text;
    v_usage := crm.object_usage('crm.t_proj');
    ASSERT (v_usage ->> 'layout')::boolean AND pg_temp.labels(v_usage -> 'mentions') = 'T17 far', v_usage::text;

    SELECT key_prefix INTO v_prefix FROM crm.object_type WHERE rel = 'crm.t_task'::regclass;
    PERFORM crm.drop_field('crm.t_proj', 'task_count');
    PERFORM crm.drop_object('crm.t_task');
    ASSERT to_regclass('crm.t_task') IS NULL AND to_regclass('crm.v_t_task') IS NULL
           AND to_regclass('crm.t_task_name_seq') IS NULL, 'the table, its view and its counter are gone';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.object_type WHERE key_prefix = v_prefix), 'the object left the registry';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field WHERE object_rel::oid = v_task OR references_rel::oid = v_task)
           AND NOT EXISTS (SELECT 1 FROM crm.relationship WHERE child_rel::oid = v_task OR parent_rel::oid = v_task)
           AND NOT EXISTS (SELECT 1 FROM crm.object_permission WHERE object_rel::oid = v_task)
           AND NOT EXISTS (SELECT 1 FROM crm.rollup WHERE object_rel::oid = v_task OR child_rel::oid = v_task),
           'fields, relationships and role permissions are gone';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.list_view WHERE label = 'T17 task')
           AND NOT EXISTS (SELECT 1 FROM crm.record_trigger WHERE label IN ('T17 far', 'T17 near')),
           'list views and triggers are gone';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.recently_viewed WHERE record_id = v_t1), 'views of its records are forgotten';
    ASSERT (SELECT count(*) FROM crm.record_trigger WHERE label LIKE 'T17 %') = 2, 'other objects keep their triggers';

    -- Имя свободно, а префикс Id заново не выдаётся: старые Id не оживут.
    PERFORM crm.create_object('t_task', 'Task again');
    ASSERT (SELECT key_prefix FROM crm.object_type WHERE rel = 'crm.t_task'::regclass) <> v_prefix, 'a fresh Id prefix';
    PERFORM crm.drop_object('crm.t_task');

    -- Объект со ссылкой на себя, формой, представлениями, записями и корзиной.
    ASSERT crm.object_blockers('crm.t_proj') = '{}', array_to_string(crm.object_blockers('crm.t_proj'), '; ');
    PERFORM crm.drop_object('crm.t_proj');
    ASSERT to_regclass('crm.t_proj') IS NULL, 'the table is gone';
    ASSERT NOT EXISTS (SELECT 1 FROM crm.field WHERE object_rel::oid = v_proj OR references_rel::oid = v_proj)
           AND NOT EXISTS (SELECT 1 FROM crm.relationship WHERE child_rel::oid = v_proj OR parent_rel::oid = v_proj)
           AND NOT EXISTS (SELECT 1 FROM crm.rollup WHERE object_rel::oid = v_proj OR child_rel::oid = v_proj)
           AND NOT EXISTS (SELECT 1 FROM crm.record_layout WHERE object_rel::oid = v_proj)
           AND NOT EXISTS (SELECT 1 FROM crm.list_view WHERE label LIKE 'T17 %'), 'nothing of it is left';

    -- Главный объект: сначала связка, потом он.
    PERFORM pg_temp.expect_error($q$SELECT crm.drop_object('crm.t_tag')$q$, 'field "Tag" of Link refers to it');
    PERFORM crm.drop_object('crm.t_link');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.cascade_delete WHERE record_id = v_link), 'the bin forgot its records';
    PERFORM crm.drop_object('crm.t_tag');
    ASSERT to_regclass('crm.t_tag') IS NULL AND to_regclass('crm.t_link') IS NULL, 'both are gone';
END;
$$;

-- Подтверждение удаления называет всё, что создавал человек (MC-87).
DO $$
DECLARE
    v_usage     jsonb;
    v_report    uuid;
    v_dashboard uuid;
    v_rule      uuid;
    v_expected  jsonb := '{"fields": 3, "views": 1, "reports": 2, "validation_rules": 1, "approval_processes": 1, "approval_requests": 1, "action_plan_templates": 1,
                           "action_plans": 1, "activity_kinds": 1, "translations": 6, "apps": 1, "dashboards": 1, "home_pages": 1,
                           "related_forms": 1}';
BEGIN
    INSERT INTO crm.record_layout (object_rel, page) VALUES ('crm.account',
        '{"template": "one_column", "regions": {"main": [{"type": "section", "label": "Main", "columns": 2, "visibility": null, "fields": []}]}}')
        ON CONFLICT (object_rel) DO NOTHING;
    PERFORM crm.create_object('t_case', 'Case');
    PERFORM crm.create_object('t_case_2', 'Neighbour');
    PERFORM crm.add_field('crm.t_case', 'owner_id', 'lookup', 'Owner', p_parent => 'crm.app_user', p_custom => true);
    PERFORM crm.add_field('crm.t_case', 'account_id', 'lookup', 'Account', p_parent => 'crm.account', p_custom => true);
    PERFORM crm.add_field('crm.t_case', 'due', 'date', 'Due', p_custom => true);
    PERFORM crm.add_field('crm.t_case_2', 'due', 'date', 'Due', p_custom => true);
    v_usage := crm.object_usage('crm.t_case');
    ASSERT (v_usage ->> 'related_forms')::int = 1, v_usage::text;

    INSERT INTO crm.list_view (object_rel, label) VALUES ('crm.t_case', 'T87');
    INSERT INTO crm.report (object_rel, label, definition) VALUES ('crm.t_case', 'T87 shared', '{}') RETURNING id INTO v_report;
    INSERT INTO crm.report (object_rel, label, owner_id, definition) VALUES ('crm.t_case', 'T87 own', crm.system_user_id(), '{}');
    -- Две плитки одного дашборда — один дашборд.
    INSERT INTO crm.dashboard (label) VALUES ('T87') RETURNING id INTO v_dashboard;
    INSERT INTO crm.dashboard_item (dashboard_id, position, report_id, width) VALUES (v_dashboard, 1, v_report, 1), (v_dashboard, 2, v_report, 1);
    INSERT INTO crm.home_page (app_id, page)
    SELECT id, jsonb_build_object('regions', jsonb_build_object('main', jsonb_build_array(jsonb_build_object('charts',
               jsonb_build_array(jsonb_build_object('report_id', v_report))))))
      FROM crm.app ORDER BY position LIMIT 1
        ON CONFLICT (app_id) DO UPDATE SET page = excluded.page;
    INSERT INTO crm.validation_rule (object_rel, label, condition, message)
    VALUES ('crm.t_case', 'T87', '{"conditions": [{"field": "due", "op": "empty"}]}', 'No date') RETURNING id INTO v_rule;
    INSERT INTO crm.approval_process (object_rel, label, position, levels) VALUES ('crm.t_case', 'T87', 1, '[{}]');
    INSERT INTO crm.approval_request (object_rel, record_id, label, updates, status, watched, finished_date) VALUES
        ('crm.t_case', crm.system_user_id(), 'Waiting', '{}', 'pending', '{}', NULL),
        ('crm.t_case', crm.system_user_id(), 'Over', '{}', 'approved', '{}', now());
    INSERT INTO crm.action_plan_template (object_rel, label, tasks) VALUES ('crm.t_case', 'T87', '[{}]');
    INSERT INTO crm.action_plan (object_rel, record_id, label, skip_weekends, tasks, status, start_date, time_zone, finished_date) VALUES
        ('crm.t_case', crm.system_user_id(), 'Running', false, '[]', 'active', current_date, 'UTC', NULL),
        ('crm.t_case', crm.system_user_id(), 'Over', false, '[]', 'completed', current_date, 'UTC', now());
    INSERT INTO crm.activity_kind (key, label, object_rel, date_field) VALUES ('t87', 'Case', 'crm.t_case', 'due');
    INSERT INTO crm.translation (language, kind, owner, part, source, text) VALUES
        ('uk', 'object', 't_case', 'label', 'Case', 'Справа'), ('uk', 'section', 't_case', 'Main', 'Main', 'Головне'),
        ('uk', 'field', 't_case.due', 'label', 'Due', 'Строк'), ('ru', 'field', 't_case.due', 'label', 'Due', 'Срок'),
        ('uk', 'rule', v_rule::text, 'message', 'No date', 'Немає дати'), ('uk', 'activity', 't87', 'label', 'Case', 'Справа'),
        ('uk', 'object', 't_case_2', 'label', 'Neighbour', 'Сусід'), ('uk', 'field', 't_case_2.due', 'label', 'Due', 'Строк');
    UPDATE crm.app SET tabs = tabs || '[{"type": "object", "name": "t_case"}]' WHERE label = 'Sales';
    UPDATE crm.app SET tabs = tabs || '[{"type": "object", "name": "t_case_2"}, {"type": "page", "name": "t_case"}]' WHERE label = 'Revenue';

    v_usage := crm.object_usage('crm.t_case');
    ASSERT v_usage @> v_expected, v_usage::text;
    v_usage := crm.object_usage('crm.t_case_2');
    ASSERT v_usage @> '{"translations": 2, "apps": 1, "reports": 0, "related_forms": 0}', v_usage::text;

    PERFORM crm.drop_object('crm.t_case');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.report WHERE label LIKE 'T87%') AND NOT EXISTS (SELECT 1 FROM crm.dashboard_item WHERE dashboard_id = v_dashboard)
           AND NOT EXISTS (SELECT 1 FROM crm.validation_rule WHERE label = 'T87') AND NOT EXISTS (SELECT 1 FROM crm.approval_process WHERE label = 'T87')
           AND NOT EXISTS (SELECT 1 FROM crm.action_plan_template WHERE label = 'T87') AND NOT EXISTS (SELECT 1 FROM crm.activity_kind WHERE key = 't87')
           AND (SELECT count(*) FROM crm.translation WHERE text IN ('Справа', 'Головне', 'Строк', 'Срок', 'Немає дати')) = 1, 'all of it is really gone';

    -- Новая таблица, которую уносит объект: то, что в ней создаёт человек, посчитать в crm.object_usage и назвать в подтверждении.
    ASSERT (SELECT string_agg(DISTINCT conrelid::regclass::text, ' ' ORDER BY conrelid::regclass::text) FROM pg_constraint
             WHERE contype = 'f' AND confrelid = 'crm.object_type'::regclass)
           = 'crm.action_plan crm.action_plan_template crm.activity_kind crm.approval_process crm.approval_request crm.field crm.field_history '
             'crm.flow_subscription crm.list_view crm.object_permission crm.record_layout crm.record_share crm.record_trigger crm.relationship '
             'crm.report crm.timeline_filter crm.validation_rule', 'a new table goes with the object: count it in crm.object_usage, then name it here';
END;
$$;

ROLLBACK;
