-- MC-61. Валюта сделки: в ней её сумма, по ней прогноз пересчитывает (docs/currencies.md).

SELECT crm.add_field('crm.opportunity', 'currency', 'text', 'Currency', p_length => 40);
UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'currency';
COMMENT ON COLUMN crm.opportunity.currency IS 'Валюта основной квоты, без неё — прайс-листа; пусто — валюта компании. Ведёт база.';

-- Сумма сделки складывается из строк основной квоты, а без неё — из цен прайс-листа сделки.
CREATE FUNCTION crm.deal_currency(p_deal text, p_pricebook text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT coalesce((SELECT currency FROM crm.quote WHERE opportunity_id = p_deal AND is_primary AND NOT is_deleted LIMIT 1),
                    (SELECT currency FROM crm.pricebook WHERE id = p_pricebook))
$$;

CREATE FUNCTION crm.tg_deal_currency() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.pricebook_id IS NOT NULL THEN
        -- Валюту прайс-листа прямо сейчас могут менять, а этой сделки ещё не видят (как tg_quote).
        PERFORM 1 FROM crm.pricebook WHERE id = NEW.pricebook_id FOR KEY SHARE;
    END IF;
    NEW.currency := crm.deal_currency(NEW.id, NEW.pricebook_id);
    RETURN NEW;
END;
$$;
CREATE TRIGGER deal_currency_new BEFORE INSERT ON crm.opportunity FOR EACH ROW EXECUTE FUNCTION crm.tg_deal_currency();
CREATE TRIGGER deal_currency_changed BEFORE UPDATE ON crm.opportunity FOR EACH ROW
    WHEN (NEW.pricebook_id IS DISTINCT FROM OLD.pricebook_id OR NEW.currency IS DISTINCT FROM OLD.currency OR OLD.is_deleted AND NOT NEW.is_deleted)
    EXECUTE FUNCTION crm.tg_deal_currency();

-- Основной стала другая квота, или у неё сменили прайс-лист.
CREATE FUNCTION crm.tg_quote_deal_currency() RETURNS trigger
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    UPDATE crm.opportunity o SET currency = crm.deal_currency(o.id, o.pricebook_id)
     WHERE o.id = NEW.opportunity_id AND NOT o.is_deleted AND o.currency IS DISTINCT FROM crm.deal_currency(o.id, o.pricebook_id);
    RETURN NULL;
END;
$$;
CREATE TRIGGER deal_currency_new AFTER INSERT ON crm.quote FOR EACH ROW WHEN (NEW.is_primary) EXECUTE FUNCTION crm.tg_quote_deal_currency();
CREATE TRIGGER deal_currency_changed AFTER UPDATE ON crm.quote FOR EACH ROW
    WHEN ((NEW.is_primary OR OLD.is_primary) AND ROW(NEW.is_primary, NEW.is_deleted, NEW.currency) IS DISTINCT FROM ROW(OLD.is_primary, OLD.is_deleted, OLD.currency))
    EXECUTE FUNCTION crm.tg_quote_deal_currency();

-- Валюту прайс-листа меняют, пока по нему нет квот с ценами; у сделок с введёнными вручную продуктами суммы остаются числами.
CREATE FUNCTION crm.tg_pricebook_deal_currency() RETURNS trigger
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    UPDATE crm.opportunity o SET currency = NEW.currency
     WHERE o.pricebook_id = NEW.id AND NOT o.is_deleted AND o.currency IS DISTINCT FROM crm.deal_currency(o.id, o.pricebook_id);
    RETURN NULL;
END;
$$;
-- После quotes_currency: он дожидается тех, кто прочёл прежнюю валюту.
CREATE TRIGGER quotes_currency_of_deals AFTER UPDATE ON crm.pricebook
    FOR EACH ROW WHEN (OLD.currency IS DISTINCT FROM NEW.currency) EXECUTE FUNCTION crm.tg_pricebook_deal_currency();

DO $$
BEGIN
    PERFORM set_config('crm.system_update', 'on', true);
    UPDATE crm.opportunity o SET currency = crm.deal_currency(o.id, o.pricebook_id)
     WHERE NOT o.is_deleted AND crm.deal_currency(o.id, o.pricebook_id) IS NOT NULL;
    PERFORM set_config('crm.system_update', 'off', true);
END $$;

-- Видит тот, кто видит сумму.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT role_id, object_rel, 'currency', false FROM crm.field_permission
 WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'amount'
ON CONFLICT DO NOTHING;
