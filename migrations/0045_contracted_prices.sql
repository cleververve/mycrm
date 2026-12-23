-- 0045_contracted_prices.sql
-- Цена клиента (MC-32, docs/quotes.md): о чём с ним договорились. Стандартная процедура берёт её раньше
-- прайс-листа.

CREATE TABLE crm.contracted_price () INHERITS (crm.sobject);
SELECT crm.register_object('crm.contracted_price', '0CP', 'Contracted Price', 'CP-{000000}');

SELECT crm.add_field('crm.contracted_price', 'account_id',     'masterdetail', 'Account', p_parent => 'crm.account');
SELECT crm.add_field('crm.contracted_price', 'product_id',     'lookup',   'Product', p_required => true, p_parent => 'crm.product');
SELECT crm.add_field('crm.contracted_price', 'selling_model',  'picklist', 'Selling Model', p_required => true);
SELECT crm.add_field('crm.contracted_price', 'billing_period', 'picklist', 'Price Per');
SELECT crm.add_field('crm.contracted_price', 'currency',       'picklist', 'Currency', p_required => true);
SELECT crm.add_field('crm.contracted_price', 'unit_price',     'decimal',  'Price', p_required => true);
SELECT crm.add_field('crm.contracted_price', 'valid_from',     'date',     'Valid From');
SELECT crm.add_field('crm.contracted_price', 'valid_to',       'date',     'Valid To');
SELECT crm.add_field('crm.contracted_price', 'description',    'text',     'Description');

ALTER TABLE crm.contracted_price
    ALTER COLUMN selling_model SET DEFAULT 'One-time',
    ALTER COLUMN currency SET DEFAULT 'USD',
    ADD CONSTRAINT contracted_price_selling_model_check CHECK (selling_model IN ('One-time', 'Term', 'Evergreen')),
    ADD CONSTRAINT contracted_price_billing_period_check CHECK (
        CASE WHEN selling_model = 'One-time' THEN billing_period IS NULL
             ELSE billing_period IS NOT NULL AND billing_period IN ('Month', 'Quarter', 'Year') END),
    ADD CONSTRAINT contracted_price_unit_price_check CHECK (unit_price >= 0),
    ADD CONSTRAINT contracted_price_dates_check CHECK (valid_to >= valid_from),
    -- На один день — одна цена. Индекс ограничения находит её и при расчёте.
    ADD CONSTRAINT contracted_price_dates_overlap
        EXCLUDE USING gist (account_id WITH =, product_id WITH =, selling_model WITH =, (coalesce(billing_period, '')) WITH =,
                            currency WITH =, daterange(valid_from, valid_to, '[]') WITH &&)
        WHERE (NOT is_deleted);
SELECT crm.set_picklist_values('crm.contracted_price', 'selling_model', ARRAY['One-time', 'Term', 'Evergreen'], 'One-time');
SELECT crm.set_picklist_values('crm.contracted_price', 'billing_period', ARRAY['Month', 'Quarter', 'Year']);
INSERT INTO crm.picklist_value (object_rel, column_name, value, label, sort_order, is_active, is_default)
SELECT 'crm.contracted_price'::regclass, column_name, value, label, sort_order, is_active, value = 'USD'
  FROM crm.picklist_value WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency';

COMMENT ON TABLE crm.contracted_price IS 'Contracted Price — цена продукта для одного клиента; действует вместо прайс-листа.';

-- Цена клиента, взятая строкой; как и прайсовая, сама не меняется.
SELECT crm.add_field('crm.quote_line', 'contracted_price', 'decimal', 'Contracted Price');
UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.quote_line'::regclass AND column_name = 'contracted_price';

CREATE FUNCTION crm.contracted_price_of(p_account text, p_currency text, p_product text, p_model text, p_period text)
RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT unit_price FROM crm.contracted_price
     WHERE account_id = p_account AND product_id = p_product AND selling_model = p_model
       AND coalesce(billing_period, '') = coalesce(p_period, '') AND currency = p_currency AND NOT is_deleted
       AND daterange(valid_from, valid_to, '[]') @> crm.local_date(now())
$$;

UPDATE crm.price_procedure SET steps = jsonb_set(steps, '{0,from}', '["contracted", "list"]') WHERE is_standard;

-- 0042 + цена клиента.
CREATE OR REPLACE FUNCTION crm.save_line_prices(p_prices jsonb) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    UPDATE crm.quote_line l
       SET list_price = x.list_price, contracted_price = x.contracted_price, unit_price = x.unit_price,
           total_price = x.total_price
      FROM jsonb_to_recordset(p_prices)
           AS x (id text, list_price numeric, contracted_price numeric, unit_price numeric, total_price numeric)
     WHERE l.id = x.id
       AND ROW(l.list_price, l.contracted_price, l.unit_price, l.total_price)
           IS DISTINCT FROM ROW(x.list_price, x.contracted_price, x.unit_price, x.total_price);
    INSERT INTO crm.quote_line_pricing (line_id, steps)
    SELECT x.id, x.steps FROM jsonb_to_recordset(p_prices) AS x (id text, steps jsonb)
        ON CONFLICT (line_id) DO UPDATE SET steps = excluded.steps;
END;
$$;

-- Цены клиента видит и ведёт тот же, кто ведёт прайс-листы; чьи клиенты — решает доступ к ним.
INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT role_id, 'crm.contracted_price'::regclass, can_read, can_create, can_edit, can_delete, view_all, modify_all
  FROM crm.object_permission WHERE object_rel = 'crm.pricebook_entry'::regclass
ON CONFLICT DO NOTHING;

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND (f.object_rel = 'crm.contracted_price'::regclass
        OR (f.object_rel = 'crm.quote_line'::regclass AND f.column_name = 'contracted_price'
            AND EXISTS (SELECT 1 FROM crm.field_permission p
                         WHERE p.role_id = r.id AND p.object_rel = f.object_rel AND p.column_name = 'list_price')))
ON CONFLICT DO NOTHING;
