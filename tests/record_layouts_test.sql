-- Проверки настроенных форм записей: страница, поля в секциях.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/record_layouts_test.sql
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

-- Поля формы объекта по секциям в порядке обхода страницы: «a, b | c».
CREATE FUNCTION pg_temp.form(p_object regclass) RETURNS text
LANGUAGE sql AS $$
    SELECT string_agg(
               (SELECT coalesce(string_agg(f ->> 'field', ', ' ORDER BY n), '')
                  FROM jsonb_array_elements(b.block -> 'fields') WITH ORDINALITY AS x (f, n)),
               ' | ' ORDER BY b.n)
      FROM crm.record_layout l, crm.page_blocks(l.page) b
     WHERE l.object_rel = p_object AND b.block ->> 'type' = 'section'
$$;

-- Секция в том виде, в каком её кладёт сервер.
CREATE FUNCTION pg_temp.section(p_label text, VARIADIC p_fields text[] DEFAULT '{}') RETURNS jsonb
LANGUAGE sql AS $$
    SELECT jsonb_build_object(
               'type', 'section', 'label', p_label, 'columns', 2, 'visibility', NULL,
               'fields', coalesce((SELECT jsonb_agg(jsonb_build_object('field', f, 'visibility', NULL) ORDER BY n)
                                     FROM unnest(p_fields) WITH ORDINALITY AS x (f, n)), '[]'::jsonb))
$$;

-- Вкладка с блоками.
CREATE FUNCTION pg_temp.tab(p_id text, VARIADIC p_blocks jsonb[]) RETURNS jsonb
LANGUAGE sql AS $$
    SELECT jsonb_build_object('id', p_id, 'label', initcap(p_id), 'visibility', NULL,
                              'blocks', to_jsonb(p_blocks))
$$;

