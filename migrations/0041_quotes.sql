-- 0041_quotes.sql
-- Квота (MC-30, docs/quotes.md): валюта прайс-листа, модель продажи в ключе цены,
-- объекты Quote и Quote Line, продукты сделки из её основной квоты.
--
-- Цену строки считает сервер (server/src/quotes.rs) перед записью. База хранит итог,
-- следит за связями и держит продукты сделки равными строкам основной квоты — на любом
-- пути записи, в том числе в корзину и обратно.

-- ---------------------------------------------------------------------------
-- Прайс-лист: валюта
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.pricebook', 'currency', 'picklist', 'Currency');
-- Это не правка записей: даты изменения остаются прежними, корзина не мешает.
ALTER TABLE crm.pricebook DISABLE TRIGGER USER;
UPDATE crm.pricebook SET currency = 'USD';
ALTER TABLE crm.pricebook ENABLE TRIGGER USER;
ALTER TABLE crm.pricebook ALTER COLUMN currency SET NOT NULL, ALTER COLUMN currency SET DEFAULT 'USD';
UPDATE crm.field SET is_required = true WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency';
SELECT crm.set_picklist_values('crm.pricebook', 'currency', ARRAY['USD', 'EUR', 'GBP', 'UAH', 'PLN', 'CHF'], 'USD');

-- ---------------------------------------------------------------------------
-- Строка прайс-листа: модель продажи. Продукт продаётся по тем моделям, для
-- которых у него есть цена.
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.pricebook_entry', 'selling_model',  'picklist', 'Selling Model');
SELECT crm.add_field('crm.pricebook_entry', 'billing_period', 'picklist', 'Price Per');
ALTER TABLE crm.pricebook_entry DISABLE TRIGGER USER;
UPDATE crm.pricebook_entry SET selling_model = 'One-time';
ALTER TABLE crm.pricebook_entry ENABLE TRIGGER USER;
ALTER TABLE crm.pricebook_entry
    ALTER COLUMN selling_model SET NOT NULL,
    ALTER COLUMN selling_model SET DEFAULT 'One-time',
    -- От этих значений зависит расчёт, поэтому они закрыты, хотя пиклисты обычно нет.
    ADD CONSTRAINT pricebook_entry_selling_model_check CHECK (selling_model IN ('One-time', 'Term', 'Evergreen')),
    ADD CONSTRAINT pricebook_entry_billing_period_check CHECK (
        CASE WHEN selling_model = 'One-time' THEN billing_period IS NULL
             ELSE billing_period IS NOT NULL AND billing_period IN ('Month', 'Quarter', 'Year') END);
UPDATE crm.field SET is_required = true
 WHERE object_rel = 'crm.pricebook_entry'::regclass AND column_name = 'selling_model';
SELECT crm.set_picklist_values('crm.pricebook_entry', 'selling_model', ARRAY['One-time', 'Term', 'Evergreen'], 'One-time');
SELECT crm.set_picklist_values('crm.pricebook_entry', 'billing_period', ARRAY['Month', 'Quarter', 'Year']);

DROP INDEX crm.pricebook_entry_product_key;
CREATE UNIQUE INDEX pricebook_entry_product_key
    ON crm.pricebook_entry (pricebook_id, product_id, selling_model, billing_period) NULLS NOT DISTINCT
    WHERE NOT is_deleted;

-- «Продукт (Прайс-лист)», у подписки ещё и модель: «Seat (Retail, Term, Year)».
CREATE OR REPLACE FUNCTION crm.tg_pricebook_entry_name() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Если главной записи нет, имя-заглушка даёт дойти до настоящей ошибки —
    -- о незаполненной или неверной ссылке.
    NEW.name := coalesce(
        (SELECT left(p.name || ' (' || concat_ws(', ', b.name, nullif(NEW.selling_model, 'One-time'), NEW.billing_period)
                     || ')', 255)
           FROM crm.product p, crm.pricebook b
          WHERE p.id = NEW.product_id AND b.id = NEW.pricebook_id),
        'Price Book Entry');
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Quote. Главная запись — сделка: от неё права и корзина.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.quote () INHERITS (crm.sobject);
SELECT crm.register_object('crm.quote', '0Q0', 'Quote', 'Q-{000000}');

