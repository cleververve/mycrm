-- 0052_config_rules.sql
-- Правила состава (MC-36, docs/config-rules.md): правила, их таблицы, что они нашли в квоте и какие строки добавили. Выполняет
-- сервер (server/src/configurator.rs).

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(format('field %s of %s', f.column_name, f.object_rel), ', ') INTO v_taken FROM crm.field f
     WHERE f.object_rel IN ('crm.quote'::regclass, 'crm.quote_line'::regclass) AND f.column_name = 'rule_error';
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'configuration rules need names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Правило; что значат поля — docs/config-rules.md
-- ---------------------------------------------------------------------------

CREATE TABLE crm.config_rule (
    id          uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
    label       text    NOT NULL
        CONSTRAINT config_rule_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    position    integer NOT NULL,
    is_active   boolean NOT NULL DEFAULT false,
    valid_from  date,
    valid_to    date,
    scope       text    NOT NULL CONSTRAINT config_rule_scope_check CHECK (scope IN ('line', 'quote')),
    condition   jsonb   NOT NULL
        CONSTRAINT config_rule_condition_check CHECK (jsonb_typeof(condition -> 'conditions') = 'array'),
    counts      jsonb   NOT NULL DEFAULT '[]' CONSTRAINT config_rule_counts_check CHECK (jsonb_typeof(counts) = 'array'),
    action      jsonb   NOT NULL CONSTRAINT config_rule_action_check
        CHECK (action ->> 'kind' IN ('require', 'forbid', 'limit', 'hide', 'allow', 'set', 'message')),
    message     text    CONSTRAINT config_rule_message_check CHECK (btrim(message) = message AND char_length(message) BETWEEN 1 AND 255),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT config_rule_dates_check CHECK (valid_to >= valid_from)
);

COMMENT ON TABLE crm.config_rule IS 'Правила состава квоты: потребовать, запретить, ограничить, подставить, сообщить.';

CREATE UNIQUE INDEX config_rule_label_key ON crm.config_rule (lower(label));

-- Таблица правила. Пустой ключ — «любое»; значение — только у действия set.
CREATE TABLE crm.config_rule_row (
    rule_id  uuid NOT NULL REFERENCES crm.config_rule (id) ON DELETE CASCADE,
    key1     text COLLATE "C" NOT NULL DEFAULT '',
    key2     text COLLATE "C" NOT NULL DEFAULT '',
    key3     text COLLATE "C" NOT NULL DEFAULT '',
    key4     text COLLATE "C" NOT NULL DEFAULT '',
    value    text,
    PRIMARY KEY (rule_id, key1, key2, key3, key4)
);

COMMENT ON TABLE crm.config_rule_row IS 'Строки таблицы правила состава: ключи и, если правило ставит значение, само значение.';

-- Поля, которые правило называет: такое поле не удалить, а его правка в шапке запускает правила.
CREATE TABLE crm.config_rule_field (
    rule_id     uuid     NOT NULL REFERENCES crm.config_rule (id) ON DELETE CASCADE,
    used_rel    regclass NOT NULL,
    used_column text     NOT NULL,
    PRIMARY KEY (rule_id, used_rel, used_column),
    CONSTRAINT config_rule_field_fkey
        FOREIGN KEY (used_rel, used_column) REFERENCES crm.field (object_rel, column_name)
);

CREATE INDEX config_rule_field_used_idx ON crm.config_rule_field (used_rel, used_column);

-- Условие о составе есть и у правил цены.
ALTER TABLE crm.price_rule ADD COLUMN counts jsonb NOT NULL DEFAULT '[]'
    CONSTRAINT price_rule_counts_check CHECK (jsonb_typeof(counts) = 'array');

-- ---------------------------------------------------------------------------
-- Что правила сделали с квотой
-- ---------------------------------------------------------------------------

-- Последний итог: сообщения, доступные значения, скрытые атрибуты, недоступные продукты.
CREATE TABLE crm.quote_configuration (
    quote_id crm.record_id PRIMARY KEY REFERENCES crm.quote (id) ON DELETE CASCADE,
    result   jsonb NOT NULL
);

COMMENT ON TABLE crm.quote_configuration IS 'Что правила состава нашли в квоте при последней её правке.';

-- Правило сработало на месте anchor (Id строки, под которой стоит добавленная, или пусто) и второй раз не добавляет и не
-- предлагает, пока условие не снимут. made — какой строку сделало правило: отличается — её правил человек.
CREATE TABLE crm.quote_rule_state (
    quote_id crm.record_id NOT NULL REFERENCES crm.quote (id) ON DELETE CASCADE,
    rule_id  uuid          NOT NULL REFERENCES crm.config_rule (id) ON DELETE CASCADE,
    anchor   text          NOT NULL DEFAULT '',
    line_id  crm.record_id REFERENCES crm.quote_line (id) ON DELETE SET NULL,
    made     jsonb
);

