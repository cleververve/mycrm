-- 0051_bundles.sql
-- Бандлы (MC-35, docs/bundles.md): состав продукта, дерево строк квоты, подписка-бандл.

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(name, ', ') INTO v_taken FROM (
        SELECT 'object ' || n AS name FROM unnest(ARRAY['bundle_group', 'bundle_component']) n WHERE to_regclass('crm.' || n) IS NOT NULL
        UNION ALL
        SELECT format('field %s of %s', f.column_name, f.object_rel) FROM crm.field f
         WHERE (f.object_rel = 'crm.quote_line'::regclass AND f.column_name IN ('parent_line_id', 'root_line_id', 'bundle_component_id',
                    'component_quantity', 'quantity_rule', 'is_included', 'bundle_error'))
            OR (f.object_rel = 'crm.subscription'::regclass AND f.column_name IN ('parent_subscription_id', 'bundle_component_id',
                    'component_quantity', 'quantity_rule', 'is_included'))) t;
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'bundles need names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Состав
-- ---------------------------------------------------------------------------

CREATE TABLE crm.bundle_group () INHERITS (crm.sobject);
SELECT crm.register_object('crm.bundle_group', '0BG', 'Bundle Group');
SELECT crm.add_field('crm.bundle_group', 'product_id',  'masterdetail', 'Bundle', p_parent => 'crm.product');
SELECT crm.add_field('crm.bundle_group', 'sort_order',  'integer',  'Order');
SELECT crm.add_field('crm.bundle_group', 'min_count',   'integer',  'Choose at Least');
SELECT crm.add_field('crm.bundle_group', 'max_count',   'integer',  'Choose at Most');
SELECT crm.add_field('crm.bundle_group', 'description', 'textarea', 'Description');
COMMENT ON TABLE crm.bundle_group IS 'Bundle Group — группа выбора в бандле: сколько позиций из неё берут.';

