-- 0043_price_procedures.sql
-- Процедура расчёта (MC-32, docs/price-procedures.md): порядок шагов, по которым считается цена строки
-- квоты, хранится в данных. Считает сервер (server/src/quotes.rs).

-- Правила одного набора может вызвать отдельный шаг процедуры.
ALTER TABLE crm.price_rule ADD COLUMN rule_set text CONSTRAINT price_rule_set_check
    CHECK (btrim(rule_set) = rule_set AND char_length(rule_set) BETWEEN 1 AND 80);

CREATE TABLE crm.price_procedure (
    id          uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
    label       text    NOT NULL
        CONSTRAINT price_procedure_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    position    integer NOT NULL,
    is_active   boolean NOT NULL DEFAULT false,
    -- Действует для квот, которым не подошла ни одна другая. Её не правят, а копируют.
    is_standard boolean NOT NULL DEFAULT false,
    -- Условие на квоту в формате фильтра.
    condition   jsonb   NOT NULL DEFAULT '{"conditions": []}'
        CONSTRAINT price_procedure_condition_check CHECK (jsonb_typeof(condition -> 'conditions') = 'array'),
    -- [{"kind": "price" | "rules" | "manual_discount" | "term", "condition": …, настройки вида}, …]
    steps       jsonb   NOT NULL CONSTRAINT price_procedure_steps_check CHECK (jsonb_typeof(steps) = 'array'),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT price_procedure_standard_check
        CHECK (NOT is_standard OR (is_active AND jsonb_array_length(condition -> 'conditions') = 0))
);

COMMENT ON TABLE crm.price_procedure IS 'Процедуры расчёта цены: шаги по порядку; считает сервер.';

CREATE UNIQUE INDEX price_procedure_label_key ON crm.price_procedure (lower(label));
CREATE UNIQUE INDEX price_procedure_standard_key ON crm.price_procedure (is_standard) WHERE is_standard;

-- Поля, которые процедура называет в условиях: как crm.price_rule_field.
CREATE TABLE crm.price_procedure_field (
    procedure_id uuid     NOT NULL REFERENCES crm.price_procedure (id) ON DELETE CASCADE,
    used_rel     regclass NOT NULL,
    used_column  text     NOT NULL,
    PRIMARY KEY (procedure_id, used_rel, used_column),
    CONSTRAINT price_procedure_field_fkey
        FOREIGN KEY (used_rel, used_column) REFERENCES crm.field (object_rel, column_name)
);

CREATE INDEX price_procedure_field_used_idx ON crm.price_procedure_field (used_rel, used_column);

-- Стандартная процедура: тот же порядок, что был в коде.
INSERT INTO crm.price_procedure (label, position, is_active, is_standard, steps) VALUES
    ('Standard', 0, true, true,
     '[{"kind": "price", "from": ["list"]}, {"kind": "rules"}, {"kind": "manual_discount"}, {"kind": "term"}]');

-- 0042 + процедуры расчёта.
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

    SELECT v_blockers || coalesce(array_agg(
               format('formula field "%s" of %s uses it', ff.label, o.label) ORDER BY o.label, ff.label), '{}')
      INTO v_blockers
      FROM (SELECT DISTINCT object_rel, column_name FROM crm.formula_reference
             WHERE used_rel = p_object AND used_column = p_column) fr
      JOIN crm.field ff ON ff.object_rel = fr.object_rel AND ff.column_name = fr.column_name
      JOIN crm.object_type o ON o.rel = fr.object_rel;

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

    -- Правило цены называет поле в условии, таблице или формуле.
    SELECT v_blockers || coalesce(array_agg(format('price rule "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.price_rule r
     WHERE EXISTS (SELECT 1 FROM crm.price_rule_field u
                    WHERE u.rule_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('price procedure "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.price_procedure r
     WHERE EXISTS (SELECT 1 FROM crm.price_procedure_field u
                    WHERE u.procedure_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    IF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND sharing = 'private') THEN
        v_blockers := v_blockers || 'records of other users are private, and that needs an owner'::text;
    END IF;
    RETURN v_blockers;
END;
$$;
