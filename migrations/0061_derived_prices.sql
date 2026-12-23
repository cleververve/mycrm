-- 0061_derived_prices.sql
-- Производные цены, себестоимость и маржа, ступени цены клиента (MC-37, docs/derived-prices.md). Считает сервер
-- (server/src/quotes.rs).

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(format('field %s of %s', f.column_name, f.object_rel), ', ') INTO v_taken FROM crm.field f
      JOIN (VALUES ('crm.pricebook_entry'::regclass, ARRAY['derived_percent', 'derived_scope', 'derived_product_id', 'derived_class_id']),
                   ('crm.product', ARRAY['unit_cost', 'cost_currency', 'cost_period']),
                   ('crm.contracted_price', ARRAY['product_class_id', 'discount_percent', 'quantity_from']),
                   ('crm.subscription', ARRAY['derived_base']),
                   ('crm.quote_line', ARRAY['derived_percent', 'derived_base', 'contracted_discount', 'price_error', 'unit_cost', 'cost_period',
                                            'total_cost', 'margin', 'margin_percent', 'cost_missing']),
                   ('crm.quote', ARRAY['total_cost', 'margin', 'margin_percent', 'uncosted_lines'])) x (rel, names)
        ON x.rel = f.object_rel AND f.column_name = ANY (x.names);
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'derived prices and costs need names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
END;
$$;

-- Раньше правило могло читать среднюю скидку и чистые суммы; теперь это отказ (circular_rule): каждый расчёт давал бы новую цену.
DO $$
DECLARE
    v_rules text;
BEGIN
    SELECT string_agg(r.name, ', ' ORDER BY r.name) INTO v_rules FROM (
        SELECT format('price rule "%s"', p.label) AS name, array_agg(f.used_rel) AS rels, array_agg(f.used_column) AS columns
          FROM crm.price_rule p JOIN crm.price_rule_field f ON f.rule_id = p.id GROUP BY p.id
        UNION ALL
        SELECT format('price procedure "%s"', p.label), array_agg(f.used_rel), array_agg(f.used_column)
          FROM crm.price_procedure p JOIN crm.price_procedure_field f ON f.procedure_id = p.id GROUP BY p.id
        UNION ALL
        SELECT format('configuration rule "%s"', p.label), array_agg(f.used_rel), array_agg(f.used_column)
          FROM crm.config_rule p JOIN crm.config_rule_field f ON f.rule_id = p.id GROUP BY p.id) r
     WHERE EXISTS (SELECT 1 FROM crm.fields_behind(r.rels, r.columns) b
                    WHERE (b.used_rel = 'crm.quote_line'::regclass AND b.used_column IN ('net_discount', 'list_amount', 'net_amount', 'problem_count'))
                       OR (b.used_rel = 'crm.quote'::regclass AND b.used_column = 'average_discount'));
    IF v_rules IS NOT NULL THEN
        RAISE EXCEPTION 'these read what the calculation itself sets (discounts, net amounts, problems of a quote): %; change or delete them, then update', v_rules;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Цена прайс-листа: процент от чистых цен других строк
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.pricebook_entry', 'derived_percent',    'decimal',  'Percent of Other Lines', p_precision => 9, p_scale => 4);
SELECT crm.add_field('crm.pricebook_entry', 'derived_scope',      'picklist', 'Lines Of');
SELECT crm.add_field('crm.pricebook_entry', 'derived_product_id', 'lookup',   'Only Product', p_parent => 'crm.product');
SELECT crm.add_field('crm.pricebook_entry', 'derived_class_id',   'lookup',   'Only Product Class', p_parent => 'crm.product_class');
SELECT crm.set_picklist_values('crm.pricebook_entry', 'derived_scope', ARRAY['Quote', 'Bundle']);
ALTER TABLE crm.pricebook_entry
    ADD CONSTRAINT pricebook_entry_derived_percent_check CHECK (derived_percent > 0 AND derived_percent <= 1000),
    ADD CONSTRAINT pricebook_entry_derived_scope_check CHECK (derived_scope IN ('Quote', 'Bundle'));