-- На одном месте у правила бывает и две строки: продукт в нём сменили, а прежний удалить не дали.
CREATE INDEX quote_rule_state_quote_idx ON crm.quote_rule_state (quote_id);
CREATE INDEX quote_rule_state_rule_idx ON crm.quote_rule_state (rule_id);
CREATE INDEX quote_rule_state_line_idx ON crm.quote_rule_state (line_id);

COMMENT ON TABLE crm.quote_rule_state IS 'Где правила состава уже сработали и какие строки добавили.';

SELECT crm.add_field('crm.quote_line', 'rule_error', 'textarea', 'Rule Problem');
SELECT crm.add_field('crm.quote', 'rule_error', 'textarea', 'Rule Problem');
UPDATE crm.field SET is_read_only = true
 WHERE object_rel IN ('crm.quote'::regclass, 'crm.quote_line'::regclass) AND column_name = 'rule_error';

-- Имя — после триггера самой строки: он считает без правил.
CREATE FUNCTION crm.tg_quote_line_problems() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.problem_count := num_nonnulls(NEW.configuration_error, NEW.bundle_error, NEW.rule_error);
    RETURN NEW;
END;
$$;

CREATE TRIGGER quote_line_problems BEFORE INSERT OR UPDATE ON crm.quote_line
    FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_line_problems();

-- p_lines — {"Id строки": "ошибка"}; у остальных строк ошибок правил нет. p_missing — чего не хватает строкам, у которых правила
-- скрывают или перестали скрывать атрибуты: {"Id строки": текст или null}; прочих не касается.
CREATE FUNCTION crm.save_configuration(p_quote text, p_result jsonb, p_error text, p_lines jsonb, p_missing jsonb) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    IF p_result IS NULL THEN
        DELETE FROM crm.quote_configuration WHERE quote_id = p_quote;
    ELSE
        INSERT INTO crm.quote_configuration (quote_id, result) VALUES (p_quote, p_result)
            ON CONFLICT (quote_id) DO UPDATE SET result = excluded.result WHERE quote_configuration.result <> excluded.result;
    END IF;
    UPDATE crm.quote_line l SET rule_error = x.rule_error, configuration_error = x.missing
      FROM (SELECT id, p_lines ->> id AS rule_error,
                   CASE WHEN p_missing ? id THEN p_missing ->> id ELSE configuration_error END AS missing
              FROM crm.quote_line WHERE quote_id = p_quote AND NOT is_deleted) x
     WHERE l.id = x.id AND ROW(l.rule_error, l.configuration_error) IS DISTINCT FROM ROW(x.rule_error, x.missing);
    UPDATE crm.quote SET rule_error = p_error WHERE id = p_quote AND rule_error IS DISTINCT FROM p_error;
END;
$$;

-- Цена продукта в прайс-листе квоты: той же модели и периода, затем той же модели, затем разовая.
CREATE FUNCTION crm.rule_entry(p_quote text, p_product text, p_model text, p_period text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT e.id::text FROM crm.pricebook_entry e
      JOIN crm.quote q ON q.id = p_quote AND q.pricebook_id = e.pricebook_id
      JOIN crm.product t ON t.id = e.product_id AND NOT t.is_deleted
     WHERE e.product_id = p_product AND crm.is_on_sale(e)
     ORDER BY (e.selling_model IS NOT DISTINCT FROM p_model AND e.billing_period IS NOT DISTINCT FROM p_period) DESC,
              e.selling_model IS NOT DISTINCT FROM p_model DESC, e.selling_model = 'One-time' DESC,
              crm.period_months(e.billing_period), e.id
     LIMIT 1
$$;

INSERT INTO crm.validation_rule (object_rel, label, is_active, condition, message, error_field) VALUES
    ('crm.quote', 'A quote that breaks a rule cannot be sent', true,
     '{"logic": "and", "conditions": [
         {"field": "status", "op": "changed"},
         {"field": "status", "op": "not_in", "value": ["Draft", "Rejected"]},
         {"field": "rule_error", "op": "not_empty"}]}',
     'The quote breaks a configuration rule: open the lines to see which.', 'status');

-- ---------------------------------------------------------------------------
-- На что правило ссылается, то не удалить
-- ---------------------------------------------------------------------------

