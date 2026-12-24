-- Использование (MC-51, docs/usage.md): сколько клиент израсходовал, что из этого включено и за что он доплачивает.
-- Начислений и остатков в базе нет: их каждый раз считает crm.account_usage из записей об использовании и условий подписки.

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(n, ', ') INTO v_taken
      FROM unnest(ARRAY['usage_type', 'usage_tier', 'usage_record']) n WHERE to_regclass('crm.' || n) IS NOT NULL;
    SELECT concat_ws(', ', v_taken, string_agg(format('%s.%s', c.relname, a.attname), ', ')) INTO v_taken
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
     WHERE a.attrelid IN ('crm.product'::regclass, 'crm.pricebook_entry'::regclass, 'crm.quote_line'::regclass, 'crm.subscription'::regclass,
                          'crm.order_line'::regclass, 'crm.invoice_line'::regclass)
       AND a.attname IN ('usage_type_id', 'usage_period', 'included_usage', 'usage_price', 'usage_minimum', 'usage_rollover', 'usage_months',
                         'usage_tiering', 'usage_from', 'usage_until', 'is_usage') AND NOT a.attisdropped;
    IF v_taken <> '' THEN
        RAISE EXCEPTION 'usage needs names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Объекты
-- ---------------------------------------------------------------------------

CREATE TABLE crm.usage_type () INHERITS (crm.sobject);
SELECT crm.register_object('crm.usage_type', '0UT', 'Usage Type');
SELECT crm.add_field('crm.usage_type', 'unit',        'text',     'Unit', p_length => 40);
SELECT crm.add_field('crm.usage_type', 'measure',     'picklist', 'Measure');
SELECT crm.add_field('crm.usage_type', 'description', 'textarea', 'Description');
SELECT crm.set_picklist_values('crm.usage_type', 'measure', ARRAY['Sum', 'Peak'], 'Sum');
ALTER TABLE crm.usage_type ADD CONSTRAINT usage_type_measure_check CHECK (measure IN ('Sum', 'Peak'));
COMMENT ON TABLE crm.usage_type IS 'Usage Type — что измеряют: запросы, гигабайты. Sum — сумма за период, Peak — наибольшее значение.';

SELECT crm.add_field('crm.product', 'usage_type_id', 'lookup', 'Usage Type', p_parent => 'crm.usage_type');

-- Другой способ измерения пересчитал бы всё, что уже выставлено.
CREATE FUNCTION crm.tg_usage_type() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM crm.usage_record WHERE usage_type_id = NEW.id) THEN
        RAISE EXCEPTION 'this usage is already recorded: make another usage type to measure it differently' USING COLUMN = 'measure', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER usage_type_measure BEFORE UPDATE ON crm.usage_type
    FOR EACH ROW WHEN (coalesce(NEW.measure, 'Sum') <> coalesce(OLD.measure, 'Sum')) EXECUTE FUNCTION crm.tg_usage_type();

-- Условия: у цены — для всех, в строке квоты — для этого клиента.
SELECT crm.add_field('crm.pricebook_entry', 'usage_period',   'picklist', 'Usage Period');
SELECT crm.add_field('crm.pricebook_entry', 'included_usage', 'decimal',  'Included Usage',       p_precision => 18, p_scale => 4);
SELECT crm.add_field('crm.pricebook_entry', 'usage_price',    'decimal',  'Usage Price',          p_precision => 24, p_scale => 6);
SELECT crm.add_field('crm.pricebook_entry', 'usage_tiering',  'picklist', 'Usage Tiers');
SELECT crm.add_field('crm.pricebook_entry', 'usage_minimum',  'decimal',  'Minimum Usage Charge', p_precision => 18, p_scale => 2);
SELECT crm.add_field('crm.pricebook_entry', 'usage_rollover', 'integer',  'Rollover Periods');
SELECT crm.add_field('crm.pricebook_entry', 'usage_months',   'integer',  'Prepaid Valid for Months');
SELECT crm.set_picklist_values('crm.pricebook_entry', 'usage_period', ARRAY['Month', 'Quarter', 'Year']);
SELECT crm.set_picklist_values('crm.pricebook_entry', 'usage_tiering', ARRAY['Graduated', 'Volume'], 'Graduated');

CREATE TABLE crm.usage_tier () INHERITS (crm.sobject);
SELECT crm.register_object('crm.usage_tier', '0UL', 'Usage Tier', 'UT-{000000}');
SELECT crm.add_field('crm.usage_tier', 'pricebook_entry_id', 'masterdetail', 'Price', p_parent => 'crm.pricebook_entry');
SELECT crm.add_field('crm.usage_tier', 'above_quantity',     'decimal', 'Above', p_required => true, p_precision => 18, p_scale => 4);
SELECT crm.add_field('crm.usage_tier', 'unit_price',         'decimal', 'Price per Unit', p_required => true, p_precision => 24, p_scale => 6);
CREATE UNIQUE INDEX usage_tier_quantity_key ON crm.usage_tier (pricebook_entry_id, above_quantity) WHERE NOT is_deleted;
ALTER TABLE crm.usage_tier ADD CONSTRAINT usage_tier_above_quantity_check CHECK (above_quantity > 0),
                           ADD CONSTRAINT usage_tier_unit_price_check CHECK (unit_price >= 0);
COMMENT ON TABLE crm.usage_tier IS 'Usage Tier — цена единицы сверх количества; до первой ступени действует usage_price цены.';

SELECT crm.add_field('crm.quote_line', 'usage_type_id',  'lookup',  'Usage Type', p_parent => 'crm.usage_type');
SELECT crm.add_field('crm.quote_line', 'usage_period',   'text',    'Usage Period', p_length => 40);
SELECT crm.add_field('crm.quote_line', 'included_usage', 'decimal', 'Included Usage',       p_precision => 18, p_scale => 4);
SELECT crm.add_field('crm.quote_line', 'usage_price',    'decimal', 'Usage Price',          p_precision => 24, p_scale => 6);
SELECT crm.add_field('crm.quote_line', 'usage_minimum',  'decimal', 'Minimum Usage Charge', p_precision => 18, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'usage_rollover', 'integer', 'Rollover Periods');
SELECT crm.add_field('crm.quote_line', 'usage_months',   'integer', 'Prepaid Valid for Months');

SELECT crm.add_field('crm.subscription', 'usage_type_id',  'lookup',  'Usage Type', p_parent => 'crm.usage_type');
SELECT crm.add_field('crm.subscription', 'usage_period',   'text',    'Usage Period', p_length => 40);
SELECT crm.add_field('crm.subscription', 'included_usage', 'decimal', 'Included Usage',       p_precision => 18, p_scale => 4);
SELECT crm.add_field('crm.subscription', 'usage_price',    'decimal', 'Usage Price',          p_precision => 24, p_scale => 6);
SELECT crm.add_field('crm.subscription', 'usage_minimum',  'decimal', 'Minimum Usage Charge', p_precision => 18, p_scale => 2);
SELECT crm.add_field('crm.subscription', 'usage_rollover', 'integer', 'Rollover Periods');

-- Предоплаченный пакет — разовая строка заказа с объёмом и сроком.
SELECT crm.add_field('crm.order_line', 'usage_type_id',  'lookup',  'Usage Type', p_parent => 'crm.usage_type');
SELECT crm.add_field('crm.order_line', 'included_usage', 'decimal', 'Prepaid Usage', p_precision => 18, p_scale => 4);
SELECT crm.add_field('crm.order_line', 'usage_from',     'date',    'Prepaid From');
SELECT crm.add_field('crm.order_line', 'usage_until',    'date',    'Prepaid Until');

SELECT crm.add_field('crm.invoice_line', 'is_usage', 'checkbox', 'Usage');