CREATE FUNCTION crm.tg_pricebook_entry_derived() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.derived_percent IS NOT NULL THEN
        NEW.derived_scope := coalesce(NEW.derived_scope, 'Quote');
        NEW.unit_price := coalesce(NEW.unit_price, 0);
        IF NEW.unit_price <> 0 THEN
            RAISE EXCEPTION 'a price that is a percent of other lines has no amount of its own: leave it 0'
                USING COLUMN = 'unit_price', HINT = 'validation_failed';
        END IF;
    ELSIF num_nonnulls(NEW.derived_scope, NEW.derived_product_id, NEW.derived_class_id) > 0 THEN
        RAISE EXCEPTION 'enter the percent of other lines, or clear which lines it is taken from'
            USING COLUMN = 'derived_percent', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER derived_price BEFORE INSERT OR UPDATE ON crm.pricebook_entry
    FOR EACH ROW EXECUTE FUNCTION crm.tg_pricebook_entry_derived();

-- 0041 + от каких строк берётся процент; сам процент меняют, как и сумму.
CREATE OR REPLACE FUNCTION crm.tg_pricebook_entry_model() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Дождаться новых строк, которым уже посчитали цену по прежней модели.
    PERFORM 1 FROM crm.pricebook_entry WHERE id = NEW.id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM crm.quote_line WHERE pricebook_entry_id = NEW.id) THEN
        IF ROW(OLD.selling_model, OLD.billing_period) IS DISTINCT FROM ROW(NEW.selling_model, NEW.billing_period) THEN
            RAISE EXCEPTION 'the selling model and the billing period cannot be changed: there are quotes with this price. Create another price instead'
                USING COLUMN = CASE WHEN NEW.selling_model <> OLD.selling_model THEN 'selling_model' ELSE 'billing_period' END;
        END IF;
        RAISE EXCEPTION 'what this price is a percent of cannot be changed: there are quotes with this price. Create another price instead'
            USING HINT = 'validation_failed',
                  COLUMN = CASE WHEN NEW.derived_scope IS DISTINCT FROM OLD.derived_scope AND NEW.derived_percent IS NOT NULL AND OLD.derived_percent IS NOT NULL
                                    THEN 'derived_scope'
                                WHEN NEW.derived_product_id IS DISTINCT FROM OLD.derived_product_id THEN 'derived_product_id'
                                WHEN NEW.derived_class_id IS DISTINCT FROM OLD.derived_class_id THEN 'derived_class_id'
                                ELSE 'derived_percent' END;
    END IF;
    RETURN NULL;
END;
$$;

DROP TRIGGER quoted_model ON crm.pricebook_entry;
CREATE TRIGGER quoted_model AFTER UPDATE ON crm.pricebook_entry
    FOR EACH ROW WHEN (ROW(OLD.selling_model, OLD.billing_period, OLD.derived_percent IS NULL, OLD.derived_scope, OLD.derived_product_id,
                           OLD.derived_class_id)
                       IS DISTINCT FROM ROW(NEW.selling_model, NEW.billing_period, NEW.derived_percent IS NULL, NEW.derived_scope,
                                            NEW.derived_product_id, NEW.derived_class_id))
    EXECUTE FUNCTION crm.tg_pricebook_entry_model();

-- В сделке без квоты процент брать не от чего: продукт молча стоил бы ноль.
CREATE FUNCTION crm.tg_derived_in_quote() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM crm.pricebook_entry WHERE id = NEW.pricebook_entry_id AND derived_percent IS NOT NULL) THEN
        RAISE EXCEPTION 'this price is a percent of other lines of a quote: add the product to a quote of this opportunity'
            USING COLUMN = 'pricebook_entry_id', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER derived_in_quote_ins BEFORE INSERT ON crm.opportunity_product
    FOR EACH ROW WHEN (NEW.quote_line_id IS NULL) EXECUTE FUNCTION crm.tg_derived_in_quote();
CREATE TRIGGER derived_in_quote_upd BEFORE UPDATE ON crm.opportunity_product
    FOR EACH ROW WHEN (NEW.quote_line_id IS NULL AND NEW.pricebook_entry_id IS DISTINCT FROM OLD.pricebook_entry_id)
    EXECUTE FUNCTION crm.tg_derived_in_quote();

