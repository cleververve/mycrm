-- Проверки связанных списков и вкладок на страницах форм записей.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/related_lists_test.sql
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

-- Связанные списки формы в порядке обхода одной строкой:
-- «t_rl_line.doc_id name,qty -qty? | …»; «*» — стандартные колонки, «?» — есть
-- условия видимости, NULL — формы нет.
CREATE FUNCTION pg_temp.lists(p_object regclass) RETURNS text
LANGUAGE sql AS $$
    SELECT coalesce((
               SELECT string_agg(
                          format('%s.%s %s %s%s', b.block ->> 'object', b.block ->> 'field',
                                 CASE WHEN jsonb_typeof(b.block -> 'columns') = 'array'
                                      THEN (SELECT string_agg(c, ',') FROM jsonb_array_elements_text(b.block -> 'columns') AS c)
                                      ELSE '*' END,
                                 b.block ->> 'sort',
                                 CASE WHEN jsonb_typeof(b.block -> 'visibility') = 'object' THEN '?' ELSE '' END),
                          ' | ' ORDER BY b.n)
                 FROM crm.page_blocks(l.page) b
                WHERE b.block ->> 'type' = 'related_list'), '')
      FROM crm.record_layout l
     WHERE l.object_rel = p_object
$$;

-- Устройство страницы одной строкой: «main: S(Main) T[details](details: S(Main); related: L(x.y)) / side: L(x.y)»;
-- S — секция, L — список, T[default] — набор вкладок, «?» — у вкладки есть условия.
CREATE FUNCTION pg_temp.leaf(p_block jsonb) RETURNS text
LANGUAGE sql AS $$
    SELECT CASE p_block ->> 'type'
               WHEN 'section' THEN format('S(%s)', p_block ->> 'label')
               WHEN 'related_list' THEN format('L(%s.%s)', p_block ->> 'object', p_block ->> 'field')
               ELSE '?' END
$$;

CREATE FUNCTION pg_temp.outline(p_object regclass) RETURNS text
LANGUAGE sql AS $$
    SELECT string_agg(r.name || ': ' || (
               SELECT coalesce(string_agg(
                          CASE WHEN b.block ->> 'type' = 'tabs' THEN
                              format('T[%s](%s)', coalesce(b.block ->> 'default', '-'), (
                                  SELECT string_agg(
                                             format('%s%s: %s', t.tab ->> 'id',
                                                    CASE WHEN jsonb_typeof(t.tab -> 'visibility') = 'object' THEN '?' ELSE '' END,
                                                    (SELECT string_agg(pg_temp.leaf(x.block), '; ' ORDER BY x.k)
                                                       FROM jsonb_array_elements(t.tab -> 'blocks') WITH ORDINALITY AS x (block, k))),
                                             '; ' ORDER BY t.j)
                                    FROM jsonb_array_elements(b.block -> 'tabs') WITH ORDINALITY AS t (tab, j)))
                          ELSE pg_temp.leaf(b.block) END, ' ' ORDER BY b.i), '')
                 FROM jsonb_array_elements(l.page -> 'regions' -> r.name) WITH ORDINALITY AS b (block, i)),
               ' / ' ORDER BY r.ord)
      FROM crm.record_layout l,
           unnest(ARRAY['header', 'main', 'side']) WITH ORDINALITY AS r (name, ord)
     WHERE l.object_rel = p_object AND l.page -> 'regions' ? r.name
$$;

-- Список в том виде, в каком его кладёт сервер.
CREATE FUNCTION pg_temp.list(p_object text, p_field text, p_columns text[] DEFAULT NULL,
                             p_sort text DEFAULT 'created_date', p_visible_by text DEFAULT NULL) RETURNS jsonb
LANGUAGE sql AS $$
    SELECT jsonb_build_object(
               'type', 'related_list',
               'object', p_object, 'field', p_field, 'label', NULL, 'columns', to_jsonb(p_columns),
               'sort', p_sort, 'rows', 10,
               'visibility', CASE WHEN p_visible_by IS NOT NULL THEN jsonb_build_object(
                   'conditions', jsonb_build_array(jsonb_build_object('field', p_visible_by, 'op', 'not_empty'))) END)