CREATE TABLE crm.usage_record () INHERITS (crm.sobject);
SELECT crm.register_object('crm.usage_record', '0UR', 'Usage Record', 'U-{00000000}');
SELECT crm.add_field('crm.usage_record', 'account_id',      'masterdetail', 'Account', p_parent => 'crm.account');
SELECT crm.add_field('crm.usage_record', 'usage_type_id',   'lookup',  'Usage Type', p_parent => 'crm.usage_type');
SELECT crm.add_field('crm.usage_record', 'subscription_id', 'lookup',  'Subscription', p_parent => 'crm.subscription');
SELECT crm.add_field('crm.usage_record', 'used_on',         'date',    'Date');
SELECT crm.add_field('crm.usage_record', 'quantity',        'decimal', 'Quantity', p_required => true, p_precision => 18, p_scale => 4);
SELECT crm.add_field('crm.usage_record', 'external_id',     'text',    'External ID', p_length => 255);
SELECT crm.set_field_external_id('crm.usage_record', 'external_id', true);
CREATE INDEX usage_record_period_idx ON crm.usage_record (subscription_id, used_on) INCLUDE (quantity) WHERE NOT is_deleted;
COMMENT ON TABLE crm.usage_record IS 'Usage Record — сколько израсходовано в этот день. Внешний номер не даёт учесть одно дважды.';

DO $$
DECLARE
    r record;
BEGIN
    FOR r IN SELECT t, c FROM (VALUES ('pricebook_entry'), ('quote_line'), ('subscription')) AS x (t),
                              (VALUES ('included_usage'), ('usage_price'), ('usage_minimum')) AS y (c) LOOP
        EXECUTE format('ALTER TABLE crm.%I ADD CONSTRAINT %I CHECK (%I >= 0)', r.t, r.t || '_' || r.c || '_check', r.c);
    END LOOP;
    FOR r IN SELECT t FROM (VALUES ('pricebook_entry'), ('quote_line')) AS x (t) LOOP
        EXECUTE format('ALTER TABLE crm.%I ADD CONSTRAINT %I CHECK (usage_rollover BETWEEN 0 AND 120), ADD CONSTRAINT %I CHECK (usage_months BETWEEN 1 AND 1200)',
                       r.t, r.t || '_usage_rollover_check', r.t || '_usage_months_check');
    END LOOP;
END;
$$;
ALTER TABLE crm.pricebook_entry ADD CONSTRAINT pricebook_entry_usage_period_check CHECK (usage_period IN ('Month', 'Quarter', 'Year')),
                                ADD CONSTRAINT pricebook_entry_usage_tiering_check CHECK (usage_tiering IN ('Graduated', 'Volume'));

UPDATE crm.field SET is_read_only = true
 WHERE (object_rel = 'crm.quote_line'::regclass AND column_name IN ('usage_type_id', 'usage_period'))
    OR (object_rel = 'crm.subscription'::regclass
        AND column_name IN ('usage_type_id', 'usage_period', 'included_usage', 'usage_price', 'usage_minimum', 'usage_rollover'))
    OR (object_rel = 'crm.order_line'::regclass AND column_name IN ('usage_type_id', 'included_usage', 'usage_from', 'usage_until'))
    OR (object_rel = 'crm.invoice_line'::regclass AND column_name = 'is_usage');

-- ---------------------------------------------------------------------------
-- Условия: {"type", "period", "included", "price", "minimum", "rollover", "months", "tiering", "tiers": [{"above", "price"}]}
-- ---------------------------------------------------------------------------

-- Условия подписки после каждого изменения; строка есть, только если они стали другими.
CREATE TABLE crm.subscription_terms (
    subscription_id crm.record_id NOT NULL,
    version         integer NOT NULL,
    terms           jsonb   NOT NULL,
    PRIMARY KEY (subscription_id, version),
    FOREIGN KEY (subscription_id, version) REFERENCES crm.subscription_change (subscription_id, version) ON DELETE CASCADE
);
COMMENT ON TABLE crm.subscription_terms IS 'Условия использования подписки по версиям.';

-- С чем строку сравнивать: что ей предлагали, когда её добавили или обновили цены.
CREATE TABLE crm.quote_line_usage (
    line_id crm.record_id PRIMARY KEY REFERENCES crm.quote_line (id) ON DELETE CASCADE,
    offered jsonb NOT NULL
);

-- С какими условиями строку продают, если в квоте ничего не менять. Изменение подписки начинает с её условий.
-- Условия, с которыми строка начинается. Изменение подписки берёт её нынешние условия: не измеряли до сих пор — не измеряют и
-- дальше, до продления. Вид использования удалили — условий больше нет.
CREATE FUNCTION crm.usage_offered(l crm.quote_line) RETURNS jsonb
LANGUAGE sql STABLE AS $$
    SELECT o.terms FROM (
        SELECT CASE WHEN l.subscription_id IS NOT NULL AND l.is_renewal IS NOT TRUE THEN
            (SELECT terms FROM crm.subscription_terms WHERE subscription_id = l.subscription_id ORDER BY version DESC LIMIT 1)
        ELSE
            (SELECT jsonb_strip_nulls(jsonb_build_object('type', p.usage_type_id, 'included', e.included_usage)
                    || CASE WHEN e.selling_model = 'One-time' THEN jsonb_build_object('months', e.usage_months)
                            ELSE jsonb_build_object('period', coalesce(e.usage_period, e.billing_period), 'minimum', e.usage_minimum, 'rollover', e.usage_rollover)
                                 || CASE WHEN t.tiers IS NULL THEN jsonb_build_object('price', e.usage_price)
                                         ELSE jsonb_build_object('tiering', coalesce(e.usage_tiering, 'Graduated'),
                                                                 'tiers', jsonb_build_object('above', 0, 'price', coalesce(e.usage_price, 0)) || t.tiers) END END)
               FROM crm.pricebook_entry e
               JOIN crm.product p ON p.id = e.product_id AND p.usage_type_id IS NOT NULL
              CROSS JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('above', x.above_quantity, 'price', x.unit_price) ORDER BY x.above_quantity)
                                    FROM crm.usage_tier x WHERE x.pricebook_entry_id = e.id AND NOT x.is_deleted) AS t (tiers)
              WHERE e.id = l.pricebook_entry_id) END) AS o (terms)
     WHERE EXISTS (SELECT 1 FROM crm.usage_type WHERE id = o.terms ->> 'type')
$$;

-- Что строка продаёт: предложенное и правки менеджера. Своя цена заменяет ступени.
CREATE FUNCTION crm.usage_terms(l crm.quote_line) RETURNS jsonb
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN l.usage_type_id IS NOT NULL THEN
        jsonb_strip_nulls((CASE WHEN l.usage_price IS NULL THEN x.offered ELSE x.offered - 'tiers' - 'tiering' END)
            || jsonb_build_object('type', l.usage_type_id, 'period', l.usage_period, 'included', l.included_usage, 'price', l.usage_price,
                                  'minimum', l.usage_minimum, 'rollover', l.usage_rollover, 'months', l.usage_months)) END
      FROM (SELECT coalesce((SELECT offered FROM crm.quote_line_usage WHERE line_id = l.id), crm.usage_offered(l), '{}')) AS x (offered)
$$;

-- Пора ли строке взять свежие условия: другая цена, другое состояние подписки или «Update prices» (crm.refresh_usage ставит сервер).
CREATE FUNCTION crm.usage_is_stale(p_new crm.quote_line, p_old crm.quote_line) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT p_old.id IS NULL OR current_setting('crm.refresh_usage', true) = 'on'
           OR ROW(p_new.pricebook_entry_id, p_new.prior_version) IS DISTINCT FROM ROW(p_old.pricebook_entry_id, p_old.prior_version)
$$;

