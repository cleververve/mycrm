-- 0010_sales_objects.sql
-- Стандартные объекты продаж: Lead, Product, Pricebook, PricebookEntry,
-- Opportunity, OpportunityProduct. Набор полей — основные поля Salesforce.
--
-- Связи:
--   pricebook_entry.pricebook_id, .product_id     master-detail (связка прайс-листа и продукта)
--   opportunity_product.opportunity_id            master-detail
--   opportunity.account_id, .pricebook_id         lookup
--   opportunity_product.pricebook_entry_id, .product_id   lookup
--
-- Opportunity.Amount — сводное поле: сумма total_price строк OpportunityProduct.
-- Конвертация Lead в Account, Contact и Opportunity — отдельная задача.
--
-- Объекты собраны теми же функциями, что и в менеджере объектов (crm.add_field,
-- crm.add_rollup), поэтому ничем не отличаются от созданных пользователем.

-- Значения пиклиста в порядке перечисления; p_default — значение по умолчанию.
CREATE FUNCTION crm.set_picklist_values(
    p_object  regclass,
    p_column  text,
    p_values  text[],
    p_default text DEFAULT NULL
) RETURNS void
LANGUAGE sql AS $$
    DELETE FROM crm.picklist_value WHERE object_rel = p_object AND column_name = p_column;
    INSERT INTO crm.picklist_value (object_rel, column_name, value, label, sort_order, is_default)
    SELECT p_object, p_column, v, v, n::integer, v IS NOT DISTINCT FROM p_default
      FROM unnest(p_values) WITH ORDINALITY AS t (v, n);
$$;