-- Ссылка, очищенная вместе с записью, превратила бы «20 % от софта» в «20 % от всей квоты».
CREATE FUNCTION crm.tg_derived_price_target() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_price text;
BEGIN
    SELECT name INTO v_price FROM crm.pricebook_entry WHERE NEW.id IN (derived_product_id, derived_class_id) ORDER BY is_deleted, name LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION '"%" is used by the price "%", which is a percent of it', NEW.name, v_price USING HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER derived_price_target BEFORE UPDATE ON crm.product
    FOR EACH ROW WHEN (NEW.is_deleted AND NOT OLD.is_deleted) EXECUTE FUNCTION crm.tg_derived_price_target();
CREATE TRIGGER derived_price_target BEFORE UPDATE ON crm.product_class
    FOR EACH ROW WHEN (NEW.is_deleted AND NOT OLD.is_deleted) EXECUTE FUNCTION crm.tg_derived_price_target();

-- ---------------------------------------------------------------------------
-- Цена клиента: для продукта или класса, ценой или скидкой, со ступенями
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.contracted_price', 'product_class_id', 'lookup',  'Product Class', p_parent => 'crm.product_class');
SELECT crm.add_field('crm.contracted_price', 'discount_percent', 'decimal', 'Discount From List (%)', p_precision => 5, p_scale => 2);
SELECT crm.add_field('crm.contracted_price', 'quantity_from',    'decimal', 'Quantity From', p_precision => 12, p_scale => 2);
-- Заполнение, а не правка: авторы и даты цен прежние.
SET LOCAL crm.system_update = 'on';
UPDATE crm.contracted_price SET quantity_from = 0;
SET LOCAL crm.system_update = 'off';
ALTER TABLE crm.contracted_price
    ALTER COLUMN product_id DROP NOT NULL,
    ALTER COLUMN unit_price DROP NOT NULL,
    ALTER COLUMN quantity_from SET DEFAULT 0,
    ALTER COLUMN quantity_from SET NOT NULL,
    ADD CONSTRAINT contracted_price_discount_percent_check CHECK (discount_percent BETWEEN 0 AND 100),
    ADD CONSTRAINT contracted_price_quantity_from_check CHECK (quantity_from >= 0),
    DROP CONSTRAINT contracted_price_dates_overlap,
    -- На один день и одну ступень — одна цена.
    ADD CONSTRAINT contracted_price_dates_overlap
        EXCLUDE USING gist (account_id WITH =, (coalesce(product_id::text, product_class_id::text)) WITH =, selling_model WITH =,
                            (coalesce(billing_period, '')) WITH =, currency WITH =, quantity_from WITH =,
                            daterange(valid_from, valid_to, '[]') WITH &&)
        WHERE (NOT is_deleted);
UPDATE crm.field SET is_required = false
 WHERE object_rel = 'crm.contracted_price'::regclass AND column_name IN ('product_id', 'unit_price');
CREATE INDEX contracted_price_target_idx ON crm.contracted_price (account_id, (coalesce(product_id::text, product_class_id::text)))
    WHERE NOT is_deleted;

CREATE FUNCTION crm.tg_contracted_price() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.quantity_from := coalesce(NEW.quantity_from, 0);
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 AND num_nonnulls(NEW.product_id, NEW.product_class_id) = 0 THEN
        -- Продукт или класс удаляют окончательно: база очищает ссылку на него.
        RAISE not_null_violation USING MESSAGE = 'a contracted price cannot do without its product', COLUMN = 'product_id';
    ELSIF num_nonnulls(NEW.product_id, NEW.product_class_id) <> 1 THEN
        RAISE EXCEPTION 'choose a product or a product class, one of them'
            USING COLUMN = CASE WHEN NEW.product_id IS NULL THEN 'product_id' ELSE 'product_class_id' END, HINT = 'validation_failed';
    ELSIF num_nonnulls(NEW.unit_price, NEW.discount_percent) <> 1 THEN
        RAISE EXCEPTION 'enter a price or a discount, one of them'
            USING COLUMN = CASE WHEN NEW.unit_price IS NULL THEN 'unit_price' ELSE 'discount_percent' END, HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER contracted_price_check BEFORE INSERT OR UPDATE ON crm.contracted_price
    FOR EACH ROW EXECUTE FUNCTION crm.tg_contracted_price();