CREATE FUNCTION crm.tg_quote_line_usage() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_was   jsonb;
    v_now   jsonb;
    v_stale boolean := crm.usage_is_stale(NEW, OLD);
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF ROW(NEW.included_usage, NEW.usage_price, NEW.usage_minimum, NEW.usage_rollover, NEW.usage_months)
           IS DISTINCT FROM ROW(OLD.included_usage, OLD.usage_price, OLD.usage_minimum, OLD.usage_rollover, OLD.usage_months)
           AND EXISTS (SELECT 1 FROM crm.quote WHERE id = NEW.quote_id AND accepted_date IS NOT NULL) THEN
            RAISE EXCEPTION 'this quote is accepted, and its lines cannot change: make a new quote instead' USING HINT = 'quote_accepted';
        END IF;
        -- Вид использования удалили окончательно: ссылку очищает база.
        IF pg_trigger_depth() > 1 AND NEW.usage_type_id IS NULL AND OLD.usage_type_id IS NOT NULL THEN
            RETURN NEW;
        END IF;
        SELECT offered INTO v_was FROM crm.quote_line_usage WHERE line_id = OLD.id;
    END IF;
    v_now := CASE WHEN v_stale THEN crm.usage_offered(NEW) ELSE v_was END;
    IF v_now IS NULL THEN
        NEW.usage_type_id := NULL;
        NEW.usage_period := NULL;
        NEW.included_usage := NULL;
        NEW.usage_price := NULL;
        NEW.usage_minimum := NULL;
        NEW.usage_rollover := NULL;
        NEW.usage_months := NULL;
        RETURN NEW;
    END IF;
    NEW.usage_type_id := v_now ->> 'type';
    NEW.usage_period := v_now ->> 'period';
    -- Чего менеджер не менял, то приходит заново; пустое — значит как в прайс-листе.
    IF TG_OP = 'UPDATE' AND v_now ->> 'type' <> v_was ->> 'type' THEN
        -- Другой продукт измеряют в других единицах: прежние правки к нему не относятся.
        IF NEW.included_usage = OLD.included_usage THEN NEW.included_usage := NULL; END IF;
        IF NEW.usage_price = OLD.usage_price THEN NEW.usage_price := NULL; END IF;
        IF NEW.usage_minimum = OLD.usage_minimum THEN NEW.usage_minimum := NULL; END IF;
        IF NEW.usage_rollover = OLD.usage_rollover THEN NEW.usage_rollover := NULL; END IF;
        IF NEW.usage_months = OLD.usage_months THEN NEW.usage_months := NULL; END IF;
    ELSIF TG_OP = 'UPDATE' AND v_stale THEN
        IF NEW.included_usage = (v_was ->> 'included')::numeric AND NEW.included_usage = OLD.included_usage THEN NEW.included_usage := NULL; END IF;
        IF NEW.usage_price = (v_was ->> 'price')::numeric AND NEW.usage_price = OLD.usage_price THEN NEW.usage_price := NULL; END IF;
        IF NEW.usage_minimum = (v_was ->> 'minimum')::numeric AND NEW.usage_minimum = OLD.usage_minimum THEN NEW.usage_minimum := NULL; END IF;
        IF NEW.usage_rollover = (v_was ->> 'rollover')::bigint AND NEW.usage_rollover = OLD.usage_rollover THEN NEW.usage_rollover := NULL; END IF;
        IF NEW.usage_months = (v_was ->> 'months')::bigint AND NEW.usage_months = OLD.usage_months THEN NEW.usage_months := NULL; END IF;
    END IF;
    NEW.included_usage := coalesce(NEW.included_usage, (v_now ->> 'included')::numeric);
    IF NEW.selling_model = 'One-time' THEN
        NEW.usage_months := coalesce(NEW.usage_months, (v_now ->> 'months')::bigint);
        NEW.usage_price := NULL;
        NEW.usage_minimum := NULL;
        NEW.usage_rollover := NULL;
    ELSE
        NEW.usage_months := NULL;
        NEW.usage_price := coalesce(NEW.usage_price, (v_now ->> 'price')::numeric);
        NEW.usage_minimum := coalesce(NEW.usage_minimum, (v_now ->> 'minimum')::numeric);
        NEW.usage_rollover := coalesce(NEW.usage_rollover, (v_now ->> 'rollover')::bigint);
    END IF;
    RETURN NEW;
END;
$$;
-- После quote_line_links: продукт и модель продажи строке ставит он.
CREATE TRIGGER quote_line_usage BEFORE INSERT OR UPDATE ON crm.quote_line FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_line_usage();

CREATE FUNCTION crm.tg_quote_line_offered() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.usage_type_id IS NOT NULL AND crm.usage_is_stale(NEW, OLD) THEN
        INSERT INTO crm.quote_line_usage (line_id, offered) SELECT NEW.id, x FROM crm.usage_offered(NEW) x WHERE x IS NOT NULL
            ON CONFLICT (line_id) DO UPDATE SET offered = excluded.offered;
    ELSIF NEW.usage_type_id IS NULL AND OLD.usage_type_id IS NOT NULL THEN
        DELETE FROM crm.quote_line_usage WHERE line_id = NEW.id;
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER quote_line_offered AFTER INSERT OR UPDATE ON crm.quote_line FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_line_offered();

-- Копия квоты: строки ({"прежний Id": "новый"}) помнят и условия, и что им предлагали. У подписки, которую с тех пор изменили, предложение
-- новое, а своими остаются только правки менеджера.
CREATE FUNCTION crm.carry_usage(p_lines jsonb) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    DELETE FROM crm.quote_line_usage x USING jsonb_each_text(p_lines) k, crm.quote_line o, crm.quote_line n
     WHERE x.line_id = n.id AND o.id = k.key AND n.id = k.value AND n.prior_version IS NOT DISTINCT FROM o.prior_version
       AND NOT EXISTS (SELECT 1 FROM crm.quote_line_usage u WHERE u.line_id = o.id);
    INSERT INTO crm.quote_line_usage (line_id, offered)
    SELECT n.id, u.offered
      FROM jsonb_each_text(p_lines) k JOIN crm.quote_line o ON o.id = k.key JOIN crm.quote_line n ON n.id = k.value
      JOIN crm.quote_line_usage u ON u.line_id = o.id
     WHERE n.prior_version IS NOT DISTINCT FROM o.prior_version AND EXISTS (SELECT 1 FROM crm.usage_type WHERE id = u.offered ->> 'type')
        ON CONFLICT (line_id) DO UPDATE SET offered = excluded.offered;
    UPDATE crm.quote_line n
       SET included_usage = CASE WHEN n.prior_version IS NOT DISTINCT FROM o.prior_version OR o.included_usage IS DISTINCT FROM (u.offered ->> 'included')::numeric THEN o.included_usage END,
           usage_price = CASE WHEN n.prior_version IS NOT DISTINCT FROM o.prior_version OR o.usage_price IS DISTINCT FROM (u.offered ->> 'price')::numeric THEN o.usage_price END,
           usage_minimum = CASE WHEN n.prior_version IS NOT DISTINCT FROM o.prior_version OR o.usage_minimum IS DISTINCT FROM (u.offered ->> 'minimum')::numeric THEN o.usage_minimum END,
           usage_rollover = CASE WHEN n.prior_version IS NOT DISTINCT FROM o.prior_version OR o.usage_rollover IS DISTINCT FROM (u.offered ->> 'rollover')::numeric THEN o.usage_rollover END,
           usage_months = CASE WHEN n.prior_version IS NOT DISTINCT FROM o.prior_version OR o.usage_months IS DISTINCT FROM (u.offered ->> 'months')::numeric THEN o.usage_months END
      FROM jsonb_each_text(p_lines) k JOIN crm.quote_line o ON o.id = k.key LEFT JOIN crm.quote_line_usage u ON u.line_id = o.id
     WHERE n.id = k.value AND (n.usage_type_id IS NOT NULL OR u.line_id IS NOT NULL);
END;
$$;

-- Меняет ли строка об изменении подписки её условия использования.
CREATE FUNCTION crm.line_changes_usage(l crm.quote_line) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT l.usage_type_id IS NOT NULL
           AND crm.usage_terms(l) IS DISTINCT FROM (SELECT terms FROM crm.subscription_terms WHERE subscription_id = l.subscription_id ORDER BY version DESC LIMIT 1)
$$;

-- ---------------------------------------------------------------------------
-- Принятие
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.accept_usage(p_quote text) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    l       crm.quote_line;
    s       crm.subscription;
    v_terms jsonb;
BEGIN
    UPDATE crm.order_line o
       SET usage_type_id = x.usage_type_id, included_usage = x.included_usage, usage_from = crm.local_date(now()),
           usage_until = crm.add_periods(crm.local_date(now()), x.usage_months::integer, 'Month') - 1
      FROM crm.quote_line x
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

