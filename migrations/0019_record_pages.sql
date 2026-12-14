-- 0019_record_pages.sql
-- Страница формы записи: шаблон раскладки и блоки по областям — секции,
-- связанные списки и наборы вкладок (контракт — docs/record-page-tabs.md).
--
-- Вместо секций (0016) и связанных списков (0018) crm.record_layout хранит
-- одну колонку page:
--   {"template": "one_column" | "main_side" | "header_main_side" | "header_two_columns",
--    "regions": {"header": [блок], "main": [блок], "side": [блок]}}
-- В regions — ровно области шаблона. Блок:
--   {"type": "section", "label", "columns", "visibility", "fields": [{"field", "visibility"}]}
--   {"type": "related_list", "object", "field", "label", "columns", "sort", "rows", "visibility"}
--   {"type": "tabs", "default", "tabs": [{"id", "label", "visibility", "blocks": [секция | список]}]}
-- Что блоки годятся, проверяет сервер при сохранении (server/src/layouts.rs).
--
-- Как и прежде, база сама держит настроенную страницу в согласии со схемой:
-- новое поле встаёт в первую секцию, новая связь — к последнему списку,
-- удалённые поля и связи пропадают, а опустевшие вкладки и наборы — следом.
--
-- Порядок обхода страницы — header, main, side; в области блоки по порядку; в
-- наборе вкладки по порядку, во вкладке блоки по порядку. «Первая секция» и
-- «последний список» — в этом порядке.

-- ---------------------------------------------------------------------------
-- Обход и преобразование страницы.
-- ---------------------------------------------------------------------------

-- Все блоки страницы в порядке обхода, и наборы вкладок, и блоки внутри них
-- (набор идёт перед своими блоками). container — путь к массиву, где лежит
-- блок, path — путь к самому блоку; оба годятся для jsonb_set и #>.
CREATE FUNCTION crm.page_blocks(p_page jsonb)
RETURNS TABLE (n bigint, container text[], path text[], block jsonb)
LANGUAGE sql IMMUTABLE AS $$
    WITH top AS (
        SELECT r.ord, r.name, b.i, b.block
          FROM unnest(ARRAY['header', 'main', 'side']) WITH ORDINALITY AS r (name, ord)
         CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN jsonb_typeof(p_page #> ARRAY['regions', r.name]) = 'array'
                        THEN p_page #> ARRAY['regions', r.name] ELSE '[]'::jsonb END)
                   WITH ORDINALITY AS b (block, i)
    ), everything AS (
        SELECT t.ord, t.i, 0::bigint AS j, 0::bigint AS k,
               ARRAY['regions', t.name] AS container,
               ARRAY['regions', t.name, (t.i - 1)::text] AS path,
               t.block
          FROM top t
        UNION ALL
        SELECT t.ord, t.i, x.j, y.k,
               ARRAY['regions', t.name, (t.i - 1)::text, 'tabs', (x.j - 1)::text, 'blocks'],
               ARRAY['regions', t.name, (t.i - 1)::text, 'tabs', (x.j - 1)::text, 'blocks', (y.k - 1)::text],
               y.block
          FROM top t
         CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN t.block ->> 'type' = 'tabs' AND jsonb_typeof(t.block -> 'tabs') = 'array'
                        THEN t.block -> 'tabs' ELSE '[]'::jsonb END)
                   WITH ORDINALITY AS x (tab, j)
         CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN jsonb_typeof(x.tab -> 'blocks') = 'array' THEN x.tab -> 'blocks' ELSE '[]'::jsonb END)
                   WITH ORDINALITY AS y (block, k)
    )
    SELECT row_number() OVER (ORDER BY e.ord, e.i, e.j, e.k), e.container, e.path, e.block
      FROM everything e
     ORDER BY 1
$$;

-- Вкладки всех наборов страницы в порядке обхода.
CREATE FUNCTION crm.page_tabs(p_page jsonb) RETURNS TABLE (n bigint, tab jsonb)
LANGUAGE sql IMMUTABLE AS $$
    SELECT row_number() OVER (ORDER BY b.n, t.j), t.tab
      FROM crm.page_blocks(p_page) b
     CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN b.block ->> 'type' = 'tabs' AND jsonb_typeof(b.block -> 'tabs') = 'array'
                    THEN b.block -> 'tabs' ELSE '[]'::jsonb END)
               WITH ORDINALITY AS t (tab, j)
     ORDER BY 1
