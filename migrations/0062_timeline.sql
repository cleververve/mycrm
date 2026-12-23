-- 0062_timeline.sql
-- Activity Timeline (MC-42, docs/activities.md): блок страницы {"type": "timeline", "label", "rollup", "visibility"} и
-- фильтр ленты, который пользователь сохранил для записей объекта. rollup — подчинённые записи, чьи активности
-- лента собирает: [{"object", "field"}], null — стандартный набор.

CREATE TABLE crm.timeline_filter (
    user_id    crm.record_id NOT NULL REFERENCES crm.app_user (id) ON DELETE CASCADE,
    object_rel regclass      NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    filter     jsonb         NOT NULL CONSTRAINT timeline_filter_check CHECK (jsonb_typeof(filter) = 'object'),
    PRIMARY KEY (user_id, object_rel)
);

CREATE INDEX timeline_filter_object_idx ON crm.timeline_filter (object_rel);

COMMENT ON TABLE crm.timeline_filter IS 'Фильтр Activity Timeline, сохранённый пользователем для записей объекта (docs/activities.md).';

COMMENT ON COLUMN crm.record_layout.page IS
    'Страница формы: {"template", "regions": {область: [блок]}}; блоки — секции, связанные списки, History, Activity Timeline, наборы вкладок.';

-- Как в 0023, и с условиями блока Activity Timeline.
CREATE OR REPLACE FUNCTION crm.page_condition_fields(p_page jsonb) RETURNS SETOF text
LANGUAGE sql IMMUTABLE AS $$
    WITH visibility AS (
        SELECT b.block -> 'visibility' AS v
          FROM crm.page_blocks(p_page) b
         WHERE b.block ->> 'type' IN ('section', 'related_list', 'history', 'timeline')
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

-- Для crm.page_map, как в 0019: без списка связи p_object.p_field; лента по этой связи больше не собирает.
CREATE OR REPLACE FUNCTION crm.block_without_list(p_block jsonb, p_object text, p_field text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_block ->> 'type' = 'related_list'
                 AND p_block ->> 'object' = p_object AND p_block ->> 'field' = p_field
                THEN NULL
                WHEN p_block ->> 'type' = 'timeline' AND jsonb_typeof(p_block -> 'rollup') = 'array'
                THEN p_block || jsonb_build_object('rollup', coalesce((
                         SELECT jsonb_agg(e.item ORDER BY e.n)
                           FROM jsonb_array_elements(p_block -> 'rollup') WITH ORDINALITY AS e (item, n)
                          WHERE NOT (e.item ->> 'object' = p_object AND e.item ->> 'field' = p_field)), '[]'::jsonb))
                ELSE p_block END
$$;

-- Как в 0019, и для лент, которые собирают по этой связи.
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
                    WHERE crm.block_without_list(b.block, v_child, OLD.column_name) IS DISTINCT FROM b.block);
    RETURN NULL;
END;
$$;
