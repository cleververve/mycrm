-- 0018_related_lists.sql
-- Связанные списки на форме записи: какие показывать, в каком порядке, с какими
-- колонками, сортировкой, числом строк и при каких условиях.
--
-- Хранятся там же, где секции формы, — в crm.record_layout. related_lists:
--   [{"object", "field", "label", "columns", "sort", "rows", "visibility"}]
--   object, field — связь: поле дочернего объекта, ссылающееся на этот;
--   label        — заголовок списка; null — подпись дочернего объекта;
--   columns      — поля дочернего объекта по порядку; null — стандартный набор;
--   sort         — поле дочернего объекта, с минусом — по убыванию;
--   rows         — сколько записей показывать;
--   visibility   — условия по полям главной записи, как у секций; null — всегда.
-- NULL вместо списка — набор стандартный: все связи объекта. Пустой список —
-- связанных списков на форме нет.
--
-- Как и с полями формы, база сама следит за тем, чтобы настроенная форма не
-- отставала от схемы: новая связь встаёт в конец списка, удалённая связь и
-- удалённые поля из него пропадают. Остальное проверяет сервер при сохранении
-- (server/src/layouts.rs).

ALTER TABLE crm.record_layout
    ADD COLUMN related_lists jsonb
        CONSTRAINT record_layout_related_lists_check
            CHECK (related_lists IS NULL OR jsonb_typeof(related_lists) = 'array');

COMMENT ON COLUMN crm.record_layout.related_lists IS
    'Связанные списки под формой, по порядку; NULL — стандартный набор: все связи объекта.';

-- ---------------------------------------------------------------------------
-- Новая связь: её список встаёт в конец настроенных — иначе администратор,
-- добавив ссылку, не нашёл бы записей в карточке. У пользователя стандартных
-- связанных списков нет (на него ссылается владелец почти каждой записи),
-- поэтому и новые сами не появляются.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_relationship_join_layout() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_child text;
BEGIN
    SELECT relname INTO STRICT v_child FROM pg_class WHERE oid = NEW.child_rel;
    UPDATE crm.record_layout
       SET related_lists = related_lists || jsonb_build_array(jsonb_build_object(
               'object', v_child, 'field', NEW.column_name, 'label', NULL, 'columns', NULL,
               'sort', 'created_date', 'rows', 10, 'visibility', NULL))
     WHERE object_rel = NEW.parent_rel
       AND related_lists IS NOT NULL
       AND NOT jsonb_path_exists(
               related_lists, '$[*] ? (@.object == $object && @.field == $field)',
               jsonb_build_object('object', v_child, 'field', NEW.column_name));
    RETURN NULL;
END;
$$;

CREATE TRIGGER relationship_join_layout AFTER INSERT ON crm.relationship
    FOR EACH ROW WHEN (NEW.parent_rel <> 'crm.app_user'::regclass)
    EXECUTE FUNCTION crm.tg_relationship_join_layout();

-- ---------------------------------------------------------------------------
-- Удалённая связь (поле-ссылка или весь дочерний объект): её списка больше нет.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_relationship_leave_layout() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_child text;
BEGIN
    SELECT relname INTO v_child FROM pg_class WHERE oid = OLD.child_rel;
    UPDATE crm.record_layout
       SET related_lists = coalesce((
               SELECT jsonb_agg(e.item ORDER BY e.n)
                 FROM jsonb_array_elements(related_lists) WITH ORDINALITY AS e (item, n)
                WHERE NOT (e.item ->> 'object' = v_child AND e.item ->> 'field' = OLD.column_name)), '[]'::jsonb)
     WHERE object_rel = OLD.parent_rel
       AND related_lists IS NOT NULL
       AND jsonb_path_exists(
               related_lists, '$[*] ? (@.object == $object && @.field == $field)',
               jsonb_build_object('object', v_child, 'field', OLD.column_name));
    RETURN NULL;
END;
$$;

CREATE TRIGGER relationship_leave_layout AFTER DELETE ON crm.relationship
    FOR EACH ROW EXECUTE FUNCTION crm.tg_relationship_leave_layout();