DROP FUNCTION crm.contracted_price_of(text, text, text, text, text);
-- Строка — то, о чём договорились для этого количества: цена или скидка. Договорённости нет — строк нет.
CREATE FUNCTION crm.contracted_price_of(p_account text, p_currency text, p_product text, p_model text, p_period text, p_quantity numeric)
RETURNS TABLE (unit_price numeric, discount_percent numeric)
LANGUAGE sql STABLE AS $$
    SELECT c.unit_price, c.discount_percent FROM crm.contracted_price c
     WHERE c.account_id = p_account AND NOT c.is_deleted
       AND coalesce(c.product_id::text, c.product_class_id::text)
           = ANY (ARRAY[p_product, (SELECT product_class_id::text FROM crm.product WHERE id = p_product)])
       AND c.selling_model = p_model AND coalesce(c.billing_period, '') = coalesce(p_period, '') AND c.currency = p_currency
       AND daterange(c.valid_from, c.valid_to, '[]') @> crm.local_date(now()) AND c.quantity_from <= coalesce(p_quantity, 0)
     ORDER BY c.product_id IS NULL, c.quantity_from DESC LIMIT 1
$$;

-- ---------------------------------------------------------------------------
-- Себестоимость
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.product', 'unit_cost',     'decimal',  'Unit Cost', p_precision => 18, p_scale => 4);
SELECT crm.add_field('crm.product', 'cost_currency', 'picklist', 'Cost Currency');
SELECT crm.add_field('crm.product', 'cost_period',   'picklist', 'Cost Per');
ALTER TABLE crm.product
    ALTER COLUMN cost_currency SET DEFAULT 'USD',
    ADD CONSTRAINT product_unit_cost_check CHECK (unit_cost >= 0),
    ADD CONSTRAINT product_cost_period_check CHECK (cost_period IN ('Month', 'Quarter', 'Year'));
INSERT INTO crm.picklist_value (object_rel, column_name, value, label, sort_order, is_active, is_default)
SELECT 'crm.product'::regclass, 'cost_currency', value, label, sort_order, is_active, value = 'USD'
  FROM crm.picklist_value WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency';
SELECT crm.set_picklist_values('crm.product', 'cost_period', ARRAY['Month', 'Quarter', 'Year']);
-- История — если у продукта ещё есть место среди отслеживаемых полей.
SELECT crm.set_field_history('crm.product', 'unit_cost', true)
 WHERE (SELECT count(*) FROM crm.field WHERE object_rel = 'crm.product'::regclass AND track_history) < 20;

-- Себестоимость в другой валюте для квоты неизвестна.
CREATE FUNCTION crm.product_cost(p_product text, p_currency text) RETURNS TABLE (unit_cost numeric, cost_period text)
LANGUAGE sql STABLE AS $$
    SELECT unit_cost, cost_period FROM crm.product WHERE id = p_product AND unit_cost IS NOT NULL AND coalesce(cost_currency, 'USD') = p_currency
$$;

-- ---------------------------------------------------------------------------
-- Строка, квота и подписка
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.quote_line', 'derived_percent',     'decimal',  'Percent of Other Lines', p_precision => 9, p_scale => 4);
SELECT crm.add_field('crm.quote_line', 'derived_base',        'decimal',  'Net of Those Lines', p_precision => 24, p_scale => 6);
SELECT crm.add_field('crm.quote_line', 'contracted_discount', 'decimal',  'Contracted Discount (%)', p_precision => 5, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'price_error',         'textarea', 'Price Problem');
SELECT crm.add_field('crm.quote_line', 'unit_cost',           'decimal',  'Unit Cost', p_precision => 18, p_scale => 4);
SELECT crm.add_field('crm.quote_line', 'cost_period',         'text',     'Cost Per', p_length => 40);
SELECT crm.add_field('crm.quote_line', 'total_cost',          'decimal',  'Total Cost', p_precision => 24, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'margin',              'decimal',  'Margin', p_precision => 24, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'margin_percent',      'decimal',  'Margin (%)', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'cost_missing',        'integer',  'Cost Unknown');
SELECT crm.add_field('crm.subscription', 'derived_base',      'decimal',  'Net of Other Lines', p_precision => 24, p_scale => 6);