CREATE OR REPLACE FUNCTION crm.accept_and_bill(p_quote text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    v_order text := crm.accept_with_order(p_quote);
BEGIN
    PERFORM crm.start_billing(p_quote, v_order);
    PERFORM crm.accept_usage(p_quote);
    RETURN v_order;
END;
$$;

-- ---------------------------------------------------------------------------
-- Расчёт
-- ---------------------------------------------------------------------------

-- Периоды использования подписки, начавшиеся к p_today: израсходовано, включено, взято из остатка прошлых периодов и
-- сколько осталось сверх. Включённый объём и минимум — по дням: сколько мест действовало и на каких условиях.
CREATE FUNCTION crm.usage_periods(s crm.subscription, p_today date)
RETURNS TABLE (period_start date, period_end date, is_closed boolean, used numeric, included numeric, carried numeric,
               from_carried numeric, over numeric, minimum numeric, terms jsonb)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_peak   boolean := (SELECT measure = 'Peak' FROM crm.usage_type WHERE id = s.usage_type_id);
    v_left   numeric[] := '{}';
    v_until  integer[] := '{}';
    v_days   integer;
    v_take   numeric;
    n        integer := 0;
    i        integer;
BEGIN
    IF s.usage_type_id IS NULL OR s.usage_period IS NULL THEN
        RETURN;
    END IF;
    LOOP
        period_start := crm.add_periods(s.start_date, n, s.usage_period);
        EXIT WHEN period_start > least(p_today, s.end_date, s.cancelled_on - 1);
        v_days := crm.add_periods(s.start_date, n + 1, s.usage_period) - period_start;
        period_end := least(period_start + v_days - 1, s.end_date, s.cancelled_on - 1);
        is_closed := period_end < p_today;
        SELECT coalesce(round(sum((x.b - x.a + 1) * x.quantity * coalesce((x.terms ->> 'included')::numeric, 0)) / v_days, 4), 0),
               coalesce(round(sum((x.b - x.a + 1) * coalesce((x.terms ->> 'minimum')::numeric, 0)) FILTER (WHERE x.quantity > 0) / v_days, 2), 0),
               (array_agg(x.terms ORDER BY x.version DESC) FILTER (WHERE x.terms IS NOT NULL))[1]
          INTO included, minimum, terms
          FROM (SELECT c.version, c.quantity, t.terms, greatest(c.changed_on, period_start) AS a,
                       least(lead(c.changed_on) OVER (ORDER BY c.version) - 1, period_end) AS b
                  FROM crm.subscription_change c
                  LEFT JOIN LATERAL (SELECT y.terms FROM crm.subscription_terms y
                                      WHERE y.subscription_id = c.subscription_id AND y.version <= c.version ORDER BY y.version DESC LIMIT 1) t ON true
                 WHERE c.subscription_id = s.id) x
         WHERE x.b >= x.a;
        SELECT greatest(coalesce(CASE WHEN v_peak THEN max(u.quantity) ELSE sum(u.quantity) END, 0), 0) INTO used
          FROM crm.usage_record u WHERE u.subscription_id = s.id AND u.used_on BETWEEN period_start AND period_end AND NOT u.is_deleted;
        -- Сначала то, что раньше сгорит: остаток прошлых периодов, потом свой объём.
        carried := 0;
        from_carried := 0;
        FOR i IN SELECT x.i FROM unnest(v_until) WITH ORDINALITY AS x (until, i) WHERE x.until >= n ORDER BY x.until, x.i LOOP
            carried := carried + v_left[i];
            v_take := least(v_left[i], used - from_carried);
            v_left[i] := v_left[i] - v_take;
            from_carried := from_carried + v_take;
        END LOOP;
        over := greatest(used - from_carried - included, 0);
        IF coalesce((terms ->> 'rollover')::integer, 0) > 0 AND NOT coalesce(v_peak, false) THEN
            v_left := v_left || greatest(included - (used - from_carried), 0);
            v_until := v_until || n + (terms ->> 'rollover')::integer;
        END IF;
        RETURN NEXT;
        n := n + 1;
    END LOOP;
END;
$$;

-- Сколько стоят единицы сверх включённых. Graduated — у каждой ступени своя цена, Volume — все по цене достигнутой ступени.
CREATE FUNCTION crm.usage_charge(p_quantity numeric, p_terms jsonb) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(CASE
        WHEN p_quantity <= 0 THEN 0
        WHEN p_terms -> 'tiers' IS NULL THEN p_quantity * (p_terms ->> 'price')::numeric
        WHEN p_terms ->> 'tiering' = 'Volume' THEN
            p_quantity * (SELECT x.price FROM jsonb_to_recordset(p_terms -> 'tiers') AS x (above numeric, price numeric)
                           WHERE x.above < p_quantity ORDER BY x.above DESC LIMIT 1)
        ELSE (SELECT sum((least(p_quantity, y.next) - y.above) * y.price)
                FROM (SELECT x.above, x.price, coalesce(lead(x.above) OVER (ORDER BY x.above), p_quantity) AS next
                        FROM jsonb_to_recordset(p_terms -> 'tiers') AS x (above numeric, price numeric)) y
               WHERE y.above < p_quantity) END, 0)
$$;

-- Предоплаченные пакеты клиента. Отменённый даёт то, что успели исполнить: остальное не оплачено.
CREATE FUNCTION crm.usage_packs(p_account text)
RETURNS TABLE (order_line_id text, usage_type_id text, quantity numeric, valid_from date, valid_until date)
LANGUAGE sql STABLE AS $$
    SELECT l.id, l.usage_type_id, l.included_usage * CASE WHEN l.status = 'Cancelled' THEN coalesce(l.fulfilled_quantity, 0) ELSE l.quantity END,
           l.usage_from, l.usage_until
      FROM crm.sales_order o JOIN crm.order_line l ON l.sales_order_id = o.id AND NOT l.is_deleted
     WHERE o.account_id = p_account AND NOT o.is_deleted AND l.usage_type_id IS NOT NULL AND l.included_usage > 0
$$;

-- Использование всех подписок клиента и сколько за него причитается. Пакеты общие: периоды берут из них по порядку
-- окончания, первым — пакет, который раньше сгорит. packs — {"Id строки заказа": сколько взято}.
CREATE FUNCTION crm.account_usage(p_account text, p_today date)
RETURNS TABLE (subscription_id text, period_start date, period_end date, is_closed boolean, used numeric, included numeric, carried numeric,
               from_carried numeric, from_packs numeric, packs jsonb, billed numeric, amount numeric, by_minimum boolean, terms jsonb)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_ids   text[];
    v_types text[];
    v_left  numeric[];
    v_from  date[];
    v_until date[];
    v_take  numeric;
    v_price numeric;
    r       record;
BEGIN
    SELECT array_agg(p.order_line_id ORDER BY p.valid_until, p.valid_from, p.order_line_id), array_agg(p.usage_type_id ORDER BY p.valid_until, p.valid_from, p.order_line_id),
           array_agg(p.quantity ORDER BY p.valid_until, p.valid_from, p.order_line_id), array_agg(p.valid_from ORDER BY p.valid_until, p.valid_from, p.order_line_id),
           array_agg(p.valid_until ORDER BY p.valid_until, p.valid_from, p.order_line_id)
      INTO v_ids, v_types, v_left, v_from, v_until FROM crm.usage_packs(p_account) p;
    FOR r IN SELECT s.id, s.usage_type_id, u.* FROM crm.subscription s CROSS JOIN LATERAL crm.usage_periods(s, p_today) u
              WHERE s.account_id = p_account AND NOT s.is_deleted AND s.usage_type_id IS NOT NULL
              ORDER BY u.period_end, u.period_start, s.id LOOP
        packs := '{}';
        from_packs := 0;
        FOR i IN 1 .. coalesce(cardinality(v_ids), 0) LOOP
            EXIT WHEN from_packs >= r.over;
            CONTINUE WHEN v_types[i] <> r.usage_type_id OR v_left[i] <= 0 OR v_from[i] > r.period_end OR v_until[i] < r.period_start;
            v_take := least(v_left[i], r.over - from_packs);
            v_left[i] := v_left[i] - v_take;
            from_packs := from_packs + v_take;
            packs := packs || jsonb_build_object(v_ids[i], v_take);
        END LOOP;
        billed := r.over - from_packs;
        v_price := round(crm.usage_charge(billed, r.terms), 2);
        by_minimum := v_price < r.minimum;
        amount := greatest(v_price, r.minimum);
        subscription_id := r.id;
        period_start := r.period_start;
        period_end := r.period_end;
        is_closed := r.is_closed;
        used := r.used;
        included := r.included;
        carried := r.carried;
        from_carried := r.from_carried;
        terms := r.terms;
        RETURN NEXT;
    END LOOP;
END;
$$;

-- Когда у подписки кончится период использования, следующий после p_after.
CREATE FUNCTION crm.usage_next_invoice(s crm.subscription, p_after date) RETURNS date
LANGUAGE sql STABLE AS $$
    SELECT min(least(d, s.end_date + 1, s.cancelled_on))
      FROM (SELECT crm.add_periods(s.start_date, greatest(floor(crm.periods_between(s.start_date, p_after, s.usage_period)), 0)::integer + n, s.usage_period)
              FROM generate_series(0, 2) n) AS x (d)
     WHERE s.usage_type_id IS NOT NULL AND s.usage_period IS NOT NULL AND d > s.start_date AND least(d, s.end_date + 1, s.cancelled_on) > p_after
$$;

-- ---------------------------------------------------------------------------
-- Записи об использовании
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_usage_record() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_sub   crm.subscription;
    v_type  crm.usage_type;
    v_found integer;
BEGIN
    -- Подписку или вид использования удалили окончательно: ссылку очищает сама база.
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND (NEW.subscription_id IS NULL AND OLD.subscription_id IS NOT NULL OR NEW.usage_type_id IS NULL AND OLD.usage_type_id IS NOT NULL) THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND ROW(NEW.account_id, NEW.usage_type_id, NEW.subscription_id, NEW.used_on, NEW.quantity)
                            IS NOT DISTINCT FROM ROW(OLD.account_id, OLD.usage_type_id, OLD.subscription_id, OLD.used_on, OLD.quantity) THEN
        RETURN NEW;
    END IF;
    NEW.used_on := coalesce(NEW.used_on, crm.local_date(now()));
    -- Прежняя подписка к новому дню или клиенту не подходит, а другую не назвали: найдём заново.
    IF TG_OP = 'UPDATE' AND NEW.subscription_id IS NOT DISTINCT FROM OLD.subscription_id
       AND ROW(NEW.account_id, NEW.usage_type_id, NEW.used_on) IS DISTINCT FROM ROW(OLD.account_id, OLD.usage_type_id, OLD.used_on)
       AND NOT EXISTS (SELECT 1 FROM crm.subscription x
                        WHERE x.id = NEW.subscription_id AND NOT x.is_deleted AND x.account_id = NEW.account_id AND x.usage_type_id = NEW.usage_type_id
                          AND NEW.used_on >= x.start_date AND coalesce(NEW.used_on <= x.end_date, true) AND coalesce(NEW.used_on < x.cancelled_on, true)) THEN
        NEW.subscription_id := NULL;
    END IF;
    IF NEW.subscription_id IS NOT NULL THEN
        SELECT * INTO v_sub FROM crm.subscription WHERE id = NEW.subscription_id;
        IF v_sub.usage_type_id IS NULL OR v_sub.is_deleted THEN
            RAISE EXCEPTION 'the usage of this subscription is not measured' USING COLUMN = 'subscription_id', HINT = 'validation_failed';
        END IF;
        NEW.account_id := coalesce(NEW.account_id, v_sub.account_id);
        NEW.usage_type_id := coalesce(NEW.usage_type_id, v_sub.usage_type_id);
        IF NEW.account_id <> v_sub.account_id THEN
            RAISE EXCEPTION 'this subscription belongs to another account' USING COLUMN = 'subscription_id', HINT = 'validation_failed';
        ELSIF NEW.usage_type_id <> v_sub.usage_type_id THEN
            RAISE EXCEPTION 'this subscription measures another usage type' USING COLUMN = 'usage_type_id', HINT = 'validation_failed';
        ELSIF NEW.used_on < v_sub.start_date OR NEW.used_on > v_sub.end_date OR NEW.used_on >= v_sub.cancelled_on THEN
            RAISE EXCEPTION 'the subscription was not active on this day' USING COLUMN = 'used_on', HINT = 'validation_failed';
        END IF;
    ELSIF NEW.usage_type_id IS NULL THEN
        RAISE EXCEPTION 'choose what was used, or the subscription' USING COLUMN = 'usage_type_id', HINT = 'validation_failed';
    ELSIF NEW.account_id IS NOT NULL THEN
        SELECT min(s.id), count(*) INTO NEW.subscription_id, v_found FROM crm.subscription s
         WHERE s.account_id = NEW.account_id AND s.usage_type_id = NEW.usage_type_id AND NOT s.is_deleted
           AND s.start_date <= NEW.used_on AND (s.end_date IS NULL OR s.end_date >= NEW.used_on) AND (s.cancelled_on IS NULL OR s.cancelled_on > NEW.used_on);
        IF v_found = 0 THEN
            RAISE EXCEPTION 'the account has no subscription that measures this usage on this day' USING COLUMN = 'used_on', HINT = 'validation_failed';
        ELSIF v_found > 1 THEN
            RAISE EXCEPTION 'the account has several subscriptions that measure this usage: choose one' USING COLUMN = 'subscription_id', HINT = 'validation_failed';
        END IF;
    END IF;
    IF NEW.quantity < 0 THEN
        SELECT * INTO v_type FROM crm.usage_type WHERE id = NEW.usage_type_id;
        IF v_type.measure = 'Peak' THEN
            RAISE EXCEPTION 'a peak cannot be less than zero' USING COLUMN = 'quantity', HINT = 'validation_failed';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER usage_record BEFORE INSERT OR UPDATE ON crm.usage_record FOR EACH ROW EXECUTE FUNCTION crm.tg_usage_record();

-- Запись о законченном периоде меняет то, что причитается; нынешний период посчитают в его конце. Закончился ли он, решает пояс
-- биллинга, а здесь пояс запроса: они расходятся не больше чем на двое суток, а лишний пересчёт безвреден.
CREATE FUNCTION crm.queue_usage(p_records jsonb) RETURNS void
LANGUAGE sql AS $$
    SELECT crm.queue_billing(x.account_id)
      FROM (SELECT r.account_id
              FROM (SELECT DISTINCT account_id, subscription_id, used_on FROM jsonb_to_recordset(p_records) AS y (account_id text, subscription_id text, used_on date)) r
              JOIN crm.subscription s ON s.id = r.subscription_id
             WHERE crm.usage_next_invoice(s, r.used_on) <= crm.local_date(now()) + 2
             GROUP BY 1 ORDER BY 1) x
$$;
CREATE FUNCTION crm.tg_usage_record_billing() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- По клиентам по порядку: иначе две пачки ждали бы друг друга.
    IF TG_OP = 'INSERT' THEN
        PERFORM crm.queue_usage((SELECT jsonb_agg(DISTINCT jsonb_build_object('account_id', n.account_id, 'subscription_id', n.subscription_id, 'used_on', n.used_on)) FROM new_rows n));
    ELSE
        PERFORM crm.queue_usage((SELECT jsonb_agg(DISTINCT jsonb_build_object('account_id', y.account_id, 'subscription_id', y.subscription_id, 'used_on', y.used_on))
                                   FROM new_rows n JOIN old_rows o ON o.id = n.id
                                  CROSS JOIN LATERAL (VALUES (n.account_id, n.subscription_id, n.used_on), (o.account_id, o.subscription_id, o.used_on)) AS y (account_id, subscription_id, used_on)
                                  WHERE (n.account_id, n.subscription_id, n.used_on, n.quantity, n.is_deleted)
                                        IS DISTINCT FROM (o.account_id, o.subscription_id, o.used_on, o.quantity, o.is_deleted)));
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER usage_record_billing_ins AFTER INSERT ON crm.usage_record REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_usage_record_billing();
CREATE TRIGGER usage_record_billing_upd AFTER UPDATE ON crm.usage_record REFERENCING NEW TABLE AS new_rows OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_usage_record_billing();

-- ---------------------------------------------------------------------------
-- Счета (0076 + использование)
-- ---------------------------------------------------------------------------

DROP FUNCTION crm.invoice_due(text, date);
DROP FUNCTION crm.invoiced(text);

-- За что уже выставлено: 0076 + использование отдельно от платы за подписку.
CREATE FUNCTION crm.invoiced(p_account text)
RETURNS TABLE (subscription_id text, order_line_id text, period_start date, is_usage boolean, amount numeric, forgiven numeric)
LANGUAGE sql STABLE AS $$
    SELECT l.subscription_id::text, l.order_line_id::text, l.period_start, l.is_usage IS TRUE,
           coalesce(sum(l.amount) FILTER (WHERE i.is_written_off IS NOT TRUE OR l.amount > 0), 0),
           -coalesce(sum(l.amount) FILTER (WHERE i.is_written_off AND l.amount < 0), 0)
      FROM crm.invoice i JOIN crm.invoice_line l ON l.invoice_id = i.id AND NOT l.is_deleted
     WHERE i.account_id = p_account AND NOT i.is_deleted AND i.status <> 'Draft'
       AND (l.subscription_id IS NOT NULL OR l.order_line_id IS NOT NULL)
     GROUP BY 1, 2, 3, 4
$$;

-- Что выставить клиенту к дню p_until: причитающееся минус выставленное.
CREATE FUNCTION crm.invoice_due(p_account text, p_until date)
RETURNS TABLE (currency text, subscription_id text, order_line_id text, product_id text, description text,
               period_start date, period_end date, quantity numeric, amount numeric, place text, is_usage boolean)
LANGUAGE sql STABLE AS $$
    WITH done AS MATERIALIZED (SELECT * FROM crm.invoiced(p_account))
    SELECT s.currency, s.id, NULL, s.product_id, left(coalesce(p.name, 'Subscription ' || s.name) || CASE WHEN x.fresh THEN '' ELSE ' — change' END, 255),
           t.period_start, t.period_end,
           -- Доплата за уже выставленный период — просто сумма.
           CASE WHEN x.fresh THEN (SELECT c.quantity FROM crm.subscription_change c
                                             WHERE c.subscription_id = s.id AND c.changed_on <= p_until ORDER BY c.version DESC LIMIT 1) END,
           x.amount, s.name, false
      FROM crm.subscription s
     CROSS JOIN LATERAL crm.subscription_schedule(s, p_until) t
      LEFT JOIN crm.product p ON p.id = s.product_id
      LEFT JOIN done d ON d.subscription_id = s.id AND d.period_start = t.period_start AND NOT d.is_usage
     CROSS JOIN LATERAL (SELECT crm.left_to_invoice(t.amount, d.amount, d.forgiven), coalesce(d.amount, 0) = 0) AS x (amount, fresh)
     WHERE s.account_id = p_account AND NOT s.is_deleted AND s.invoice_frequency IS NOT NULL AND x.amount <> 0
    UNION ALL
    SELECT o.currency, NULL, l.id, l.product_id, left(coalesce(p.name, 'Order line ' || l.name) || CASE WHEN x.amount < 0 THEN ' — change' ELSE '' END, 255),
           NULL, NULL,
           CASE WHEN l.total_price <> 0 THEN nullif(round(l.quantity * x.amount / l.total_price, 2), 0) END,
           x.amount, l.name, false
      FROM crm.sales_order o
      JOIN crm.order_line l ON l.sales_order_id = o.id AND NOT l.is_deleted AND l.invoice_on IS NOT NULL
      LEFT JOIN crm.product p ON p.id = l.product_id
      LEFT JOIN done d ON d.order_line_id = l.id
     CROSS JOIN LATERAL (SELECT crm.left_to_invoice(crm.order_line_due(l), d.amount, d.forgiven)) AS x (amount)
     WHERE o.account_id = p_account AND NOT o.is_deleted AND x.amount <> 0
    UNION ALL
    -- Использование — за законченные периоды. Опоздавшие данные меняют причитающееся, и разница приходит следующим счётом.
    SELECT s.currency, s.id, NULL, s.product_id,
           left(coalesce(y.name, 'Usage of ' || s.name)
                || CASE WHEN NOT x.fresh THEN ' — change' WHEN u.by_minimum THEN ' — minimum charge' ELSE '' END, 255),
           u.period_start, u.period_end, 
           -- Байты в количество строки счёта не влезут: тогда только сумма.
           CASE WHEN x.fresh AND NOT u.by_minimum AND u.billed < 1e10 - 1 THEN nullif(round(u.billed, 2), 0) END,
           x.amount, s.name, true
      FROM crm.account_usage(p_account, p_until) u
      JOIN crm.subscription s ON s.id = u.subscription_id AND s.invoice_frequency IS NOT NULL
      LEFT JOIN crm.usage_type y ON y.id = s.usage_type_id
      LEFT JOIN done d ON d.subscription_id = s.id AND d.period_start = u.period_start AND d.is_usage
     CROSS JOIN LATERAL (SELECT crm.left_to_invoice(u.amount, d.amount, d.forgiven), coalesce(d.amount, 0) = 0) AS x (amount, fresh)
     WHERE u.is_closed AND x.amount <> 0
    UNION ALL
    -- Отменили задним числом: за периоды после отмены не причитается ничего, а выставленное возвращают.
    SELECT s.currency, s.id, NULL, s.product_id, left(coalesce(y.name, 'Usage of ' || s.name) || ' — change', 255),
           d.period_start,
           -- Конец периода — от начала подписки: у начатой 31-го он иначе съехал бы.
           least(crm.add_periods(s.start_date, round(crm.periods_between(s.start_date, d.period_start - 1, s.usage_period))::integer + 1, s.usage_period) - 1, s.end_date), NULL, x.amount, s.name, true
      FROM done d
      JOIN crm.subscription s ON s.id = d.subscription_id AND NOT s.is_deleted AND s.invoice_frequency IS NOT NULL
      LEFT JOIN crm.usage_type y ON y.id = s.usage_type_id
     CROSS JOIN LATERAL (SELECT crm.left_to_invoice(0, d.amount, d.forgiven)) AS x (amount)
     WHERE d.is_usage AND d.period_start >= s.cancelled_on AND x.amount <> 0
$$;

CREATE OR REPLACE FUNCTION crm.prepare_invoices(p_account text) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    v_today date := crm.local_date(now());
    v_held  boolean;
    v_draft crm.record_id;
    r       record;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('crm.billing:' || p_account, 0));
    SELECT is_deleted OR coalesce(is_billing_on_hold, false) INTO v_held FROM crm.account WHERE id = p_account;
    IF v_held IS NOT FALSE THEN
        RETURN;
    END IF;
    -- Черновик могли в этот миг выставлять: дождаться, а потом считать.
    PERFORM 1 FROM crm.invoice WHERE account_id = p_account AND is_generated AND status = 'Draft' AND NOT is_deleted ORDER BY id FOR UPDATE;
    DROP TABLE IF EXISTS pg_temp.billing_due;
    CREATE TEMP TABLE billing_due ON COMMIT DROP AS SELECT * FROM crm.invoice_due(p_account, v_today);
    -- Строки, за которые больше не причитается ничего.
    FOR r IN SELECT l.id FROM crm.invoice i JOIN crm.invoice_line l ON l.invoice_id = i.id AND l.is_generated AND NOT l.is_deleted
              WHERE i.account_id = p_account AND i.is_generated AND i.status = 'Draft' AND NOT i.is_deleted
                AND NOT EXISTS (SELECT 1 FROM pg_temp.billing_due d
                                 WHERE d.currency = i.currency
                                   AND ROW(d.subscription_id, d.order_line_id, d.period_start, d.is_usage)
                                       IS NOT DISTINCT FROM ROW(l.subscription_id::text, l.order_line_id::text, l.period_start, l.is_usage IS TRUE)) LOOP
        PERFORM crm.drop_draft_record(r.id);
    END LOOP;
    FOR r IN SELECT DISTINCT currency FROM pg_temp.billing_due ORDER BY 1 LOOP
        SELECT id INTO v_draft FROM crm.invoice
         WHERE account_id = p_account AND currency = r.currency AND is_generated AND status = 'Draft' AND NOT is_deleted;
        IF NOT FOUND THEN
            INSERT INTO crm.invoice (account_id, currency, is_generated) VALUES (p_account, r.currency, true) RETURNING id INTO v_draft;
        END IF;
        UPDATE crm.invoice_line l
           SET amount = d.amount, quantity = d.quantity, unit_price = round(d.amount / nullif(d.quantity, 0), 6), period_end = d.period_end,
               description = CASE WHEN (l.quantity IS NULL) <> (d.quantity IS NULL) THEN d.description
                                  -- Сам CRM и назвал: минимум это или нет, могло измениться.
                                  WHEN d.is_usage AND replace(l.description, ' — minimum charge', '') = replace(d.description, ' — minimum charge', '') THEN d.description
                                  ELSE l.description END
          FROM pg_temp.billing_due d
         WHERE l.invoice_id = v_draft AND l.is_generated AND NOT l.is_deleted AND d.currency = r.currency
           AND ROW(d.subscription_id, d.order_line_id, d.period_start, d.is_usage) IS NOT DISTINCT FROM ROW(l.subscription_id::text, l.order_line_id::text, l.period_start, l.is_usage IS TRUE)
           AND ROW(l.amount, l.quantity, l.period_end) IS DISTINCT FROM ROW(d.amount, d.quantity::numeric(12, 2), d.period_end);
        INSERT INTO crm.invoice_line (invoice_id, description, product_id, quantity, unit_price, amount, period_start, period_end,
                                      subscription_id, order_line_id, is_usage, is_generated, sort_order)
        SELECT v_draft, d.description, d.product_id, d.quantity, round(d.amount / nullif(d.quantity, 0), 6), d.amount, d.period_start, d.period_end,
               d.subscription_id, d.order_line_id, d.is_usage, true,
               coalesce((SELECT max(sort_order) FROM crm.invoice_line WHERE invoice_id = v_draft AND is_generated AND NOT is_deleted), 0)
                   + row_number() OVER (ORDER BY d.place, d.is_usage, d.period_start)
          FROM pg_temp.billing_due d
         WHERE d.currency = r.currency
           AND NOT EXISTS (SELECT 1 FROM crm.invoice_line l
                            WHERE l.invoice_id = v_draft AND l.is_generated AND NOT l.is_deleted
                              AND ROW(d.subscription_id, d.order_line_id, d.period_start, d.is_usage)
                                  IS NOT DISTINCT FROM ROW(l.subscription_id::text, l.order_line_id::text, l.period_start, l.is_usage IS TRUE))
         ORDER BY d.place, d.is_usage, d.period_start;
    END LOOP;
    -- Опустевший черновик, в который никто ничего не добавил.
    FOR r IN SELECT i.id FROM crm.invoice i
              WHERE i.account_id = p_account AND i.is_generated AND i.status = 'Draft' AND NOT i.is_deleted
                AND NOT EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = i.id AND NOT is_deleted) LOOP
        PERFORM crm.drop_draft_record(r.id);
    END LOOP;
    INSERT INTO crm.subscription_billing (subscription_id, next_on)
    SELECT s.id, least(crm.subscription_next_invoice(s, v_today), crm.usage_next_invoice(s, v_today))
      FROM crm.subscription s WHERE s.account_id = p_account AND NOT s.is_deleted AND s.invoice_frequency IS NOT NULL
        ON CONFLICT (subscription_id) DO UPDATE SET next_on = excluded.next_on WHERE crm.subscription_billing.next_on IS DISTINCT FROM excluded.next_on;
