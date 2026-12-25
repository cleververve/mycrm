-- MC-61. Валюта сделки: в ней её сумма, по ней прогноз пересчитывает (docs/currencies.md).

SELECT crm.add_field('crm.opportunity', 'currency', 'text', 'Currency', p_length => 40);
UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'currency';
COMMENT ON COLUMN crm.opportunity.currency IS 'Валюта основной квоты, без неё — цен продуктов, без них — прайс-листа; пусто — валюта компании. Ведёт база.';

-- Сумма сделки складывается из её продуктов, а их прайс-лист не обязан быть прайс-листом сделки. Пока продуктов нет — тот, что
-- выбран. Продукты в разных валютах бывают только у сделок, заведённых раньше: берётся валюта прайс-листа сделки или большинства.
CREATE FUNCTION crm.deal_currency(p_deal text, p_pricebook text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT coalesce((SELECT currency FROM crm.quote WHERE opportunity_id = p_deal AND is_primary AND NOT is_deleted LIMIT 1),
                    (SELECT b.currency
                       FROM crm.opportunity_product p JOIN crm.pricebook_entry e ON e.id = p.pricebook_entry_id JOIN crm.pricebook b ON b.id = e.pricebook_id
                      WHERE p.opportunity_id = p_deal AND NOT p.is_deleted
                      GROUP BY b.currency
                      ORDER BY b.currency = (SELECT currency FROM crm.pricebook WHERE id = p_pricebook) DESC NULLS LAST, count(*) DESC, b.currency LIMIT 1),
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

-- Продукты сделки, введённые вручную: валюта у них одна, иначе сумма сделки складывала бы разные деньги.
CREATE FUNCTION crm.tg_deal_products_currency() RETURNS trigger
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    v_deals text[];
    v_added text[];
    v_mixed text[];
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT array_agg(DISTINCT opportunity_id::text) INTO v_deals FROM new_rows;
        v_added := v_deals;
    ELSIF TG_OP = 'DELETE' THEN
        SELECT array_agg(DISTINCT opportunity_id::text) INTO v_deals FROM old_rows;
    ELSE
        -- Возврат всех продуктов вместе со сделкой ничего к ней не добавляет.
        SELECT array_agg(DISTINCT n.opportunity_id::text),
               array_agg(DISTINCT n.opportunity_id::text) FILTER (WHERE n.pricebook_entry_id <> o.pricebook_entry_id
                   OR EXISTS (SELECT 1 FROM crm.opportunity_product p WHERE p.opportunity_id = n.opportunity_id AND NOT p.is_deleted
                                 AND p.id NOT IN (SELECT id FROM new_rows)))
          INTO v_deals, v_added
          FROM new_rows n JOIN old_rows o USING (id)
         WHERE n.pricebook_entry_id <> o.pricebook_entry_id OR n.is_deleted <> o.is_deleted;
    END IF;
    IF v_deals IS NULL THEN
        RETURN NULL;
    END IF;
    -- По одному на сделку: иначе два первых продукта в разных валютах не увидели бы друг друга.
    PERFORM 1 FROM crm.opportunity WHERE id = ANY (v_deals) ORDER BY id FOR NO KEY UPDATE;
    -- Валюту прайс-листа прямо сейчас могут менять.
    PERFORM 1 FROM crm.pricebook
      WHERE id IN (SELECT e.pricebook_id FROM crm.opportunity_product p JOIN crm.pricebook_entry e ON e.id = p.pricebook_entry_id
                    WHERE p.opportunity_id = ANY (v_deals) AND NOT p.is_deleted)
      ORDER BY id FOR KEY SHARE;
    -- Продукты основной квоты — из одного прайс-листа.
    IF v_added IS NOT NULL AND coalesce(current_setting('crm.quote_sync', true), '') <> 'on' THEN
        SELECT array_agg(DISTINCT b.currency ORDER BY b.currency) INTO v_mixed
          FROM crm.opportunity_product p JOIN crm.pricebook_entry e ON e.id = p.pricebook_entry_id JOIN crm.pricebook b ON b.id = e.pricebook_id
         WHERE p.opportunity_id = ANY (v_added) AND NOT p.is_deleted
         GROUP BY p.opportunity_id HAVING count(DISTINCT b.currency) > 1 LIMIT 1;
        IF v_mixed IS NOT NULL THEN
            RAISE EXCEPTION 'the products of one opportunity must be priced in one currency, not in % at once', array_to_string(v_mixed, ' and ')
                USING COLUMN = 'pricebook_entry_id', HINT = 'validation_failed';
        END IF;
    END IF;
    UPDATE crm.opportunity o SET currency = crm.deal_currency(o.id, o.pricebook_id)
     WHERE o.id = ANY (v_deals) AND NOT o.is_deleted AND o.currency IS DISTINCT FROM crm.deal_currency(o.id, o.pricebook_id);
    RETURN NULL;
END;
$$;
CREATE TRIGGER products_currency_ins AFTER INSERT ON crm.opportunity_product
    REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_deal_products_currency();
CREATE TRIGGER products_currency_upd AFTER UPDATE ON crm.opportunity_product
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_deal_products_currency();
CREATE TRIGGER products_currency_del AFTER DELETE ON crm.opportunity_product
    REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_deal_products_currency();

-- Как с квотами (0041): по проданному валюту прайс-листа не меняют — 100 USD молча стали бы 100 EUR.
CREATE FUNCTION crm.tg_pricebook_deal_currency() RETURNS trigger
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM crm.opportunity_product p JOIN crm.pricebook_entry e ON e.id = p.pricebook_entry_id WHERE e.pricebook_id = NEW.id) THEN
        RAISE EXCEPTION 'the currency cannot be changed: there are opportunities with prices of this price book' USING COLUMN = 'currency';
    END IF;
    UPDATE crm.opportunity o SET currency = crm.deal_currency(o.id, o.pricebook_id)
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

-- Кому открыта сумма, тому и её валюта; дальше права на них — каждое своё.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT role_id, object_rel, 'currency', false FROM crm.field_permission
 WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'amount'
ON CONFLICT DO NOTHING;