-- Поле «владелец записи»: обязательный lookup на пользователя, по умолчанию — текущий.
CREATE FUNCTION crm.add_owner_field(p_object regclass, p_label text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM crm.add_field(p_object, 'owner_id', 'lookup', p_label, p_required => true, p_parent => 'crm.app_user');
    EXECUTE format('ALTER TABLE %s ALTER COLUMN owner_id SET DEFAULT crm.current_user_id()', p_object);
END;
$$;

-- ---------------------------------------------------------------------------
-- Lead
-- ---------------------------------------------------------------------------

CREATE TABLE crm.lead () INHERITS (crm.sobject);
SELECT crm.register_object('crm.lead', '00Q', 'Lead');

SELECT crm.add_owner_field('crm.lead', 'Lead Owner');
SELECT crm.add_field('crm.lead', 'salutation',          'picklist', 'Salutation');
SELECT crm.add_field('crm.lead', 'first_name',          'text',     'First Name', p_length => 40);
SELECT crm.add_field('crm.lead', 'last_name',           'text',     'Last Name',  p_required => true, p_length => 80);
SELECT crm.add_field('crm.lead', 'company',             'text',     'Company',    p_required => true);
SELECT crm.add_field('crm.lead', 'title',               'text',     'Title');
SELECT crm.add_field('crm.lead', 'email',               'text',     'Email');
SELECT crm.add_field('crm.lead', 'phone',               'text',     'Phone');
SELECT crm.add_field('crm.lead', 'mobile_phone',        'text',     'Mobile');
SELECT crm.add_field('crm.lead', 'website',             'text',     'Website');
SELECT crm.add_field('crm.lead', 'status',              'picklist', 'Lead Status', p_required => true);
SELECT crm.add_field('crm.lead', 'lead_source',         'picklist', 'Lead Source');
SELECT crm.add_field('crm.lead', 'industry',            'picklist', 'Industry');
SELECT crm.add_field('crm.lead', 'rating',              'picklist', 'Rating');
SELECT crm.add_field('crm.lead', 'annual_revenue',      'decimal',  'Annual Revenue');
SELECT crm.add_field('crm.lead', 'number_of_employees', 'integer',  'Employees');
SELECT crm.add_field('crm.lead', 'street',              'textarea', 'Street');
SELECT crm.add_field('crm.lead', 'city',                'text',     'City');
SELECT crm.add_field('crm.lead', 'state',               'text',     'State');
SELECT crm.add_field('crm.lead', 'postal_code',         'text',     'Postal Code');
SELECT crm.add_field('crm.lead', 'country',             'text',     'Country');
SELECT crm.add_field('crm.lead', 'description',         'textarea', 'Description');

ALTER TABLE crm.lead
    ALTER COLUMN status SET DEFAULT 'Open - Not Contacted',
    ADD CONSTRAINT lead_last_name_not_blank_check CHECK (btrim(last_name) <> ''),
    ADD CONSTRAINT lead_company_not_blank_check CHECK (btrim(company) <> '');

-- Name собирается из имени и фамилии, как у Contact.
CREATE TRIGGER person_name BEFORE INSERT OR UPDATE ON crm.lead
    FOR EACH ROW EXECUTE FUNCTION crm.tg_person_name();
UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.lead'::regclass AND column_name = 'name';

CREATE INDEX lead_email_idx ON crm.lead (lower(email));

COMMENT ON TABLE crm.lead IS 'Lead — потенциальный клиент до квалификации.';

-- ---------------------------------------------------------------------------
-- Product, Pricebook, PricebookEntry
-- ---------------------------------------------------------------------------

CREATE TABLE crm.product () INHERITS (crm.sobject);
SELECT crm.register_object('crm.product', '01t', 'Product');

SELECT crm.add_field('crm.product', 'product_code', 'text',     'Product Code');
SELECT crm.add_field('crm.product', 'family',       'picklist', 'Product Family');
SELECT crm.add_field('crm.product', 'is_active',    'checkbox', 'Active');
SELECT crm.add_field('crm.product', 'description',  'textarea', 'Description');
ALTER TABLE crm.product ALTER COLUMN is_active SET DEFAULT true;

COMMENT ON TABLE crm.product IS 'Product — то, что продаёт компания.';

CREATE TABLE crm.pricebook () INHERITS (crm.sobject);
SELECT crm.register_object('crm.pricebook', '01s', 'Price Book');

SELECT crm.add_field('crm.pricebook', 'is_active',   'checkbox', 'Active');
SELECT crm.add_field('crm.pricebook', 'is_standard', 'checkbox', 'Standard Price Book');
SELECT crm.add_field('crm.pricebook', 'description', 'textarea', 'Description');
ALTER TABLE crm.pricebook ALTER COLUMN is_active SET DEFAULT true;

-- Стандартный прайс-лист один.
CREATE UNIQUE INDEX pricebook_standard_key ON crm.pricebook (is_standard) WHERE is_standard AND NOT is_deleted;

COMMENT ON TABLE crm.pricebook IS 'Price Book — прайс-лист: набор цен на продукты.';

CREATE TABLE crm.pricebook_entry () INHERITS (crm.sobject);
SELECT crm.register_object('crm.pricebook_entry', '01u', 'Price Book Entry');

SELECT crm.add_field('crm.pricebook_entry', 'pricebook_id', 'masterdetail', 'Price Book', p_parent => 'crm.pricebook');
SELECT crm.add_field('crm.pricebook_entry', 'product_id',   'masterdetail', 'Product',    p_parent => 'crm.product');
SELECT crm.add_field('crm.pricebook_entry', 'unit_price',   'decimal',      'List Price', p_required => true);
SELECT crm.add_field('crm.pricebook_entry', 'is_active',    'checkbox',     'Active');
ALTER TABLE crm.pricebook_entry ALTER COLUMN is_active SET DEFAULT true;

-- Одна цена продукта на прайс-лист.
CREATE UNIQUE INDEX pricebook_entry_product_key
    ON crm.pricebook_entry (pricebook_id, product_id) WHERE NOT is_deleted;

-- Name строки прайс-листа не вводится: «Продукт (Прайс-лист)». По такому имени
-- строку находит поиск в lookup-поле строки сделки.
CREATE FUNCTION crm.tg_pricebook_entry_name() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Если главной записи нет, имя-заглушка даёт дойти до настоящей ошибки —
    -- о незаполненной или неверной ссылке.
    NEW.name := coalesce(
        (SELECT left(p.name || ' (' || b.name || ')', 255)
           FROM crm.product p, crm.pricebook b
          WHERE p.id = NEW.product_id AND b.id = NEW.pricebook_id),
        'Price Book Entry');
    RETURN NEW;
END;
$$;

CREATE TRIGGER entry_name BEFORE INSERT OR UPDATE ON crm.pricebook_entry
    FOR EACH ROW EXECUTE FUNCTION crm.tg_pricebook_entry_name();
UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.pricebook_entry'::regclass AND column_name = 'name';

-- Переименование продукта или прайс-листа доходит до имён их строк. Это
-- системное обновление: у строк меняется только system_modstamp.
CREATE FUNCTION crm.tg_rename_pricebook_entries() RETURNS trigger
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    IF TG_TABLE_NAME = 'product' THEN
        UPDATE crm.pricebook_entry SET name = name WHERE product_id = NEW.id;
    ELSE
        UPDATE crm.pricebook_entry SET name = name WHERE pricebook_id = NEW.id;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER rename_entries AFTER UPDATE ON crm.product
    FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name)
    EXECUTE FUNCTION crm.tg_rename_pricebook_entries();