DO $$
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    PERFORM crm.create_object('t_form', 'Form test');
    PERFORM crm.create_object('t_form_line', 'Form test line');

    ASSERT NOT EXISTS (SELECT 1 FROM crm.record_layout WHERE object_rel = 'crm.t_form'::regclass),
           'a new object has the standard form';

    -- Страница — объект JSON.
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.record_layout (object_rel, page) VALUES ('crm.t_form', '[]')$q$,
        'record_layout_page_check');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.record_layout (object_rel) VALUES ('crm.t_form')$q$,
        'null value in column "page"');

    -- Без настроенной формы новое поле ничего не трогает.
    PERFORM crm.add_field('crm.t_form', 'code', 'text', 'Code');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.record_layout WHERE object_rel = 'crm.t_form'::regclass),
           'adding a field does not create a form';

    -- Первая при обходе секция — в шапке, хотя в JSON области идут в другом порядке.
    INSERT INTO crm.record_layout (object_rel, page)
    VALUES ('crm.t_form', jsonb_build_object(
        'template', 'header_main_side',
        'regions', jsonb_build_object(
            'side', jsonb_build_array(pg_temp.section('Side')),
            'main', jsonb_build_array(jsonb_build_object(
                'type', 'tabs', 'default', NULL,
                'tabs', jsonb_build_array(pg_temp.tab('details', pg_temp.section('More', 'name'))))),
            'header', jsonb_build_array(pg_temp.section('Head')))));
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.record_layout (object_rel, page) VALUES ('crm.t_form', '{}')$q$,
        'record_layout_pkey');

    -- Новое поле встаёт в конец первой секции, даже пустой; поля других объектов — мимо.
    PERFORM crm.add_field('crm.t_form', 'amount', 'decimal', 'Amount', p_precision => 10, p_scale => 2);
    ASSERT pg_temp.form('crm.t_form') = 'amount | name | ', pg_temp.form('crm.t_form');
    PERFORM crm.add_field('crm.t_form', 'stage', 'picklist', 'Stage');
    PERFORM crm.add_field('crm.t_form_line', 'form_id', 'masterdetail', 'Form', p_parent => 'crm.t_form');
    PERFORM crm.add_field('crm.t_form_line', 'qty', 'integer', 'Quantity');
    ASSERT pg_temp.form('crm.t_form') = 'amount, stage | name | ', pg_temp.form('crm.t_form');
    ASSERT (SELECT page #> '{regions,header,0,fields,1}' FROM crm.record_layout WHERE object_rel = 'crm.t_form'::regclass)
           = '{"field": "stage", "visibility": null}', 'a new field is always shown';

    -- Сводное поле и владелец — такие же новые поля.
    PERFORM crm.add_rollup('crm.t_form', 'total_qty', 'Total quantity', 'crm.t_form_line', 'sum', 'qty');
    PERFORM crm.add_owner_field('crm.t_form', 'Owner');
    ASSERT pg_temp.form('crm.t_form') = 'amount, stage, total_qty, owner_id | name | ', pg_temp.form('crm.t_form');

    -- Поле, уже стоящее на форме (в секции на вкладке), второй раз не добавляется.
    UPDATE crm.record_layout
       SET page = jsonb_set(page, '{regions,main,0,tabs,0,blocks,0,fields}',
                            '[{"field": "name", "visibility": null}, {"field": "notes", "visibility": null}]')
     WHERE object_rel = 'crm.t_form'::regclass;
    PERFORM crm.add_field('crm.t_form', 'notes', 'textarea', 'Notes');
    ASSERT pg_temp.form('crm.t_form') = 'amount, stage, total_qty, owner_id | name, notes | ', pg_temp.form('crm.t_form');

    -- Системные поля на форму сами не попадают.
    INSERT INTO crm.field (object_rel, column_name, label, type, is_system)
    VALUES ('crm.t_form', 'system_modstamp_copy', 'Copy', 'datetime', true);
    ASSERT pg_temp.form('crm.t_form') = 'amount, stage, total_qty, owner_id | name, notes | ', 'system fields stay out';

    -- Без шапки первая секция — на вкладке, даже если перед ней на странице список
    -- и вкладка без секций.
    UPDATE crm.record_layout
       SET page = jsonb_build_object(
               'template', 'main_side',
               'regions', jsonb_build_object(
                   'main', jsonb_build_array(
                       jsonb_build_object('type', 'related_list', 'object', 't_form_line', 'field', 'form_id',
                                          'label', NULL, 'columns', NULL, 'sort', 'created_date', 'rows', 10,
                                          'visibility', NULL),
                       jsonb_build_object(
                           'type', 'tabs', 'default', 'second',
                           'tabs', jsonb_build_array(
                               pg_temp.tab('first', jsonb_build_object(
                                   'type', 'related_list', 'object', 't_form', 'field', 'nothing',
                                   'label', NULL, 'columns', NULL, 'sort', 'created_date', 'rows', 10,
                                   'visibility', NULL)),
                               pg_temp.tab('second', pg_temp.section('Tabbed', 'name'), pg_temp.section('Later'))))),
                   'side', jsonb_build_array(pg_temp.section('Side'))))
     WHERE object_rel = 'crm.t_form'::regclass;
    PERFORM crm.add_field('crm.t_form', 'region', 'text', 'Region');
    ASSERT pg_temp.form('crm.t_form') = 'name, region |  | ', pg_temp.form('crm.t_form');
    ASSERT (SELECT page #> '{regions,main,1,tabs,1,blocks,0,fields,1,field}' FROM crm.record_layout
             WHERE object_rel = 'crm.t_form'::regclass) = '"region"', 'the section on the tab got the field';

    -- Секций нет — поле на страницу не попадает, и страница не меняется.
    UPDATE crm.record_layout
       SET page = jsonb_build_object('template', 'one_column', 'regions', jsonb_build_object(
               'main', jsonb_build_array(jsonb_build_object(
                   'type', 'related_list', 'object', 't_form_line', 'field', 'form_id', 'label', NULL,
                   'columns', NULL, 'sort', 'created_date', 'rows', 10, 'visibility', NULL))))
     WHERE object_rel = 'crm.t_form'::regclass;
    PERFORM crm.add_field('crm.t_form', 'zone', 'text', 'Zone');
    ASSERT (SELECT page FROM crm.record_layout WHERE object_rel = 'crm.t_form'::regclass)
           = jsonb_build_object('template', 'one_column', 'regions', jsonb_build_object(
                 'main', jsonb_build_array(jsonb_build_object(
                     'type', 'related_list', 'object', 't_form_line', 'field', 'form_id', 'label', NULL,
                     'columns', NULL, 'sort', 'created_date', 'rows', 10, 'visibility', NULL)))),
           'no sections — the page is left alone';

    -- Кто последним менял форму, остаётся известным, пока пользователь существует.
    UPDATE crm.record_layout SET last_modified_by_id = crm.system_user_id()
     WHERE object_rel = 'crm.t_form'::regclass;
    ASSERT (SELECT last_modified_date IS NOT NULL AND last_modified_by_id = crm.system_user_id()
              FROM crm.record_layout WHERE object_rel = 'crm.t_form'::regclass), 'who changed the form and when';
END;
$$;

ROLLBACK;