SELECT crm.add_field('crm.quote', 'opportunity_id', 'masterdetail', 'Opportunity', p_parent => 'crm.opportunity');
SELECT crm.add_field('crm.quote', 'account_id',     'lookup',   'Account',    p_parent => 'crm.account');
SELECT crm.add_field('crm.quote', 'pricebook_id',   'lookup',   'Price Book', p_required => true, p_parent => 'crm.pricebook');
SELECT crm.add_field('crm.quote', 'currency',       'text',     'Currency',   p_length => 40);
SELECT crm.add_field('crm.quote', 'status',         'picklist', 'Status',     p_required => true);
SELECT crm.add_field('crm.quote', 'is_primary',     'checkbox', 'Primary');
SELECT crm.add_field('crm.quote', 'valid_until',    'date',     'Valid Until');
SELECT crm.add_field('crm.quote', 'description',    'textarea', 'Description');

ALTER TABLE crm.quote ALTER COLUMN status SET DEFAULT 'Draft';
SELECT crm.set_picklist_values('crm.quote', 'status', ARRAY['Draft', 'Sent', 'Accepted', 'Rejected'], 'Draft');
UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.quote'::regclass AND column_name = 'currency';

CREATE UNIQUE INDEX quote_primary_key ON crm.quote (opportunity_id) WHERE is_primary AND NOT is_deleted;

COMMENT ON TABLE crm.quote IS 'Quote — предложение клиенту: продукты, цены и скидки. Основная квота задаёт продукты сделки.';

-- ---------------------------------------------------------------------------
-- Quote Line
-- ---------------------------------------------------------------------------

CREATE TABLE crm.quote_line () INHERITS (crm.sobject);
SELECT crm.register_object('crm.quote_line', '0QL', 'Quote Line', 'QL-{000000}');

SELECT crm.add_field('crm.quote_line', 'quote_id',           'masterdetail', 'Quote', p_parent => 'crm.quote');
SELECT crm.add_field('crm.quote_line', 'sort_order',         'integer', 'Order');
SELECT crm.add_field('crm.quote_line', 'pricebook_entry_id', 'lookup',  'Price Book Entry',
                     p_required => true, p_parent => 'crm.pricebook_entry');
SELECT crm.add_field('crm.quote_line', 'product_id',         'lookup',  'Product', p_parent => 'crm.product');
SELECT crm.add_field('crm.quote_line', 'selling_model',      'text',    'Selling Model', p_length => 40);
SELECT crm.add_field('crm.quote_line', 'billing_period',     'text',    'Price Per',     p_length => 40);
SELECT crm.add_field('crm.quote_line', 'quantity',           'decimal', 'Quantity', p_required => true, p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'term',               'integer', 'Periods');
SELECT crm.add_field('crm.quote_line', 'list_price',         'decimal', 'List Price');
SELECT crm.add_field('crm.quote_line', 'discount_percent',   'decimal', 'Discount (%)', p_precision => 5, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'discount_amount',    'decimal', 'Discount Per Unit');
-- Цена не округляется до копеек: округляется только сумма строки.
SELECT crm.add_field('crm.quote_line', 'unit_price',         'decimal', 'Net Price', p_precision => 24, p_scale => 6);
SELECT crm.add_field('crm.quote_line', 'total_price',        'decimal', 'Total Price');
SELECT crm.add_field('crm.quote_line', 'description',        'text',    'Line Description');

ALTER TABLE crm.quote_line
    ADD CONSTRAINT quote_line_quantity_check CHECK (quantity > 0),
    ADD CONSTRAINT quote_line_term_check CHECK (term BETWEEN 1 AND 1200),
    ADD CONSTRAINT quote_line_discount_percent_check CHECK (discount_percent BETWEEN 0 AND 100),
    ADD CONSTRAINT quote_line_discount_amount_check CHECK (discount_amount >= 0),
    ADD CONSTRAINT quote_line_one_discount_check CHECK (discount_percent IS NULL OR discount_amount IS NULL);

UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.quote_line'::regclass
   AND column_name IN ('product_id', 'selling_model', 'billing_period', 'list_price', 'unit_price', 'total_price');

CREATE INDEX quote_line_order_idx ON crm.quote_line (quote_id, sort_order);

COMMENT ON TABLE crm.quote_line IS 'Quote Line — строка квоты: что продаётся, сколько и почём.';

SELECT crm.add_rollup('crm.quote', 'total', 'Total', 'crm.quote_line', 'sum', 'total_price');