$$;

-- Поля, стоящие в секциях страницы.
CREATE FUNCTION crm.page_fields(p_page jsonb) RETURNS SETOF text
LANGUAGE sql IMMUTABLE AS $$
    SELECT f ->> 'field'
      FROM crm.page_blocks(p_page) b
     CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN b.block ->> 'type' = 'section' AND jsonb_typeof(b.block -> 'fields') = 'array'
                    THEN b.block -> 'fields' ELSE '[]'::jsonb END) AS f
$$;

-- Поля, по которым есть условия видимости на странице: у секций, полей,
-- списков и вкладок; по одной строке на условие.
CREATE FUNCTION crm.page_condition_fields(p_page jsonb) RETURNS SETOF text
LANGUAGE sql IMMUTABLE AS $$
    WITH visibility AS (
        SELECT b.block -> 'visibility' AS v
          FROM crm.page_blocks(p_page) b
         WHERE b.block ->> 'type' IN ('section', 'related_list')
        UNION ALL
        SELECT f -> 'visibility'
          FROM crm.page_blocks(p_page) b
         CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN b.block ->> 'type' = 'section' AND jsonb_typeof(b.block -> 'fields') = 'array'
                        THEN b.block -> 'fields' ELSE '[]'::jsonb END) AS f
        UNION ALL
        SELECT t.tab -> 'visibility' FROM crm.page_tabs(p_page) t
    )
    SELECT c ->> 'field'
      FROM visibility
     CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(v -> 'conditions') = 'array' THEN v -> 'conditions' ELSE '[]'::jsonb END) AS c
$$;

-- Страница, где к каждой секции, списку и вкладке применено p_fn(блок, p_a, p_b).
-- p_fn возвращает блок (или вкладку) как есть, изменённым или NULL — убрать.
-- Вкладка, оставшаяся без блоков, пропадает; набор, оставшийся без вкладок, —
-- тоже; default, указывавший на пропавшую вкладку, становится null.
CREATE FUNCTION crm.page_map(p_page jsonb, p_fn regproc, p_a text, p_b text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_call    text := format('SELECT %s($1, $2, $3)', p_fn);
    v_regions jsonb := '{}';
    v_region  record;
    v_blocks  jsonb;
    v_block   jsonb;
    v_tabs    jsonb;
    v_tab     jsonb;
    v_inner   jsonb;
    v_item    jsonb;
BEGIN
    IF jsonb_typeof(p_page -> 'regions') IS DISTINCT FROM 'object' THEN
        RETURN p_page;
    END IF;
    FOR v_region IN SELECT key, value FROM jsonb_each(p_page -> 'regions') LOOP
        IF jsonb_typeof(v_region.value) <> 'array' THEN
            v_regions := v_regions || jsonb_build_object(v_region.key, v_region.value);
            CONTINUE;
        END IF;
        v_blocks := '[]';
        FOR v_block IN SELECT e.value FROM jsonb_array_elements(v_region.value) WITH ORDINALITY AS e (value, n)
                        ORDER BY e.n LOOP
            IF v_block ->> 'type' = 'tabs' THEN
                v_tabs := '[]';
                FOR v_tab IN SELECT e.value
                               FROM jsonb_array_elements(
                                        CASE WHEN jsonb_typeof(v_block -> 'tabs') = 'array'
                                             THEN v_block -> 'tabs' ELSE '[]'::jsonb END)
                                    WITH ORDINALITY AS e (value, n)
                              ORDER BY e.n LOOP
                    v_inner := '[]';
                    FOR v_item IN SELECT e.value
                                    FROM jsonb_array_elements(
                                             CASE WHEN jsonb_typeof(v_tab -> 'blocks') = 'array'
                                                  THEN v_tab -> 'blocks' ELSE '[]'::jsonb END)
                                         WITH ORDINALITY AS e (value, n)
                                   ORDER BY e.n LOOP
                        EXECUTE v_call INTO v_item USING v_item, p_a, p_b;
                        IF v_item IS NOT NULL THEN
                            v_inner := v_inner || jsonb_build_array(v_item);
                        END IF;
                    END LOOP;
                    EXECUTE v_call INTO v_tab USING v_tab, p_a, p_b;
                    IF v_tab IS NOT NULL AND jsonb_array_length(v_inner) > 0 THEN
                        v_tabs := v_tabs || jsonb_build_array(v_tab || jsonb_build_object('blocks', v_inner));
                    END IF;
                END LOOP;
                IF jsonb_array_length(v_tabs) > 0 THEN
                    v_blocks := v_blocks || jsonb_build_array(v_block || jsonb_build_object(
                        'tabs', v_tabs,
                        'default', CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(v_tabs) AS t
                                                     WHERE t ->> 'id' = v_block ->> 'default')
                                        THEN v_block -> 'default' ELSE 'null'::jsonb END));
                END IF;
            ELSE
                EXECUTE v_call INTO v_block USING v_block, p_a, p_b;
                IF v_block IS NOT NULL THEN
                    v_blocks := v_blocks || jsonb_build_array(v_block);
                END IF;
            END IF;
        END LOOP;
        v_regions := v_regions || jsonb_build_object(v_region.key, v_blocks);
    END LOOP;
    RETURN p_page || jsonb_build_object('regions', v_regions);