-- Скидка от 33,33 — уже не копейки, а на тысяче мест это рубли: показать надо ту цену, по которой считали.
-- Точность стандартного поля alter_field не меняет.
UPDATE crm.field SET is_custom = true WHERE object_rel = 'crm.quote_line'::regclass AND column_name = 'contracted_price';
SELECT crm.alter_field('crm.quote_line', 'contracted_price', p_precision => 24, p_scale => 6);
UPDATE crm.field SET is_custom = false WHERE object_rel = 'crm.quote_line'::regclass AND column_name = 'contracted_price';

-- Из чего сложена база подписки: разовое — суммой, остальное — подписками, чьё состояние меняется без неё.
CREATE TABLE crm.subscription_base (
    subscription_id crm.record_id PRIMARY KEY REFERENCES crm.subscription (id) ON DELETE CASCADE,
    fixed           numeric NOT NULL,
    sources         text[]  NOT NULL
);
COMMENT ON TABLE crm.subscription_base IS 'От чего берёт процент подписка с производной ценой; пишет принятие квоты.';

-- То же у строки квоты: {"fixed", "lines": [Id строк], "kept": [Id подписок, которых в квоте нет]}.
ALTER TABLE crm.quote_line_pricing ADD COLUMN sources jsonb;

-- База подписки для строки, которая начинается p_from: {"fixed", "sources": [{"id", "latest", "total", "months", "active"}]}.
-- Источник — его последняя подписка: продлению нужна продлённая, изменению — та, что действует с p_from. Закончился раньше и не
-- продлён — его больше нет. При продлении «раньше» — раньше самой p_subscription: источник ещё могут продлить следом.
CREATE FUNCTION crm.subscription_sources(p_subscription text, p_renewal boolean, p_from date) RETURNS jsonb
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE chain AS (
        SELECT x.id COLLATE "C" AS source, x.id COLLATE "C" AS current, s.end_date, 0 AS step
          FROM crm.subscription_base b CROSS JOIN LATERAL unnest(b.sources) AS x (id) JOIN crm.subscription s ON s.id = x.id
         WHERE b.subscription_id = p_subscription
        UNION ALL
        SELECT c.source, n.id::text, n.end_date, c.step + 1
          FROM chain c JOIN crm.subscription n ON n.renewed_from_id = c.current AND NOT n.is_deleted
         WHERE (p_renewal OR c.end_date < p_from) AND c.step < 100),
    last AS (SELECT DISTINCT ON (source) source, current FROM chain ORDER BY source, step DESC),
    -- Прежняя подписка и её продление могли попасть в источники обе: считается одна.
    one AS (SELECT DISTINCT ON (current) source, current FROM last ORDER BY current, source)
    SELECT jsonb_build_object('fixed', b.fixed::text, 'sources', coalesce(
               (SELECT jsonb_agg(jsonb_build_object('id', l.source, 'latest', l.current, 'months', crm.period_months(s.billing_period),
                                                    'active', a.active, 'total', CASE WHEN a.active THEN h.period_total ELSE 0 END::text)
                                 ORDER BY l.source)
                  FROM one l JOIN crm.subscription s ON s.id = l.current AND NOT s.is_deleted
                 CROSS JOIN LATERAL (SELECT s.status = 'Active'
                                            AND NOT coalesce(s.end_date < CASE WHEN p_renewal THEN o.end_date ELSE p_from END, false) AS active) a
                 CROSS JOIN LATERAL (SELECT period_total FROM crm.subscription_change WHERE subscription_id = s.id ORDER BY version DESC LIMIT 1) h),
               '[]'))
      FROM crm.subscription_base b JOIN crm.subscription o ON o.id = b.subscription_id WHERE b.subscription_id = p_subscription
$$;

-- Подписка, которую строка создала или меняет.
CREATE FUNCTION crm.line_subscription(l crm.quote_line) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN l.subscription_id IS NOT NULL AND NOT l.is_renewal THEN l.subscription_id::text
                ELSE (SELECT id::text FROM crm.subscription WHERE quote_line_id = l.id AND NOT is_deleted) END
$$;

-- Копия квоты: процент берётся от её собственных строк. p_lines — {"Id прежней строки": "Id новой"}.
CREATE FUNCTION crm.carry_sources(p_lines jsonb) RETURNS void
LANGUAGE sql AS $$
    UPDATE crm.quote_line_pricing p
       SET sources = jsonb_set(p.sources, '{lines}', coalesce((SELECT jsonb_agg(coalesce(p_lines ->> id, id) ORDER BY coalesce(p_lines ->> id, id))
                                                                 FROM jsonb_array_elements_text(p.sources -> 'lines') id), '[]'))
     WHERE p.sources IS NOT NULL AND p.line_id IN (SELECT value FROM jsonb_each_text(p_lines))