CREATE TRIGGER rename_entries AFTER UPDATE ON crm.pricebook
    FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name)
    EXECUTE FUNCTION crm.tg_rename_pricebook_entries();

COMMENT ON TABLE crm.pricebook_entry IS 'Price Book Entry — цена продукта в прайс-листе.';

-- ---------------------------------------------------------------------------
-- Opportunity, OpportunityProduct
-- ---------------------------------------------------------------------------

CREATE TABLE crm.opportunity () INHERITS (crm.sobject);
SELECT crm.register_object('crm.opportunity', '006', 'Opportunity');

SELECT crm.add_owner_field('crm.opportunity', 'Opportunity Owner');
SELECT crm.add_field('crm.opportunity', 'account_id',   'lookup',   'Account',    p_parent => 'crm.account');
SELECT crm.add_field('crm.opportunity', 'close_date',   'date',     'Close Date', p_required => true);
SELECT crm.add_field('crm.opportunity', 'stage',        'picklist', 'Stage',      p_required => true);
-- Остальные поля сделки добавляются ниже, после Amount: поля показываются в
-- порядке колонок, а сводное поле можно создать только после дочернего объекта.

COMMENT ON TABLE crm.opportunity IS 'Opportunity — сделка в работе.';

CREATE TABLE crm.opportunity_product () INHERITS (crm.sobject);
SELECT crm.register_object('crm.opportunity_product', '00k', 'Opportunity Product', 'OP-{000000}');

SELECT crm.add_field('crm.opportunity_product', 'opportunity_id',     'masterdetail', 'Opportunity', p_parent => 'crm.opportunity');
SELECT crm.add_field('crm.opportunity_product', 'pricebook_entry_id', 'lookup', 'Price Book Entry',
                     p_required => true, p_parent => 'crm.pricebook_entry');
