-- 0050_attributes.sql
-- Классы и атрибуты продуктов (MC-34, docs/attributes.md). Номера 0048 и 0049 оставлены представлению kanban.

-- Свои объекты и поля с такими именами могли завести в менеджере объектов.
DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(name, ', ') INTO v_taken FROM (
        SELECT 'object ' || n AS name FROM unnest(ARRAY['attribute', 'product_class', 'class_attribute']) n WHERE to_regclass('crm.' || n) IS NOT NULL
        UNION ALL
        SELECT format('field %s of %s', f.column_name, f.object_rel) FROM crm.field f
          JOIN (VALUES ('crm.product'::regclass, 'product_class_id'), ('crm.product', 'attribute_overrides'), ('crm.quote_line', 'attributes'),
                       ('crm.subscription', 'attributes'), ('crm.quote_line', 'configuration_error'), ('crm.quote_line', 'problem_count'),
                       ('crm.quote', 'configuration_problems')) x (rel, name) ON x.rel = f.object_rel AND x.name = f.column_name) t;
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'product attributes need names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Объекты
-- ---------------------------------------------------------------------------

CREATE TABLE crm.attribute () INHERITS (crm.sobject);
SELECT crm.register_object('crm.attribute', '0AT', 'Attribute');
SELECT crm.add_field('crm.attribute', 'code',        'text',     'Code', p_required => true, p_length => 40);
SELECT crm.add_field('crm.attribute', 'type',        'picklist', 'Type', p_required => true);
SELECT crm.add_field('crm.attribute', 'options',     'textarea', 'Values (one per line)');
SELECT crm.add_field('crm.attribute', 'description', 'textarea', 'Description');
SELECT crm.set_picklist_values('crm.attribute', 'type', ARRAY['Text', 'Number', 'Checkbox', 'Date', 'List']);
CREATE UNIQUE INDEX attribute_code_key ON crm.attribute (code) WHERE NOT is_deleted;
COMMENT ON TABLE crm.attribute IS 'Attribute — то, что выбирают при продаже продукта; правила видят его как attr.<code>.';

CREATE TABLE crm.product_class () INHERITS (crm.sobject);
SELECT crm.register_object('crm.product_class', '0PC', 'Product Class');
SELECT crm.add_field('crm.product_class', 'description', 'textarea', 'Description');
COMMENT ON TABLE crm.product_class IS 'Product Class — набор атрибутов для похожих продуктов.';

CREATE TABLE crm.class_attribute () INHERITS (crm.sobject);
SELECT crm.register_object('crm.class_attribute', '0CA', 'Class Attribute', 'CA-{000000}');
SELECT crm.add_field('crm.class_attribute', 'product_class_id', 'masterdetail', 'Product Class', p_parent => 'crm.product_class');
SELECT crm.add_field('crm.class_attribute', 'attribute_id',   'lookup',   'Attribute', p_required => true, p_parent => 'crm.attribute');
SELECT crm.add_field('crm.class_attribute', 'sort_order',     'integer',  'Order');
SELECT crm.add_field('crm.class_attribute', 'is_required',    'checkbox', 'Required');
SELECT crm.add_field('crm.class_attribute', 'default_value',  'text',     'Default Value');
SELECT crm.add_field('crm.class_attribute', 'allowed_values', 'textarea', 'Allowed Values (one per line)');
SELECT crm.add_field('crm.class_attribute', 'is_read_only',   'checkbox', 'Read Only');
SELECT crm.add_field('crm.class_attribute', 'is_hidden',      'checkbox', 'Hidden');
CREATE UNIQUE INDEX class_attribute_key ON crm.class_attribute (product_class_id, attribute_id) WHERE NOT is_deleted;
COMMENT ON TABLE crm.class_attribute IS 'Class Attribute — атрибут в классе: порядок, умолчание, разрешённые значения.';

-- ---------------------------------------------------------------------------
-- Поле с набором значений атрибутов. В менеджере объектов такого не завести.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.field
    DROP CONSTRAINT field_type_check,
    ADD CONSTRAINT field_type_check CHECK (type IN (
        'id', 'autonumber', 'text', 'textarea', 'integer', 'decimal', 'checkbox',
        'date', 'datetime', 'picklist', 'multipicklist', 'lookup', 'masterdetail', 'attributes'));

