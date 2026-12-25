-- MC-40. Доска: ещё один вид сохранённого представления списка (docs/board.md) и номер задачи.

-- ---------------------------------------------------------------------------
-- Доска в представлении
-- ---------------------------------------------------------------------------

ALTER TABLE crm.list_view
    ADD COLUMN board jsonb
        CONSTRAINT list_view_board_check CHECK (jsonb_typeof(board) = 'object');

COMMENT ON COLUMN crm.list_view.board IS
    'NULL — таблица; иначе доска: {"column": поле колонок, "lane": поле дорожек, "fields": [поля карточки], "closed_days": число}.';

-- Настройка доски без поля. Колонок без поля не бывает: представление снова таблица.
CREATE FUNCTION crm.board_without(p_board jsonb, p_column text) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE WHEN p_board ->> 'column' = p_column THEN NULL
                ELSE p_board
                     || jsonb_build_object('fields', coalesce(p_board -> 'fields', '[]') - p_column)
                     || CASE WHEN p_board ->> 'lane' = p_column THEN '{"lane": null}'::jsonb ELSE '{}' END END
$$;

-- Поле удалили: доски его больше не называют. Таблицу представления чистит crm.drop_field.
CREATE FUNCTION crm.tg_field_leaves_boards() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE crm.list_view SET board = crm.board_without(board, OLD.column_name)
     WHERE object_rel = OLD.object_rel AND board IS DISTINCT FROM crm.board_without(board, OLD.column_name);
    RETURN NULL;
END;
$$;
CREATE TRIGGER field_leaves_boards AFTER DELETE ON crm.field FOR EACH ROW EXECUTE FUNCTION crm.tg_field_leaves_boards();

-- 0039 + доски.
CREATE OR REPLACE FUNCTION crm.field_usage(p_object regclass, p_column text) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_blockers text[] := crm.field_blockers(p_object, p_column);
    f          crm.field;
    v_name     text;
    v_records  bigint;
    v_layout   jsonb;
    v_views    jsonb;
    v_personal bigint;
    v_triggers jsonb;
    v_lists    jsonb;
BEGIN
    SELECT * INTO STRICT f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
    SELECT relname INTO STRICT v_name FROM pg_class WHERE oid = p_object;

    IF f.is_custom AND NOT EXISTS (SELECT 1 FROM crm.rollup
                                    WHERE object_rel = p_object AND column_name = p_column)
       AND NOT crm.is_formula(p_object, p_column) THEN
        EXECUTE format('SELECT count(*) FROM %s WHERE %s', p_object,
                       CASE f.type
                           WHEN 'checkbox'      THEN format('%I', p_column)
                           WHEN 'multipicklist' THEN format('cardinality(%I) > 0', p_column)
                           ELSE format('%I IS NOT NULL', p_column)
                       END)
           INTO v_records;
    END IF;

    SELECT jsonb_build_object(
               'placed', EXISTS (SELECT 1 FROM crm.page_fields(l.page) AS x (name) WHERE x.name = p_column),
               'conditions', (SELECT count(*) FROM crm.page_condition_fields(l.page) AS x (name)
                               WHERE x.name = p_column))
      INTO v_layout
      FROM crm.record_layout l
     WHERE l.object_rel = p_object;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'object', c.relname, 'object_label', o.label, 'label', u.label,
                        'filter', u.in_filter, 'sort', u.in_sort, 'columns', u.in_columns, 'board', u.in_board)
                        ORDER BY o.label, lower(u.label)) FILTER (WHERE u.owner_id IS NULL), '[]'::jsonb),
           count(*) FILTER (WHERE u.owner_id IS NOT NULL)
      INTO v_views, v_personal
      FROM (SELECT v.id, v.object_rel, v.label, v.owner_id,
                   bool_or(EXISTS (
                       SELECT 1
                         FROM jsonb_array_elements(
                                  CASE WHEN jsonb_typeof(v.filter -> 'conditions') = 'array'
                                       THEN v.filter -> 'conditions' ELSE '[]'::jsonb END) AS e (c)
                        WHERE crm.path_matches(e.c ->> 'field', p.exact, p.prefix))) AS in_filter,
                   bool_or(crm.path_matches(ltrim(v.sort, '-'), p.exact, p.prefix)) AS in_sort,
                   bool_or(EXISTS (
                       SELECT 1 FROM unnest(v.columns) AS col
                        WHERE crm.path_matches(col, p.exact, p.prefix))) AS in_columns,
                   v.object_rel = p_object AND v.board IS DISTINCT FROM crm.board_without(v.board, p_column) AS in_board
              FROM crm.list_view v
              JOIN crm.field_paths(p_object, p_column) p ON p.view_rel = v.object_rel
             GROUP BY v.id) u
      JOIN crm.object_type o ON o.rel = u.object_rel
      JOIN pg_class c ON c.oid = o.rel
     WHERE u.in_filter OR u.in_sort OR u.in_columns OR u.in_board;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'id', t.id, 'object', c.relname, 'object_label', o.label, 'label', t.label)
                        ORDER BY o.label, lower(t.label)), '[]'::jsonb)
      INTO v_triggers
      FROM crm.record_trigger t
      JOIN crm.object_type o ON o.rel = t.object_rel
      JOIN pg_class c ON c.oid = o.rel
     WHERE t.source ~ ('\m' || p_column || '\M')
       AND (t.object_rel = p_object OR t.source ~ ('\m' || v_name || '\M'));

    -- Связанные списки с записями этого объекта на страницах других объектов.
    SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'object', c.relname, 'object_label', o.label,
                        'columns', coalesce(b.block -> 'columns', '[]'::jsonb) ? p_column,
                        'sort', ltrim(b.block ->> 'sort', '-') = p_column)
                        ORDER BY o.label, b.n), '[]'::jsonb)
      INTO v_lists
      FROM crm.record_layout l
      JOIN crm.object_type o ON o.rel = l.object_rel
      JOIN pg_class c ON c.oid = o.rel
     CROSS JOIN LATERAL crm.page_blocks(l.page) b
     WHERE b.block ->> 'type' = 'related_list'
       AND b.block ->> 'object' = v_name
       AND (coalesce(b.block -> 'columns', '[]'::jsonb) ? p_column OR ltrim(b.block ->> 'sort', '-') = p_column);

    RETURN jsonb_build_object(
        'records', v_records, 'blockers', to_jsonb(v_blockers), 'layout', v_layout,
        'views', v_views, 'personal_views', v_personal, 'triggers', v_triggers, 'related_lists', v_lists);
