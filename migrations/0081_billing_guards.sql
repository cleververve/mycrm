-- MC-60. Счета: что можно удалить, что нельзя выставить заново, и черновик на согласовании.

-- ---------------------------------------------------------------------------
-- Заказ, по которому уже выставлено
-- ---------------------------------------------------------------------------

-- Причитающееся каждый раз считается заново по тому, что лежит не в корзине: без заказа выставленное никто не вернёт, а
-- закрытые периоды, которые брали из его пакета, снова станут платными. Удалять ли такой заказ, решают правила проверки —
-- условия `invoiced` и `pack_used`; готовые правила ниже администратор выключает или дополняет.
-- p_deleting: черновики клиента блокируются — их в этот миг могут выставлять. При сохранении этого нельзя: заказ уже встал
-- в очередь счетов, а пересчёт берёт сначала черновики.
CREATE FUNCTION crm.order_billing(p_orders text[], p_deleting boolean)
RETURNS TABLE (order_id text, invoiced boolean, pack_used boolean)
LANGUAGE plpgsql AS $$
BEGIN
    IF p_deleting THEN
        PERFORM 1 FROM crm.invoice WHERE account_id IN (SELECT o.account_id FROM crm.sales_order o WHERE o.id = ANY (p_orders))
                                     AND status = 'Draft' AND NOT is_deleted ORDER BY id FOR UPDATE;
    END IF;
    RETURN QUERY
    SELECT o.id::text,
           EXISTS (SELECT 1 FROM crm.invoiced(o.account_id) i JOIN crm.order_line l ON l.id = i.order_line_id
                    WHERE l.sales_order_id = o.id AND i.amount <> i.forgiven),
           CASE WHEN EXISTS (SELECT 1 FROM crm.order_line l WHERE l.sales_order_id = o.id AND l.usage_type_id IS NOT NULL AND NOT l.is_deleted)
                THEN EXISTS (SELECT 1 FROM crm.account_usage(o.account_id, crm.local_date(now())) u
                              CROSS JOIN LATERAL jsonb_object_keys(u.packs) AS k (id)
                               JOIN crm.order_line l ON l.id = k.id
                              WHERE l.sales_order_id = o.id)
                ELSE false END
      FROM crm.sales_order o WHERE o.id = ANY (p_orders);
END;
$$;

-- Зачем правило нужно — словами для того, кто его не писал. У прежних правил администратора описания нет, пока не допишут.
ALTER TABLE crm.validation_rule ADD COLUMN description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000);

INSERT INTO crm.validation_rule (object_rel, label, is_active, condition, message, error_field, description) VALUES
    ('crm.sales_order', 'An order with invoiced one-time items cannot be deleted', true,
     '{"logic": "and", "conditions": [{"field": "$record", "op": "deleted"}, {"field": "$record", "op": "invoiced"}]}',
     'One-time items of this order are already invoiced. Credit that invoice first, or cancel the lines that are not fulfilled yet and issue the credit note that CRM prepares.', NULL,
     'Keeps orders whose one-time items (for example, setup or hardware) the customer has been invoiced for. What a customer owes for them is worked out from the orders that are not deleted: once such an order is gone, CRM no longer prepares a refund, and the invoice has no order behind it. Subscriptions do not count here: they are records of their own, stay when the order is deleted and go on being invoiced. If you need to delete one anyway, for example a test order, make the rule inactive for that time or add a condition that lets it through.'),
    ('crm.sales_order', 'An order with a used prepaid pack cannot be deleted', true,
     '{"logic": "and", "conditions": [{"field": "$record", "op": "deleted"}, {"field": "$record", "op": "pack_used"}]}',
     'The customer has already used a prepaid pack of this order. Cancel the lines that are not fulfilled yet instead.', NULL,
     'Keeps orders with a prepaid usage pack (for example, 1,000 calls paid in advance) that the customer has already drawn from. Without the order the pack is gone, and CRM invoices that usage a second time, for past months too. If you need to delete such an order anyway, make the rule inactive for that time or add a condition that lets it through.')
ON CONFLICT DO NOTHING;