-- Шаги, из которых сложилась цена строки: [{"label", "before", "after"}, …].
CREATE TABLE crm.quote_line_pricing (
    line_id crm.record_id PRIMARY KEY REFERENCES crm.quote_line (id) ON DELETE CASCADE,
    steps   jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array')
);
COMMENT ON TABLE crm.quote_line_pricing IS 'Объяснение цены строки квоты; пишет сервер вместе с ценой.';

-- ---------------------------------------------------------------------------
-- Связи квоты и строки
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_quote() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_deal crm.opportunity;
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT * INTO v_deal FROM crm.opportunity WHERE id = NEW.opportunity_id;
        NEW.account_id   := coalesce(NEW.account_id, v_deal.account_id);
        NEW.pricebook_id := coalesce(NEW.pricebook_id, v_deal.pricebook_id);
    ELSE
        IF NEW.opportunity_id <> OLD.opportunity_id THEN
            RAISE EXCEPTION 'a quote cannot be moved to another opportunity' USING COLUMN = 'opportunity_id';
        END IF;
        IF NEW.pricebook_id IS DISTINCT FROM OLD.pricebook_id
           AND EXISTS (SELECT 1 FROM crm.quote_line WHERE quote_id = NEW.id AND NOT is_deleted) THEN
            RAISE EXCEPTION 'the price book cannot be changed while the quote has lines' USING COLUMN = 'pricebook_id';
        END IF;
    END IF;
    -- Валюта квоты — та, что была у прайс-листа, когда его выбрали.
    IF TG_OP = 'INSERT' OR NEW.pricebook_id IS DISTINCT FROM OLD.pricebook_id THEN
        -- Под блокировкой: валюту прямо сейчас могут менять, а этой квоты ещё не видят. Самой слабой: сильнее
        -- нельзя, иначе сводное поле прайс-листа сталкивало бы квоты разных сделок.
        -- Читать — отдельным оператором: дождавшись, блокировка отдаёт прежнюю версию строки.
        PERFORM 1 FROM crm.pricebook WHERE id = NEW.pricebook_id FOR KEY SHARE;
        SELECT currency INTO NEW.currency FROM crm.pricebook WHERE id = NEW.pricebook_id;
    END IF;
    IF NEW.is_primary AND NOT NEW.is_deleted AND (TG_OP = 'INSERT' OR NOT OLD.is_primary OR OLD.is_deleted) THEN
        -- Сделка — замок: две квоты, которые делают основными разом, идут по очереди.
        PERFORM 1 FROM crm.opportunity WHERE id = NEW.opportunity_id FOR NO KEY UPDATE;
        IF TG_OP = 'UPDATE' AND OLD.is_deleted
           AND EXISTS (SELECT 1 FROM crm.quote
                        WHERE opportunity_id = NEW.opportunity_id AND id <> NEW.id AND is_primary AND NOT is_deleted) THEN
            -- Пока квота лежала в корзине, основной стала другая.
            NEW.is_primary := false;
        ELSE
            UPDATE crm.quote SET is_primary = false
             WHERE opportunity_id = NEW.opportunity_id AND id <> NEW.id AND is_primary AND NOT is_deleted;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER quote_links BEFORE INSERT OR UPDATE ON crm.quote
    FOR EACH ROW EXECUTE FUNCTION crm.tg_quote();

CREATE FUNCTION crm.tg_quote_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_entry crm.pricebook_entry;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.quote_id <> OLD.quote_id THEN
        RAISE EXCEPTION 'a line cannot be moved to another quote' USING COLUMN = 'quote_id';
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
    NEW.term := CASE WHEN NEW.selling_model = 'Term' THEN coalesce(NEW.term, 1) END;
    IF TG_OP = 'INSERT' THEN
        NEW.sort_order := coalesce(NEW.sort_order,
            (SELECT max(sort_order) FROM crm.quote_line WHERE quote_id = NEW.quote_id AND NOT is_deleted) + 1, 1);
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER quote_line_links BEFORE INSERT OR UPDATE ON crm.quote_line
    FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_line();