$$;

-- 0046 + источники производной цены.
CREATE OR REPLACE FUNCTION crm.save_line_steps(p_steps jsonb) RETURNS void
LANGUAGE sql AS $$
    INSERT INTO crm.quote_line_pricing (line_id, steps, period_total, sources)
    SELECT x.id, x.steps, x.period_total, nullif(x.sources, 'null')
      FROM jsonb_to_recordset(p_steps) AS x (id text, steps jsonb, period_total numeric, sources jsonb)
        ON CONFLICT (line_id) DO UPDATE SET steps = excluded.steps, period_total = excluded.period_total, sources = excluded.sources
$$;

-- 0047 + маржа.
CREATE OR REPLACE FUNCTION crm.tg_quote_line_net() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    -- У изменения подписки — новое количество за весь её срок; без изменений новой уступки нет.
    v_units numeric := CASE WHEN NEW.change_type = 'No change' THEN 0
                            ELSE NEW.quantity * crm.line_whole_periods(NEW.selling_model, NEW.billing_period, NEW.term,
                                     NEW.start_date, NEW.end_date, NEW.subscription_id, NEW.is_renewal) END;
BEGIN
    NEW.list_amount  := round(v_units * NEW.list_price, 2);
    NEW.net_amount   := round(v_units * NEW.unit_price, 2);
    -- Выше прайса в 100 раз и больше — значит, «скидки нет»: точное число не влезло бы в колонку.
    NEW.net_discount := CASE WHEN v_units <> 0 AND NEW.list_price > 0
                             THEN greatest(round(100 - 100 * NEW.unit_price / NEW.list_price, 2), -9999) END;
    NEW.margin := NEW.total_price - NEW.total_cost;
    -- greatest пропускает NULL: без проверки неизвестная маржа стала бы −9999.
    NEW.margin_percent := CASE WHEN NEW.total_price > 0 AND NEW.margin IS NOT NULL THEN greatest(round(100 * NEW.margin / NEW.total_price, 2), -9999) END;
    NEW.cost_missing := (NEW.total_cost IS NULL)::integer;
    RETURN NEW;
END;
$$;

-- 0052 + ошибка цены.
CREATE OR REPLACE FUNCTION crm.tg_quote_line_problems() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.problem_count := num_nonnulls(NEW.configuration_error, NEW.bundle_error, NEW.rule_error, NEW.price_error);
    RETURN NEW;
END;
$$;

-- Пересчёт, а не правка, как в 0047.
SET LOCAL crm.system_update = 'on';
UPDATE crm.quote_line SET sort_order = sort_order;

SELECT crm.add_rollup('crm.quote', 'total_cost',     'Total Cost',         'crm.quote_line', 'sum', 'total_cost');
SELECT crm.add_rollup('crm.quote', 'uncosted_lines', 'Lines Without Cost', 'crm.quote_line', 'sum', 'cost_missing');
SELECT crm.add_field('crm.quote', 'margin',         'decimal', 'Margin', p_precision => 24, p_scale => 2);
SELECT crm.add_field('crm.quote', 'margin_percent', 'decimal', 'Margin (%)', p_precision => 12, p_scale => 2);

CREATE OR REPLACE FUNCTION crm.tg_quote_discount() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.average_discount := CASE WHEN NEW.list_total > 0
                                 THEN greatest(round(100 - 100 * NEW.net_total / NEW.list_total, 2), -9999) END;
    -- Хотя бы у одной строки себестоимость неизвестна — неизвестна и маржа квоты.
    NEW.margin := CASE WHEN NEW.uncosted_lines = 0 THEN NEW.total - NEW.total_cost END;
    NEW.margin_percent := CASE WHEN NEW.total > 0 AND NEW.margin IS NOT NULL THEN greatest(round(100 * NEW.margin / NEW.total, 2), -9999) END;
    RETURN NEW;
END;
$$;
UPDATE crm.quote SET is_primary = is_primary;
SET LOCAL crm.system_update = 'off';