CREATE FUNCTION crm.add_attributes_field(p_object regclass, p_column text, p_label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    EXECUTE format('ALTER TABLE %s ADD COLUMN %I jsonb NOT NULL DEFAULT ''{}'' CONSTRAINT %I CHECK (jsonb_typeof(%2$I) = ''object'')',
                   p_object, p_column, (SELECT relname FROM pg_class WHERE oid = p_object) || '_' || p_column || '_check');
    INSERT INTO crm.field (object_rel, column_name, label, type) VALUES (p_object, p_column, p_label, 'attributes');
    PERFORM crm.refresh_object_view(p_object);
END;
$$;

SELECT crm.add_field('crm.product', 'product_class_id', 'lookup', 'Product Class', p_parent => 'crm.product_class');
SELECT crm.add_attributes_field('crm.product', 'attribute_overrides', 'Attribute Exceptions');
SELECT crm.add_attributes_field('crm.quote_line', 'attributes', 'Attributes');
SELECT crm.add_attributes_field('crm.subscription', 'attributes', 'Attributes');

-- ---------------------------------------------------------------------------
-- Значения
-- ---------------------------------------------------------------------------

-- Непустые строки текста, каждая один раз, в прежнем порядке.
CREATE FUNCTION crm.text_lines(p_text text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(array_agg(line ORDER BY n), '{}')
      FROM (SELECT btrim(l, E' \t\r') AS line, min(n) AS n
              FROM string_to_table(p_text, E'\n') WITH ORDINALITY AS x (l, n) GROUP BY 1) y
     WHERE line <> ''
$$;

-- Значение в том виде, в котором его хранит строка квоты; негодное — NULL. Чисел длиннее 15 цифр JSON клиента не передал бы
-- точно.
CREATE FUNCTION crm.attribute_value(p_type text, p_options text[], p_value jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN jsonb_typeof(p_value) NOT IN ('string', 'number', 'boolean') THEN NULL
        WHEN p_type = 'Text' THEN CASE WHEN char_length(v) <= 255 THEN to_jsonb(nullif(v, '')) END
        WHEN p_type = 'Number' THEN
            CASE WHEN v ~ '^[+-]?(\d+([.,]\d*)?|[.,]\d+)$' AND char_length(regexp_replace(v, '\D', '', 'g')) <= 15
                 THEN to_jsonb(trim_scale(replace(v, ',', '.')::numeric)) END
        WHEN p_type = 'Checkbox' THEN
            CASE WHEN lower(v) IN ('true', 'yes', '1') THEN 'true'::jsonb WHEN lower(v) IN ('false', 'no', '0') THEN 'false'::jsonb END
        WHEN p_type = 'Date' THEN CASE WHEN v ~ '^\d{4}-\d\d-\d\d$' AND pg_input_is_valid(v, 'date') THEN to_jsonb(v) END
        WHEN p_type = 'List' THEN (SELECT to_jsonb(o) FROM unnest(p_options) o WHERE lower(o) = lower(v) ORDER BY o <> v LIMIT 1)
        END
      FROM (SELECT btrim(p_value #>> '{}', E' \t\r\n') AS v) x
$$;

-- Что не так со значением, которого `crm.attribute_value` не приняла.
CREATE FUNCTION crm.attribute_refusal(p_type text, p_label text, p_value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE p_type
        WHEN 'Number' THEN p_label || ' must be a number of at most 15 digits'
        WHEN 'Date' THEN p_label || ' must be a date'
        WHEN 'Checkbox' THEN p_label || ' must be true or false'
        WHEN 'List' THEN format('%s cannot be %s', p_label, p_value)
        ELSE p_label || ' must be a text of at most 255 characters' END
$$;

-- Атрибуты продукта: что задал класс и что изменил сам продукт. Умолчание, которого больше нет среди значений, не
-- действует.
CREATE FUNCTION crm.product_attributes(p_product text)
RETURNS TABLE (code text, label text, type text, options text[], default_value jsonb, required boolean, read_only boolean,
               hidden boolean, sort_order bigint, class_options text[], class_default jsonb, class_required boolean,
               class_read_only boolean, class_hidden boolean)
LANGUAGE sql STABLE AS $$
    SELECT a.code, a.name, a.type, o.own, crm.attribute_value(a.type, o.own, coalesce(x.item -> 'default', to_jsonb(c.default_value))),
           coalesce((x.item ->> 'required')::boolean, c.is_required), coalesce((x.item ->> 'read_only')::boolean, c.is_read_only),
           coalesce((x.item ->> 'hidden')::boolean, c.is_hidden), row_number() OVER (ORDER BY c.sort_order NULLS LAST, c.name),
           k.class, crm.attribute_value(a.type, k.class, to_jsonb(c.default_value)), c.is_required, c.is_read_only, c.is_hidden
      FROM crm.product p
      JOIN crm.product_class pc ON pc.id = p.product_class_id AND NOT pc.is_deleted
      JOIN crm.class_attribute c ON c.product_class_id = pc.id AND NOT c.is_deleted
      JOIN crm.attribute a ON a.id = c.attribute_id AND NOT a.is_deleted
     CROSS JOIN LATERAL (SELECT p.attribute_overrides -> a.code) AS x (item)
     CROSS JOIN LATERAL (
           SELECT CASE WHEN a.type = 'List' THEN ARRAY(
                      SELECT v FROM unnest(crm.text_lines(a.options)) WITH ORDINALITY AS u (v, n)
                       WHERE c.allowed_values IS NULL OR btrim(c.allowed_values) = '' OR v = ANY (crm.text_lines(c.allowed_values))
                       ORDER BY n) END) AS k (class)
     CROSS JOIN LATERAL (
           -- Исключение могло пережить запись класса и не совпасть с новой: тогда значения — от класса.
           SELECT CASE WHEN k.class IS NULL OR NOT coalesce(x.item -> 'values' ?| k.class, false) THEN k.class
                       ELSE ARRAY(SELECT v FROM unnest(k.class) WITH ORDINALITY AS u (v, n) WHERE x.item -> 'values' ? v ORDER BY n)
                       END) AS o (own)
     WHERE p.id = p_product
     ORDER BY 9
$$;

-- Атрибуты строки квоты перед записью. p_attributes — массив строк crm.product_attributes её продукта: у тысячи строк его
-- собирают один раз на продукт. p_old — что было: у самой строки, у исходной строки копии или у подписки; p_new — что должно
-- лечь; p_sent — что прислал пользователь (триггеру можно больше); p_fresh — новая продажа или строке сменили продукт:
-- прежнее проверяется заново и подставляются умолчания; p_cleared — закрытое от прежнего продукта сервер убрал ещё до
-- триггеров, значит, то, что есть, поставил триггер.
CREATE FUNCTION crm.settle_attributes(p_attributes jsonb, p_old jsonb, p_new jsonb, p_sent jsonb, p_fresh boolean,
                                      p_cleared boolean)
RETURNS TABLE (attributes jsonb, missing text[], wrong text, message text)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_code    text;
    v_value   jsonb;
    v_ready   jsonb;
    v_types   jsonb;
    v_closed  boolean;
    -- Прежние значения, которые новому продукту не достались: на их место встанут умолчания.
    v_left    text[] := '{}';
    d         record;
BEGIN
    attributes := '{}';
    missing := '{}';
    SELECT coalesce(jsonb_object_agg(x ->> 'code', x), '{}') INTO v_types FROM jsonb_array_elements(p_attributes) x;
    -- Закрытое не меняет и пустое значение, а повторить прежнее можно: так делает файл импорта.
    FOR v_code, v_value IN SELECT * FROM jsonb_each(p_sent) LOOP
        SELECT * INTO d FROM jsonb_to_record(v_types -> v_code)
            AS (label text, type text, options text[], default_value jsonb, read_only boolean, hidden boolean);
        CONTINUE WHEN NOT coalesce(d.read_only OR d.hidden, false) OR coalesce(v_value = p_old -> v_code, false);
        v_ready := crm.attribute_value(d.type, d.options, v_value);
        CONTINUE WHEN v_ready = p_old -> v_code
            OR (v_ready IS NOT DISTINCT FROM CASE WHEN p_fresh THEN d.default_value ELSE p_old -> v_code END);
        wrong := v_code;
        message := format('%s is read-only', d.label);
        RETURN NEXT;
        RETURN;
    END LOOP;
    FOR v_code, v_value IN SELECT * FROM jsonb_each(p_new) LOOP
        CONTINUE WHEN v_value = 'null' OR (jsonb_typeof(v_value) = 'string' AND v_value #>> '{}' ~ '^\s*$');
        IF NOT p_fresh AND v_value = p_old -> v_code THEN
            attributes := attributes || jsonb_build_object(v_code, v_value);
            CONTINUE;
        END IF;
        SELECT * INTO d FROM jsonb_to_record(v_types -> v_code)
            AS (label text, type text, options text[], default_value jsonb, read_only boolean, hidden boolean);
        v_closed := coalesce(d.read_only OR d.hidden, false);
        v_ready := crm.attribute_value(d.type, d.options, v_value);
        IF v_value = p_old -> v_code AND ((v_closed AND NOT p_cleared) OR (v_ready IS NULL AND NOT coalesce(p_sent ? v_code, false))) THEN
            v_left := v_left || v_code;
            CONTINUE;
        END IF;
        IF v_ready IS NULL THEN
            wrong := v_code;
            message := CASE WHEN d.type IS NULL THEN format('this product has no attribute "%s"', v_code)
                            ELSE crm.attribute_refusal(d.type, d.label, v_value) END;
            RETURN NEXT;
            RETURN;
        END IF;
        attributes := attributes || jsonb_build_object(v_code, v_ready);
    END LOOP;
    FOR d IN SELECT * FROM jsonb_to_recordset(p_attributes) AS x (code text, label text, default_value jsonb, required boolean, hidden boolean) LOOP
        -- Пустое значение в запросе — умолчание убрали нарочно.
        IF p_fresh AND d.default_value IS NOT NULL AND (NOT p_new ? d.code OR d.code = ANY (v_left)) THEN
            attributes := attributes || jsonb_build_object(d.code, d.default_value);
        END IF;
        IF d.required AND NOT d.hidden AND NOT attributes ? d.code THEN
            missing := missing || d.label;
        END IF;
    END LOOP;
    RETURN NEXT;
END;
$$;

-- Значение атрибута колонкой: attr.<code> в условиях, таблицах, списках и формулах (server/src/source.rs, formula.rs).
CREATE FUNCTION crm.attr_text(p_values jsonb, p_code text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT p_values ->> p_code $$;
CREATE FUNCTION crm.attr_number(p_values jsonb, p_code text) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN jsonb_typeof(p_values -> p_code) = 'number' THEN (p_values ->> p_code)::numeric END $$;
CREATE FUNCTION crm.attr_flag(p_values jsonb, p_code text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT coalesce(p_values -> p_code = 'true', false) $$;
CREATE FUNCTION crm.attr_date(p_values jsonb, p_code text) RETURNS date
LANGUAGE sql STABLE AS $$ SELECT CASE WHEN pg_input_is_valid(p_values ->> p_code, 'date') THEN (p_values ->> p_code)::date END $$;

-- ---------------------------------------------------------------------------
-- Что нельзя сохранить в самих объектах
-- ---------------------------------------------------------------------------

-- Тексты внутри JSON как есть: в записи самого JSON перевод строки в формуле — это \n, и слово за ним не найти.
CREATE FUNCTION crm.json_words(p_value jsonb) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT concat_ws(E'\n', p_value::text, string_agg(v #>> '{}', E'\n')) FROM jsonb_path_query(p_value, '$.**') v WHERE jsonb_typeof(v) = 'string'
$$;

-- Кто называет attr.<code>.
CREATE FUNCTION crm.attribute_users(p_code text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(u.name ORDER BY u.name), '{}')
      FROM (SELECT format('price rule "%s"', label) AS name, crm.json_words(jsonb_build_array(condition, value)) AS body FROM crm.price_rule
            UNION ALL SELECT format('price procedure "%s"', label), crm.json_words(jsonb_build_array(condition, steps)) FROM crm.price_procedure
            UNION ALL SELECT format('validation rule "%s"', label), crm.json_words(condition) FROM crm.validation_rule
            UNION ALL SELECT format('approval process "%s"', label), crm.json_words(jsonb_build_array(condition, levels)) FROM crm.approval_process
            UNION ALL SELECT format('formula field "%s"', f.label), x.expression
                        FROM crm.formula x JOIN crm.field f ON f.object_rel = x.object_rel AND f.column_name = x.column_name
            UNION ALL SELECT CASE WHEN v.owner_id IS NULL THEN format('list view "%s"', v.label) ELSE 'a personal list view' END,
                             crm.json_words(to_jsonb(v) - 'label') FROM crm.list_view v) u
     WHERE u.body ~ ('\mattr\.' || p_code || '\M')
$$;

-- Настройку с attr.<code> и удаление самого атрибута сохраняют по очереди: иначе правило осталось бы без атрибута, и ни
-- одна квота не посчиталась бы.
CREATE FUNCTION crm.tg_names_attributes() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_codes text[] := ARRAY(SELECT DISTINCT m[1] FROM regexp_matches(
        crm.json_words(to_jsonb(NEW) - ARRAY['label', 'message', 'description']), '\mattr\.([a-z][a-z0-9_]*)\M', 'g') m);
    v_gone  text;
BEGIN
    IF v_codes = '{}' THEN
        RETURN NEW;
    END IF;
    PERFORM 1 FROM crm.attribute WHERE code = ANY (v_codes) AND NOT is_deleted ORDER BY id FOR SHARE;
    SELECT code INTO v_gone FROM crm.attribute WHERE code = ANY (v_codes) GROUP BY code HAVING bool_and(is_deleted) LIMIT 1;
    IF v_gone IS NOT NULL THEN
        RAISE EXCEPTION 'the attribute "%" is in the Recycle Bin', v_gone USING HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

DO $$
DECLARE
    v_table text;
BEGIN
    FOREACH v_table IN ARRAY ARRAY['price_rule', 'price_procedure', 'validation_rule', 'approval_process', 'formula', 'list_view'] LOOP
        EXECUTE format('CREATE TRIGGER names_attributes BEFORE INSERT OR UPDATE ON crm.%I FOR EACH ROW EXECUTE FUNCTION crm.tg_names_attributes()', v_table);
    END LOOP;
END;
$$;

-- Не остаётся ли продукт без значений, которые выбрал в своих исключениях. p_class — только продукты этого класса.
CREATE FUNCTION crm.check_product_values(p_attribute text, p_class text, p_options text[], p_column text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_value   text;
    v_product text;
BEGIN
    SELECT u.v, p.name INTO v_value, v_product
      FROM crm.attribute a
      JOIN crm.class_attribute c ON c.attribute_id = a.id AND NOT c.is_deleted AND (p_class IS NULL OR c.product_class_id = p_class)
      JOIN crm.product p ON p.product_class_id = c.product_class_id AND NOT p.is_deleted AND p.attribute_overrides ? a.code
     CROSS JOIN LATERAL (SELECT jsonb_array_elements_text(p.attribute_overrides -> a.code -> 'values'), true
                         UNION ALL SELECT p.attribute_overrides -> a.code ->> 'default', false) u (v, exact)
     WHERE a.id = p_attribute AND btrim(u.v) <> ''
       AND NOT EXISTS (SELECT 1 FROM unnest(p_options) o WHERE o = u.v OR (NOT u.exact AND lower(o) = lower(btrim(u.v))))
     ORDER BY p.name LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'value "%" is used by product "%": change its attributes first', v_value, v_product
            USING COLUMN = p_column, HINT = 'validation_failed';
    END IF;
END;
$$;

CREATE FUNCTION crm.tg_attribute() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_users text[];
BEGIN
    IF TG_OP = 'UPDATE' AND (NEW.code <> OLD.code OR NEW.type <> OLD.type) THEN
        RAISE EXCEPTION 'the code and the type of an attribute cannot be changed'
            USING COLUMN = CASE WHEN NEW.code <> OLD.code THEN 'code' ELSE 'type' END, HINT = 'validation_failed';
    END IF;
    IF NEW.code !~ '^[a-z][a-z0-9_]*$' THEN
        RAISE EXCEPTION 'use lowercase latin letters, digits and underscores, starting with a letter'
            USING COLUMN = 'code', HINT = 'validation_failed';
    END IF;
    IF NEW.type = 'List' AND cardinality(crm.text_lines(NEW.options)) = 0 THEN
        RAISE EXCEPTION 'enter the values, one per line' USING COLUMN = 'options', HINT = 'validation_failed';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.type = 'List' AND NEW.options IS DISTINCT FROM OLD.options THEN
        SELECT ARRAY[u.v, p.name] INTO v_users
          FROM crm.class_attribute c JOIN crm.product_class p ON p.id = c.product_class_id
         CROSS JOIN LATERAL (SELECT unnest(crm.text_lines(c.allowed_values)), true UNION ALL SELECT btrim(c.default_value), false) u (v, exact)
         WHERE c.attribute_id = NEW.id AND NOT c.is_deleted AND u.v <> ''
           AND NOT EXISTS (SELECT 1 FROM unnest(crm.text_lines(NEW.options)) o WHERE o = u.v OR (NOT u.exact AND lower(o) = lower(u.v)))
         ORDER BY p.name LIMIT 1;
        IF FOUND THEN
            RAISE EXCEPTION 'value "%" is used by product class "%": take it out of the class first', v_users[1], v_users[2]
                USING COLUMN = 'options', HINT = 'validation_failed';
        END IF;
        PERFORM crm.check_product_values(NEW.id, NULL, crm.text_lines(NEW.options), 'options');
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.is_deleted AND NOT OLD.is_deleted THEN
        SELECT array_agg(format('product class "%s"', p.name) ORDER BY p.name) INTO v_users
          FROM crm.class_attribute c JOIN crm.product_class p ON p.id = c.product_class_id
         WHERE c.attribute_id = NEW.id AND NOT c.is_deleted;
        v_users := v_users || crm.attribute_users(NEW.code);
        IF cardinality(v_users) > 0 THEN
            RAISE EXCEPTION 'attribute "%" is used by %', NEW.name, array_to_string(v_users[:5], ', ') USING HINT = 'validation_failed';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER attribute_check BEFORE INSERT OR UPDATE ON crm.attribute FOR EACH ROW EXECUTE FUNCTION crm.tg_attribute();

CREATE FUNCTION crm.tg_class_attribute() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    a         crm.attribute;
    v_options text[];
    v_wrong   text;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.attribute_id <> OLD.attribute_id THEN
        RAISE EXCEPTION 'choose another attribute in a new record' USING COLUMN = 'attribute_id', HINT = 'validation_failed';
    END IF;
    IF NEW.is_deleted THEN
        RETURN NEW;
    END IF;
    SELECT * INTO a FROM crm.attribute WHERE id = NEW.attribute_id FOR SHARE;
    IF NOT FOUND THEN
        RETURN NEW;
    ELSIF a.is_deleted THEN
        RAISE EXCEPTION 'the attribute "%" is in the Recycle Bin: restore it first', a.name USING COLUMN = 'attribute_id', HINT = 'validation_failed';
    END IF;
    IF a.type = 'List' THEN
        v_options := crm.text_lines(a.options);
        SELECT v INTO v_wrong FROM unnest(crm.text_lines(NEW.allowed_values)) v WHERE v <> ALL (v_options) LIMIT 1;
        IF v_wrong IS NOT NULL THEN
            RAISE EXCEPTION '"%" is not a value of %', v_wrong, a.name USING COLUMN = 'allowed_values', HINT = 'validation_failed';
        END IF;
        IF cardinality(crm.text_lines(NEW.allowed_values)) > 0 THEN
            v_options := crm.text_lines(NEW.allowed_values);
        END IF;
        IF TG_OP = 'UPDATE' AND NEW.allowed_values IS DISTINCT FROM OLD.allowed_values THEN
            PERFORM crm.check_product_values(NEW.attribute_id, NEW.product_class_id, v_options, 'allowed_values');
        END IF;
    ELSIF cardinality(crm.text_lines(NEW.allowed_values)) > 0 THEN
        RAISE EXCEPTION 'only a list has allowed values' USING COLUMN = 'allowed_values', HINT = 'validation_failed';
    END IF;
    IF btrim(NEW.default_value) <> '' AND crm.attribute_value(a.type, v_options, to_jsonb(NEW.default_value)) IS NULL THEN
        RAISE EXCEPTION '%', crm.attribute_refusal(a.type, a.name, to_jsonb(NEW.default_value)) USING COLUMN = 'default_value', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER class_attribute_check BEFORE INSERT OR UPDATE ON crm.class_attribute
    FOR EACH ROW EXECUTE FUNCTION crm.tg_class_attribute();

-- Исключения продукта — после записи: класс уже новый. Чего в новом классе нет, уходит.
CREATE FUNCTION crm.tg_product_overrides() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_code  text;
    v_item  jsonb;
    v_key   text;
    v_value jsonb;
    d       record;
BEGIN
    IF NEW.attribute_overrides = '{}' THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.product_class_id IS DISTINCT FROM OLD.product_class_id
       AND NEW.attribute_overrides = OLD.attribute_overrides THEN
        NEW.attribute_overrides := '{}';
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.attribute_overrides = OLD.attribute_overrides THEN
        RETURN NEW;
    END IF;
    FOR v_code, v_item IN SELECT * FROM jsonb_each(NEW.attribute_overrides) LOOP
        SELECT a.name, a.type, CASE WHEN a.type = 'List' THEN
                   CASE WHEN cardinality(crm.text_lines(c.allowed_values)) > 0 THEN crm.text_lines(c.allowed_values)
                        ELSE crm.text_lines(a.options) END END AS options
          INTO d
          FROM crm.class_attribute c JOIN crm.attribute a ON a.id = c.attribute_id AND NOT a.is_deleted
         WHERE c.product_class_id = NEW.product_class_id AND NOT c.is_deleted AND a.code = v_code;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'the class of this product has no attribute "%"', v_code
                USING COLUMN = 'attribute_overrides', HINT = 'validation_failed';
        ELSIF jsonb_typeof(v_item) <> 'object' THEN
            RAISE EXCEPTION 'the exception of "%" must be an object', v_code USING COLUMN = 'attribute_overrides', HINT = 'validation_failed';
        END IF;
        IF v_item ? 'values' THEN
            IF jsonb_typeof(v_item -> 'values') <> 'array' OR d.options IS NULL OR v_item -> 'values' = '[]'
               OR NOT v_item -> 'values' <@ to_jsonb(d.options) THEN
                RAISE EXCEPTION 'choose the values of % among those of its class', d.name
                    USING COLUMN = 'attribute_overrides', HINT = 'validation_failed';
            END IF;
            d.options := ARRAY(SELECT jsonb_array_elements_text(v_item -> 'values'));
        END IF;
        FOR v_key, v_value IN SELECT * FROM jsonb_each(v_item) LOOP
            IF v_key = 'default' THEN
                -- null — умолчания класса у продукта нет.
                IF v_value <> 'null' AND crm.attribute_value(d.type, d.options, v_value) IS NULL THEN
                    RAISE EXCEPTION '%', crm.attribute_refusal(d.type, d.name, v_value) USING COLUMN = 'attribute_overrides', HINT = 'validation_failed';
                END IF;
            ELSIF v_key IN ('required', 'read_only', 'hidden') THEN
                IF jsonb_typeof(v_value) <> 'boolean' THEN
                    RAISE EXCEPTION '"%" of % must be true or false', v_key, d.name
                        USING COLUMN = 'attribute_overrides', HINT = 'validation_failed';
                END IF;
            ELSIF v_key <> 'values' THEN
                RAISE EXCEPTION 'unknown setting "%" of %', v_key, d.name USING COLUMN = 'attribute_overrides', HINT = 'validation_failed';
            END IF;
        END LOOP;
    END LOOP;
    RETURN NEW;
END;
$$;

CREATE TRIGGER product_overrides BEFORE INSERT OR UPDATE ON crm.product
    FOR EACH ROW EXECUTE FUNCTION crm.tg_product_overrides();

-- ---------------------------------------------------------------------------
-- Чего строке не хватает
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.quote_line', 'configuration_error', 'textarea', 'Configuration Problem');
SELECT crm.add_field('crm.quote_line', 'problem_count', 'integer', 'Configuration Problems');
SET LOCAL crm.system_update = 'on';
SELECT crm.add_rollup('crm.quote', 'configuration_problems', 'Configuration Problems', 'crm.quote_line', 'sum', 'problem_count');
SET LOCAL crm.system_update = 'off';

INSERT INTO crm.validation_rule (object_rel, label, is_active, condition, message, error_field) VALUES
    ('crm.quote', 'An incomplete quote cannot be sent', true,
     '{"logic": "and", "conditions": [
         {"field": "status", "op": "changed"},
         {"field": "status", "op": "not_in", "value": ["Draft", "Rejected"]},
         {"field": "configuration_problems", "op": "gt", "value": "0"}]}',
     'Some lines are not complete: open the lines and fill in what is marked.', 'status');

-- ---------------------------------------------------------------------------
-- Подписка
-- ---------------------------------------------------------------------------

-- 0046 + атрибуты строки принятой квоты тоже закрыты: они уже в подписке.
CREATE OR REPLACE FUNCTION crm.tg_quote_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_entry crm.pricebook_entry;
    v_quote crm.quote;
    v_sub   crm.subscription;
    v_with_quote boolean := false;
BEGIN
    -- Подписку удалили окончательно: ссылку на неё очищает сама база (crm.clear_lookups).
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 AND NEW.subscription_id IS NULL AND OLD.subscription_id IS NOT NULL THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.quote_id <> OLD.quote_id THEN
        RAISE EXCEPTION 'a line cannot be moved to another quote' USING COLUMN = 'quote_id';
    END IF;
    SELECT * INTO v_quote FROM crm.quote WHERE id = NEW.quote_id;
    -- Возвращается вместе со своей квотой, а не сама по себе.
    IF TG_OP = 'UPDATE' AND OLD.is_deleted AND NOT NEW.is_deleted THEN
        v_with_quote := EXISTS (SELECT 1 FROM crm.cascade_delete WHERE record_id = NEW.id AND master_id = NEW.quote_id);
    END IF;
    -- На строках принятой квоты держатся подписки. Удаление и возврат вместе с самой квотой им не мешают.
    IF v_quote.accepted_date IS NOT NULL AND NOT v_quote.is_deleted
       AND (TG_OP = 'INSERT' OR (NEW.is_deleted <> OLD.is_deleted AND NOT v_with_quote)
            OR ROW(NEW.pricebook_entry_id, NEW.subscription_id, NEW.is_renewal, NEW.quantity, NEW.term, NEW.start_date, NEW.end_date,
                   NEW.discount_percent, NEW.discount_amount, NEW.list_price, NEW.unit_price, NEW.total_price, NEW.attributes)
               IS DISTINCT FROM
               ROW(OLD.pricebook_entry_id, OLD.subscription_id, OLD.is_renewal, OLD.quantity, OLD.term, OLD.start_date, OLD.end_date,
                   OLD.discount_percent, OLD.discount_amount, OLD.list_price, OLD.unit_price, OLD.total_price, OLD.attributes)) THEN
        RAISE EXCEPTION 'this quote is accepted, and its lines cannot change: make a new quote instead'
            USING HINT = 'quote_accepted';
    END IF;
    IF TG_OP = 'UPDATE' AND ROW(NEW.subscription_id, NEW.is_renewal) IS DISTINCT FROM ROW(OLD.subscription_id, OLD.is_renewal) THEN
        RAISE EXCEPTION 'the subscription of a line cannot be changed: add another line'
            USING COLUMN = 'subscription_id', HINT = 'validation_failed';
    END IF;
    IF TG_OP = 'INSERT' OR NEW.pricebook_entry_id IS DISTINCT FROM OLD.pricebook_entry_id THEN
        SELECT * INTO v_entry FROM crm.pricebook_entry WHERE id = NEW.pricebook_entry_id;
        IF FOUND THEN
            IF EXISTS (SELECT 1 FROM crm.quote WHERE id = NEW.quote_id AND pricebook_id <> v_entry.pricebook_id) THEN
                RAISE EXCEPTION 'this price is from another price book than the quote' USING COLUMN = 'pricebook_entry_id';
            END IF;
            NEW.product_id     := v_entry.product_id;
            NEW.selling_model  := v_entry.selling_model;
            NEW.billing_period := v_entry.billing_period;
        END IF;
    ELSIF OLD.is_deleted AND NOT NEW.is_deleted
          AND EXISTS (SELECT 1 FROM crm.quote q JOIN crm.pricebook_entry e ON e.id = NEW.pricebook_entry_id
                       WHERE q.id = NEW.quote_id AND q.pricebook_id <> e.pricebook_id) THEN
        -- Пока строка лежала в корзине, квоте сменили прайс-лист, а с ним и валюту.
        RAISE EXCEPTION 'this price is from another price book than the quote' USING COLUMN = 'pricebook_entry_id';
    END IF;
    -- Число периодов бывает только у подписки на срок.
    SELECT * INTO v_sub FROM crm.subscription WHERE id = NEW.subscription_id;
    -- Строка об удалённой подписке хранит даты, какие были.
    IF NEW.subscription_id IS NOT NULL OR NEW.prior_version IS NULL THEN
        SELECT t.term, t.start_date, t.end_date INTO NEW.term, NEW.start_date, NEW.end_date
          FROM crm.line_dates(NEW.selling_model, NEW.term, NEW.start_date, NEW.end_date, OLD.term, OLD.end_date,
                              v_sub, NEW.is_renewal) t;
    END IF;
    -- Подписку проверяют, когда строку пишут по существу; правка описания о ней не спрашивает, а квоту возвращают из
    -- корзины и тогда, когда подписка с тех пор изменилась: принять такую не дадут.
    IF v_sub.id IS NOT NULL AND NOT NEW.is_deleted
       AND (TG_OP = 'INSERT' OR (OLD.is_deleted AND NOT v_with_quote)
            OR ROW(NEW.pricebook_entry_id, NEW.quantity, NEW.start_date, NEW.end_date)
               IS DISTINCT FROM ROW(OLD.pricebook_entry_id, OLD.quantity, OLD.start_date, OLD.end_date)) THEN
        PERFORM crm.check_subscription_line(NEW, v_quote, v_sub);
    END IF;
    -- Записанный ноль не трогаем: подписку отмены могли удалить окончательно, а квоту всё ещё удаляют и возвращают.
    IF NEW.quantity = 0 AND (v_sub.id IS NULL OR NEW.is_renewal) AND (TG_OP = 'INSERT' OR OLD.quantity <> 0) THEN
        RAISE EXCEPTION 'the quantity must be more than zero' USING COLUMN = 'quantity', HINT = 'validation_failed';
    END IF;
    IF NEW.end_date IS NOT NULL AND NEW.start_date IS NULL THEN
        RAISE EXCEPTION 'a line with an end date needs a start date' USING COLUMN = 'start_date', HINT = 'validation_failed';
    ELSIF NEW.end_date < NEW.start_date THEN
        RAISE EXCEPTION 'the line ends before it starts' USING COLUMN = 'end_date', HINT = 'validation_failed';
    END IF;
    IF TG_OP = 'INSERT' THEN
        NEW.sort_order := coalesce(NEW.sort_order,
            (SELECT max(sort_order) FROM crm.quote_line WHERE quote_id = NEW.quote_id AND NOT is_deleted) + 1, 1);
    END IF;
    RETURN NEW;
END;
$$;

DROP FUNCTION crm.line_change(crm.subscription, boolean, numeric, numeric, numeric);
CREATE FUNCTION crm.line_change(
    s crm.subscription, p_renewal boolean, p_quantity numeric, p_percent numeric, p_amount numeric, p_attributes jsonb)
RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN s.id IS NULL THEN 'New'
                WHEN p_renewal THEN CASE WHEN p_quantity = s.quantity AND same THEN 'Renewal' ELSE 'Changed renewal' END
                WHEN p_quantity = 0 THEN 'Cancellation'
                WHEN p_quantity > s.quantity THEN 'Increase'
                WHEN p_quantity < s.quantity THEN 'Decrease'
                WHEN same THEN 'No change'
                ELSE 'New terms' END
      FROM (SELECT ROW(nullif(p_percent, 0), nullif(p_amount, 0), coalesce(p_attributes, '{}'))
                   IS NOT DISTINCT FROM ROW(nullif(s.discount_percent, 0), nullif(s.discount_amount, 0), s.attributes)) AS x (same)
$$;

-- 0046 + атрибуты.
CREATE OR REPLACE FUNCTION crm.accept_quote(p_quote text) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    q       crm.quote;
    l       record;
    s       crm.subscription;
    v_id    crm.record_id;
    v_start date;
    v_end   date;
    v_wrong text;
BEGIN
    SELECT * INTO q FROM crm.quote WHERE id = p_quote FOR NO KEY UPDATE;
    -- Другая квота могла изменить ту же подписку: по очереди и всегда в одном порядке.
    PERFORM 1 FROM crm.subscription
      WHERE id IN (SELECT subscription_id FROM crm.quote_line WHERE quote_id = p_quote AND NOT is_deleted)
      ORDER BY id FOR NO KEY UPDATE;
    FOR l IN SELECT x.*, coalesce(p.period_total, x.quantity * x.unit_price) AS exact_total
               FROM crm.quote_line x LEFT JOIN crm.quote_line_pricing p ON p.line_id = x.id
              WHERE x.quote_id = p_quote AND NOT x.is_deleted AND x.selling_model <> 'One-time'
              ORDER BY x.sort_order, x.id
    LOOP
        SELECT * INTO s FROM crm.subscription WHERE id = l.subscription_id;
        SELECT message INTO v_wrong FROM crm.subscription_refusal(s, l.start_date, l.is_renewal, l.prior_version);
        IF v_wrong IS NOT NULL THEN
            RAISE EXCEPTION 'line %: %', l.name, v_wrong USING HINT = 'subscription_changed';
        ELSIF s.version IS DISTINCT FROM l.prior_version THEN
            RAISE EXCEPTION 'line %: subscription % has changed since the quote was made: update the prices of the quote first',
                l.name, s.name USING HINT = 'subscription_changed';
        END IF;
        IF q.account_id IS NULL THEN
            RAISE EXCEPTION 'choose the account of the quote: its subscriptions belong to it'
                USING COLUMN = 'account_id', HINT = 'validation_failed';
        END IF;
        IF s.id IS NOT NULL AND NOT l.is_renewal THEN
            CONTINUE WHEN l.change_type = 'No change';
            UPDATE crm.subscription
               SET quantity = l.quantity, unit_price = l.unit_price, period_total = round(l.exact_total, 2),
                   discount_percent = l.discount_percent, discount_amount = l.discount_amount,
                   changed_on = l.start_date, version = s.version + 1, pricebook_entry_id = l.pricebook_entry_id,
                   attributes = l.attributes,
                   status = CASE WHEN l.quantity = 0 THEN 'Cancelled' ELSE 'Active' END,
                   cancelled_on = CASE WHEN l.quantity = 0 THEN l.start_date END
             WHERE id = s.id;
            v_id := s.id;
            v_start := l.start_date;
        ELSE
            IF s.id IS NOT NULL AND EXISTS (SELECT 1 FROM crm.subscription WHERE renewed_from_id = s.id AND NOT is_deleted) THEN
                RAISE EXCEPTION 'line %: subscription % is already renewed', l.name, s.name USING HINT = 'subscription_changed';
            END IF;
            v_start := coalesce(l.start_date, crm.local_date(now()));
            v_end := CASE WHEN l.selling_model = 'Term'
                          THEN coalesce(l.end_date, crm.add_periods(v_start, l.term::integer, l.billing_period) - 1) END;
            INSERT INTO crm.subscription
                   (account_id, product_id, status, quantity, unit_price, period_total, currency, selling_model, billing_period,
                    start_date, end_date, changed_on, list_price, discount_percent, discount_amount, version,
                    pricebook_entry_id, quote_line_id, renewed_from_id, attributes)
            VALUES (q.account_id, l.product_id, 'Active', l.quantity, l.unit_price, round(l.exact_total, 2), q.currency,
                    l.selling_model, l.billing_period, v_start, v_end, v_start, l.list_price, l.discount_percent,
                    l.discount_amount, 1, l.pricebook_entry_id, l.id, s.id, l.attributes)
            RETURNING id INTO v_id;
        END IF;
        INSERT INTO crm.subscription_change
               (subscription_id, version, quote_line_id, changed_on, quantity, unit_price, period_total, amount)
        VALUES (v_id, CASE WHEN s.id IS NULL OR l.is_renewal THEN 1 ELSE s.version + 1 END, l.id, v_start, l.quantity,
                l.unit_price, l.exact_total, l.total_price);
    END LOOP;
    UPDATE crm.quote SET accepted_date = now() WHERE id = p_quote;
END;
$$;

-- ---------------------------------------------------------------------------
-- Права: каталог — как у продуктов, значения в строке — кому открыта сама строка.
-- ---------------------------------------------------------------------------

UPDATE crm.field SET is_read_only = true
 WHERE (object_rel = 'crm.quote_line'::regclass AND column_name IN ('configuration_error', 'problem_count'))
    OR (object_rel = 'crm.subscription'::regclass AND column_name = 'attributes');

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT p.role_id, o.rel, p.can_read, p.can_create, p.can_edit, p.can_delete, p.view_all, p.modify_all
  FROM crm.object_permission p
 CROSS JOIN (VALUES ('crm.attribute'::regclass), ('crm.product_class'::regclass), ('crm.class_attribute'::regclass)) AS o (rel)
 WHERE p.object_rel = 'crm.product'::regclass
ON CONFLICT DO NOTHING;

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND (f.object_rel IN ('crm.attribute'::regclass, 'crm.product_class'::regclass, 'crm.class_attribute'::regclass)
        OR (f.object_rel = 'crm.product'::regclass AND f.column_name IN ('product_class_id', 'attribute_overrides'))
        OR (f.object_rel = 'crm.quote_line'::regclass AND f.column_name IN ('attributes', 'configuration_error', 'problem_count'))
        OR (f.object_rel = 'crm.quote'::regclass AND f.column_name = 'configuration_problems')
        OR (f.object_rel = 'crm.subscription'::regclass AND f.column_name = 'attributes'))
ON CONFLICT DO NOTHING;