$$;

-- Условия видимости по полю.
CREATE FUNCTION pg_temp.when_set(p_field text) RETURNS jsonb
LANGUAGE sql AS $$
    SELECT jsonb_build_object('conditions', jsonb_build_array(jsonb_build_object('field', p_field, 'op', 'not_empty')))
$$;

-- Вкладка с блоками; p_visible_by — условие видимости вкладки.
CREATE FUNCTION pg_temp.tab(p_id text, p_blocks jsonb, p_visible_by text DEFAULT NULL) RETURNS jsonb
LANGUAGE sql AS $$
    SELECT jsonb_build_object('id', p_id, 'label', initcap(p_id),
                              'visibility', CASE WHEN p_visible_by IS NOT NULL THEN pg_temp.when_set(p_visible_by) END,
                              'blocks', p_blocks)
$$;

-- Задаёт форме объекта страницу.
CREATE FUNCTION pg_temp.set_page(p_object regclass, p_template text, p_regions jsonb) RETURNS void
LANGUAGE sql AS $$
    INSERT INTO crm.record_layout (object_rel, page)
    VALUES (p_object, jsonb_build_object('template', p_template, 'regions', p_regions))
    ON CONFLICT (object_rel) DO UPDATE SET page = excluded.page
$$;

DO $$
DECLARE
    v_main  jsonb := '{"type": "section", "label": "Main", "columns": 2, "visibility": null,
                       "fields": [{"field": "name", "visibility": null}]}';
    v_usage jsonb;
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    PERFORM crm.create_object('t_rl_doc', 'T18 Doc');
    PERFORM crm.create_object('t_rl_line', 'T18 Line');
    PERFORM crm.create_object('t_rl_note', 'T18 Note');
    PERFORM crm.create_object('t_rl_memo', 'T18 Memo');
    PERFORM crm.add_field('crm.t_rl_doc', 'stage', 'text', 'Stage', p_custom => true);
    PERFORM crm.add_field('crm.t_rl_line', 'doc_id', 'masterdetail', 'Doc', p_parent => 'crm.t_rl_doc', p_custom => true);
    PERFORM crm.add_field('crm.t_rl_line', 'qty', 'integer', 'Quantity', p_custom => true);
    PERFORM crm.add_field('crm.t_rl_line', 'code', 'text', 'Code', p_custom => true);

    -- -----------------------------------------------------------------------
    -- Новая связь.
    -- -----------------------------------------------------------------------

    -- Списки на вкладке: новая связь встаёт сразу за последним списком (0026), в той вкладке, где он,
    -- список, и только на форму своего главного объекта.
    PERFORM pg_temp.set_page('crm.t_rl_doc', 'main_side', jsonb_build_object(
        'main', jsonb_build_array(jsonb_build_object('type', 'tabs', 'default', 'details', 'tabs', jsonb_build_array(
                    pg_temp.tab('details', jsonb_build_array(v_main)),
                    pg_temp.tab('related', jsonb_build_array(
                        pg_temp.list('t_rl_line', 'doc_id', ARRAY['name', 'qty', 'code'], '-qty', 'stage')))))),
        'side', '[]'::jsonb));
    PERFORM pg_temp.set_page('crm.t_rl_line', 'one_column', jsonb_build_object('main', jsonb_build_array(v_main)));
    PERFORM crm.add_field('crm.t_rl_note', 'doc_id', 'lookup', 'Doc', p_parent => 'crm.t_rl_doc', p_custom => true);
    ASSERT pg_temp.outline('crm.t_rl_doc')
           = 'main: T[details](details: S(Main); related: L(t_rl_line.doc_id); L(t_rl_note.doc_id)) / side: ',
           format('a new list joins the last one: %s', pg_temp.outline('crm.t_rl_doc'));
    ASSERT pg_temp.outline('crm.t_rl_line') = 'main: S(Main)', 'other forms are left alone';
    ASSERT (SELECT page #> '{regions,main,0,tabs,1,blocks,1}' FROM crm.record_layout WHERE object_rel = 'crm.t_rl_doc'::regclass)
           = pg_temp.list('t_rl_note', 'doc_id'), 'a list is added the way the server stores it';

    -- Последний при обходе список — в боковой области: туда же.
    UPDATE crm.record_layout
       SET page = jsonb_set(page, '{regions,side}', jsonb_build_array(pg_temp.list('t_rl_note', 'doc_id')))
                  #- '{regions,main,0,tabs,1,blocks,1}'
     WHERE object_rel = 'crm.t_rl_doc'::regclass;
    PERFORM crm.add_field('crm.t_rl_note', 'second_doc_id', 'lookup', 'Second doc', p_parent => 'crm.t_rl_doc', p_custom => true);
    ASSERT pg_temp.outline('crm.t_rl_doc')
           = 'main: T[details](details: S(Main); related: L(t_rl_line.doc_id)) / side: L(t_rl_note.doc_id) L(t_rl_note.second_doc_id)',
           format('the side gets it: %s', pg_temp.outline('crm.t_rl_doc'));

    -- Уже стоящий на странице список второй раз не добавляется.
    DELETE FROM crm.relationship WHERE child_rel = 'crm.t_rl_note'::regclass AND column_name = 'second_doc_id';
    UPDATE crm.record_layout
       SET page = jsonb_set(page, '{regions,side}', page #> '{regions,side}' || jsonb_build_array(
                      pg_temp.list('t_rl_note', 'second_doc_id')))
     WHERE object_rel = 'crm.t_rl_doc'::regclass;
    INSERT INTO crm.relationship (child_rel, column_name, parent_rel, type)
    VALUES ('crm.t_rl_note', 'second_doc_id', 'crm.t_rl_doc', 'lookup');
    ASSERT pg_temp.outline('crm.t_rl_doc')
           = 'main: T[details](details: S(Main); related: L(t_rl_line.doc_id)) / side: L(t_rl_note.doc_id) L(t_rl_note.second_doc_id)',
           format('no list twice: %s', pg_temp.outline('crm.t_rl_doc'));

    -- Списков нет, наборы вкладок есть: в первый набор встаёт вкладка Related;
    -- её id не повторяет занятых (related и related-2 — уже вкладки).
    PERFORM pg_temp.set_page('crm.t_rl_memo', 'header_two_columns', jsonb_build_object(
        'header', '[]'::jsonb,
        'main', jsonb_build_array(v_main, jsonb_build_object('type', 'tabs', 'default', 'related', 'tabs', jsonb_build_array(
                    pg_temp.tab('related', jsonb_build_array(v_main || '{"label": "One"}')),
                    pg_temp.tab('related-2', jsonb_build_array(v_main || '{"label": "Two"}'))))),
        'side', jsonb_build_array(jsonb_build_object('type', 'tabs', 'default', NULL, 'tabs', jsonb_build_array(
                    pg_temp.tab('other', jsonb_build_array(v_main || '{"label": "Three"}')))))));
    PERFORM crm.add_field('crm.t_rl_note', 'memo_id', 'lookup', 'Memo', p_parent => 'crm.t_rl_memo', p_custom => true);
    ASSERT pg_temp.outline('crm.t_rl_memo')
           = 'header:  / main: S(Main) T[related](related: S(One); related-2: S(Two); related-3: L(t_rl_note.memo_id))'
             ' / side: T[-](other: S(Three))',
           format('a Related tab with a free id: %s', pg_temp.outline('crm.t_rl_memo'));
    ASSERT (SELECT (page #> '{regions,main,1,tabs,2}') - 'blocks' FROM crm.record_layout WHERE object_rel = 'crm.t_rl_memo'::regclass)
           = '{"id": "related-3", "label": "Related", "visibility": null}', 'the Related tab';
    -- Теперь список есть — следующий встаёт к нему.
    PERFORM crm.add_field('crm.t_rl_line', 'memo_id', 'lookup', 'Memo', p_parent => 'crm.t_rl_memo', p_custom => true);
    ASSERT pg_temp.outline('crm.t_rl_memo') LIKE '%related-3: L(t_rl_note.memo_id); L(t_rl_line.memo_id)) / side: T[-](other: S(Three))',
           format('the next list follows: %s', pg_temp.outline('crm.t_rl_memo'));

    -- Ни списков, ни наборов: список в конец main; «related» свободен — так и зовётся вкладка.
    PERFORM pg_temp.set_page('crm.t_rl_memo', 'main_side', jsonb_build_object(
        'main', jsonb_build_array(v_main), 'side', jsonb_build_array(v_main || '{"label": "Side"}')));
    PERFORM crm.add_field('crm.t_rl_doc', 'memo_id', 'lookup', 'Memo', p_parent => 'crm.t_rl_memo', p_custom => true);
    ASSERT pg_temp.outline('crm.t_rl_memo') = 'main: S(Main) L(t_rl_doc.memo_id) / side: S(Side)',
           format('the end of main: %s', pg_temp.outline('crm.t_rl_memo'));
    PERFORM crm.drop_field('crm.t_rl_doc', 'memo_id');
    PERFORM pg_temp.set_page('crm.t_rl_memo', 'one_column', jsonb_build_object(
        'main', jsonb_build_array(jsonb_build_object('type', 'tabs', 'default', 'details', 'tabs', jsonb_build_array(
                    pg_temp.tab('details', jsonb_build_array(v_main)))))));
    PERFORM crm.add_field('crm.t_rl_doc', 'memo_id', 'lookup', 'Memo', p_parent => 'crm.t_rl_memo', p_custom => true);
    ASSERT pg_temp.outline('crm.t_rl_memo') = 'main: T[details](details: S(Main); related: L(t_rl_doc.memo_id))',
           format('the Related tab: %s', pg_temp.outline('crm.t_rl_memo'));

    -- На пользователя ссылается владелец почти каждой записи: его форме списки сами не добавляются.
    PERFORM pg_temp.set_page('crm.app_user', 'one_column', jsonb_build_object('main', jsonb_build_array(v_main)));
    PERFORM crm.add_owner_field('crm.t_rl_doc', 'Doc Owner', true);
    PERFORM crm.add_field('crm.t_rl_doc', 'reviewer_id', 'lookup', 'Reviewer', p_parent => 'crm.app_user', p_custom => true);
    ASSERT pg_temp.outline('crm.app_user') = 'main: S(Main)', 'the user form gets no lists on its own';

    -- -----------------------------------------------------------------------
    -- Что затронет удаление поля.
    -- -----------------------------------------------------------------------
    PERFORM crm.add_field('crm.t_rl_doc', 'parent_id', 'lookup', 'Parent', p_parent => 'crm.t_rl_doc', p_custom => true);
    ASSERT pg_temp.lists('crm.t_rl_doc')
           = 't_rl_line.doc_id name,qty,code -qty? | t_rl_note.doc_id * created_date'
             ' | t_rl_note.second_doc_id * created_date | t_rl_doc.parent_id * created_date',
           format('lists of the doc: %s', pg_temp.lists('crm.t_rl_doc'));
    v_usage := crm.field_usage('crm.t_rl_line', 'qty');
    ASSERT v_usage -> 'related_lists'
           = '[{"object": "t_rl_doc", "object_label": "T18 Doc", "columns": true, "sort": true}]',
           format('column and sort are reported: %s', v_usage -> 'related_lists');
    v_usage := crm.field_usage('crm.t_rl_line', 'code');
    ASSERT v_usage -> 'related_lists'
           = '[{"object": "t_rl_doc", "object_label": "T18 Doc", "columns": true, "sort": false}]',
           format('column alone is reported: %s', v_usage -> 'related_lists');
    ASSERT crm.field_usage('crm.t_rl_note', 'doc_id') -> 'related_lists' = '[]', 'standard columns use no field';
    -- Поле stage объекта t_rl_note не путается с одноимённым полем главного объекта.
    PERFORM crm.add_field('crm.t_rl_note', 'stage', 'text', 'Stage', p_custom => true);
    ASSERT crm.field_usage('crm.t_rl_note', 'stage') -> 'layout' IS NOT DISTINCT FROM 'null'::jsonb
           AND crm.field_usage('crm.t_rl_note', 'stage') -> 'related_lists' = '[]', 'another object, another field';
    ASSERT crm.field_usage('crm.t_rl_doc', 'stage') -> 'layout' = '{"placed": false, "conditions": 1}',
           format('visibility of a list counts as a condition: %s', crm.field_usage('crm.t_rl_doc', 'stage') -> 'layout');
    -- Условия вкладок, секций и полей на вкладках — тоже.
    UPDATE crm.record_layout
       SET page = jsonb_set(jsonb_set(page,
                      '{regions,main,0,tabs,1,visibility}', pg_temp.when_set('stage')),
                      '{regions,main,0,tabs,0,blocks,0,fields,0,visibility}', pg_temp.when_set('stage'))
     WHERE object_rel = 'crm.t_rl_doc'::regclass;
    ASSERT crm.field_usage('crm.t_rl_doc', 'stage') -> 'layout' = '{"placed": false, "conditions": 3}',
           format('tabs and fields count as well: %s', crm.field_usage('crm.t_rl_doc', 'stage') -> 'layout');
    ASSERT crm.field_usage('crm.t_rl_doc', 'name') -> 'layout' = '{"placed": true, "conditions": 0}',
           format('a field on a tab is placed: %s', crm.field_usage('crm.t_rl_doc', 'name') -> 'layout');

    -- -----------------------------------------------------------------------
    -- Удалённое поле дочернего объекта: не колонка и не порядок.
    -- -----------------------------------------------------------------------
    PERFORM crm.drop_field('crm.t_rl_note', 'stage');
    PERFORM crm.drop_field('crm.t_rl_line', 'qty');
    ASSERT pg_temp.lists('crm.t_rl_doc') LIKE 't_rl_line.doc_id name,code created_date? | t_rl_note.doc_id * created_date |%',
           format('a dropped field leaves columns and sort: %s', pg_temp.lists('crm.t_rl_doc'));
    -- Колонок не осталось — набор снова стандартный.
    UPDATE crm.record_layout
       SET page = jsonb_set(page, '{regions,main,0,tabs,1,blocks,0,columns}', '["code"]')
     WHERE object_rel = 'crm.t_rl_doc'::regclass;
    PERFORM crm.drop_field('crm.t_rl_line', 'code');
    ASSERT pg_temp.lists('crm.t_rl_doc') LIKE 't_rl_line.doc_id * created_date? |%',
           format('no columns left means the standard ones: %s', pg_temp.lists('crm.t_rl_doc'));

    -- -----------------------------------------------------------------------
    -- Удалённое поле главного объекта: условия видимости по нему пропадают —
    -- у списков, вкладок и полей; не осталось условий — null.
    -- -----------------------------------------------------------------------
    PERFORM crm.drop_field('crm.t_rl_doc', 'stage');
    ASSERT pg_temp.lists('crm.t_rl_doc') LIKE 't_rl_line.doc_id * created_date |%',
           format('conditions on a dropped field are gone: %s', pg_temp.lists('crm.t_rl_doc'));
    ASSERT (SELECT page #> '{regions,main,0,tabs,1,blocks,0,visibility}' FROM crm.record_layout
             WHERE object_rel = 'crm.t_rl_doc'::regclass) = 'null'::jsonb, 'no conditions is stored as null';
    ASSERT (SELECT page #> '{regions,main,0,tabs,1,visibility}' FROM crm.record_layout
             WHERE object_rel = 'crm.t_rl_doc'::regclass) = 'null'::jsonb, 'the tab is always shown again';
    ASSERT (SELECT page #> '{regions,main,0,tabs,0,blocks,0,fields,0}' FROM crm.record_layout
             WHERE object_rel = 'crm.t_rl_doc'::regclass) = '{"field": "name", "visibility": null}',
           'the field on the tab is always shown again';

    -- -----------------------------------------------------------------------
    -- Удалённая связь уносит свой список: lookup, ссылка на себя, master-detail.
    -- Вкладка без блоков пропадает, default на неё — null; пустой набор — тоже.
    -- -----------------------------------------------------------------------
    PERFORM crm.drop_field('crm.t_rl_note', 'second_doc_id');
    PERFORM crm.drop_field('crm.t_rl_doc', 'parent_id');
    ASSERT pg_temp.outline('crm.t_rl_doc')
           = 'main: T[details](details: S(Main); related: L(t_rl_line.doc_id)) / side: L(t_rl_note.doc_id)',
           format('dropped lookups leave the form: %s', pg_temp.outline('crm.t_rl_doc'));
    -- Вкладка Related по умолчанию и набор из одной вкладки со списком.
    UPDATE crm.record_layout
       SET page = jsonb_set(jsonb_set(page, '{regions,main,0,default}', '"related"'), '{regions,side}',
                      jsonb_build_array(jsonb_build_object('type', 'tabs', 'default', NULL, 'tabs', jsonb_build_array(
                          pg_temp.tab('notes', page #> '{regions,side}')))))
     WHERE object_rel = 'crm.t_rl_doc'::regclass;
    ASSERT pg_temp.outline('crm.t_rl_doc')
           = 'main: T[related](details: S(Main); related: L(t_rl_line.doc_id)) / side: T[-](notes: L(t_rl_note.doc_id))',
           pg_temp.outline('crm.t_rl_doc');
    PERFORM crm.drop_field('crm.t_rl_line', 'doc_id');
    ASSERT pg_temp.outline('crm.t_rl_doc')
           = 'main: T[-](details: S(Main)) / side: T[-](notes: L(t_rl_note.doc_id))',
           format('an emptied tab is gone, and the default with it: %s', pg_temp.outline('crm.t_rl_doc'));
    ASSERT (SELECT page #> '{regions,main,0,default}' FROM crm.record_layout WHERE object_rel = 'crm.t_rl_doc'::regclass)
           = 'null'::jsonb, 'the default is null';

    -- Удалённый дочерний объект — тоже; опустевший набор вкладок пропадает целиком.
    PERFORM crm.drop_field('crm.t_rl_line', 'memo_id');
    PERFORM crm.drop_field('crm.t_rl_note', 'memo_id');
    PERFORM crm.drop_object('crm.t_rl_note');
    ASSERT pg_temp.outline('crm.t_rl_doc') = 'main: T[-](details: S(Main)) / side: ',
           format('a dropped object leaves the form: %s', pg_temp.outline('crm.t_rl_doc'));
    ASSERT pg_temp.lists('crm.t_rl_doc') = '', 'no lists left';

    -- Форма уходит вместе с объектом.
    PERFORM crm.drop_field('crm.t_rl_doc', 'reviewer_id');
    PERFORM crm.drop_field('crm.t_rl_doc', 'memo_id');
    PERFORM crm.drop_object('crm.t_rl_line');
    PERFORM crm.drop_object('crm.t_rl_doc');
    PERFORM crm.drop_object('crm.t_rl_memo');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.record_layout l JOIN pg_class c ON c.oid = l.object_rel
                        WHERE c.relname LIKE 't_rl_%'), 'forms of dropped objects are gone';
END;
$$;

-- Страница только из связанных списков: когда связей не остаётся, строка формы
-- удаляется и объект возвращается к стандартной форме.
DO $$
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    PERFORM crm.create_object('t_rl_solo', 'T20 Solo');
    PERFORM crm.create_object('t_rl_item', 'T20 Item');
    PERFORM crm.add_field('crm.t_rl_item', 'solo_id', 'lookup', 'Solo', p_parent => 'crm.t_rl_solo', p_custom => true);
    PERFORM pg_temp.set_page('crm.t_rl_solo', 'one_column', jsonb_build_object('main',
        jsonb_build_array(pg_temp.list('t_rl_item', 'solo_id'))));
    ASSERT EXISTS (SELECT 1 FROM crm.record_layout WHERE object_rel = 'crm.t_rl_solo'::regclass),
           'the page of lists is stored';
    PERFORM crm.drop_field('crm.t_rl_item', 'solo_id');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.record_layout WHERE object_rel = 'crm.t_rl_solo'::regclass),
           'a page left without blocks is removed';
END;
$$;

ROLLBACK;