UPDATE crm.field SET is_read_only = true
 WHERE (object_rel = 'crm.quote_line'::regclass
        AND column_name IN ('derived_percent', 'derived_base', 'contracted_discount', 'price_error', 'unit_cost', 'cost_period', 'total_cost',
                            'margin', 'margin_percent', 'cost_missing'))
    OR (object_rel = 'crm.quote'::regclass AND column_name IN ('margin', 'margin_percent'))
    OR (object_rel = 'crm.subscription'::regclass AND column_name = 'derived_base');

-- 0046 + производная цена, скидка клиента и себестоимость.
CREATE OR REPLACE FUNCTION crm.save_line_prices(p_prices jsonb) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    UPDATE crm.quote_line l
       SET list_price = x.list_price, contracted_price = x.contracted_price, unit_price = x.unit_price,
           total_price = x.total_price, change_type = x.change_type, prior_quantity = x.prior_quantity,
           prior_price = x.prior_price, prior_version = x.prior_version, derived_percent = x.derived_percent,
           derived_base = x.derived_base, contracted_discount = x.contracted_discount, price_error = x.price_error,
           unit_cost = x.unit_cost, cost_period = x.cost_period, total_cost = x.total_cost
      FROM jsonb_to_recordset(p_prices)
           AS x (id text, list_price numeric, contracted_price numeric, unit_price numeric, total_price numeric,
                 change_type text, prior_quantity numeric, prior_price numeric, prior_version bigint, derived_percent numeric,
                 derived_base numeric, contracted_discount numeric, price_error text, unit_cost numeric, cost_period text, total_cost numeric)
     WHERE l.id = x.id
       AND ROW(l.list_price, l.contracted_price, l.unit_price, l.total_price, l.change_type, l.prior_quantity, l.prior_price,
               l.prior_version, l.derived_percent, l.derived_base, l.contracted_discount, l.price_error, l.unit_cost, l.cost_period, l.total_cost)
           IS DISTINCT FROM ROW(x.list_price, x.contracted_price, x.unit_price, x.total_price, x.change_type, x.prior_quantity,
                                x.prior_price, x.prior_version, x.derived_percent, x.derived_base, x.contracted_discount, x.price_error,
                                x.unit_cost, x.cost_period, x.total_cost);
    PERFORM crm.save_line_steps(p_prices);
END;
$$;

