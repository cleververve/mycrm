-- MC-58: один список валют на всю CRM и начало предоплаченного пакета в группе-периоде.

-- ---------------------------------------------------------------------------
-- Валюты: список — у прайс-листа, у цены клиента и себестоимости — его копии. Раньше они расходились, а счёт в удалённой
-- валюте не заводился: останавливалось выставление всему клиенту.
-- ---------------------------------------------------------------------------

-- Где валюта записана: объект → колонка.
CREATE FUNCTION crm.currency_used_by(p_currency text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT o.label
      FROM (SELECT 'crm.pricebook'::regclass AS rel WHERE EXISTS (SELECT 1 FROM crm.pricebook WHERE currency = p_currency)
            UNION ALL SELECT 'crm.contracted_price' WHERE EXISTS (SELECT 1 FROM crm.contracted_price WHERE currency = p_currency)
            UNION ALL SELECT 'crm.product' WHERE EXISTS (SELECT 1 FROM crm.product WHERE cost_currency = p_currency)
            UNION ALL SELECT 'crm.quote' WHERE EXISTS (SELECT 1 FROM crm.quote WHERE currency = p_currency)
            UNION ALL SELECT 'crm.subscription' WHERE EXISTS (SELECT 1 FROM crm.subscription WHERE currency = p_currency)
            UNION ALL SELECT 'crm.sales_order' WHERE EXISTS (SELECT 1 FROM crm.sales_order WHERE currency = p_currency)
            UNION ALL SELECT 'crm.invoice' WHERE EXISTS (SELECT 1 FROM crm.invoice WHERE currency = p_currency)) AS u
      JOIN crm.object_type o ON o.rel = u.rel LIMIT 1
$$;

CREATE FUNCTION crm.tg_currency_values() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_user text;
BEGIN
    IF TG_OP = 'DELETE' THEN
        v_user := crm.currency_used_by(OLD.value);
        IF v_user IS NOT NULL THEN
            RAISE EXCEPTION 'the currency "%" is used by records of %: make it inactive instead of removing it', OLD.value, v_user
                USING COLUMN = 'currency', HINT = 'validation_failed';
        END IF;
        DELETE FROM crm.picklist_value
         WHERE (object_rel, column_name) IN (('crm.contracted_price'::regclass, 'currency'), ('crm.product'::regclass, 'cost_currency')) AND value = OLD.value;
        RETURN NULL;
    END IF;
    INSERT INTO crm.picklist_value (object_rel, column_name, value, label, sort_order, is_active, is_default)
    SELECT c.rel, c.col, NEW.value, NEW.label, NEW.sort_order, NEW.is_active, NEW.is_default
      FROM (VALUES ('crm.contracted_price'::regclass, 'currency'), ('crm.product'::regclass, 'cost_currency')) AS c (rel, col)
        ON CONFLICT (object_rel, column_name, value) DO UPDATE
       SET label = excluded.label, sort_order = excluded.sort_order, is_active = excluded.is_active, is_default = excluded.is_default;
    RETURN NULL;
END;
$$;
CREATE TRIGGER currency_changed AFTER INSERT OR UPDATE ON crm.picklist_value
    FOR EACH ROW WHEN (NEW.object_rel = 'crm.pricebook'::regclass AND NEW.column_name = 'currency') EXECUTE FUNCTION crm.tg_currency_values();
CREATE TRIGGER currency_removed AFTER DELETE ON crm.picklist_value
    FOR EACH ROW WHEN (OLD.object_rel = 'crm.pricebook'::regclass AND OLD.column_name = 'currency') EXECUTE FUNCTION crm.tg_currency_values();

-- Валюты, которые есть в записях, а из списка уже пропали: вернуть, но не предлагать.
INSERT INTO crm.picklist_value (object_rel, column_name, value, label, sort_order, is_active)
SELECT 'crm.pricebook'::regclass, 'currency', x.value, x.value, 1000, false
  FROM (SELECT currency FROM crm.pricebook UNION SELECT currency FROM crm.contracted_price UNION SELECT cost_currency FROM crm.product
        UNION SELECT currency FROM crm.quote UNION SELECT currency FROM crm.subscription UNION SELECT currency FROM crm.sales_order
        UNION SELECT currency FROM crm.invoice) AS x (value)
 WHERE btrim(x.value) <> ''
ON CONFLICT DO NOTHING;

-- Копии, какими они разошлись, — снова как список прайс-листа.
DELETE FROM crm.picklist_value c
 WHERE (c.object_rel, c.column_name) IN (('crm.contracted_price'::regclass, 'currency'), ('crm.product'::regclass, 'cost_currency'))
   AND NOT EXISTS (SELECT 1 FROM crm.picklist_value WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency' AND value = c.value);
UPDATE crm.picklist_value SET label = label WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency';

-- ---------------------------------------------------------------------------
-- 0077 + пакет в группе-периоде действует с её начала: купленный на второй год не сгорает в первом.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.accept_usage(p_quote text) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    l       crm.quote_line;
    s       crm.subscription;
    v_terms jsonb;
BEGIN
    UPDATE crm.order_line o
       SET usage_type_id = x.usage_type_id, included_usage = x.included_usage, usage_from = d.day,
           usage_until = crm.add_periods(d.day, x.usage_months::integer, 'Month') - 1
      FROM crm.quote_line x
      LEFT JOIN crm.quote_group g ON g.id = x.quote_group_id
     CROSS JOIN LATERAL (SELECT greatest(crm.local_date(now()), g.start_date)) AS d (day)
     WHERE x.quote_id = p_quote AND NOT x.is_deleted AND x.selling_model = 'One-time' AND x.usage_type_id IS NOT NULL AND o.quote_line_id = x.id;
    FOR l IN SELECT * FROM crm.quote_line
              WHERE quote_id = p_quote AND NOT is_deleted AND selling_model <> 'One-time' AND usage_type_id IS NOT NULL ORDER BY sort_order, id LOOP
        SELECT * INTO s FROM crm.subscription WHERE id = crm.line_subscription(l);
        CONTINUE WHEN s.id IS NULL OR s.status = 'Cancelled';
        v_terms := crm.usage_terms(l);
        CONTINUE WHEN v_terms IS NOT DISTINCT FROM (SELECT terms FROM crm.subscription_terms WHERE subscription_id = s.id ORDER BY version DESC LIMIT 1);
        -- Количество и цена прежние, а условия другие: это тоже изменение подписки, и чужая квота должна его заметить.
        IF l.change_type = 'No change' THEN
            INSERT INTO crm.subscription_change (subscription_id, version, quote_line_id, changed_on, quantity, unit_price, period_total, amount)
            SELECT s.id, s.version + 1, l.id, l.start_date, c.quantity, c.unit_price, c.period_total, 0
              FROM crm.subscription_change c WHERE c.subscription_id = s.id AND c.version = s.version;
            s.version := s.version + 1;
            UPDATE crm.subscription SET version = s.version, changed_on = l.start_date WHERE id = s.id;
        END IF;
        INSERT INTO crm.subscription_terms (subscription_id, version, terms) VALUES (s.id, s.version, v_terms);
        UPDATE crm.subscription
           SET usage_type_id = l.usage_type_id, usage_period = l.usage_period, included_usage = l.included_usage,
               usage_price = l.usage_price, usage_minimum = l.usage_minimum, usage_rollover = l.usage_rollover
         WHERE id = s.id;
    END LOOP;
END;
$$;