-- Правило, которое администратор переделал, описывать за него нельзя.
UPDATE crm.validation_rule r SET description = d.description
  FROM (VALUES
    ('crm.quote_line'::regclass, 'Only draft quotes can be changed',
     'Once a quote leaves Draft, the customer may have seen it, so its lines and prices must stay as they were sent. This rule refuses to add, change, delete or restore lines of such a quote. To change the offer, return the quote to Draft, if your rules allow it, or make a copy.'),
    ('crm.quote_group', 'Only draft quotes can be changed',
     'The same protection as for quote lines: once a quote leaves Draft, its groups (periods and parts of the offer) must stay as they were sent. To change the offer, return the quote to Draft, if your rules allow it, or make a copy.'),
    ('crm.quote', 'A sent quote cannot return to draft',
     'For companies that want every sent offer kept as it was. A quote back in Draft can be edited, and the version the customer received is lost. With this rule active, people make a copy instead. It is inactive by default: without it, a quote may return to Draft.'),
    ('crm.quote', 'A quote that needs approval cannot be sent',
     'Stops a quote that must be approved, for example because of a large discount, from leaving Draft before it is approved. Which quotes need approval is set in the approval processes of this object; while none is active, this rule does nothing.'),
    ('crm.quote', 'An incomplete quote cannot be sent',
     'Some products need choices before they can be sold: parts of a bundle or required attributes. This rule stops the quote from leaving Draft while such choices are missing, so the customer does not get an offer that cannot be delivered.'),
    ('crm.quote', 'A quote that breaks a rule cannot be sent',
     'Configuration rules say which products go together, for example that one product requires another. This rule stops a quote that breaks them from leaving Draft. The quote lines show which configuration rule is broken.'),
    ('crm.quote', 'A quote whose discount could not be given cannot be sent',
     'When someone asks for a total price or a discount for the whole quote, CRM spreads it over the lines, and sometimes the lines do not allow it. This rule stops such a quote from leaving Draft, so the customer does not get a total different from the one agreed.')
  ) AS d (object_rel, label, description)
 WHERE r.object_rel = d.object_rel AND r.label = d.label AND r.last_modified_by_id IS NULL;

-- Черновик, который CRM ещё не пересчитала (клиент на паузе, согласование), удалённого не выставит: вернуть его было бы
-- нечем. Кредит-нота на выставленный счёт — другое дело.
CREATE FUNCTION crm.tg_invoice_sources() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_gone text := crm.deleted_source(NEW.id);
BEGIN
    -- Удалённое окончательно оставило строку без ссылки.
    IF v_gone IS NULL AND EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = NEW.id AND is_generated AND NOT is_deleted
                                                                   AND subscription_id IS NULL AND order_line_id IS NULL) THEN
        RAISE EXCEPTION 'something this draft was prepared for is deleted for good: let CRM recalculate the draft first (it does not while the account is on hold)'
            USING HINT = 'validation_failed';
    END IF;
    IF v_gone IS NOT NULL THEN
        RAISE EXCEPTION '% is in the recycle bin, so this draft is out of date: restore it, or let CRM recalculate the draft (it does not while the account is on hold)', v_gone
            USING HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;
-- Счёт с итогом 0 к этому месту уже «Paid»: статус поставил tg_invoice.
CREATE TRIGGER invoice_sources BEFORE UPDATE ON crm.invoice
    FOR EACH ROW WHEN (OLD.status = 'Draft' AND NEW.status <> 'Draft' AND NEW.credited_invoice_id IS NULL) EXECUTE FUNCTION crm.tg_invoice_sources();