END;
$$;

-- Для crm.page_map: без списка связи p_object.p_field.
CREATE FUNCTION crm.block_without_list(p_block jsonb, p_object text, p_field text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_block ->> 'type' = 'related_list'
                 AND p_block ->> 'object' = p_object AND p_block ->> 'field' = p_field
                THEN NULL ELSE p_block END
$$;

-- Для crm.page_map: поле p_column своего объекта больше не стоит в секции и не
-- участвует в условиях видимости секции, поля, списка или вкладки.
CREATE FUNCTION crm.block_without_field(p_block jsonb, p_column text, p_unused text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_block ->> 'type' = 'section'
                THEN crm.sections_without(jsonb_build_array(p_block), p_column) -> 0
                ELSE p_block || jsonb_build_object('visibility', crm.visibility_without(p_block -> 'visibility', p_column))
           END
$$;

-- Для crm.page_map: в списках с записями объекта p_object поле p_column
-- перестаёт быть колонкой (не осталось ни одной — колонки стандартные) и
-- порядком (тогда — по дате создания, как у стандартного списка).
CREATE FUNCTION crm.block_without_column(p_block jsonb, p_object text, p_column text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_block ->> 'type' = 'related_list' AND p_block ->> 'object' = p_object THEN
               p_block
               || jsonb_build_object('columns',
                      CASE WHEN jsonb_typeof(p_block -> 'columns') = 'array' THEN
                          coalesce((SELECT jsonb_agg(c.name ORDER BY c.m)
                                      FROM jsonb_array_elements_text(p_block -> 'columns') WITH ORDINALITY AS c (name, m)
                                     WHERE c.name <> p_column), 'null'::jsonb)
                      ELSE 'null'::jsonb END)
               || CASE WHEN ltrim(p_block ->> 'sort', '-') = p_column
                       THEN jsonb_build_object('sort', 'created_date') ELSE '{}'::jsonb END
           ELSE p_block END
$$;

-- ---------------------------------------------------------------------------
-- Перенос настроенных форм: секции — на вкладку Details, списки — на вкладку
-- Related одного набора вкладок; стандартный набор списков (NULL) раскрывается
-- в явный — все связи объекта в том порядке, в каком их показывал клиент
-- (child_relationships в server/src/meta.rs). У пользователя стандартных
-- списков нет. Нет списков — нет и вкладки Related.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.record_layout ADD COLUMN page jsonb;

UPDATE crm.record_layout l
   SET page = jsonb_build_object(
           'template', 'one_column',
           'regions', jsonb_build_object('main', jsonb_build_array(jsonb_build_object(
               'type', 'tabs',
               'default', 'details',
               'tabs', jsonb_build_array(jsonb_build_object(
                           'id', 'details', 'label', 'Details', 'visibility', NULL,
                           'blocks', (SELECT jsonb_agg('{"type": "section"}'::jsonb || s.section ORDER BY s.n)
                                        FROM jsonb_array_elements(l.sections) WITH ORDINALITY AS s (section, n))))
                       || CASE WHEN jsonb_array_length(lists.blocks) > 0 THEN jsonb_build_array(jsonb_build_object(
                              'id', 'related', 'label', 'Related', 'visibility', NULL, 'blocks', lists.blocks))
                          ELSE '[]'::jsonb END))))
  FROM crm.record_layout x
 CROSS JOIN LATERAL (
       SELECT CASE WHEN x.related_lists IS NOT NULL THEN
                  coalesce((SELECT jsonb_agg('{"type": "related_list"}'::jsonb || e.item ORDER BY e.n)
                              FROM jsonb_array_elements(x.related_lists) WITH ORDINALITY AS e (item, n)), '[]'::jsonb)
              WHEN x.object_rel = 'crm.app_user'::regclass THEN '[]'::jsonb
              ELSE coalesce((SELECT jsonb_agg(jsonb_build_object(
                                        'type', 'related_list', 'object', cc.relname, 'field', rl.column_name,
                                        'label', NULL, 'columns', NULL, 'sort', 'created_date', 'rows', 10,
                                        'visibility', NULL)
                                        ORDER BY cc.relname, rl.column_name)
                               FROM crm.relationship rl
                               JOIN pg_class cc ON cc.oid = rl.child_rel
                              WHERE rl.parent_rel = x.object_rel), '[]'::jsonb)
              END AS blocks) AS lists
 WHERE x.object_rel = l.object_rel;

ALTER TABLE crm.record_layout
    ALTER COLUMN page SET NOT NULL,
    ADD CONSTRAINT record_layout_page_check CHECK (jsonb_typeof(page) = 'object'),
    DROP COLUMN sections,
    DROP COLUMN related_lists;

COMMENT ON TABLE crm.record_layout IS
    'Настроенные формы записей: шаблон страницы, секции, связанные списки, вкладки, условия видимости.';
COMMENT ON COLUMN crm.record_layout.page IS
    'Страница формы: {"template", "regions": {область: [блок]}}; блоки — секции, связанные списки, наборы вкладок.';

-- ---------------------------------------------------------------------------
-- Новое поле встаёт в конец первой при обходе секции — туда же, где оказалось
-- бы в стандартной форме. Секций нет — поле на страницу не попадает (редактор
-- предупредит, что его нет на форме).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_field_join_layout() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_page   jsonb;
    v_path   text[];
    v_fields jsonb;
BEGIN
    SELECT page INTO v_page FROM crm.record_layout WHERE object_rel = NEW.object_rel FOR UPDATE;
    IF NOT FOUND OR NEW.column_name IN (SELECT crm.page_fields(v_page)) THEN
        RETURN NULL;
    END IF;
    SELECT b.path || 'fields'::text INTO v_path
      FROM crm.page_blocks(v_page) b
     WHERE b.block ->> 'type' = 'section'
     ORDER BY b.n
     LIMIT 1;
    IF v_path IS NULL THEN
        RETURN NULL;
    END IF;
    v_fields := CASE WHEN jsonb_typeof(v_page #> v_path) = 'array' THEN v_page #> v_path ELSE '[]'::jsonb END;
    UPDATE crm.record_layout
       SET page = jsonb_set(page, v_path, v_fields || jsonb_build_array(
                      jsonb_build_object('field', NEW.column_name, 'visibility', NULL)))
     WHERE object_rel = NEW.object_rel;
    RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Новая связь: её список встаёт в конец того контейнера (области или вкладки),
-- где лежит последний при обходе список. Списков нет — в первый набор вкладок
-- добавляется вкладка Related (id related, занят — related-2, related-3…);
-- наборов нет — список в конец main. Форме пользователя списки сами не
-- добавляются (условие триггера из 0018).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_relationship_join_layout() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_child text;
    v_list  jsonb;
    v_page  jsonb;
    v_path  text[];
    v_ids   text[];
    v_id    text := 'related';
    v_n     integer := 1;
BEGIN
    SELECT relname INTO STRICT v_child FROM pg_class WHERE oid = NEW.child_rel;
    SELECT page INTO v_page FROM crm.record_layout WHERE object_rel = NEW.parent_rel FOR UPDATE;
    IF NOT FOUND OR EXISTS (SELECT 1 FROM crm.page_blocks(v_page) b
                             WHERE b.block ->> 'type' = 'related_list'
                               AND b.block ->> 'object' = v_child AND b.block ->> 'field' = NEW.column_name) THEN
        RETURN NULL;
    END IF;
    v_list := jsonb_build_object(
        'type', 'related_list', 'object', v_child, 'field', NEW.column_name, 'label', NULL, 'columns', NULL,
        'sort', 'created_date', 'rows', 10, 'visibility', NULL);

    SELECT b.container INTO v_path
      FROM crm.page_blocks(v_page) b
     WHERE b.block ->> 'type' = 'related_list'
     ORDER BY b.n DESC
     LIMIT 1;
    IF v_path IS NOT NULL THEN
        v_page := jsonb_set(v_page, v_path, (v_page #> v_path) || jsonb_build_array(v_list));
    ELSE
        SELECT b.path || 'tabs'::text INTO v_path
          FROM crm.page_blocks(v_page) b
         WHERE b.block ->> 'type' = 'tabs' AND jsonb_typeof(b.block -> 'tabs') = 'array'
         ORDER BY b.n
         LIMIT 1;
        IF v_path IS NOT NULL THEN
            SELECT array_agg(t.tab ->> 'id') INTO v_ids FROM crm.page_tabs(v_page) t;
            WHILE v_id = ANY (v_ids) LOOP
                v_n := v_n + 1;
                v_id := 'related-' || v_n;
            END LOOP;
            v_page := jsonb_set(v_page, v_path, (v_page #> v_path) || jsonb_build_array(jsonb_build_object(
                          'id', v_id, 'label', 'Related', 'visibility', NULL, 'blocks', jsonb_build_array(v_list))));
        ELSE
            v_page := v_page || jsonb_build_object('regions',
                          coalesce(v_page -> 'regions', '{}'::jsonb) || jsonb_build_object('main',
                              CASE WHEN jsonb_typeof(v_page #> '{regions,main}') = 'array'
                                   THEN v_page #> '{regions,main}' ELSE '[]'::jsonb END
                              || jsonb_build_array(v_list)));
        END IF;
    END IF;
    UPDATE crm.record_layout SET page = v_page WHERE object_rel = NEW.parent_rel;
    RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Удалённая связь (поле-ссылка или весь дочерний объект): её списка больше нет;
-- опустевшие вкладки и наборы уходят следом.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_relationship_leave_layout() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_child text;
BEGIN
    SELECT relname INTO v_child FROM pg_class WHERE oid = OLD.child_rel;
    UPDATE crm.record_layout
       SET page = crm.page_map(page, 'crm.block_without_list', v_child, OLD.column_name)
     WHERE object_rel = OLD.parent_rel
       AND EXISTS (SELECT 1 FROM crm.page_blocks(page) b
                    WHERE b.block ->> 'type' = 'related_list'
                      AND b.block ->> 'object' = v_child AND b.block ->> 'field' = OLD.column_name);
    RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Удалённое поле. В списках с записями его объекта на всех страницах оно
-- перестаёт быть колонкой и порядком. Страницу своего объекта (секции и все
-- условия видимости) чистит crm.drop_field.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_field_leave_related_lists() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_object text;
BEGIN
    SELECT relname INTO v_object FROM pg_class WHERE oid = OLD.object_rel;
    UPDATE crm.record_layout
       SET page = crm.page_map(page, 'crm.block_without_column', v_object, OLD.column_name)
     WHERE EXISTS (SELECT 1 FROM crm.page_blocks(page) b
                    WHERE b.block ->> 'type' = 'related_list' AND b.block ->> 'object' = v_object);
    RETURN NULL;
END;
$$;

DROP FUNCTION crm.related_lists_without_column(jsonb, text, text);

-- ---------------------------------------------------------------------------
-- Удаление поля: как в 0017, только форма теперь — страница. Поле пропадает из
-- секций и из условий видимости секций, полей, списков и вкладок.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.drop_field(p_object regclass, p_column text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_blockers text[];
    v_schema   text;
    v_table    text;
    v_type     text;
    r          record;
BEGIN
    -- Сразу та блокировка, которую всё равно возьмёт DROP COLUMN: два удаления
    -- подряд не встанут друг другу поперёк.
    EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', p_object);
    v_blockers := crm.field_blockers(p_object, p_column);
    IF cardinality(v_blockers) > 0 THEN
        RAISE EXCEPTION 'field "%" cannot be deleted: %',
            (SELECT label FROM crm.field WHERE object_rel = p_object AND column_name = p_column),
            array_to_string(v_blockers, '; ');
    END IF;
    SELECT n.nspname, c.relname INTO STRICT v_schema, v_table
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_object;

    -- Представления списков и форма перестают упоминать поле. По одному имени за
    -- раз: у объекта, ссылающегося на себя, их несколько.
    FOR r IN SELECT * FROM crm.field_paths(p_object, p_column) LOOP
        UPDATE crm.list_view v
           SET filter  = crm.filter_without(v.filter, r.exact, r.prefix),
               sort    = CASE WHEN crm.path_matches(ltrim(v.sort, '-'), r.exact, r.prefix) THEN 'name' ELSE v.sort END,
               -- Не осталось ни одной колонки — стандартный набор.
               columns = (SELECT array_agg(x.col ORDER BY x.n)
                            FROM unnest(v.columns) WITH ORDINALITY AS x (col, n)
                           WHERE NOT crm.path_matches(x.col, r.exact, r.prefix))
         WHERE v.object_rel = r.view_rel;
    END LOOP;
    UPDATE crm.record_layout
       SET page = crm.page_map(page, 'crm.block_without_field', p_column)
     WHERE object_rel = p_object;

    SELECT type INTO v_type FROM crm.relationship WHERE child_rel = p_object AND column_name = p_column;
    IF v_type = 'masterdetail' THEN
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', 'master_' || p_column, p_object);
        -- Записи, ушедшие в корзину вслед за этой главной, больше с ней не связаны.
        -- У объекта-связки они теперь ждут другую главную запись, если та тоже в
        -- корзине; остальные остаются в корзине сами по себе.
        FOR r IN SELECT column_name, parent_rel
                   FROM crm.relationship
                  WHERE child_rel = p_object AND type = 'masterdetail' AND column_name <> p_column
        LOOP
            EXECUTE format(
                'UPDATE crm.cascade_delete x SET master_id = c.%2$I
                   FROM %1$s c JOIN %3$s p ON p.id = c.%2$I
                  WHERE x.record_id = c.id AND x.master_id = c.%4$I AND p.is_deleted',
                p_object, r.column_name, r.parent_rel, p_column);
        END LOOP;
        EXECUTE format('DELETE FROM crm.cascade_delete x USING %s c
                         WHERE x.record_id = c.id AND x.master_id = c.%I', p_object, p_column);
    END IF;
    DELETE FROM crm.relationship WHERE child_rel = p_object AND column_name = p_column;

    -- Представление объекта держит колонку; ограничения и индексы уходят с ней.
    EXECUTE format('DROP VIEW IF EXISTS %I.%I', v_schema, 'v_' || v_table);
    EXECUTE format('ALTER TABLE %s DROP COLUMN %I', p_object, p_column);
    PERFORM crm.refresh_object_view(p_object);

    -- Значения пиклиста и описание сводного поля удаляются следом.
    DELETE FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
END;
$$;

-- ---------------------------------------------------------------------------
-- Что затронет удаление поля: формат ответа прежний (0018). layout.placed —
-- поле стоит в секции страницы; layout.conditions — условия видимости по нему
-- у секций, полей, списков и вкладок; related_lists — списки с записями этого
-- объекта на страницах других объектов, где поле служит колонкой или порядком.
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
               'placed', EXISTS (SELECT 1 FROM crm.page_fields(l.page) AS x (name) WHERE x.name = p_column),
               'conditions', (SELECT count(*) FROM crm.page_condition_fields(l.page) AS x (name)
                               WHERE x.name = p_column))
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
