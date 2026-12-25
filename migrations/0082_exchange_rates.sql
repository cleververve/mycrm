-- MC-61. Валюта компании, валюта пользователя и курсы на дату (docs/currencies.md).

-- Своё поле с этим именем уже завели: сказать об этом сразу, а не посреди обновления (0083 добавляет поле и сделке).
DO $$
DECLARE
    v_object text;
BEGIN
    SELECT string_agg(o.label, ' and ' ORDER BY o.label) INTO v_object
      FROM crm.field f JOIN crm.object_type o ON o.rel = f.object_rel
     WHERE f.object_rel IN ('crm.app_user'::regclass, 'crm.opportunity'::regclass) AND f.column_name = 'currency';
    IF v_object IS NOT NULL THEN
        RAISE EXCEPTION 'this version adds its own field "currency" to User and Opportunity, and % already has a custom one: start the previous version, move the values to a field with another name, delete the field "currency", then update again', v_object;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Валюта компании и курсы
-- ---------------------------------------------------------------------------

CREATE TABLE crm.currency_settings (
    id               boolean PRIMARY KEY DEFAULT true CHECK (id),
    -- К ней приводятся суммы и в ней ставят планы продаж.
    company_currency text NOT NULL
);
COMMENT ON TABLE crm.currency_settings IS 'Валюта компании; строка одна.';
-- Действующая валюта, в которой прайс-листов больше; их нет — та, что стоит по умолчанию.
INSERT INTO crm.currency_settings (company_currency)
SELECT coalesce((SELECT currency FROM crm.pricebook WHERE NOT is_deleted AND currency IN (
                    SELECT value FROM crm.picklist_value WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency' AND is_active)
                  GROUP BY currency ORDER BY count(*) DESC, currency LIMIT 1),
                (SELECT value FROM crm.picklist_value WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency' AND is_active
                  ORDER BY is_default DESC, sort_order, value LIMIT 1), 'USD');

CREATE TABLE crm.exchange_rate (
    currency            text    NOT NULL,
    -- Действует с этого дня до следующего курса той же валюты.
    valid_from          date    NOT NULL,
    -- Сколько единиц валюты компании стоит одна единица этой.
    rate                numeric(38, 20) NOT NULL CONSTRAINT exchange_rate_rate_check CHECK (rate > 0),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (currency, valid_from)
);
CREATE INDEX exchange_rate_valid_from_idx ON crm.exchange_rate (valid_from DESC, currency);
CREATE INDEX exchange_rate_last_modified_by_id_idx ON crm.exchange_rate (last_modified_by_id);

-- Курс на день: последний, что уже действовал. Раньше первого курса — NULL: выдумывать его нельзя.
CREATE FUNCTION crm.exchange_rate_on(p_currency text, p_date date) RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_currency = (SELECT company_currency FROM crm.currency_settings) THEN 1
                ELSE (SELECT rate FROM crm.exchange_rate WHERE currency = p_currency AND valid_from <= p_date ORDER BY valid_from DESC LIMIT 1) END
$$;

-- Без округления: копейки округляет тот, кто складывает. Нет курса — NULL.
CREATE FUNCTION crm.convert_currency(p_amount numeric, p_from text, p_to text, p_date date) RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_from = p_to THEN p_amount
                ELSE p_amount * crm.exchange_rate_on(p_from, p_date) / crm.exchange_rate_on(p_to, p_date) END
$$;

-- ---------------------------------------------------------------------------
-- Валюта пользователя: в ней он видит итоги. Пусто — валюта компании.
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.app_user', 'currency', 'picklist', 'Currency');

-- 0079 + валюта пользователя: ещё одна копия списка, но без значения по умолчанию.
CREATE OR REPLACE FUNCTION crm.currency_used_by(p_currency text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT o.label
      FROM (SELECT 'crm.pricebook'::regclass AS rel WHERE EXISTS (SELECT 1 FROM crm.pricebook WHERE currency = p_currency)
            UNION ALL SELECT 'crm.contracted_price' WHERE EXISTS (SELECT 1 FROM crm.contracted_price WHERE currency = p_currency)
            UNION ALL SELECT 'crm.product' WHERE EXISTS (SELECT 1 FROM crm.product WHERE cost_currency = p_currency)
            UNION ALL SELECT 'crm.quote' WHERE EXISTS (SELECT 1 FROM crm.quote WHERE currency = p_currency)
            UNION ALL SELECT 'crm.subscription' WHERE EXISTS (SELECT 1 FROM crm.subscription WHERE currency = p_currency)
            UNION ALL SELECT 'crm.sales_order' WHERE EXISTS (SELECT 1 FROM crm.sales_order WHERE currency = p_currency)
            UNION ALL SELECT 'crm.invoice' WHERE EXISTS (SELECT 1 FROM crm.invoice WHERE currency = p_currency)
            UNION ALL SELECT 'crm.app_user' WHERE EXISTS (SELECT 1 FROM crm.app_user WHERE currency = p_currency)) AS u
      JOIN crm.object_type o ON o.rel = u.rel LIMIT 1
$$;

CREATE OR REPLACE FUNCTION crm.tg_currency_values() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_user text;
BEGIN
    IF (TG_OP = 'DELETE' OR NOT NEW.is_active) AND EXISTS (SELECT 1 FROM crm.currency_settings WHERE company_currency = OLD.value) THEN
        RAISE EXCEPTION '"%" is the company currency: choose another one first', OLD.value USING COLUMN = 'currency', HINT = 'validation_failed';
    END IF;
    IF TG_OP = 'DELETE' THEN
        v_user := crm.currency_used_by(OLD.value);
        IF v_user IS NOT NULL THEN
            RAISE EXCEPTION 'the currency "%" is used by records of %: make it inactive instead of removing it', OLD.value, v_user
                USING COLUMN = 'currency', HINT = 'validation_failed';
        ELSIF EXISTS (SELECT 1 FROM crm.exchange_rate WHERE currency = OLD.value) THEN
            RAISE EXCEPTION 'the currency "%" has exchange rates: make it inactive, or delete its rates first', OLD.value
                USING COLUMN = 'currency', HINT = 'validation_failed';
        END IF;
        DELETE FROM crm.picklist_value
         WHERE (object_rel, column_name) IN (('crm.contracted_price'::regclass, 'currency'), ('crm.product'::regclass, 'cost_currency'),
                                             ('crm.app_user'::regclass, 'currency')) AND value = OLD.value;
        RETURN NULL;
    END IF;
    INSERT INTO crm.picklist_value (object_rel, column_name, value, label, sort_order, is_active, is_default)
    SELECT c.rel, c.col, NEW.value, NEW.label, NEW.sort_order, NEW.is_active, NEW.is_default AND c.rel <> 'crm.app_user'::regclass
      FROM (VALUES ('crm.contracted_price'::regclass, 'currency'), ('crm.product'::regclass, 'cost_currency'),
                   ('crm.app_user'::regclass, 'currency')) AS c (rel, col)
        ON CONFLICT (object_rel, column_name, value) DO UPDATE
       SET label = excluded.label, sort_order = excluded.sort_order, is_active = excluded.is_active, is_default = excluded.is_default;
    RETURN NULL;
END;
$$;
UPDATE crm.picklist_value SET label = label WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency';

COMMENT ON COLUMN crm.app_user.currency IS 'В ней пользователь видит итоги; пусто — валюта компании.';

-- ---------------------------------------------------------------------------
-- Страница «Currencies» — в приложении Setup, если его не переделали под себя.
-- ---------------------------------------------------------------------------

UPDATE crm.app SET tabs = tabs || '[{"type": "page", "name": "currencies"}]'
 WHERE label = 'Setup' AND audience = 'admins' AND jsonb_array_length(tabs) < 40 AND tabs @> '[{"type": "page", "name": "billing_settings"}]';
