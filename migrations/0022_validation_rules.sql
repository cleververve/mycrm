-- 0022_validation_rules.sql
-- Правила проверки (MC-6, docs/validation-rules.md): условие ошибки в формате
-- фильтра списка и сообщение. Здесь только хранение и защита полей, которые
-- правила упоминают; проверяет записи сервер (server/src/rules.rs).

CREATE TABLE crm.validation_rule (
    id          uuid     PRIMARY KEY DEFAULT gen_random_uuid(),
    object_rel  regclass NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    label       text     NOT NULL
        CONSTRAINT validation_rule_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    is_active   boolean  NOT NULL DEFAULT true,
    -- {"logic", "conditions"}: при каких значениях запись не сохраняется.
    condition   jsonb    NOT NULL
        CONSTRAINT validation_rule_condition_check CHECK (
            jsonb_typeof(condition -> 'conditions') = 'array'
            AND jsonb_array_length(condition -> 'conditions') > 0),
    message     text     NOT NULL
        CONSTRAINT validation_rule_message_check CHECK (btrim(message) <> '' AND char_length(message) <= 255),
    -- Поле объекта, у которого показать сообщение; NULL — над формой.
    error_field text,
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm.validation_rule IS 'Правила проверки записей объекта; проверяет сервер.';

CREATE UNIQUE INDEX validation_rule_label_key ON crm.validation_rule (object_rel, lower(label));

-- ---------------------------------------------------------------------------
-- Поле, которое упоминает правило, не удаляется: без условия правило поменяло
-- бы смысл (из «A и B» осталось бы «A»), а молча отключать его нельзя.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.field_blockers(p_object regclass, p_column text) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    f          crm.field;
    v_blockers text[] := '{}';
BEGIN
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;
    IF f.is_system THEN
        RETURN ARRAY['it is a system field'];
    ELSIF NOT f.is_custom THEN
        RETURN ARRAY['it is a standard field'];
    END IF;

    SELECT v_blockers || coalesce(array_agg(
               format('roll-up summary field "%s" of %s is calculated from it', rf.label, o.label)
               ORDER BY o.label, rf.label), '{}')
      INTO v_blockers
      FROM crm.rollup ru
      JOIN crm.field rf ON rf.object_rel = ru.object_rel AND rf.column_name = ru.column_name
      JOIN crm.object_type o ON o.rel = ru.object_rel
     WHERE ru.child_rel = p_object AND p_column IN (ru.summarized_column, ru.relationship_column);

    SELECT v_blockers || coalesce(array_agg(format('picklist "%s" depends on it', d.label) ORDER BY d.label), '{}')
      INTO v_blockers
      FROM crm.field d
     WHERE d.object_rel = p_object AND d.controlling_field = p_column;

    -- Условие по самому полю, по полю за ним (если это ссылка) или по нему через
    -- ссылку другого объекта; либо сообщение показывается у этого поля.
    SELECT v_blockers || coalesce(array_agg(
               format('validation rule "%s" of %s uses it', r.label, o.label) ORDER BY o.label, lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.validation_rule r
      JOIN crm.object_type o ON o.rel = r.object_rel
     WHERE (r.object_rel = p_object AND r.error_field = p_column)
        OR EXISTS (SELECT 1
                     FROM crm.field_paths(p_object, p_column) p,
                          jsonb_array_elements(r.condition -> 'conditions') AS e (c)
                    WHERE p.view_rel = r.object_rel
                      AND crm.path_matches(e.c ->> 'field', p.exact, p.prefix));

    IF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND sharing = 'private') THEN
        v_blockers := v_blockers || 'records of other users are private, and that needs an owner'::text;
    END IF;
    RETURN v_blockers;
END;
$$;