-- Цены квоты — в валюте прайс-листа. Пока по нему ничего не продавали, валюту меняют свободно, и пустые
-- квоты получают новую; потом числа в квотах и прайсе означали бы разные деньги.
CREATE FUNCTION crm.tg_pricebook_currency() RETURNS trigger
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    -- Дождаться новых квот, которые уже прочли прежнюю валюту.
    PERFORM 1 FROM crm.pricebook WHERE id = NEW.id FOR UPDATE;
    -- Сначала правка: она дождётся того, кто сейчас добавляет строки, и проверка их увидит.
    UPDATE crm.quote SET currency = NEW.currency WHERE pricebook_id = NEW.id;
    IF EXISTS (SELECT 1 FROM crm.quote q JOIN crm.quote_line l ON l.quote_id = q.id WHERE q.pricebook_id = NEW.id) THEN
        RAISE EXCEPTION 'the currency cannot be changed: there are quotes with prices of this price book'
            USING COLUMN = 'currency';
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER quotes_currency AFTER UPDATE ON crm.pricebook
    FOR EACH ROW WHEN (OLD.currency IS DISTINCT FROM NEW.currency)
    EXECUTE FUNCTION crm.tg_pricebook_currency();

-- Модель и период говорят, за что цена. Сменить их под проданным — значит молча сделать из «1000 за год»
-- «1000 за месяц»: для другой модели заводят другую цену.
CREATE FUNCTION crm.tg_pricebook_entry_model() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Дождаться новых строк, которым уже посчитали цену по прежней модели.
    PERFORM 1 FROM crm.pricebook_entry WHERE id = NEW.id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM crm.quote_line WHERE pricebook_entry_id = NEW.id) THEN
        RAISE EXCEPTION 'the selling model and the billing period cannot be changed: there are quotes with this price. Create another price instead'
            USING COLUMN = CASE WHEN NEW.selling_model <> OLD.selling_model THEN 'selling_model' ELSE 'billing_period' END;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER quoted_model AFTER UPDATE ON crm.pricebook_entry
    FOR EACH ROW WHEN (ROW(OLD.selling_model, OLD.billing_period) IS DISTINCT FROM ROW(NEW.selling_model, NEW.billing_period))
    EXECUTE FUNCTION crm.tg_pricebook_entry_model();

-- ---------------------------------------------------------------------------
-- Продукты сделки — строки её основной квоты
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.opportunity_product', 'quote_line_id', 'lookup', 'Quote Line', p_parent => 'crm.quote_line');
UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.opportunity_product'::regclass AND column_name = 'quote_line_id';
CREATE UNIQUE INDEX opportunity_product_quote_line_key ON crm.opportunity_product (quote_line_id)
    WHERE quote_line_id IS NOT NULL;

CREATE OR REPLACE FUNCTION crm.tg_opportunity_product() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_entry crm.pricebook_entry;
    v_quote boolean := coalesce(current_setting('crm.quote_sync', true), '') = 'on';
BEGIN
    IF NOT v_quote AND coalesce(current_setting('crm.system_update', true), '') <> 'on'
       -- Каскад возвращает строку квоты вместе с её сделкой.
       AND NOT (TG_OP = 'UPDATE' AND OLD.is_deleted AND NOT NEW.is_deleted AND NEW.quote_line_id IS NOT NULL)
       AND (TG_OP = 'INSERT'
            OR ROW(NEW.opportunity_id, NEW.pricebook_entry_id, NEW.quantity, NEW.unit_price, NEW.discount, NEW.is_deleted)
               IS DISTINCT FROM
               ROW(OLD.opportunity_id, OLD.pricebook_entry_id, OLD.quantity, OLD.unit_price, OLD.discount, OLD.is_deleted)) THEN
        -- Сначала дождаться того, кто прямо сейчас назначает сделке основную квоту, потом проверять: иначе
        -- продукт остался бы рядом с её строками. Сделка из корзины свои записи уносит сама.
        PERFORM 1 FROM crm.opportunity WHERE id = NEW.opportunity_id AND NOT is_deleted FOR NO KEY UPDATE;
        IF FOUND AND EXISTS (SELECT 1 FROM crm.quote
                              WHERE opportunity_id = NEW.opportunity_id AND is_primary AND NOT is_deleted) THEN
            RAISE EXCEPTION 'the products of this opportunity come from its primary quote: change the quote instead';
        END IF;
    END IF;
    SELECT * INTO v_entry FROM crm.pricebook_entry WHERE id = NEW.pricebook_entry_id;
    IF FOUND THEN
        NEW.product_id := v_entry.product_id;
        NEW.unit_price := coalesce(NEW.unit_price, v_entry.unit_price);
    END IF;
    IF NEW.quote_line_id IS NULL THEN
        NEW.total_price := round(NEW.quantity * NEW.unit_price * (1 - coalesce(NEW.discount, 0) / 100), 2);
    ELSE
        -- Сумму уже посчитала квота: со сроком и без округления цены.
        NEW.total_price := (SELECT total_price FROM crm.quote_line WHERE id = NEW.quote_line_id);
    END IF;
    RETURN NEW;