-- 0051 + производная цена, ступень цены клиента и себестоимость.
CREATE OR REPLACE FUNCTION crm.settle_bundles(p_quote text, OUT changed boolean, OUT refused jsonb)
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
               derived_percent = CASE WHEN l.is_included OR NOT x.sold THEN l.derived_percent ELSE x.derived_percent END,
               contracted_price = CASE WHEN l.is_included OR NOT x.sold THEN l.contracted_price ELSE x.contracted END,
               contracted_discount = CASE WHEN l.is_included OR NOT x.sold THEN l.contracted_discount ELSE x.discount END,
               unit_cost = CASE WHEN x.sold THEN x.unit_cost ELSE l.unit_cost END,
               cost_period = CASE WHEN x.sold THEN x.cost_period ELSE l.cost_period END
          FROM (SELECT c.id, t.quantity, d.term, d.start_date, d.end_date, crm.is_on_sale(e) AS sold, e.unit_price, e.derived_percent,
                       coalesce(a.unit_price, round(e.unit_price * (1 - a.discount_percent / 100), 6)) AS contracted,
                       a.discount_percent AS discount, k.unit_cost, k.cost_period
                  FROM crm.quote_line c
                  JOIN crm.quote_line p ON p.id = c.parent_line_id
                  JOIN crm.quote q ON q.id = c.quote_id
                  LEFT JOIN crm.pricebook_entry e ON e.id = c.pricebook_entry_id
                 CROSS JOIN LATERAL (SELECT crm.component_total(c.quantity_rule, c.component_quantity, p.quantity)) AS t (quantity)
                 CROSS JOIN LATERAL crm.component_dates(p, c.selling_model, c.billing_period, c.term, c.start_date, c.end_date) d
                  LEFT JOIN LATERAL crm.contracted_price_of(q.account_id, q.currency, e.product_id, e.selling_model, e.billing_period,
                                                            t.quantity) a ON true
                  LEFT JOIN LATERAL crm.product_cost(e.product_id, q.currency) k ON true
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

-- 0051 + база производной цены.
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
                   attributes = l.attributes, derived_base = l.derived_base,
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
                    pricebook_entry_id, quote_line_id, renewed_from_id, attributes, derived_base,
                    parent_subscription_id, bundle_component_id, component_quantity, quantity_rule, is_included)
            VALUES (q.account_id, l.product_id, 'Active', l.quantity, l.unit_price, round(l.exact_total, 2), q.currency,
                    l.selling_model, l.billing_period, v_start, v_end, v_start, l.list_price, l.discount_percent,
                    l.discount_amount, 1, l.pricebook_entry_id, l.id, s.id, l.attributes, l.derived_base,
                    v_whole, CASE WHEN v_whole IS NOT NULL THEN l.bundle_component_id END, CASE WHEN v_whole IS NOT NULL THEN l.component_quantity END,
                    CASE WHEN v_whole IS NOT NULL THEN l.quantity_rule END, v_whole IS NOT NULL AND l.is_included)
            RETURNING id INTO v_id;
        END IF;
        INSERT INTO crm.subscription_change
               (subscription_id, version, quote_line_id, changed_on, quantity, unit_price, period_total, amount)
        VALUES (v_id, CASE WHEN s.id IS NULL OR l.is_renewal THEN 1 ELSE s.version + 1 END, l.id, v_start, l.quantity,
                l.unit_price, l.exact_total, l.total_price);
    END LOOP;
    -- Строки уже стали подписками: отсюда производные знают, за чьим состоянием следить.
    INSERT INTO crm.subscription_base (subscription_id, fixed, sources)
    SELECT o.id, (p.sources ->> 'fixed')::numeric,
           ARRAY(SELECT DISTINCT u.id FROM (
                     SELECT crm.line_subscription(w) FROM crm.quote_line w
                      WHERE w.id IN (SELECT jsonb_array_elements_text(p.sources -> 'lines'))
                     UNION ALL SELECT jsonb_array_elements_text(p.sources -> 'kept')) AS u (id)
                  WHERE u.id IS NOT NULL ORDER BY u.id)
      FROM crm.quote_line x JOIN crm.quote_line_pricing p ON p.line_id = x.id
     CROSS JOIN LATERAL (SELECT crm.line_subscription(x)) AS o (id)
     WHERE x.quote_id = p_quote AND NOT x.is_deleted AND x.selling_model <> 'One-time' AND p.sources IS NOT NULL
       -- Купленная по обычной цене остаётся при ней, пока её не изменят: базы у неё нет.
       AND EXISTS (SELECT 1 FROM crm.subscription z WHERE z.id = o.id AND z.derived_base IS NOT NULL)
        ON CONFLICT (subscription_id) DO UPDATE SET fixed = excluded.fixed, sources = excluded.sources;
    UPDATE crm.quote SET accepted_date = now() WHERE id = p_quote;
END;
$$;

-- ---------------------------------------------------------------------------
-- Права. Себестоимость и маржа не открыты никому, кроме администратора: их открывают в правах на поля.
-- ---------------------------------------------------------------------------

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND ((f.object_rel = 'crm.pricebook_entry'::regclass
         AND f.column_name IN ('derived_percent', 'derived_scope', 'derived_product_id', 'derived_class_id'))
        OR (f.object_rel = 'crm.contracted_price'::regclass AND f.column_name IN ('product_class_id', 'discount_percent', 'quantity_from'))
        OR (f.object_rel = 'crm.quote_line'::regclass AND f.column_name = 'price_error'))
ON CONFLICT DO NOTHING;

-- Из чего взялась прайсовая цена, видит тот, кто видит её саму и чистую цену строк.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT p.role_id, f.object_rel, f.column_name, false
  FROM crm.field_permission p JOIN crm.field f ON f.object_rel = p.object_rel
 WHERE p.column_name = 'list_price'
   AND EXISTS (SELECT 1 FROM crm.field_permission n
                WHERE n.role_id = p.role_id AND n.object_rel = p.object_rel AND n.column_name = 'unit_price')
   AND ((f.object_rel = 'crm.quote_line'::regclass AND f.column_name IN ('derived_percent', 'derived_base', 'contracted_discount'))
        OR (f.object_rel = 'crm.subscription'::regclass AND f.column_name = 'derived_base'))
ON CONFLICT DO NOTHING;
