-- 0102_server_debt.sql
-- MC-87: что уйдёт вместе с объектом — всё, что создавал человек; шаги цены — с кодом вида, а не только с подписью.

-- ---------------------------------------------------------------------------
-- Как в 0088, и настройки, которые появились позже 0017: отчёты, правила проверки, согласования, планы действий, виды активностей,
-- переводы. apps, dashboards, home_pages и related_forms остаются, но теряют вкладку, графики или связанный список.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.object_usage(p_object regclass) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_blockers text[] := crm.object_blockers(p_object);
    v_name     text;
    v_records  bigint;
    v_deleted  bigint;
BEGIN
    SELECT relname INTO STRICT v_name FROM pg_class WHERE oid = p_object;
    EXECUTE format('SELECT count(*) FILTER (WHERE NOT is_deleted), count(*) FILTER (WHERE is_deleted) FROM %s',
                   p_object)
       INTO v_records, v_deleted;
    RETURN jsonb_build_object(
        'records', v_records,
        'deleted_records', v_deleted,
        'blockers', to_jsonb(v_blockers),
        'fields', (SELECT count(*) FROM crm.field WHERE object_rel = p_object AND NOT is_system),
        'views', (SELECT count(*) FROM crm.list_view WHERE object_rel = p_object),
        'reports', (SELECT count(*) FROM crm.report WHERE object_rel = p_object),
        'validation_rules', (SELECT count(*) FROM crm.validation_rule WHERE object_rel = p_object),
        'approval_processes', (SELECT count(*) FROM crm.approval_process WHERE object_rel = p_object),
        'approval_requests', (SELECT count(*) FROM crm.approval_request WHERE object_rel = p_object AND status = 'pending'),
        'action_plan_templates', (SELECT count(*) FROM crm.action_plan_template WHERE object_rel = p_object),
        'action_plans', (SELECT count(*) FROM crm.action_plan WHERE object_rel = p_object AND status = 'active'),
        'activity_kinds', (SELECT count(*) FROM crm.activity_kind WHERE object_rel = p_object),
        'triggers', (SELECT count(*) FROM crm.record_trigger WHERE object_rel = p_object),
        'flows', (SELECT count(*) FROM crm.flow_subscription WHERE object_rel = p_object),
        -- Чьи переводы стирает tg_forget_translations (0089).
        'translations', (
            SELECT count(*) FROM crm.translation t
             WHERE (t.kind IN ('object', 'section') AND t.owner = v_name)
                OR (t.kind IN ('field', 'value') AND starts_with(t.owner, v_name || '.'))
                OR (t.kind = 'rule' AND t.owner IN (SELECT id::text FROM crm.validation_rule WHERE object_rel = p_object))
                OR (t.kind = 'activity' AND t.owner IN (SELECT key FROM crm.activity_kind WHERE object_rel = p_object))),
        'roles', (SELECT count(*) FROM crm.object_permission WHERE object_rel = p_object),
        'layout', EXISTS (SELECT 1 FROM crm.record_layout WHERE object_rel = p_object),
        'apps', (SELECT count(*) FROM crm.app
                  WHERE tabs @> jsonb_build_array(jsonb_build_object('type', 'object', 'name', v_name))),
        'dashboards', (SELECT count(DISTINCT i.dashboard_id)
                         FROM crm.dashboard_item i JOIN crm.report r ON r.id = i.report_id
                        WHERE r.object_rel = p_object),
        'home_pages', (SELECT count(*) FROM crm.home_page h
                        WHERE EXISTS (SELECT 1 FROM crm.report r
                                       WHERE r.object_rel = p_object AND position(r.id::text IN h.page::text) > 0)),
        -- Блоки, которые уберёт tg_relationship_leave_layout.
        'related_forms', (
            SELECT count(DISTINCT l.object_rel)
              FROM crm.relationship r
              JOIN crm.record_layout l ON l.object_rel = r.parent_rel AND l.object_rel <> p_object
             WHERE r.child_rel = p_object
               AND EXISTS (SELECT 1 FROM crm.page_blocks(l.page) b
                            WHERE crm.block_without_list(b.block, v_name, r.column_name) IS DISTINCT FROM b.block)),
        'mentions', (
            SELECT coalesce(jsonb_agg(jsonb_build_object(
                                'id', t.id, 'object', c.relname, 'object_label', o.label, 'label', t.label)
                                ORDER BY o.label, lower(t.label)), '[]'::jsonb)
              FROM crm.record_trigger t
              JOIN crm.object_type o ON o.rel = t.object_rel
              JOIN pg_class c ON c.oid = o.rel
             WHERE t.object_rel <> p_object AND t.source ~ ('\m' || v_name || '\M')));
END;
$$;

-- ---------------------------------------------------------------------------
-- Вид шага цены (docs/quotes.md): по нему сервер решает, кому шаг показать. У записанных шагов он — по подписи, какой её ставил сервер:
-- она с первой версии не менялась, а чего в этом списке нет, то подпись правила цены. Сами цены не трогаются.
-- ---------------------------------------------------------------------------

UPDATE crm.quote_line_pricing p
   SET steps = (
        SELECT jsonb_agg(s.step || jsonb_build_object('kind', CASE s.step ->> 'label'
                   WHEN 'List price' THEN 'list'
                   WHEN 'Contracted price' THEN 'contracted'
                   WHEN 'Subscription price' THEN 'subscription'
                   WHEN 'First purchase price' THEN 'first_purchase'
                   WHEN 'Manual discount' THEN 'manual_discount'
                   WHEN 'Quote discount' THEN 'quote_discount'
                   WHEN 'Group discount' THEN 'group_discount'
                   WHEN 'Lowest price' THEN 'floor'
                   WHEN 'Added units only' THEN 'added_units'
                   WHEN 'Included in the bundle price' THEN 'included'
                   ELSE 'rule' END) ORDER BY s.n)
          FROM jsonb_array_elements(p.steps) WITH ORDINALITY AS s (step, n))
 WHERE p.steps <> '[]';