END;
$$;

-- Приводит продукты сделки к строкам её основной квоты. Введённые вручную уходят в корзину, строки
-- прежней квоты удаляются совсем: они копии, и в корзине от них был бы только мусор.
CREATE FUNCTION crm.sync_deal_products(p_deal crm.record_id) RETURNS void
LANGUAGE plpgsql
SET crm.quote_sync = 'on'
AS $$
DECLARE
    v_quote crm.record_id;
    v_gone  text[];
    v_field text;
BEGIN
    -- Удалённая сделка уносит и возвращает свои записи сама.
    PERFORM 1 FROM crm.opportunity WHERE id = p_deal AND NOT is_deleted FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;
    SELECT id INTO v_quote FROM crm.quote WHERE opportunity_id = p_deal AND is_primary AND NOT is_deleted;

    SELECT array_agg(p.id::text) INTO v_gone
      FROM crm.opportunity_product p
     WHERE p.opportunity_id = p_deal AND p.quote_line_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM crm.quote_line l
                        WHERE l.id = p.quote_line_id AND l.quote_id = v_quote AND NOT l.is_deleted);
    IF v_gone IS NOT NULL THEN
        UPDATE crm.opportunity_product SET is_deleted = true WHERE id = ANY (v_gone) AND NOT is_deleted;
        DELETE FROM crm.opportunity_product WHERE id = ANY (v_gone);
    END IF;
    IF v_quote IS NULL THEN
        RETURN;
    END IF;

    UPDATE crm.opportunity_product SET is_deleted = true
     WHERE opportunity_id = p_deal AND quote_line_id IS NULL AND NOT is_deleted;

    DELETE FROM crm.cascade_delete x USING crm.opportunity_product p, crm.quote_line l
     WHERE x.record_id = p.id AND p.quote_line_id = l.id AND l.quote_id = v_quote AND p.opportunity_id = p_deal;
    UPDATE crm.opportunity_product p
       SET pricebook_entry_id = l.pricebook_entry_id, quantity = l.quantity, unit_price = round(l.unit_price, 2),
           description = l.description, is_deleted = false
      FROM crm.quote_line l
     WHERE l.id = p.quote_line_id AND l.quote_id = v_quote AND NOT l.is_deleted
       AND ROW(p.pricebook_entry_id, p.quantity, p.unit_price, p.total_price, p.description, p.is_deleted)
           IS DISTINCT FROM
           ROW(l.pricebook_entry_id, l.quantity, round(l.unit_price, 2), l.total_price, l.description, false);

    INSERT INTO crm.opportunity_product
           (opportunity_id, pricebook_entry_id, quantity, unit_price, description, quote_line_id)
    SELECT p_deal, l.pricebook_entry_id, l.quantity, round(l.unit_price, 2), l.description, l.id
      FROM crm.quote_line l
     WHERE l.quote_id = v_quote AND NOT l.is_deleted
       AND NOT EXISTS (SELECT 1 FROM crm.opportunity_product p WHERE p.quote_line_id = l.id)
     ORDER BY l.sort_order, l.id;
EXCEPTION WHEN not_null_violation THEN
    GET STACKED DIAGNOSTICS v_field = COLUMN_NAME;
    RAISE EXCEPTION 'the primary quote fills the products of its opportunity, but Opportunity Product requires "%": make that field optional', v_field;
END;
$$;

-- Окончательно удалённая строка забирает свою копию: без ссылки та сошла бы за введённую вручную.
CREATE FUNCTION crm.tg_quote_line_purge() RETURNS trigger
LANGUAGE plpgsql
SET crm.quote_sync = 'on'
AS $$
BEGIN
    IF OLD.is_deleted THEN
        UPDATE crm.opportunity_product SET is_deleted = true WHERE quote_line_id = OLD.id AND NOT is_deleted;
        DELETE FROM crm.opportunity_product WHERE quote_line_id = OLD.id;
    END IF;
    RETURN OLD;
END;
$$;

-- Имя раньше `_recycle_bin`: тот обнулит ссылку копии.
CREATE TRIGGER _deal_products BEFORE DELETE ON crm.quote_line
    FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_line_purge();