-- ---------------------------------------------------------------------------
-- Удалённое поле. В списках с записями его объекта оно перестаёт быть колонкой
-- (не осталось ни одной — набор снова стандартный) и порядком (тогда — по дате
-- создания, как у стандартного списка). На форме своего объекта пропадают
-- условия видимости списков по этому полю; секции чистит crm.drop_field.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.related_lists_without_column(p_lists jsonb, p_object text, p_column text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(jsonb_agg(
               CASE WHEN e.item ->> 'object' = p_object THEN
                   e.item
                   || jsonb_build_object('columns',
                          CASE WHEN jsonb_typeof(e.item -> 'columns') = 'array' THEN
                              coalesce((SELECT jsonb_agg(c.name ORDER BY c.m)
                                          FROM jsonb_array_elements_text(e.item -> 'columns')
                                               WITH ORDINALITY AS c (name, m)
                                         WHERE c.name <> p_column), 'null'::jsonb)
                          ELSE 'null'::jsonb END)
                   || CASE WHEN ltrim(e.item ->> 'sort', '-') = p_column
                           THEN jsonb_build_object('sort', 'created_date') ELSE '{}'::jsonb END
               ELSE e.item END
               ORDER BY e.n), '[]'::jsonb)
      FROM jsonb_array_elements(p_lists) WITH ORDINALITY AS e (item, n)
$$;

CREATE FUNCTION crm.tg_field_leave_related_lists() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_object text;
BEGIN
    SELECT relname INTO v_object FROM pg_class WHERE oid = OLD.object_rel;
    UPDATE crm.record_layout
       SET related_lists = crm.related_lists_without_column(related_lists, v_object, OLD.column_name)
     WHERE related_lists IS NOT NULL
       AND jsonb_path_exists(related_lists, '$[*] ? (@.object == $object)',
                             jsonb_build_object('object', v_object));
    UPDATE crm.record_layout
       SET related_lists = (
               SELECT coalesce(jsonb_agg(
                          e.item || jsonb_build_object(
                              'visibility', crm.visibility_without(e.item -> 'visibility', OLD.column_name))
                          ORDER BY e.n), '[]'::jsonb)
                 FROM jsonb_array_elements(related_lists) WITH ORDINALITY AS e (item, n))
     WHERE object_rel = OLD.object_rel
       AND jsonb_path_exists(related_lists, '$[*].visibility.conditions[*] ? (@.field == $name)',
                             jsonb_build_object('name', OLD.column_name));
    RETURN NULL;
END;
$$;

CREATE TRIGGER field_leave_related_lists AFTER DELETE ON crm.field
    FOR EACH ROW EXECUTE FUNCTION crm.tg_field_leave_related_lists();

-- ---------------------------------------------------------------------------
-- Что затронет удаление поля: к прежнему (0017) добавились связанные списки.
-- В layout.conditions входят и условия видимости списков; related_lists —
-- списки на формах других объектов, где поле служит колонкой или порядком.
-- ---------------------------------------------------------------------------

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
    v_vars     jsonb := jsonb_build_object('name', p_column);
BEGIN
    SELECT * INTO STRICT f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
    SELECT relname INTO STRICT v_name FROM pg_class WHERE oid = p_object;

    IF f.is_custom AND NOT EXISTS (SELECT 1 FROM crm.rollup
                                    WHERE object_rel = p_object AND column_name = p_column) THEN
        EXECUTE format('SELECT count(*) FROM %s WHERE %s', p_object,
                       CASE f.type
                           WHEN 'checkbox'      THEN format('%I', p_column)
                           WHEN 'multipicklist' THEN format('cardinality(%I) > 0', p_column)
                           ELSE format('%I IS NOT NULL', p_column)
                       END)
           INTO v_records;
    END IF;

    SELECT jsonb_build_object(
               'placed', jsonb_path_exists(l.sections, '$[*].fields[*] ? (@.field == $name)', v_vars),
               'conditions',
                   (SELECT count(*) FROM jsonb_path_query(
                        l.sections, '$[*].visibility.conditions[*] ? (@.field == $name)', v_vars))
                   + (SELECT count(*) FROM jsonb_path_query(
                        l.sections, '$[*].fields[*].visibility.conditions[*] ? (@.field == $name)', v_vars))
                   + (SELECT count(*) FROM jsonb_path_query(
                        coalesce(l.related_lists, '[]'::jsonb),
                        '$[*].visibility.conditions[*] ? (@.field == $name)', v_vars)))
      INTO v_layout
      FROM crm.record_layout l
     WHERE l.object_rel = p_object;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'object', c.relname, 'object_label', o.label, 'label', u.label,
                        'filter', u.in_filter, 'sort', u.in_sort, 'columns', u.in_columns)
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
                        WHERE crm.path_matches(col, p.exact, p.prefix))) AS in_columns
              FROM crm.list_view v
              JOIN crm.field_paths(p_object, p_column) p ON p.view_rel = v.object_rel
             GROUP BY v.id) u
      JOIN crm.object_type o ON o.rel = u.object_rel
      JOIN pg_class c ON c.oid = o.rel
     WHERE u.in_filter OR u.in_sort OR u.in_columns;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'id', t.id, 'object', c.relname, 'object_label', o.label, 'label', t.label)
                        ORDER BY o.label, lower(t.label)), '[]'::jsonb)
      INTO v_triggers
      FROM crm.record_trigger t
      JOIN crm.object_type o ON o.rel = t.object_rel
      JOIN pg_class c ON c.oid = o.rel
     WHERE t.source ~ ('\m' || p_column || '\M')
       AND (t.object_rel = p_object OR t.source ~ ('\m' || v_name || '\M'));

    -- Связанные списки с записями этого объекта на формах других объектов.
    SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'object', c.relname, 'object_label', o.label,
                        'columns', coalesce(e.item -> 'columns', '[]'::jsonb) ? p_column,
                        'sort', ltrim(e.item ->> 'sort', '-') = p_column)
                        ORDER BY o.label, e.n), '[]'::jsonb)
      INTO v_lists
      FROM crm.record_layout l
      JOIN crm.object_type o ON o.rel = l.object_rel
      JOIN pg_class c ON c.oid = o.rel
     CROSS JOIN LATERAL jsonb_array_elements(coalesce(l.related_lists, '[]'::jsonb))
                        WITH ORDINALITY AS e (item, n)
     WHERE e.item ->> 'object' = v_name
       AND (coalesce(e.item -> 'columns', '[]'::jsonb) ? p_column OR ltrim(e.item ->> 'sort', '-') = p_column);

    RETURN jsonb_build_object(
        'records', v_records, 'blockers', to_jsonb(v_blockers), 'layout', v_layout,
        'views', v_views, 'personal_views', v_personal, 'triggers', v_triggers, 'related_lists', v_lists);
END;
$$;