-- Подписка или заказ из строк счёта, которые лежат в корзине.
CREATE FUNCTION crm.deleted_source(p_invoice text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT coalesce(s.name, o.name)
      FROM crm.invoice_line l
      LEFT JOIN crm.subscription s ON s.id = l.subscription_id AND s.is_deleted
      LEFT JOIN crm.order_line x ON x.id = l.order_line_id
      LEFT JOIN crm.sales_order o ON o.id = x.sales_order_id AND (o.is_deleted OR x.is_deleted)
     WHERE l.invoice_id = p_invoice AND NOT l.is_deleted AND (s.id IS NOT NULL OR o.id IS NOT NULL) ORDER BY 1 LIMIT 1
$$;

-- ---------------------------------------------------------------------------
-- Черновик на согласовании
-- ---------------------------------------------------------------------------

-- Пока решают, черновик стоит как есть; решили или отозвали — его приводят к нынешнему положению дел.
CREATE FUNCTION crm.tg_invoice_decided() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM crm.queue_billing((SELECT account_id FROM crm.invoice WHERE id = NEW.record_id AND is_generated AND status = 'Draft'));
    RETURN NULL;
END;
$$;
CREATE TRIGGER invoice_decided AFTER UPDATE ON crm.approval_request
    FOR EACH ROW WHEN (OLD.status = 'pending' AND NEW.status <> 'pending') EXECUTE FUNCTION crm.tg_invoice_decided();

CREATE FUNCTION crm.waits_for_approval(p_record text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.approval_request WHERE record_id = p_record AND status = 'pending')
$$;

-- 0077 + черновик на согласовании не меняется.
CREATE OR REPLACE FUNCTION crm.prepare_invoices(p_account text) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    v_today date := crm.local_date(now());
    v_held  boolean;
    -- Валюты, чей черновик на согласовании.
    v_wait  text[];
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
    SELECT coalesce(array_agg(currency), '{}') INTO v_wait FROM crm.invoice
     WHERE account_id = p_account AND is_generated AND status = 'Draft' AND NOT is_deleted AND crm.waits_for_approval(id);
    DROP TABLE IF EXISTS pg_temp.billing_due;
    CREATE TEMP TABLE billing_due ON COMMIT DROP AS SELECT * FROM crm.invoice_due(p_account, v_today) d WHERE d.currency <> ALL (v_wait);
    -- Строки, за которые больше не причитается ничего.
    FOR r IN SELECT l.id FROM crm.invoice i JOIN crm.invoice_line l ON l.invoice_id = i.id AND l.is_generated AND NOT l.is_deleted
              WHERE i.account_id = p_account AND i.is_generated AND i.status = 'Draft' AND NOT i.is_deleted AND i.currency <> ALL (v_wait)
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
              WHERE i.account_id = p_account AND i.is_generated AND i.status = 'Draft' AND NOT i.is_deleted AND i.currency <> ALL (v_wait)
                AND NOT EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = i.id AND NOT is_deleted) LOOP
        PERFORM crm.drop_draft_record(r.id);
    END LOOP;
    INSERT INTO crm.subscription_billing (subscription_id, next_on)
    SELECT s.id, least(crm.subscription_next_invoice(s, v_today), crm.usage_next_invoice(s, v_today))
      FROM crm.subscription s WHERE s.account_id = p_account AND NOT s.is_deleted AND s.invoice_frequency IS NOT NULL
        ON CONFLICT (subscription_id) DO UPDATE SET next_on = excluded.next_on WHERE crm.subscription_billing.next_on IS DISTINCT FROM excluded.next_on;
END;
$$;

-- ---------------------------------------------------------------------------
-- Кредит-нота: черновик, выставление обычной правкой (с правилами и триггерами), расчёты
-- ---------------------------------------------------------------------------

DROP FUNCTION crm.credit_invoice(text, boolean, text);