END;
$$;

CREATE OR REPLACE FUNCTION crm.credit_invoice(p_invoice text, p_again boolean, p_reason text) RETURNS text
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    i       crm.invoice;
    v_id    crm.record_id;
    v_draft crm.record_id;
    v_own   boolean;
    r       record;
BEGIN
    -- Как и пересчёт черновиков: сначала клиент, потом его счета.
    PERFORM pg_advisory_xact_lock(hashtextextended('crm.billing:' || (SELECT account_id FROM crm.invoice WHERE id = p_invoice), 0));
    PERFORM 1 FROM crm.invoice WHERE id = p_invoice FOR NO KEY UPDATE;
    SELECT * INTO i FROM crm.invoice WHERE id = p_invoice;
    IF i.status = 'Draft' THEN
        RAISE EXCEPTION 'this invoice is not issued yet: change or delete it' USING HINT = 'validation_failed';
    ELSIF i.total <= 0 THEN
        RAISE EXCEPTION 'only an invoice with a sum to pay can be credited' USING HINT = 'validation_failed';
    ELSIF EXISTS (SELECT 1 FROM crm.invoice WHERE credited_invoice_id = i.id AND NOT is_deleted) THEN
        RAISE EXCEPTION '% is already credited', i.name USING HINT = 'validation_failed';
    END IF;
    v_own := p_again AND i.account_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = i.id AND NOT is_deleted AND subscription_id IS NULL AND order_line_id IS NULL);
    IF v_own AND (SELECT is_billing_on_hold FROM crm.account WHERE id = i.account_id) THEN
        RAISE EXCEPTION 'this account is on hold: allow invoicing it first, so that the lines you have added move to a new draft' USING HINT = 'validation_failed';
    END IF;
    -- Черновик — раньше номера: так же их берёт выставление.
    SELECT id INTO v_draft FROM crm.invoice
     WHERE account_id = i.account_id AND currency = i.currency AND is_generated AND status = 'Draft' AND NOT is_deleted FOR UPDATE;
    INSERT INTO crm.invoice (account_id, currency, bill_to, reference, credited_invoice_id, is_written_off, description)
    VALUES (i.account_id, i.currency, i.bill_to, i.reference, i.id, NOT p_again, p_reason) RETURNING id INTO v_id;
    INSERT INTO crm.invoice_line (invoice_id, description, product_id, quantity, unit_price, amount, period_start, period_end,
                                  subscription_id, order_line_id, is_usage, is_generated, sort_order)
    SELECT v_id, l.description, l.product_id, CASE WHEN x.amount = l.amount THEN -l.quantity END, CASE WHEN x.amount = l.amount THEN l.unit_price END,
           -x.amount, l.period_start, l.period_end, l.subscription_id, l.order_line_id, l.is_usage, true, l.sort_order
      FROM crm.invoice_line l
      LEFT JOIN crm.invoiced(i.account_id) d ON (d.subscription_id = l.subscription_id AND d.period_start = l.period_start AND d.is_usage = (l.is_usage IS TRUE)) OR d.order_line_id = l.order_line_id
      -- Прощают не больше, чем за клиентом ещё числится: часть могли вернуть раньше.
     CROSS JOIN LATERAL (SELECT CASE WHEN p_again OR l.amount < 0 OR d.amount IS NULL THEN l.amount
                                     ELSE least(l.amount, greatest(d.amount - d.forgiven, 0)) END) AS x (amount)
     WHERE l.invoice_id = i.id AND NOT l.is_deleted ORDER BY l.sort_order, l.id;
    -- Часть вернули раньше, и возврат из этого же счёта больше остатка: он остаётся, прощают только остаток.
    IF (SELECT total FROM crm.invoice WHERE id = v_id) >= 0 THEN
        FOR r IN SELECT id FROM crm.invoice_line WHERE invoice_id = v_id AND amount >= 0 AND NOT is_deleted LOOP
            PERFORM crm.drop_draft_record(r.id);
        END LOOP;
    END IF;
    IF (SELECT total FROM crm.invoice WHERE id = v_id) >= 0 THEN
        RAISE EXCEPTION 'what this invoice is for is already credited: apply that credit note to it' USING HINT = 'validation_failed';
    END IF;
    UPDATE crm.invoice SET status = 'Issued' WHERE id = v_id;
    IF i.balance > 0 THEN
        PERFORM crm.apply_credit(i.id, v_id, NULL);
    END IF;
    -- Возврат, подготовленный за этот счёт раньше, уже не верен, а на паузе его никто не пересчитает.
    FOR r IN SELECT l.id FROM crm.invoice_line l
              WHERE l.invoice_id = v_draft AND l.is_generated AND l.amount < 0 AND NOT l.is_deleted
                AND EXISTS (SELECT 1 FROM crm.invoice_line x WHERE x.invoice_id = i.id AND NOT x.is_deleted
                               AND ((x.subscription_id = l.subscription_id AND x.period_start = l.period_start AND x.is_usage IS NOT DISTINCT FROM l.is_usage) OR x.order_line_id = l.order_line_id)) LOOP
        PERFORM crm.drop_draft_record(r.id);
    END LOOP;
    IF v_draft IS NOT NULL AND NOT EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = v_draft AND NOT is_deleted) THEN
        PERFORM crm.drop_draft_record(v_draft);
        v_draft := NULL;
    END IF;
    -- Строки, которых пересчёт не вернёт, — свои: их переносим сами.
    IF v_own THEN
        IF v_draft IS NULL THEN
            INSERT INTO crm.invoice (account_id, currency, reference, is_generated) VALUES (i.account_id, i.currency, i.reference, true) RETURNING id INTO v_draft;
        END IF;
        INSERT INTO crm.invoice_line (invoice_id, description, product_id, quantity, unit_price, amount, period_start, period_end, is_generated, sort_order)
        SELECT v_draft, description, product_id, quantity, unit_price, amount, period_start, period_end, false, 1000 + sort_order
          FROM crm.invoice_line WHERE invoice_id = i.id AND NOT is_deleted AND subscription_id IS NULL AND order_line_id IS NULL ORDER BY sort_order, id;
    END IF;
    -- И после прощения: возврат, который был в этом счёте, причитается снова.
    PERFORM crm.queue_billing(i.account_id);
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION crm.tg_invoice_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_system  boolean := crm.is_system_update();
    v_invoice crm.invoice;