END;
$$;

-- ---------------------------------------------------------------------------
-- Номер задачи: T-000123
-- ---------------------------------------------------------------------------

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM crm.field WHERE object_rel = 'crm.task'::regclass AND column_name = 'number') THEN
        RAISE EXCEPTION 'tasks already have a field named "number": delete it or recreate it under another name, then update';
    END IF;
END;
$$;

SELECT crm.add_field('crm.task', 'number', 'text', 'Number', p_length => 40);
UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.task'::regclass AND column_name = 'number';
COMMENT ON COLUMN crm.task.number IS 'Номер задачи, T-000123. Ставит база при создании, не меняется.';

CREATE SEQUENCE crm.task_number_seq OWNED BY crm.task.number;

-- Прежние задачи — по порядку создания, вместе с лежащими в корзине. Это не правка: ни дата изменения, ни история не меняются.
ALTER TABLE crm.task DISABLE TRIGGER USER;
UPDATE crm.task t SET number = crm.format_auto_number('T-{000000}', n.n)
  FROM (SELECT id, row_number() OVER (ORDER BY created_date, id) AS n FROM crm.task) n
 WHERE n.id = t.id;
ALTER TABLE crm.task ENABLE TRIGGER USER;
SELECT setval('crm.task_number_seq', (SELECT count(*) FROM crm.task) + 1, false);

ALTER TABLE crm.task ADD CONSTRAINT task_number_key UNIQUE (number);

CREATE FUNCTION crm.tg_task_number() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.number := CASE TG_OP WHEN 'INSERT' THEN crm.format_auto_number('T-{000000}', nextval('crm.task_number_seq')) ELSE OLD.number END;
    RETURN NEW;
END;
$$;
CREATE TRIGGER task_number_new BEFORE INSERT ON crm.task FOR EACH ROW EXECUTE FUNCTION crm.tg_task_number();
CREATE TRIGGER task_number_kept BEFORE UPDATE ON crm.task FOR EACH ROW
    WHEN (NEW.number IS DISTINCT FROM OLD.number) EXECUTE FUNCTION crm.tg_task_number();

SELECT crm.set_field_searchable('crm.task', 'number', true);

-- Номер — как название: его видит каждая роль.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT id, 'crm.task'::regclass, 'number', false FROM crm.role
ON CONFLICT DO NOTHING;