CREATE FUNCTION crm.tg_quote_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.is_primary THEN
            PERFORM crm.sync_deal_products(NEW.opportunity_id);
        END IF;
    ELSIF ROW(NEW.is_primary, NEW.is_deleted) IS DISTINCT FROM ROW(OLD.is_primary, OLD.is_deleted)
          AND (NEW.is_primary OR OLD.is_primary) THEN
        PERFORM crm.sync_deal_products(NEW.opportunity_id);
    END IF;
    RETURN NULL;
END;
$$;

-- Без списка колонок: is_primary снимает и сам tg_quote у восстановленной квоты.
CREATE TRIGGER sync_deal_products AFTER INSERT OR UPDATE ON crm.quote
    FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_sync();

CREATE FUNCTION crm.tg_quote_line_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_deal crm.record_id;
BEGIN
    -- И при возврате из корзины.
    IF EXISTS (
        SELECT 1 FROM crm.quote_line
         WHERE NOT is_deleted AND quote_id IN (SELECT quote_id FROM new_rows)
         GROUP BY quote_id HAVING count(*) > 1000) THEN
        RAISE EXCEPTION 'a quote can have at most 1000 lines' USING HINT = 'too_many_lines';
    END IF;
    FOR v_deal IN SELECT DISTINCT q.opportunity_id
                    FROM crm.quote q
                   WHERE q.is_primary AND NOT q.is_deleted AND q.id IN (SELECT quote_id FROM new_rows)
                   ORDER BY 1
    LOOP
        PERFORM crm.sync_deal_products(v_deal);
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER sync_deal_products_ins AFTER INSERT ON crm.quote_line
    REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_quote_line_sync();
CREATE TRIGGER sync_deal_products_upd AFTER UPDATE ON crm.quote_line
    REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_quote_line_sync();

-- ---------------------------------------------------------------------------
-- Права: квоты открыты тем же ролям и так же, как сделки. Цены и итоги — только тем, кому открыта
-- сумма сделки: иначе они показали бы то, что от роли скрыто.
-- ---------------------------------------------------------------------------

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT role_id, o.rel, can_read, can_create, can_edit, can_delete, view_all, modify_all
  FROM crm.object_permission CROSS JOIN (VALUES ('crm.quote'::regclass), ('crm.quote_line'::regclass)) AS o (rel)
 WHERE object_rel = 'crm.opportunity'::regclass
ON CONFLICT DO NOTHING;

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND (f.object_rel IN ('crm.quote'::regclass, 'crm.quote_line'::regclass)
        OR (f.object_rel = 'crm.pricebook_entry'::regclass AND f.column_name = 'billing_period')
        OR (f.object_rel = 'crm.opportunity_product'::regclass AND f.column_name = 'quote_line_id'))
   AND (f.object_rel NOT IN ('crm.quote'::regclass, 'crm.quote_line'::regclass)
        OR f.column_name NOT IN ('total', 'list_price', 'discount_percent', 'discount_amount', 'unit_price', 'total_price')
        OR EXISTS (SELECT 1 FROM crm.field_permission a
                    WHERE a.role_id = r.id AND a.object_rel = 'crm.opportunity'::regclass AND a.column_name = 'amount'))
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Заморозка — обычные правила проверки: порядок у каждой компании свой, поэтому
-- администратор меняет их или выключает.
-- ---------------------------------------------------------------------------

INSERT INTO crm.validation_rule (object_rel, label, is_active, condition, message, error_field) VALUES
    ('crm.quote_line', 'Only draft quotes can be changed', true,
     '{"expression": "1 AND (2 OR 3 OR 4 OR 5)", "conditions": [
         {"field": "quote_id.status", "op": "ne", "value": "Draft"},
         {"field": "$record", "op": "new"},
         {"field": "$record", "op": "existing"},
         {"field": "$record", "op": "deleted"},
         {"field": "$record", "op": "restored"}]}',
     'This quote is no longer a draft: its lines and prices are frozen.', NULL),
    ('crm.quote', 'A sent quote cannot return to draft', false,
     '{"logic": "and", "conditions": [
         {"field": "$record", "op": "existing"},
         {"field": "status", "op": "changed"},
         {"field": "status", "op": "eq", "value": "Draft"}]}',
     'A sent quote cannot return to draft: make a copy instead.', 'status');