BEGIN
    -- Продукт, подписку или строку заказа удалили окончательно: ссылку очищает сама база.
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND to_jsonb(NEW) - ARRAY['product_id', 'subscription_id', 'order_line_id', 'system_modstamp']
           = to_jsonb(OLD) - ARRAY['product_id', 'subscription_id', 'order_line_id', 'system_modstamp'] THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.invoice_id <> OLD.invoice_id THEN
        RAISE EXCEPTION 'a line cannot be moved to another invoice' USING COLUMN = 'invoice_id', HINT = 'validation_failed';
    END IF;
    -- Выставляют счёт и правят его строки по очереди.
    SELECT * INTO v_invoice FROM crm.invoice WHERE id = NEW.invoice_id FOR NO KEY UPDATE;
    -- Вместе со своим черновиком строка уходит и возвращается.
    IF v_invoice.status <> 'Draft' THEN
        RAISE EXCEPTION 'this invoice is issued and cannot change: credit it instead' USING HINT = 'invoice_issued';
    END IF;
    IF NOT v_system THEN
        IF TG_OP = 'INSERT' THEN
            NEW.is_generated := false;
            NEW.subscription_id := NULL;
            NEW.order_line_id := NULL;
            NEW.is_usage := false;
        ELSIF OLD.is_generated THEN
            IF NEW.is_deleted <> OLD.is_deleted AND NOT v_invoice.is_deleted
               AND NOT EXISTS (SELECT 1 FROM crm.cascade_delete WHERE record_id = NEW.id AND master_id = NEW.invoice_id) THEN
                RAISE EXCEPTION 'CRM prepared this line from what the account has bought: it cannot be deleted' USING HINT = 'validation_failed';
            ELSIF ROW(NEW.product_id, NEW.quantity, NEW.unit_price, NEW.amount, NEW.period_start, NEW.period_end)
                  IS DISTINCT FROM ROW(OLD.product_id, OLD.quantity, OLD.unit_price, OLD.amount, OLD.period_start, OLD.period_end) THEN
                RAISE EXCEPTION 'CRM prepared this line from what the account has bought: add a line of your own to correct the sum'
                    USING HINT = 'validation_failed';
            END IF;
        END IF;
    END IF;
    IF NOT NEW.is_generated THEN
        IF NEW.quantity IS NOT NULL AND NEW.unit_price IS NOT NULL THEN
            NEW.amount := round(NEW.quantity * NEW.unit_price, 2);
        ELSIF NEW.amount IS NULL THEN
            RAISE EXCEPTION 'enter the amount, or the quantity and the price' USING COLUMN = 'amount', HINT = 'validation_failed';
        END IF;
        IF NEW.period_end < NEW.period_start THEN
            RAISE EXCEPTION 'the line ends before it starts' USING COLUMN = 'period_end', HINT = 'validation_failed';
        END IF;
    END IF;
    NEW.description := coalesce(nullif(btrim(NEW.description), ''), (SELECT left(name, 255) FROM crm.product WHERE id = NEW.product_id));
    IF NEW.description IS NULL THEN
        RAISE EXCEPTION 'say what this line is for' USING COLUMN = 'description', HINT = 'validation_failed';
    END IF;
    IF TG_OP = 'INSERT' THEN
        NEW.sort_order := coalesce(NEW.sort_order, (SELECT max(sort_order) FROM crm.invoice_line WHERE invoice_id = NEW.invoice_id AND NOT is_deleted) + 1, 1);
    END IF;
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Права: условия — как цены, использование видит тот, кто видит подписки. Заносить его роли разрешают отдельно.
-- ---------------------------------------------------------------------------

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT p.role_id, o.rel, p.can_read, o.full_rights AND p.can_create, o.full_rights AND p.can_edit, o.full_rights AND p.can_delete, p.view_all,
       o.full_rights AND p.modify_all
  FROM crm.object_permission p
  JOIN (VALUES ('crm.usage_type'::regclass, 'crm.product'::regclass, true), ('crm.usage_tier', 'crm.pricebook_entry', true),
               ('crm.usage_record', 'crm.subscription', false)) AS o (rel, like_rel, full_rights) ON o.like_rel = p.object_rel
