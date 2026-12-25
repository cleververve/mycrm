-- MC-61. Какие числовые поля — деньги: только их отчёт пересчитывает по курсу (docs/currencies.md).

ALTER TABLE crm.field ADD COLUMN is_money boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT field_is_money_check CHECK (NOT is_money OR type IN ('integer', 'decimal'));
COMMENT ON COLUMN crm.field.is_money IS 'Сумма в валюте записи; у объекта без валюты — в валюте компании.';

UPDATE crm.field f SET is_money = true
  FROM (VALUES
    ('crm.account',             ARRAY['annual_revenue']),
    ('crm.lead',                ARRAY['annual_revenue']),
    ('crm.opportunity',         ARRAY['amount', 'expected_revenue']),
    ('crm.opportunity_product', ARRAY['unit_price', 'total_price']),
    ('crm.product',             ARRAY['unit_cost']),
    ('crm.pricebook_entry',     ARRAY['unit_price', 'floor_price', 'usage_price', 'usage_minimum']),
    ('crm.usage_tier',          ARRAY['unit_price']),
    ('crm.contracted_price',    ARRAY['unit_price']),
    ('crm.quote',               ARRAY['list_total', 'discount_amount', 'discount_given', 'net_total', 'target_total', 'total', 'total_cost', 'margin']),
    ('crm.quote_group',         ARRAY['discount_amount', 'discount_given', 'target_total', 'total']),
    ('crm.quote_line',          ARRAY['contracted_price', 'derived_base', 'discount_amount', 'floor_price', 'list_amount', 'list_price', 'margin',
                                      'net_amount', 'prior_price', 'total_cost', 'total_price', 'unit_cost', 'unit_price', 'usage_minimum', 'usage_price']),
    ('crm.sales_order',         ARRAY['total']),
    ('crm.order_line',          ARRAY['total_price']),
    ('crm.subscription',        ARRAY['derived_base', 'discount_amount', 'list_price', 'period_total', 'unit_price', 'usage_minimum', 'usage_price']),
    ('crm.invoice',             ARRAY['total', 'paid', 'balance']),
    ('crm.invoice_line',        ARRAY['unit_price', 'amount']),
    ('crm.payment',             ARRAY['amount'])) AS m (rel, columns)
 WHERE f.object_rel = m.rel::regclass AND f.column_name = ANY (m.columns) AND NOT f.is_custom;

-- Признак своих полей ставит администратор; у стандартных он известен заранее.
CREATE FUNCTION crm.set_field_money(p_object regclass, p_column text, p_on boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    f crm.field;
BEGIN
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    ELSIF f.is_money = p_on THEN
        RETURN;
    ELSIF NOT f.is_custom OR f.is_system THEN
        RAISE EXCEPTION 'field "%" is a standard one: whether it is money cannot be changed', f.label USING HINT = 'not_money', COLUMN = 'money';
    ELSIF f.type NOT IN ('integer', 'decimal') THEN
        RAISE EXCEPTION 'field "%" cannot be money: only numbers can', f.label USING HINT = 'not_money', COLUMN = 'money';
    END IF;
    UPDATE crm.field SET is_money = p_on WHERE object_rel = p_object AND column_name = p_column;
END;
$$;