CREATE TABLE crm.bundle_component () INHERITS (crm.sobject);
SELECT crm.register_object('crm.bundle_component', '0BC', 'Bundle Component', 'BC-{000000}');
SELECT crm.add_field('crm.bundle_component', 'product_id',           'masterdetail', 'Bundle', p_parent => 'crm.product');
SELECT crm.add_field('crm.bundle_component', 'component_id',         'lookup',   'Product', p_parent => 'crm.product');
SELECT crm.add_field('crm.bundle_component', 'component_class_id',   'lookup',   'Any Product of Class', p_parent => 'crm.product_class');
SELECT crm.add_field('crm.bundle_component', 'group_id',             'lookup',   'Group', p_parent => 'crm.bundle_group');
SELECT crm.add_field('crm.bundle_component', 'sort_order',           'integer',  'Order');
SELECT crm.add_field('crm.bundle_component', 'quantity',             'decimal',  'Quantity', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.bundle_component', 'quantity_rule',        'picklist', 'Quantity Is');
SELECT crm.add_field('crm.bundle_component', 'is_quantity_editable', 'checkbox', 'Quantity Can Change');
SELECT crm.add_field('crm.bundle_component', 'min_quantity',         'decimal',  'Minimum Quantity', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.bundle_component', 'max_quantity',         'decimal',  'Maximum Quantity', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.bundle_component', 'is_required',          'checkbox', 'Required');
SELECT crm.add_field('crm.bundle_component', 'is_default',           'checkbox', 'Selected by Default');
SELECT crm.add_field('crm.bundle_component', 'is_included',          'checkbox', 'Included in the Bundle Price');
SELECT crm.add_attributes_field('crm.bundle_component', 'attribute_overrides', 'Attribute Exceptions');
SELECT crm.set_picklist_values('crm.bundle_component', 'quantity_rule', ARRAY['Per bundle', 'Per order']);
COMMENT ON TABLE crm.bundle_component IS 'Bundle Component — позиция бандла: продукт или любой продукт класса.';

-- ---------------------------------------------------------------------------
-- Исключения атрибутов: у продукта и, поверх них, у позиции бандла
-- ---------------------------------------------------------------------------

-- Исключения p_over поверх p_base: по атрибутам, а внутри атрибута — по настройкам.
CREATE FUNCTION crm.merge_overrides(p_base jsonb, p_over jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_over IS NULL OR p_over = '{}' THEN coalesce(p_base, '{}')
                ELSE (SELECT jsonb_object_agg(code, coalesce(p_base -> code, '{}') || coalesce(p_over -> code, '{}'))
                        FROM jsonb_object_keys(coalesce(p_base, '{}') || p_over) code) END
$$;

-- Атрибуты класса с этими исключениями — 0050, `crm.product_attributes`. Умолчание, которого больше нет среди значений, не
-- действует.
DROP FUNCTION crm.product_attributes(text);
CREATE FUNCTION crm.class_attributes(p_class text, p_overrides jsonb)
RETURNS TABLE (code text, label text, type text, options text[], default_value jsonb, required boolean, read_only boolean,
               hidden boolean, sort_order bigint, class_options text[], class_default jsonb, class_required boolean,
               class_read_only boolean, class_hidden boolean)
LANGUAGE sql STABLE AS $$
    SELECT a.code, a.name, a.type, o.own, crm.attribute_value(a.type, o.own, coalesce(x.item -> 'default', to_jsonb(c.default_value))),
           coalesce((x.item ->> 'required')::boolean, c.is_required), coalesce((x.item ->> 'read_only')::boolean, c.is_read_only),
           coalesce((x.item ->> 'hidden')::boolean, c.is_hidden), row_number() OVER (ORDER BY c.sort_order NULLS LAST, c.name),
           k.class, crm.attribute_value(a.type, k.class, to_jsonb(c.default_value)), c.is_required, c.is_read_only, c.is_hidden
      FROM crm.product_class pc
      JOIN crm.class_attribute c ON c.product_class_id = pc.id AND NOT c.is_deleted
      JOIN crm.attribute a ON a.id = c.attribute_id AND NOT a.is_deleted
     CROSS JOIN LATERAL (SELECT p_overrides -> a.code) AS x (item)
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
     WHERE pc.id = p_class AND NOT pc.is_deleted
     ORDER BY 9
$$;

-- Атрибуты продукта; p_component — позиция бандла, в которой он стоит: её исключения — поверх исключений продукта.
CREATE FUNCTION crm.product_attributes(p_product text, p_component text DEFAULT NULL)
RETURNS TABLE (code text, label text, type text, options text[], default_value jsonb, required boolean, read_only boolean,
               hidden boolean, sort_order bigint, class_options text[], class_default jsonb, class_required boolean,
               class_read_only boolean, class_hidden boolean)
LANGUAGE sql STABLE AS $$
    SELECT a.* FROM crm.product p LEFT JOIN crm.bundle_component b ON b.id = p_component
     CROSS JOIN LATERAL crm.class_attributes(p.product_class_id, crm.merge_overrides(p.attribute_overrides, b.attribute_overrides)) a
     WHERE p.id = p_product
     ORDER BY a.sort_order
$$;

-- 0050 + позиции бандлов.
CREATE OR REPLACE FUNCTION crm.check_product_values(p_attribute text, p_class text, p_options text[], p_column text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_value text;
    v_owner text;
BEGIN
    SELECT u.v, s.owner INTO v_value, v_owner
      FROM crm.attribute a
      JOIN crm.class_attribute c ON c.attribute_id = a.id AND NOT c.is_deleted AND (p_class IS NULL OR c.product_class_id = p_class)
      JOIN (SELECT p.product_class_id AS class, p.attribute_overrides AS overrides, format('product "%s"', p.name) AS owner
              FROM crm.product p WHERE NOT p.is_deleted AND p.attribute_overrides <> '{}'
            UNION ALL
            SELECT coalesce(b.component_class_id, m.product_class_id), b.attribute_overrides, format('component %s of bundle "%s"', b.name, w.name)
              FROM crm.bundle_component b JOIN crm.product w ON w.id = b.product_id LEFT JOIN crm.product m ON m.id = b.component_id
             WHERE NOT b.is_deleted AND b.attribute_overrides <> '{}') s ON s.class = c.product_class_id AND s.overrides ? a.code
     CROSS JOIN LATERAL (SELECT jsonb_array_elements_text(s.overrides -> a.code -> 'values'), true
                         UNION ALL SELECT s.overrides -> a.code ->> 'default', false) u (v, exact)
     WHERE a.id = p_attribute AND btrim(u.v) <> ''
       AND NOT EXISTS (SELECT 1 FROM unnest(p_options) o WHERE o = u.v OR (NOT u.exact AND lower(o) = lower(btrim(u.v))))
     ORDER BY s.owner LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'value "%" is used by %: change its attributes first', v_value, v_owner
            USING COLUMN = p_column, HINT = 'validation_failed';
    END IF;
END;
$$;

-- Годятся ли исключения для продуктов класса.
CREATE FUNCTION crm.check_attribute_overrides(p_class text, p_overrides jsonb) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_code  text;
    v_item  jsonb;
    v_key   text;
    v_value jsonb;
    d       record;
BEGIN
    FOR v_code, v_item IN SELECT * FROM jsonb_each(p_overrides) LOOP
        SELECT a.name, a.type, CASE WHEN a.type = 'List' THEN
                   CASE WHEN cardinality(crm.text_lines(c.allowed_values)) > 0 THEN crm.text_lines(c.allowed_values)
                        ELSE crm.text_lines(a.options) END END AS options
          INTO d
          FROM crm.class_attribute c JOIN crm.attribute a ON a.id = c.attribute_id AND NOT a.is_deleted
         WHERE c.product_class_id = p_class AND NOT c.is_deleted AND a.code = v_code;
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
END;
$$;

CREATE OR REPLACE FUNCTION crm.tg_product_overrides() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.attribute_overrides = '{}' THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.attribute_overrides = OLD.attribute_overrides THEN
        IF NEW.product_class_id IS DISTINCT FROM OLD.product_class_id THEN
            NEW.attribute_overrides := '{}';
        END IF;
        RETURN NEW;
    END IF;
    PERFORM crm.check_attribute_overrides(NEW.product_class_id, NEW.attribute_overrides);
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Что нельзя сохранить в составе
-- ---------------------------------------------------------------------------

-- Сколько уровней бандлов под продуктом (вместе с ним) или над ним; больше пяти не считается, круг — 100.
CREATE FUNCTION crm.bundle_levels(p_product text, p_down boolean) RETURNS integer
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_level integer := 1;
    v_now   text[] := ARRAY[p_product];
BEGIN
    LOOP
        IF p_down THEN
            v_now := ARRAY(SELECT DISTINCT p.id::text FROM crm.bundle_component c
                             JOIN crm.product p ON p.id = c.component_id OR p.product_class_id = c.component_class_id
                            WHERE c.product_id = ANY (v_now) AND NOT c.is_deleted AND NOT p.is_deleted);
        ELSE
            v_now := ARRAY(SELECT DISTINCT c.product_id::text FROM crm.product p
                             JOIN crm.bundle_component c ON p.id = c.component_id OR p.product_class_id = c.component_class_id
                            WHERE p.id = ANY (v_now) AND NOT c.is_deleted);
        END IF;
        IF p_product = ANY (v_now) THEN
            RETURN 100;
        END IF;
        EXIT WHEN v_now = '{}' OR v_level > 5;
        v_level := v_level + 1;
    END LOOP;
    RETURN v_level;
END;
$$;

CREATE FUNCTION crm.check_bundle_levels(p_product text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_down integer;
BEGIN
    -- Два компонента, вместе замыкающие круг, сохраняют по очереди.
    PERFORM pg_advisory_xact_lock(hashtext('crm.bundle_component'));
    v_down := crm.bundle_levels(p_product, true);
    IF v_down = 100 THEN
        RAISE EXCEPTION 'product "%" would contain itself', (SELECT name FROM crm.product WHERE id = p_product) USING HINT = 'validation_failed';
    ELSIF v_down + crm.bundle_levels(p_product, false) - 1 > 5 THEN
        RAISE EXCEPTION 'bundles can be nested at most 5 levels deep' USING HINT = 'validation_failed';
    END IF;
END;
$$;

CREATE FUNCTION crm.tg_bundle_group() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.min_count < 0 THEN
        RAISE EXCEPTION 'enter 0 or more' USING COLUMN = 'min_count', HINT = 'validation_failed';
    ELSIF NEW.max_count < greatest(NEW.min_count, 1) THEN
        RAISE EXCEPTION 'the maximum must be at least %', greatest(NEW.min_count, 1) USING COLUMN = 'max_count', HINT = 'validation_failed';
    ELSIF TG_OP = 'UPDATE' AND NEW.product_id <> OLD.product_id THEN
        RAISE EXCEPTION 'a group cannot be moved to another bundle' USING COLUMN = 'product_id', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER bundle_group_check BEFORE INSERT OR UPDATE ON crm.bundle_group FOR EACH ROW EXECUTE FUNCTION crm.tg_bundle_group();

CREATE FUNCTION crm.tg_bundle_component() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Продукт, класс или группу удалили окончательно: ссылку очищает сама база.
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND (NEW.component_id IS NULL AND OLD.component_id IS NOT NULL OR NEW.component_class_id IS NULL AND OLD.component_class_id IS NOT NULL
            OR NEW.group_id IS NULL AND OLD.group_id IS NOT NULL) THEN
        -- Позиция без продукта ничего не значит.
        NEW.is_deleted := NEW.is_deleted OR (NEW.component_id IS NULL AND NEW.component_class_id IS NULL);
        RETURN NEW;
    END IF;
    IF NEW.is_deleted THEN
        RETURN NEW;
    END IF;
    NEW.quantity := coalesce(NEW.quantity, 1);
    NEW.quantity_rule := coalesce(NEW.quantity_rule, 'Per bundle');
    IF TG_OP = 'UPDATE' AND ROW(NEW.product_id, NEW.component_id, NEW.component_class_id)
                            IS DISTINCT FROM ROW(OLD.product_id, OLD.component_id, OLD.component_class_id) THEN
        RAISE EXCEPTION 'choose another product in a new component'
            USING COLUMN = CASE WHEN NEW.product_id <> OLD.product_id THEN 'product_id'
                                WHEN NEW.component_id IS DISTINCT FROM OLD.component_id THEN 'component_id' ELSE 'component_class_id' END,
                  HINT = 'validation_failed';
    ELSIF num_nonnulls(NEW.component_id, NEW.component_class_id) <> 1 THEN
        RAISE EXCEPTION 'choose either a product or a class' USING COLUMN = 'component_id', HINT = 'validation_failed';
    ELSIF NEW.component_class_id IS NOT NULL AND (NEW.is_required OR NEW.is_default) THEN
        RAISE EXCEPTION 'only a product can be required or selected by default: for a class, set the minimum of its group'
            USING COLUMN = CASE WHEN NEW.is_required THEN 'is_required' ELSE 'is_default' END, HINT = 'validation_failed';
    ELSIF NEW.group_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.group_id IS DISTINCT FROM OLD.group_id)
          AND NOT EXISTS (SELECT 1 FROM crm.bundle_group WHERE id = NEW.group_id AND product_id = NEW.product_id AND NOT is_deleted) THEN
        RAISE EXCEPTION 'choose a group of the same bundle' USING COLUMN = 'group_id', HINT = 'validation_failed';
    ELSIF NEW.quantity <= 0 THEN
        RAISE EXCEPTION 'the quantity must be more than zero' USING COLUMN = 'quantity', HINT = 'validation_failed';
    ELSIF NEW.min_quantity > NEW.quantity THEN
        RAISE EXCEPTION 'the minimum is larger than the quantity' USING COLUMN = 'min_quantity', HINT = 'validation_failed';
    ELSIF NEW.max_quantity < NEW.quantity THEN
        RAISE EXCEPTION 'the maximum is smaller than the quantity' USING COLUMN = 'max_quantity', HINT = 'validation_failed';
    END IF;
    IF NEW.attribute_overrides <> '{}' AND (TG_OP = 'INSERT' OR NEW.attribute_overrides <> OLD.attribute_overrides) THEN
        PERFORM crm.check_attribute_overrides(
            coalesce(NEW.component_class_id, (SELECT product_class_id FROM crm.product WHERE id = NEW.component_id)), NEW.attribute_overrides);
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER bundle_component_check BEFORE INSERT OR UPDATE ON crm.bundle_component
    FOR EACH ROW EXECUTE FUNCTION crm.tg_bundle_component();

CREATE FUNCTION crm.tg_bundle_levels() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.is_deleted THEN
        RETURN NULL;
    ELSIF TG_TABLE_NAME = 'product' THEN
        PERFORM crm.check_bundle_levels(NEW.id);
    ELSE
        PERFORM crm.check_bundle_levels(NEW.product_id);
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER bundle_levels_ins AFTER INSERT ON crm.bundle_component FOR EACH ROW EXECUTE FUNCTION crm.tg_bundle_levels();
CREATE TRIGGER bundle_levels_upd AFTER UPDATE ON crm.bundle_component FOR EACH ROW
    WHEN (OLD.is_deleted AND NOT NEW.is_deleted) EXECUTE FUNCTION crm.tg_bundle_levels();
CREATE TRIGGER bundle_levels AFTER UPDATE ON crm.product FOR EACH ROW
    WHEN (NEW.product_class_id IS DISTINCT FROM OLD.product_class_id OR (OLD.is_deleted AND NOT NEW.is_deleted))
    EXECUTE FUNCTION crm.tg_bundle_levels();

-- ---------------------------------------------------------------------------
-- Дерево строк
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.quote_line', 'parent_line_id',      'lookup',   'Part of Line', p_parent => 'crm.quote_line');
SELECT crm.add_field('crm.quote_line', 'root_line_id',        'lookup',   'Bundle Line', p_parent => 'crm.quote_line');
SELECT crm.add_field('crm.quote_line', 'bundle_component_id', 'lookup',   'Bundle Component', p_parent => 'crm.bundle_component');
SELECT crm.add_field('crm.quote_line', 'component_quantity',  'decimal',  'Component Quantity', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'quantity_rule',       'text',     'Component Quantity Is', p_length => 40);
SELECT crm.add_field('crm.quote_line', 'is_included',         'checkbox', 'Included in the Bundle Price');
SELECT crm.add_field('crm.quote_line', 'bundle_error',        'textarea', 'Bundle Problem');

SELECT crm.add_field('crm.subscription', 'parent_subscription_id', 'lookup',   'Part of Subscription', p_parent => 'crm.subscription');
SELECT crm.add_field('crm.subscription', 'bundle_component_id',    'lookup',   'Bundle Component', p_parent => 'crm.bundle_component');
SELECT crm.add_field('crm.subscription', 'component_quantity',     'decimal',  'Component Quantity', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.subscription', 'quantity_rule',          'text',     'Component Quantity Is', p_length => 40);
SELECT crm.add_field('crm.subscription', 'is_included',            'checkbox', 'Included in the Bundle Price');

UPDATE crm.field SET is_read_only = true
 WHERE (object_rel = 'crm.quote_line'::regclass AND column_name IN ('root_line_id', 'quantity_rule', 'is_included', 'bundle_error'))
    OR (object_rel = 'crm.subscription'::regclass
        AND column_name IN ('parent_subscription_id', 'bundle_component_id', 'component_quantity', 'quantity_rule', 'is_included'));

-- Количество компонента по его правилу.
CREATE FUNCTION crm.component_total(p_rule text, p_quantity numeric, p_parent numeric) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_parent = 0 THEN 0 WHEN p_rule = 'Per order' THEN p_quantity ELSE round(p_quantity * p_parent, 2) END
$$;

-- Даты и срок компонента. Та же модель, что у бандла, — его даты; иначе — свои.
CREATE FUNCTION crm.component_dates(p crm.quote_line, p_model text, p_period text, p_term bigint, p_start date, p_end date,
                                    OUT term bigint, OUT start_date date, OUT end_date date, OUT message text)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_months integer := p.term * crm.period_months(p.billing_period);
BEGIN
    term := p_term;
    start_date := p_start;
    end_date := p_end;
    IF p_model IS DISTINCT FROM p.selling_model OR p_model = 'One-time' THEN
        RETURN;
    END IF;
    start_date := p.start_date;
    end_date := p.end_date;
    term := NULL;
    IF p_model = 'Term' AND p.end_date IS NULL THEN
        IF v_months % crm.period_months(p_period) = 0 THEN
            term := v_months / crm.period_months(p_period);
        ELSIF p.start_date IS NOT NULL THEN
            end_date := crm.add_periods(p.start_date, p.term::integer, p.billing_period) - 1;
        ELSE
            message := format('the price of this component is per %s, and the term of the bundle is not a whole number of them: set the start date of the bundle',
                              lower(p_period));
        END IF;
    END IF;
END;
$$;

-- Цена, по которой продают компонент строки p: та же модель и период, что у бандла, затем та же модель, разовая, самый
-- короткий период.
CREATE FUNCTION crm.component_entry(p crm.quote_line, p_product text) RETURNS crm.pricebook_entry
LANGUAGE sql STABLE AS $$
    SELECT e FROM crm.pricebook_entry e
      JOIN crm.quote q ON q.id = p.quote_id AND q.pricebook_id = e.pricebook_id
      JOIN crm.product t ON t.id = e.product_id AND NOT t.is_deleted
     WHERE e.product_id = p_product AND crm.is_on_sale(e)
     ORDER BY (e.selling_model = p.selling_model AND e.billing_period IS NOT DISTINCT FROM p.billing_period) DESC,
              e.selling_model = p.selling_model DESC, e.selling_model = 'One-time' DESC, crm.period_months(e.billing_period), e.id
     LIMIT 1
$$;

-- Что записать строке бандла, кроме присланного. p_id — сама строка, если она уже есть; p_copy — строка, с которой снята
-- копия. Негодное значение назовёт запись.
CREATE FUNCTION crm.settle_component(p_id text, p_values jsonb, p_copy text)
RETURNS TABLE (columns jsonb, field text, message text)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    t crm.quote_line;
    r crm.quote_line;
    p crm.quote_line;
    o crm.quote_line;
    c crm.bundle_component;
    e crm.pricebook_entry;
    s crm.subscription;
    d record;
    v_new   boolean := p_id IS NULL;
    v_total numeric;
BEGIN
    columns := '{}';
    SELECT * INTO t FROM crm.quote_line WHERE id = p_id;
    BEGIN
        r := jsonb_populate_record(t, p_values);
    EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
        RETURN NEXT;
        RETURN;
    END;
    IF r.parent_line_id IS NULL THEN
        IF r.bundle_component_id IS NOT NULL AND v_new THEN
            field := 'parent_line_id';
            message := 'choose the line of the bundle';
        ELSIF r.component_quantity IS NOT NULL AND (v_new OR t.component_quantity IS NULL) THEN
            field := 'component_quantity';
            message := 'only a component of a bundle has it: change the quantity';
        END IF;
        RETURN NEXT;
        RETURN;
    END IF;
    SELECT * INTO p FROM crm.quote_line WHERE id = r.parent_line_id;
    IF NOT FOUND THEN
        RETURN NEXT;
        RETURN;
    END IF;
    SELECT * INTO c FROM crm.bundle_component WHERE id = r.bundle_component_id;
    SELECT * INTO e FROM crm.pricebook_entry WHERE id = r.pricebook_entry_id;
    SELECT * INTO s FROM crm.subscription WHERE id = r.subscription_id;
    IF v_new THEN
        SELECT * INTO o FROM crm.quote_line WHERE id = p_copy;
        IF o.id IS NOT NULL THEN
            r.quantity_rule := o.quantity_rule;
            r.is_included := o.is_included;
        ELSIF s.id IS NOT NULL THEN
            r.quantity_rule := s.quantity_rule;
            r.is_included := s.is_included;
            r.component_quantity := coalesce(r.component_quantity, s.component_quantity);
        ELSIF c.id IS NULL OR c.is_deleted OR c.product_id <> p.product_id THEN
            field := 'bundle_component_id';
            message := format('choose a component of "%s"', (SELECT name FROM crm.product WHERE id = p.product_id));
        ELSE
            r.quantity_rule := c.quantity_rule;
            r.is_included := c.is_included;
            r.component_quantity := coalesce(r.component_quantity, c.quantity);
            IF e.id IS NULL AND r.pricebook_entry_id IS NULL AND c.component_id IS NOT NULL THEN
                e := crm.component_entry(p, c.component_id);
                IF e.id IS NULL THEN
                    field := 'pricebook_entry_id';
                    message := format('component "%s" has no price in the price book of this quote',
                                      (SELECT name FROM crm.product WHERE id = c.component_id));
                END IF;
            END IF;
        END IF;
        r.component_quantity := coalesce(r.component_quantity, 1);
    END IF;
    IF message IS NULL AND e.id IS NOT NULL AND o.id IS NULL AND s.id IS NULL AND c.id IS NOT NULL
       AND (v_new OR e.product_id IS DISTINCT FROM t.product_id)
       AND e.product_id <> coalesce(c.component_id, '')
       AND NOT EXISTS (SELECT 1 FROM crm.product WHERE id = e.product_id AND product_class_id = c.component_class_id) THEN
        field := 'pricebook_entry_id';
        message := 'this product is not what the bundle offers here';
    END IF;
    IF message IS NULL AND r.component_quantity IS DISTINCT FROM t.component_quantity AND o.id IS NULL THEN
        IF r.component_quantity IS NULL OR r.component_quantity < 0
           OR (r.component_quantity = 0 AND (r.subscription_id IS NULL OR coalesce(r.is_renewal, false))) THEN
            field := 'component_quantity';
            message := 'the quantity must be more than zero';
        ELSIF c.id IS NOT NULL AND NOT c.is_quantity_editable AND r.component_quantity NOT IN (0, c.quantity, coalesce(s.component_quantity, 0)) THEN
            field := 'component_quantity';
            message := format('the quantity of this component is always %s', trim_scale(c.quantity));
        END IF;
    END IF;
    IF message IS NULL THEN
        v_total := crm.component_total(r.quantity_rule, r.component_quantity, p.quantity);
        columns := jsonb_build_object('component_quantity', r.component_quantity, 'quantity', v_total, 'quantity_rule', r.quantity_rule,
                                      'is_included', coalesce(r.is_included, false));
        IF e.id IS NOT NULL THEN
            columns := columns || jsonb_build_object('pricebook_entry_id', e.id);
            SELECT * INTO d FROM crm.component_dates(p, e.selling_model, e.billing_period, r.term, r.start_date, r.end_date);
            columns := columns || jsonb_build_object('term', d.term, 'start_date', d.start_date, 'end_date', d.end_date);
            message := d.message;
        END IF;
        -- Присланную пользователем скидку сервер уже отверг; эту поставил триггер, и действовать ей не на что.
        IF r.is_included AND num_nonnulls(r.discount_percent, r.discount_amount) > 0 THEN
            columns := columns || jsonb_build_object('discount_percent', NULL, 'discount_amount', NULL);
        END IF;
    END IF;
    RETURN NEXT;
END;
$$;

-- Чего не хватает в составе строки. В строке о подписке разовых компонентов нет, поэтому недостающее в ней — только то, от
-- чего отказались сейчас.
CREATE FUNCTION crm.bundle_problem(l crm.quote_line) RETURNS text
LANGUAGE sql STABLE AS $$
    WITH parts AS (
        SELECT x.quantity, x.component_quantity, x.bundle_component_id, c.group_id, c.min_quantity, c.max_quantity, p.name,
               x.component_quantity IS NOT DISTINCT FROM s.component_quantity AS kept
          FROM crm.quote_line x JOIN crm.product p ON p.id = x.product_id
          LEFT JOIN crm.bundle_component c ON c.id = x.bundle_component_id
          LEFT JOIN crm.subscription s ON s.id = x.subscription_id
         WHERE x.parent_line_id = l.id AND NOT x.is_deleted),
    -- Купленное, которого в квоте нет: его убрали из продления.
    gone AS (
        SELECT s.bundle_component_id, c.group_id
          FROM crm.subscription s LEFT JOIN crm.bundle_component c ON c.id = s.bundle_component_id
         WHERE s.parent_subscription_id = l.subscription_id AND s.status = 'Active' AND NOT s.is_deleted
           AND NOT EXISTS (SELECT 1 FROM crm.quote_line x WHERE x.parent_line_id = l.id AND x.subscription_id = s.id AND NOT x.is_deleted))
    SELECT nullif(concat_ws('; ',
        (SELECT string_agg('add ' || p.name, '; ' ORDER BY c.sort_order NULLS LAST, c.name)
           FROM crm.bundle_component c JOIN crm.product p ON p.id = c.component_id
          WHERE c.product_id = l.product_id AND NOT c.is_deleted AND c.is_required
            AND NOT EXISTS (SELECT 1 FROM parts WHERE bundle_component_id = c.id AND quantity > 0)
            AND (l.subscription_id IS NULL OR EXISTS (SELECT 1 FROM parts WHERE bundle_component_id = c.id)
                 OR EXISTS (SELECT 1 FROM gone WHERE bundle_component_id = c.id))),
        (SELECT string_agg(CASE WHEN n.count > g.max_count THEN format('%s: choose at most %s', g.name, g.max_count)
                                ELSE format('%s: choose at least %s', g.name, g.min_count) END, '; ' ORDER BY g.sort_order NULLS LAST, g.name)
           FROM crm.bundle_group g
          CROSS JOIN LATERAL (
                SELECT count(*) FILTER (WHERE quantity > 0),
                       count(*) FILTER (WHERE quantity = 0) + (SELECT count(*) FROM gone WHERE group_id = g.id)
                  FROM parts WHERE group_id = g.id) AS n (count, dropped)
          WHERE g.product_id = l.product_id AND NOT g.is_deleted
            AND (n.count > g.max_count OR (n.count < g.min_count AND (l.subscription_id IS NULL OR n.dropped > 0)))),
        (SELECT string_agg(CASE WHEN component_quantity < min_quantity THEN format('%s: quantity at least %s', name, trim_scale(min_quantity))
                                ELSE format('%s: quantity at most %s', name, trim_scale(max_quantity)) END, '; ' ORDER BY name)
           FROM parts WHERE quantity > 0 AND NOT kept AND (component_quantity < min_quantity OR component_quantity > max_quantity))), '')
     WHERE l.quantity > 0
$$;

-- Приводит компоненты к их бандлам: количество, даты, а с новым количеством — и свежая прайсовая цена, как у любой строки.
-- Запись — как у сводных полей. changed — изменилось ли то, от чего зависит цена; refused — `{верхняя строка: отказ}` о
-- бандлах, которым даты не подобрать: тогда работа брошена на полпути, и вызывающий её откатывает.
CREATE FUNCTION crm.settle_bundles(p_quote text, OUT changed boolean, OUT refused jsonb)
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    v_parents text[];
    v_parts   text[];
    v_count   bigint;
BEGIN
    changed := false;
    IF EXISTS (SELECT 1 FROM crm.quote WHERE id = p_quote AND (accepted_date IS NOT NULL OR is_deleted)) THEN
        RETURN;
    END IF;
    v_parents := ARRAY(SELECT DISTINCT p.id::text FROM crm.quote_line p JOIN crm.quote_line x ON x.parent_line_id = p.id AND NOT x.is_deleted
                        WHERE p.quote_id = p_quote AND p.parent_line_id IS NULL AND NOT p.is_deleted);
    WHILE v_parents <> '{}' LOOP
        v_parts := ARRAY(SELECT id::text FROM crm.quote_line WHERE parent_line_id = ANY (v_parents) AND NOT is_deleted);
        SELECT jsonb_object_agg(coalesce(l.root_line_id, l.id), format('line %s: %s', l.name, d.message)) INTO refused
          FROM crm.quote_line l JOIN crm.quote_line p ON p.id = l.parent_line_id
         CROSS JOIN LATERAL crm.component_dates(p, l.selling_model, l.billing_period, l.term, l.start_date, l.end_date) d
         WHERE l.id = ANY (v_parts) AND d.message IS NOT NULL;
        IF refused IS NOT NULL THEN
            RETURN;
        END IF;
        UPDATE crm.quote_line l
           SET quantity = x.quantity, term = x.term, start_date = x.start_date, end_date = x.end_date,
               list_price = CASE WHEN l.is_included OR NOT x.sold THEN l.list_price ELSE x.unit_price END,
               contracted_price = CASE WHEN l.is_included OR NOT x.sold THEN l.contracted_price ELSE x.contracted END
          FROM (SELECT c.id, t.quantity, d.term, d.start_date, d.end_date, crm.is_on_sale(e) AS sold, e.unit_price,
                       crm.contracted_price_of(q.account_id, q.currency, e.product_id, e.selling_model, e.billing_period) AS contracted
                  FROM crm.quote_line c
                  JOIN crm.quote_line p ON p.id = c.parent_line_id
                  JOIN crm.quote q ON q.id = c.quote_id
                  LEFT JOIN crm.pricebook_entry e ON e.id = c.pricebook_entry_id
                 CROSS JOIN LATERAL (SELECT crm.component_total(c.quantity_rule, c.component_quantity, p.quantity)) AS t (quantity)
                 CROSS JOIN LATERAL crm.component_dates(p, c.selling_model, c.billing_period, c.term, c.start_date, c.end_date) d
                 WHERE c.id = ANY (v_parts)
                   AND ROW(c.quantity, c.term, c.start_date, c.end_date) IS DISTINCT FROM ROW(t.quantity, d.term, d.start_date, d.end_date)) x
         WHERE l.id = x.id;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        changed := changed OR v_count > 0;
        v_parents := v_parts;
    END LOOP;
    UPDATE crm.quote_line l SET bundle_error = x.problem
      FROM (SELECT t.id, crm.bundle_problem(t) AS problem FROM crm.quote_line t
             WHERE t.quote_id = p_quote AND NOT t.is_deleted
               AND (t.bundle_error IS NOT NULL
                    OR EXISTS (SELECT 1 FROM crm.bundle_component c WHERE c.product_id = t.product_id AND NOT c.is_deleted))) x
     WHERE l.id = x.id AND l.bundle_error IS DISTINCT FROM x.problem;
END;
$$;

-- Те из строк, над которыми в этом списке никого нет. Удаляют их, остальное уходит вместе с ними — и вместе вернётся.
CREATE FUNCTION crm.top_lines(p_ids text[]) RETURNS SETOF text
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE up AS (
        SELECT id AS line, parent_line_id AS above FROM crm.quote_line WHERE id = ANY (p_ids)
        UNION ALL
        SELECT up.line, l.parent_line_id FROM up JOIN crm.quote_line l ON l.id = up.above)
    SELECT line::text FROM up GROUP BY line HAVING NOT coalesce(bool_or(above = ANY (p_ids)), false)
$$;

-- Строка уходит в корзину и возвращается вместе со своими компонентами. Когда удаляют или возвращают всю квоту, строки уже
-- сделали это сами.
CREATE FUNCTION crm.tg_quote_line_bin() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.is_deleted THEN
        WITH moved AS (UPDATE crm.quote_line SET is_deleted = true WHERE parent_line_id = NEW.id AND NOT is_deleted RETURNING id)
        INSERT INTO crm.cascade_delete (record_id, master_id) SELECT id, NEW.id FROM moved;
    ELSE
        WITH back AS (UPDATE crm.quote_line l SET is_deleted = false FROM crm.cascade_delete x
                       WHERE x.record_id = l.id AND x.master_id = NEW.id AND l.parent_line_id = NEW.id AND l.is_deleted RETURNING l.id)
        DELETE FROM crm.cascade_delete x USING back WHERE x.record_id = back.id;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER bundle_bin AFTER UPDATE ON crm.quote_line FOR EACH ROW
    WHEN (OLD.is_deleted IS DISTINCT FROM NEW.is_deleted) EXECUTE FUNCTION crm.tg_quote_line_bin();

-- Окончательно компоненты удаляются тоже вместе. Имя — раньше `_recycle_bin`, который очистил бы их ссылки.
CREATE FUNCTION crm.tg_quote_line_parts() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_id text;
BEGIN
    IF OLD.is_deleted THEN
        FOR v_id IN SELECT id FROM crm.quote_line WHERE parent_line_id = OLD.id AND is_deleted LOOP
            DELETE FROM crm.quote_line WHERE id = v_id;
        END LOOP;
    END IF;
    RETURN OLD;
END;
$$;

CREATE TRIGGER _bundle_parts BEFORE DELETE ON crm.quote_line FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_line_parts();

-- 0047, но дочерние записи удаляются по одной: они ссылаются друг на друга (строки бандла, продлённые подписки), и общий
-- DELETE наткнулся бы на запись, которую только что изменил или удалил его же триггер.
CREATE OR REPLACE FUNCTION crm.tg_before_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r      record;
    v_id   text;
    v_prev text := coalesce(current_setting('crm.purging', true), '');
BEGIN
    IF NOT OLD.is_deleted THEN
        RAISE EXCEPTION 'record % is not in the recycle bin', OLD.id
            USING HINT = 'Use crm.delete_record(id) to move it to the recycle bin, then crm.purge_record(id)';
    END IF;
    PERFORM set_config('crm.purging', concat_ws(',', nullif(v_prev, ''), OLD.id), true);
    FOR r IN SELECT child_rel, column_name
               FROM crm.relationship
              WHERE parent_rel = TG_RELID AND type = 'masterdetail'
    LOOP
        -- Дочерние записи уже в корзине вместе с главной. Первая команда —
        -- страховка для записи, созданной параллельно с удалением главной.
        EXECUTE format('UPDATE %s SET is_deleted = true WHERE %I = $1 AND NOT is_deleted',
                       r.child_rel, r.column_name) USING OLD.id;
        FOR v_id IN EXECUTE format('SELECT id::text FROM %s WHERE %I = $1 ORDER BY id', r.child_rel, r.column_name) USING OLD.id LOOP
            EXECUTE format('DELETE FROM %s WHERE id = $1', r.child_rel) USING v_id;
        END LOOP;
    END LOOP;
    PERFORM crm.clear_lookups(TG_RELID, OLD.id);
    PERFORM set_config('crm.purging', v_prev, true);
    DELETE FROM crm.cascade_delete WHERE record_id = OLD.id;
    DELETE FROM crm.recently_viewed WHERE record_id = OLD.id;
    DELETE FROM crm.field_history WHERE record_id = OLD.id;
    DELETE FROM crm.record_share WHERE record_id = OLD.id;
    DELETE FROM crm.approval_request WHERE record_id = OLD.id;
    RETURN OLD;
END;
$$;

-- 0050 + место в бандле.
CREATE OR REPLACE FUNCTION crm.tg_quote_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_entry crm.pricebook_entry;
    v_quote crm.quote;
    v_sub   crm.subscription;
    v_parent crm.quote_line;
    v_with_quote boolean := false;
BEGIN
    -- Подписку, позицию бандла или строку удалили окончательно: ссылку на них очищает сама база (crm.clear_lookups).
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND (NEW.subscription_id IS NULL AND OLD.subscription_id IS NOT NULL
            OR NEW.bundle_component_id IS NULL AND OLD.bundle_component_id IS NOT NULL
            OR NEW.parent_line_id IS NULL AND OLD.parent_line_id IS NOT NULL
            OR NEW.root_line_id IS NULL AND OLD.root_line_id IS NOT NULL) THEN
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
    -- Место в бандле строка получает при создании и навсегда.
    IF TG_OP = 'UPDATE' AND ROW(NEW.parent_line_id, NEW.bundle_component_id) IS DISTINCT FROM ROW(OLD.parent_line_id, OLD.bundle_component_id) THEN
        RAISE EXCEPTION 'a line cannot be moved to another place in a bundle: add another line'
            USING COLUMN = CASE WHEN NEW.parent_line_id IS DISTINCT FROM OLD.parent_line_id THEN 'parent_line_id' ELSE 'bundle_component_id' END,
                  HINT = 'validation_failed';
    END IF;
    IF NEW.parent_line_id IS NOT NULL AND (TG_OP = 'INSERT' OR (OLD.is_deleted AND NOT NEW.is_deleted AND NOT v_with_quote)) THEN
        SELECT * INTO v_parent FROM crm.quote_line WHERE id = NEW.parent_line_id;
        IF v_parent.quote_id IS DISTINCT FROM NEW.quote_id THEN
            RAISE EXCEPTION 'choose a line of the same quote' USING COLUMN = 'parent_line_id', HINT = 'validation_failed';
        ELSIF v_parent.is_deleted THEN
            RAISE EXCEPTION 'line %, which this one is a part of, is in the recycle bin; restore it first', v_parent.name
                USING HINT = 'master_in_recycle_bin';
        END IF;
        NEW.root_line_id := coalesce(v_parent.root_line_id, v_parent.id);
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
            IF TG_OP = 'UPDATE' AND NEW.product_id IS DISTINCT FROM OLD.product_id
               AND EXISTS (SELECT 1 FROM crm.quote_line WHERE parent_line_id = NEW.id AND NOT is_deleted) THEN
                RAISE EXCEPTION 'this line has components: delete it and add another product'
                    USING COLUMN = 'pricebook_entry_id', HINT = 'validation_failed';
            END IF;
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
    -- У компонента ноль бывает и без подписки: бандл отменяют.
    IF NEW.quantity = 0 AND (v_sub.id IS NULL OR NEW.is_renewal) AND NEW.parent_line_id IS NULL AND (TG_OP = 'INSERT' OR OLD.quantity <> 0) THEN
        RAISE EXCEPTION 'the quantity must be more than zero' USING COLUMN = 'quantity', HINT = 'validation_failed';
    END IF;
    IF NEW.end_date IS NOT NULL AND NEW.start_date IS NULL THEN
        RAISE EXCEPTION 'a line with an end date needs a start date' USING COLUMN = 'start_date', HINT = 'validation_failed';
    ELSIF NEW.end_date < NEW.start_date THEN
        RAISE EXCEPTION 'the line ends before it starts' USING COLUMN = 'end_date', HINT = 'validation_failed';
    END IF;
    NEW.problem_count := num_nonnulls(NEW.configuration_error, NEW.bundle_error);
    IF TG_OP = 'INSERT' THEN
        NEW.sort_order := coalesce(NEW.sort_order,
            (SELECT max(sort_order) FROM crm.quote_line WHERE quote_id = NEW.quote_id AND NOT is_deleted) + 1, 1);
    END IF;
    RETURN NEW;
END;
$$;

UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.quote_line'::regclass AND column_name = 'problem_count';

-- ---------------------------------------------------------------------------
-- Подписка-бандл
-- ---------------------------------------------------------------------------

-- Подписка-бандл, вместе с которой меняют эту. Пока бандл в корзине, его части — сами по себе.
CREATE FUNCTION crm.whole_subscription(s crm.subscription) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT id::text FROM crm.subscription WHERE id = s.parent_subscription_id AND NOT is_deleted
$$;

-- 0046 + строка о компоненте стоит под строкой о его бандле.
CREATE OR REPLACE FUNCTION crm.check_subscription_line(l crm.quote_line, q crm.quote, s crm.subscription) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_entry   crm.pricebook_entry;
    v_refusal record;
BEGIN
    SELECT * INTO v_entry FROM crm.pricebook_entry WHERE id = l.pricebook_entry_id;
    SELECT * INTO v_refusal FROM crm.subscription_refusal(s, l.start_date, l.is_renewal, NULL);
    IF q.account_id IS DISTINCT FROM s.account_id::text THEN
        RAISE EXCEPTION 'subscription % belongs to another account', s.name USING COLUMN = 'subscription_id', HINT = 'validation_failed';
    ELSIF ROW(v_entry.product_id::text, v_entry.selling_model, v_entry.billing_period, q.currency)
          IS DISTINCT FROM ROW(s.product_id::text, s.selling_model, s.billing_period, s.currency) THEN
        RAISE EXCEPTION 'the price must have the same product, selling model, billing period and currency as subscription %', s.name
            USING COLUMN = 'pricebook_entry_id', HINT = 'validation_failed';
    ELSIF EXISTS (SELECT 1 FROM crm.quote_line
                   WHERE quote_id = l.quote_id AND subscription_id = s.id AND id <> l.id AND NOT is_deleted) THEN
        RAISE EXCEPTION 'subscription % is already in this quote', s.name USING COLUMN = 'subscription_id', HINT = 'validation_failed';
    ELSIF crm.whole_subscription(s) IS DISTINCT FROM (SELECT subscription_id::text FROM crm.quote_line WHERE id = l.parent_line_id) THEN
        RAISE EXCEPTION '%', CASE WHEN crm.whole_subscription(s) IS NULL THEN format('subscription %s is not a part of this bundle', s.name)
                                  ELSE format('subscription %s is a part of %s: change the whole bundle', s.name,
                                              (SELECT name FROM crm.subscription WHERE id = s.parent_subscription_id)) END
            USING COLUMN = 'subscription_id', HINT = 'validation_failed';
    ELSIF v_refusal.message IS NOT NULL THEN
        RAISE EXCEPTION '%', v_refusal.message USING COLUMN = v_refusal.field, HINT = 'validation_failed';
    END IF;
END;
$$;

-- Глубина строки в бандле: у верхней — ноль.
CREATE FUNCTION crm.line_level(l crm.quote_line) RETURNS integer
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_level integer := 0;
    v_up    text := l.parent_line_id;
BEGIN
    WHILE v_up IS NOT NULL LOOP
        v_level := v_level + 1;
        SELECT parent_line_id INTO v_up FROM crm.quote_line WHERE id = v_up;
    END LOOP;
    RETURN v_level;
END;
$$;

-- 0050 + бандлы.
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
    v_whole crm.record_id;
BEGIN
    SELECT * INTO q FROM crm.quote WHERE id = p_quote FOR NO KEY UPDATE;
    -- Другая квота могла изменить ту же подписку: по очереди и всегда в одном порядке.
    PERFORM 1 FROM crm.subscription
      WHERE id IN (SELECT subscription_id FROM crm.quote_line WHERE quote_id = p_quote AND NOT is_deleted)
      ORDER BY id FOR NO KEY UPDATE;
    FOR l IN SELECT x.*, coalesce(p.period_total, x.quantity * x.unit_price) AS exact_total
               FROM crm.quote_line x LEFT JOIN crm.quote_line_pricing p ON p.line_id = x.id
              WHERE x.quote_id = p_quote AND NOT x.is_deleted AND x.selling_model <> 'One-time'
              -- Бандл — раньше своих компонентов: их подписки ссылаются на его.
              ORDER BY crm.line_level(x), x.sort_order, x.id
    LOOP
        SELECT * INTO s FROM crm.subscription WHERE id = l.subscription_id;
        SELECT message INTO v_wrong FROM crm.subscription_refusal(s, l.start_date, l.is_renewal, l.prior_version);
        IF v_wrong IS NOT NULL THEN
            RAISE EXCEPTION 'line %: %', l.name, v_wrong USING HINT = 'subscription_changed';
        ELSIF s.version IS DISTINCT FROM l.prior_version THEN
            RAISE EXCEPTION 'line %: subscription % has changed since the quote was made: update the prices of the quote first',
                l.name, s.name USING HINT = 'subscription_changed';
        END IF;
        -- Компонент отменённого бандла, которого у клиента ещё не было.
        CONTINUE WHEN l.quantity = 0 AND (s.id IS NULL OR l.is_renewal);
        IF q.account_id IS NULL THEN
            RAISE EXCEPTION 'choose the account of the quote: its subscriptions belong to it'
                USING COLUMN = 'account_id', HINT = 'validation_failed';
        END IF;
        IF s.id IS NOT NULL AND NOT l.is_renewal THEN
            -- Столько же всего, но другое число на бандл.
            UPDATE crm.subscription SET component_quantity = l.component_quantity
             WHERE id = s.id AND component_quantity IS DISTINCT FROM l.component_quantity AND l.parent_line_id IS NOT NULL;
            -- Часть меняли без бандла (он в корзине): вернётся он — её количество должно остаться таким же.
            IF l.parent_line_id IS NULL AND l.quantity > 0 THEN
                UPDATE crm.subscription t
                   SET component_quantity = CASE WHEN x.exact THEN x.per_bundle ELSE l.quantity END,
                       quantity_rule = CASE WHEN x.exact THEN t.quantity_rule ELSE 'Per order' END
                  FROM (SELECT v.per_bundle, crm.component_total(s.quantity_rule, v.per_bundle, w.quantity) = l.quantity AS exact
                          FROM crm.subscription w
                         CROSS JOIN LATERAL (SELECT CASE WHEN s.quantity_rule = 'Per order' THEN l.quantity
                                                         ELSE round(l.quantity / nullif(w.quantity, 0), 2) END) AS v (per_bundle)
                         WHERE w.id = s.parent_subscription_id) x
                 WHERE t.id = s.id AND l.quantity IS DISTINCT FROM s.quantity;
            END IF;
            CONTINUE WHEN l.change_type = 'No change';
            SELECT x.name INTO v_wrong FROM crm.subscription x
             WHERE x.parent_subscription_id = s.id AND NOT x.is_deleted AND x.status = 'Active'
               AND NOT EXISTS (SELECT 1 FROM crm.quote_line WHERE quote_id = p_quote AND subscription_id = x.id AND NOT is_deleted) LIMIT 1;
            IF v_wrong IS NOT NULL THEN
                RAISE EXCEPTION 'line %: component % of this bundle is not in the quote: make a new quote', l.name, v_wrong
                    USING HINT = 'subscription_changed';
            END IF;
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
            -- Строку компонента из продления могли убрать нарочно, но только ту, которая в нём была.
            SELECT x.name INTO v_wrong FROM crm.subscription x
             WHERE x.parent_subscription_id = s.id AND NOT x.is_deleted AND x.status = 'Active' AND x.created_date > l.created_date
               AND NOT EXISTS (SELECT 1 FROM crm.quote_line WHERE quote_id = p_quote AND subscription_id = x.id AND NOT is_deleted) LIMIT 1;
            IF v_wrong IS NOT NULL THEN
                RAISE EXCEPTION 'line %: component % was bought after this quote was made: renew the subscription again', l.name, v_wrong
                    USING HINT = 'subscription_changed';
            END IF;
            v_start := coalesce(l.start_date, crm.local_date(now()));
            v_end := CASE WHEN l.selling_model = 'Term'
                          THEN coalesce(l.end_date, crm.add_periods(v_start, l.term::integer, l.billing_period) - 1) END;
            -- Компонент той же модели живёт вместе с бандлом; иначе это отдельная подписка.
            SELECT coalesce(CASE WHEN NOT p.is_renewal THEN p.subscription_id END,
                            (SELECT id FROM crm.subscription WHERE quote_line_id = p.id AND NOT is_deleted)) INTO v_whole
              FROM crm.quote_line p WHERE p.id = l.parent_line_id AND p.selling_model = l.selling_model;
            INSERT INTO crm.subscription
                   (account_id, product_id, status, quantity, unit_price, period_total, currency, selling_model, billing_period,
                    start_date, end_date, changed_on, list_price, discount_percent, discount_amount, version,
                    pricebook_entry_id, quote_line_id, renewed_from_id, attributes,
                    parent_subscription_id, bundle_component_id, component_quantity, quantity_rule, is_included)
            VALUES (q.account_id, l.product_id, 'Active', l.quantity, l.unit_price, round(l.exact_total, 2), q.currency,
                    l.selling_model, l.billing_period, v_start, v_end, v_start, l.list_price, l.discount_percent,
                    l.discount_amount, 1, l.pricebook_entry_id, l.id, s.id, l.attributes,
                    v_whole, CASE WHEN v_whole IS NOT NULL THEN l.bundle_component_id END, CASE WHEN v_whole IS NOT NULL THEN l.component_quantity END,
                    CASE WHEN v_whole IS NOT NULL THEN l.quantity_rule END, v_whole IS NOT NULL AND l.is_included)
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
-- Права: состав — как у продуктов, новые поля строки и подписки — кому открыты они сами.
-- ---------------------------------------------------------------------------

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT p.role_id, o.rel, p.can_read, p.can_create, p.can_edit, p.can_delete, p.view_all, p.modify_all
  FROM crm.object_permission p
 CROSS JOIN (VALUES ('crm.bundle_group'::regclass), ('crm.bundle_component'::regclass)) AS o (rel)
 WHERE p.object_rel = 'crm.product'::regclass
ON CONFLICT DO NOTHING;

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND (f.object_rel IN ('crm.bundle_group'::regclass, 'crm.bundle_component'::regclass)
        OR (f.object_rel IN ('crm.quote_line'::regclass, 'crm.subscription'::regclass)
            AND f.column_name IN ('parent_line_id', 'root_line_id', 'parent_subscription_id', 'bundle_component_id', 'component_quantity',
                                  'quantity_rule', 'is_included', 'bundle_error')))
ON CONFLICT DO NOTHING;