-- 0047 + правила состава.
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

    SELECT v_blockers || coalesce(array_agg(format('configuration rule "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.config_rule r
     WHERE EXISTS (SELECT 1 FROM crm.config_rule_field u
                    WHERE u.rule_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('approval process "%s" of %s uses it', a.label, o.label)
                                            ORDER BY o.label, lower(a.label)), '{}')
      INTO v_blockers
      FROM crm.approval_process a JOIN crm.object_type o ON o.rel = a.object_rel
     WHERE EXISTS (SELECT 1 FROM crm.approval_process_field u
                    WHERE u.process_id = a.id AND u.used_rel = p_object AND u.used_column = p_column);

    IF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND sharing = 'private') THEN
        v_blockers := v_blockers || 'records of other users are private, and that needs an owner'::text;
    END IF;
    RETURN v_blockers;
END;
$$;

-- 0050 + правила состава и условие о составе у правил цены.
CREATE OR REPLACE FUNCTION crm.attribute_users(p_code text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(u.name ORDER BY u.name), '{}')
      FROM (SELECT format('price rule "%s"', label) AS name, crm.json_words(jsonb_build_array(condition, value, counts)) AS body FROM crm.price_rule
            UNION ALL SELECT format('configuration rule "%s"', label), crm.json_words(jsonb_build_array(condition, counts, action)) FROM crm.config_rule
            UNION ALL SELECT format('price procedure "%s"', label), crm.json_words(jsonb_build_array(condition, steps)) FROM crm.price_procedure
            UNION ALL SELECT format('validation rule "%s"', label), crm.json_words(condition) FROM crm.validation_rule
            UNION ALL SELECT format('approval process "%s"', label), crm.json_words(jsonb_build_array(condition, levels)) FROM crm.approval_process
            UNION ALL SELECT format('formula field "%s"', f.label), x.expression
                        FROM crm.formula x JOIN crm.field f ON f.object_rel = x.object_rel AND f.column_name = x.column_name
            UNION ALL SELECT CASE WHEN v.owner_id IS NULL THEN format('list view "%s"', v.label) ELSE 'a personal list view' END,
                             crm.json_words(to_jsonb(v) - 'label') FROM crm.list_view v) u
     WHERE u.body ~ ('\mattr\.' || p_code || '\M')
$$;

CREATE TRIGGER names_attributes BEFORE INSERT OR UPDATE ON crm.config_rule FOR EACH ROW EXECUTE FUNCTION crm.tg_names_attributes();

-- Правило сохраняют и продукт удаляют по очереди: сервер, сохраняя правило, держит то, что оно называет.
CREATE FUNCTION crm.tg_config_rule_target() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_rule text;
BEGIN
    SELECT label INTO v_rule FROM crm.config_rule r
     WHERE action ->> 'product_id' = NEW.id OR action -> 'products' ? NEW.id OR action -> 'classes' ? NEW.id
        OR EXISTS (SELECT 1 FROM crm.config_rule_row w WHERE w.rule_id = r.id AND NEW.id IN (w.key1, w.key2, w.key3, w.key4))
     ORDER BY lower(label) LIMIT 1;
    IF v_rule IS NOT NULL THEN
        RAISE EXCEPTION '"%" is used by configuration rule "%"', NEW.name, v_rule USING HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER config_rule_target BEFORE UPDATE ON crm.product
    FOR EACH ROW WHEN (NEW.is_deleted AND NOT OLD.is_deleted) EXECUTE FUNCTION crm.tg_config_rule_target();
CREATE TRIGGER config_rule_target BEFORE UPDATE ON crm.product_class
    FOR EACH ROW WHEN (NEW.is_deleted AND NOT OLD.is_deleted) EXECUTE FUNCTION crm.tg_config_rule_target();

CREATE FUNCTION crm.tg_config_rule_values() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_field text := 'attr.' || NEW.code;
    v_value text;
    v_rule  text;
BEGIN
    SELECT u.value, r.label INTO v_value, v_rule
      FROM crm.config_rule r
     CROSS JOIN LATERAL (
           SELECT v FROM jsonb_array_elements_text(CASE WHEN r.action ->> 'attribute' = v_field THEN r.action -> 'values' END) v
           UNION ALL
           SELECT r.action -> 'value' ->> 'value' WHERE r.action ->> 'field' = v_field
           UNION ALL
           SELECT w.value FROM crm.config_rule_row w WHERE w.rule_id = r.id AND r.action ->> 'field' = v_field
           UNION ALL
           -- Колонка таблицы бывает и об атрибуте другой строки: «parent_line_id.attr.color».
           SELECT (ARRAY[w.key1, w.key2, w.key3, w.key4])[k.n]
             FROM jsonb_array_elements_text(coalesce(r.action -> 'keys', r.action -> 'value' -> 'keys')) WITH ORDINALITY k (path, n)
             JOIN crm.config_rule_row w ON w.rule_id = r.id
            WHERE k.path = v_field OR right(k.path, length(v_field) + 1) = '.' || v_field) AS u (value)
     WHERE u.value <> '' AND u.value <> ALL (crm.text_lines(NEW.options))
     ORDER BY lower(r.label) LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'value "%" is used by configuration rule "%": change the rule first', v_value, v_rule
            USING COLUMN = 'options', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER config_rule_values BEFORE UPDATE ON crm.attribute
    FOR EACH ROW WHEN (NEW.options IS DISTINCT FROM OLD.options) EXECUTE FUNCTION crm.tg_config_rule_values();

-- ---------------------------------------------------------------------------
-- Права: почему квоту не отправить, видит каждый, кто видит саму квоту.
-- ---------------------------------------------------------------------------

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, false
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND f.object_rel IN ('crm.quote'::regclass, 'crm.quote_line'::regclass) AND f.column_name = 'rule_error'
ON CONFLICT DO NOTHING;