-- Возврат в черновике, подготовленный за то же, что и счёт: после кредит-ноты на этот счёт он не верен.
CREATE FUNCTION crm.credit_replaces(l crm.invoice_line, p_invoice text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT l.is_generated AND l.amount < 0 AND NOT l.is_deleted
           AND EXISTS (SELECT 1 FROM crm.invoice_line x WHERE x.invoice_id = p_invoice AND NOT x.is_deleted
                          AND ((x.subscription_id = l.subscription_id AND x.period_start = l.period_start AND x.is_usage IS NOT DISTINCT FROM l.is_usage)
                               OR x.order_line_id = l.order_line_id))
$$;

-- Черновик кредит-ноты на весь счёт. p_again — то же самое причитается снова и придёт новым черновиком; иначе клиенту это прощают.
CREATE FUNCTION crm.draft_credit(p_invoice text, p_again boolean, p_reason text) RETURNS text
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    i       crm.invoice;
    v_id    crm.record_id;
    v_draft crm.record_id;
    v_own   boolean;
    v_gone  text;
    v_copy  text;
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
    -- Удалённое пересчёт обратно не вернёт, и сумма пропала бы.
    v_gone := crm.deleted_source(i.id);
    IF p_again AND v_gone IS NOT NULL THEN
        RAISE EXCEPTION '% is in the recycle bin, so it cannot be invoiced again: restore it first, or credit the invoice without invoicing it again', v_gone
            USING HINT = 'validation_failed';
    END IF;
    v_own := p_again AND i.account_id IS NOT NULL
             AND EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = i.id AND NOT is_deleted AND subscription_id IS NULL AND order_line_id IS NULL);
    IF v_own AND (SELECT is_billing_on_hold FROM crm.account WHERE id = i.account_id) THEN
        RAISE EXCEPTION 'this account is on hold: allow invoicing it first, so that the lines you have added move to a new draft' USING HINT = 'validation_failed';
    END IF;
    -- Черновик — раньше номера: так же их берёт выставление.
    SELECT id INTO v_draft FROM crm.invoice
     WHERE account_id = i.account_id AND currency = i.currency AND is_generated AND status = 'Draft' AND NOT is_deleted FOR UPDATE;
    IF crm.waits_for_approval(v_draft)
       AND (v_own OR EXISTS (SELECT 1 FROM crm.invoice_line l WHERE l.invoice_id = v_draft AND crm.credit_replaces(l, i.id))) THEN
        RAISE EXCEPTION 'the draft invoice of this account is waiting for approval, and this credit note would change it: recall its request first'
            USING HINT = 'approval_pending';
    END IF;
    INSERT INTO crm.invoice (account_id, currency, bill_to, reference, credited_invoice_id, is_written_off, description)
    VALUES (i.account_id, i.currency, i.bill_to, i.reference, i.id, NOT p_again, p_reason) RETURNING id INTO v_id;
    -- Свои поля — как у счёта: заполнить их у кредит-ноты негде, а правило может их требовать. Внешний Id второй раз не поставить.
    SELECT string_agg(format('%1$I = i.%1$I', column_name), ', ') INTO v_copy FROM crm.field
     WHERE object_rel = 'crm.invoice'::regclass AND is_custom AND NOT is_read_only AND NOT is_external_id;
    IF v_copy IS NOT NULL THEN
        EXECUTE format('UPDATE crm.invoice n SET %s FROM crm.invoice i WHERE n.id = $1 AND i.id = $2', v_copy) USING v_id, i.id;
    END IF;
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
    RETURN v_id;
END;
$$;

-- То, что следует за выставлением кредит-ноты: зачёт в счёт и черновик клиента.
CREATE FUNCTION crm.settle_credit(p_credit text, p_again boolean) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    i       crm.invoice;
    v_draft crm.record_id;
    r       record;
BEGIN
    SELECT * INTO i FROM crm.invoice WHERE id = (SELECT credited_invoice_id FROM crm.invoice WHERE id = p_credit);
    SELECT id INTO v_draft FROM crm.invoice
     WHERE account_id = i.account_id AND currency = i.currency AND is_generated AND status = 'Draft' AND NOT is_deleted;
    IF i.balance > 0 THEN
        PERFORM crm.apply_credit(i.id, p_credit, NULL);
    END IF;
    -- Возврат, подготовленный за этот счёт раньше, уже не верен, а на паузе его никто не пересчитает.
    FOR r IN SELECT l.id FROM crm.invoice_line l WHERE l.invoice_id = v_draft AND crm.credit_replaces(l, i.id) LOOP
        PERFORM crm.drop_draft_record(r.id);
    END LOOP;
    IF v_draft IS NOT NULL AND NOT EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = v_draft AND NOT is_deleted) THEN
        PERFORM crm.drop_draft_record(v_draft);
        v_draft := NULL;
    END IF;
    -- Строки, которых пересчёт не вернёт, — свои: их переносим сами.
    IF p_again AND i.account_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = i.id AND NOT is_deleted AND subscription_id IS NULL AND order_line_id IS NULL) THEN
        IF v_draft IS NULL THEN
            INSERT INTO crm.invoice (account_id, currency, reference, is_generated) VALUES (i.account_id, i.currency, i.reference, true) RETURNING id INTO v_draft;
        END IF;
        INSERT INTO crm.invoice_line (invoice_id, description, product_id, quantity, unit_price, amount, period_start, period_end, is_generated, sort_order)
        SELECT v_draft, description, product_id, quantity, unit_price, amount, period_start, period_end, false, 1000 + sort_order
          FROM crm.invoice_line WHERE invoice_id = i.id AND NOT is_deleted AND subscription_id IS NULL AND order_line_id IS NULL ORDER BY sort_order, id;
    END IF;
    -- И после прощения: возврат, который был в этом счёте, причитается снова.
    PERFORM crm.queue_billing(i.account_id);
END;
$$;