SELECT crm.add_field('crm.opportunity_product', 'product_id',  'lookup',  'Product', p_parent => 'crm.product');
SELECT crm.add_field('crm.opportunity_product', 'quantity',    'decimal', 'Quantity', p_required => true, p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.opportunity_product', 'unit_price',  'decimal', 'Sales Price');
SELECT crm.add_field('crm.opportunity_product', 'discount',    'decimal', 'Discount (%)', p_precision => 5, p_scale => 2);
-- Сумма строки считается базой: количество × цена со скидкой.
SELECT crm.add_field('crm.opportunity_product', 'total_price', 'decimal', 'Total Price');
SELECT crm.add_field('crm.opportunity_product', 'description', 'text',    'Line Description');

ALTER TABLE crm.opportunity_product
    ADD CONSTRAINT opportunity_product_quantity_check CHECK (quantity > 0),
    ADD CONSTRAINT opportunity_product_discount_check CHECK (discount BETWEEN 0 AND 100);

-- Продукт и сумму строки заполняет триггер.
UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.opportunity_product'::regclass AND column_name IN ('product_id', 'total_price');

-- Продукт строки сделки — всегда продукт выбранной строки прайс-листа. Цена
-- продажи, если не задана, берётся оттуда же. Сумма строки пересчитывается при
-- каждом изменении.
CREATE FUNCTION crm.tg_opportunity_product() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_entry crm.pricebook_entry;
BEGIN
    SELECT * INTO v_entry FROM crm.pricebook_entry WHERE id = NEW.pricebook_entry_id;
    IF FOUND THEN
        NEW.product_id := v_entry.product_id;
        NEW.unit_price := coalesce(NEW.unit_price, v_entry.unit_price);
    END IF;
    NEW.total_price := round(NEW.quantity * NEW.unit_price * (1 - coalesce(NEW.discount, 0) / 100), 2);
    RETURN NEW;
END;
$$;

CREATE TRIGGER line_totals BEFORE INSERT OR UPDATE ON crm.opportunity_product
    FOR EACH ROW EXECUTE FUNCTION crm.tg_opportunity_product();

COMMENT ON TABLE crm.opportunity_product IS 'Opportunity Product — строка сделки: продукт, количество, цена.';

-- Сумма сделки — итог по её строкам.
SELECT crm.add_rollup('crm.opportunity', 'amount', 'Amount', 'crm.opportunity_product', 'sum', 'total_price');

SELECT crm.add_field('crm.opportunity', 'probability',  'decimal',  'Probability (%)', p_precision => 3, p_scale => 0);
SELECT crm.add_field('crm.opportunity', 'type',         'picklist', 'Type');
SELECT crm.add_field('crm.opportunity', 'lead_source',  'picklist', 'Lead Source');
SELECT crm.add_field('crm.opportunity', 'next_step',    'text',     'Next Step');
SELECT crm.add_field('crm.opportunity', 'pricebook_id', 'lookup',   'Price Book', p_parent => 'crm.pricebook');
SELECT crm.add_field('crm.opportunity', 'description',  'textarea', 'Description');

ALTER TABLE crm.opportunity
    ADD CONSTRAINT opportunity_probability_check CHECK (probability BETWEEN 0 AND 100);

-- ---------------------------------------------------------------------------
-- Значения пиклистов (метаданные: значения в записях ими не ограничены).
-- Заодно — пиклисты Account и Contact, у которых списков ещё не было.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
    c_salutation  CONSTANT text[] := ARRAY['Mr.', 'Ms.', 'Mrs.', 'Dr.', 'Prof.'];
    c_lead_source CONSTANT text[] := ARRAY['Web', 'Phone Inquiry', 'Partner Referral', 'Purchased List', 'Other'];
    c_industry    CONSTANT text[] := ARRAY[
        'Agriculture', 'Apparel', 'Banking', 'Biotechnology', 'Chemicals', 'Communications',
        'Construction', 'Consulting', 'Education', 'Electronics', 'Energy', 'Engineering',
        'Entertainment', 'Environmental', 'Finance', 'Food & Beverage', 'Government', 'Healthcare',
        'Hospitality', 'Insurance', 'Machinery', 'Manufacturing', 'Media', 'Not For Profit',
        'Recreation', 'Retail', 'Shipping', 'Technology', 'Telecommunications', 'Transportation',
        'Utilities', 'Other'];
BEGIN
    PERFORM crm.set_picklist_values('crm.lead', 'salutation', c_salutation);
    PERFORM crm.set_picklist_values('crm.lead', 'status',
        ARRAY['Open - Not Contacted', 'Working - Contacted', 'Closed - Converted', 'Closed - Not Converted'],
        'Open - Not Contacted');
    PERFORM crm.set_picklist_values('crm.lead', 'lead_source', c_lead_source);
    PERFORM crm.set_picklist_values('crm.lead', 'industry', c_industry);
    PERFORM crm.set_picklist_values('crm.lead', 'rating', ARRAY['Hot', 'Warm', 'Cold']);

    PERFORM crm.set_picklist_values('crm.product', 'family', ARRAY['Hardware', 'Software', 'Services', 'Other']);

    PERFORM crm.set_picklist_values('crm.opportunity', 'stage',
        ARRAY['Prospecting', 'Qualification', 'Needs Analysis', 'Value Proposition', 'Id. Decision Makers',
              'Perception Analysis', 'Proposal/Price Quote', 'Negotiation/Review', 'Closed Won', 'Closed Lost'],
        'Prospecting');
    PERFORM crm.set_picklist_values('crm.opportunity', 'type',
        ARRAY['Existing Customer - Upgrade', 'Existing Customer - Replacement',
              'Existing Customer - Downgrade', 'New Customer']);
    PERFORM crm.set_picklist_values('crm.opportunity', 'lead_source', c_lead_source);

    PERFORM crm.set_picklist_values('crm.account', 'type',
        ARRAY['Prospect', 'Customer - Direct', 'Customer - Channel', 'Channel Partner / Reseller',
              'Installation Partner', 'Technology Partner', 'Other']);
    PERFORM crm.set_picklist_values('crm.account', 'industry', c_industry);
    PERFORM crm.set_picklist_values('crm.contact', 'salutation', c_salutation);
END;
$$;

-- Стандартный прайс-лист.
DO $$
BEGIN
    PERFORM set_config('crm.user_id', crm.system_user_id(), true);
    INSERT INTO crm.pricebook (name, is_standard) VALUES ('Standard Price Book', true);
END;
$$;