ON CONFLICT DO NOTHING;

-- Условия в квоте правит тот, кто правит скидку; цены использования видит тот, кто видит цену строки.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name,
       NOT f.is_read_only AND (f.object_rel <> 'crm.quote_line'::regclass
                               OR EXISTS (SELECT 1 FROM crm.field_permission d WHERE d.role_id = r.id AND d.object_rel = f.object_rel
                                                                                 AND d.column_name = 'discount_percent' AND d.can_edit))
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND (f.object_rel IN ('crm.usage_type'::regclass, 'crm.usage_tier'::regclass, 'crm.usage_record'::regclass)
        OR (f.object_rel IN ('crm.product'::regclass, 'crm.pricebook_entry'::regclass, 'crm.quote_line'::regclass, 'crm.subscription'::regclass,
                             'crm.order_line'::regclass, 'crm.invoice_line'::regclass)
            AND f.column_name IN ('usage_type_id', 'usage_period', 'included_usage', 'usage_price', 'usage_tiering', 'usage_minimum', 'usage_rollover',
                                  'usage_months', 'usage_from', 'usage_until', 'is_usage')))
   AND (f.column_name NOT IN ('usage_price', 'usage_minimum', 'unit_price')
        OR EXISTS (SELECT 1 FROM crm.field_permission p
                    WHERE p.role_id = r.id AND p.object_rel = 'crm.quote_line'::regclass AND p.column_name = 'unit_price'))
ON CONFLICT DO NOTHING;
