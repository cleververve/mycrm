-- MC-65. День начала услуг у квоты (docs/quotes.md): с него идут подписки и пакеты, у которых нет своей даты.
-- Прежние квоты остаются без него: они, как и раньше, начинаются в день принятия.

SELECT crm.add_field('crm.quote', 'effective_date', 'date', 'Effective Date');

-- Права — как у срока действия предложения.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT role_id, object_rel, 'effective_date', can_edit FROM crm.field_permission
 WHERE object_rel = 'crm.quote'::regclass AND column_name = 'valid_until'
ON CONFLICT DO NOTHING;

CREATE FUNCTION crm.tg_quote_effective_date() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        -- Дальше за сделкой не следует: срок, обещанный клиенту, молча меняться не должен.
        NEW.effective_date := coalesce(NEW.effective_date, (SELECT close_date FROM crm.opportunity WHERE id = NEW.opportunity_id));
    ELSIF OLD.accepted_date IS NOT NULL AND NEW.effective_date IS DISTINCT FROM OLD.effective_date THEN
        RAISE EXCEPTION 'this quote is accepted, and its services have their dates: make a new quote instead'
            USING HINT = 'quote_accepted', COLUMN = 'effective_date';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER quote_effective_date BEFORE INSERT OR UPDATE ON crm.quote FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_effective_date();

-- 0063 + новая подписка без своей даты начинается с Effective Date.
CREATE OR REPLACE FUNCTION crm.accept_quote(p_quote text) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    q       crm.quote;
    l       record;
    s       crm.subscription;
    v_id    crm.record_id;
    v_start date;
    v_end   date;
    v_wrong text;
    v_whole crm.record_id;
    v_prior crm.record_id;
BEGIN
    SELECT * INTO q FROM crm.quote WHERE id = p_quote FOR NO KEY UPDATE;
    -- Другая квота могла изменить ту же подписку: по очереди и всегда в одном порядке.
    PERFORM 1 FROM crm.subscription
      WHERE id IN (SELECT subscription_id FROM crm.quote_line WHERE quote_id = p_quote AND NOT is_deleted)
      ORDER BY id FOR NO KEY UPDATE;
    FOR l IN SELECT x.*, coalesce(p.period_total, x.quantity * x.unit_price) AS exact_total,
                    -- Скидка квоты действует и на источники: подписка помнит их такими, какими они проданы.
                    coalesce((p.sources ->> 'base')::numeric, x.derived_base) AS sold_base
               FROM crm.quote_line x LEFT JOIN crm.quote_line_pricing p ON p.line_id = x.id
              WHERE x.quote_id = p_quote AND NOT x.is_deleted AND x.selling_model <> 'One-time'
              -- Бандл — раньше своих компонентов: их подписки ссылаются на его. Прошлый период — раньше следующего.
              ORDER BY crm.line_level(x), x.start_date NULLS FIRST, x.sort_order, x.id
    LOOP
        SELECT * INTO s FROM crm.subscription WHERE id = l.subscription_id;
        SELECT message INTO v_wrong FROM crm.subscription_refusal(s, l.start_date, l.is_renewal, l.prior_version);
        IF v_wrong IS NOT NULL THEN
            RAISE EXCEPTION 'line %: %', l.name, v_wrong USING HINT = 'subscription_changed';
        ELSIF s.version IS DISTINCT FROM l.prior_version THEN
            RAISE EXCEPTION 'line %: subscription % has changed since the quote was made: update the prices of the quote first',
                l.name, s.name USING HINT = 'subscription_changed';
        END IF;
        -- Компонент отменённого бандла, которого у клиента ещё не было.
        CONTINUE WHEN l.quantity = 0 AND (s.id IS NULL OR l.is_renewal);
        IF q.account_id IS NULL THEN
            RAISE EXCEPTION 'choose the account of the quote: its subscriptions belong to it'
                USING COLUMN = 'account_id', HINT = 'validation_failed';
        END IF;
        IF s.id IS NOT NULL AND NOT l.is_renewal THEN
            -- Столько же всего, но другое число на бандл.
            UPDATE crm.subscription SET component_quantity = l.component_quantity
             WHERE id = s.id AND component_quantity IS DISTINCT FROM l.component_quantity AND l.parent_line_id IS NOT NULL;
            -- Часть меняли без бандла (он в корзине): вернётся он — её количество должно остаться таким же.
            IF l.parent_line_id IS NULL AND l.quantity > 0 THEN
                UPDATE crm.subscription t
                   SET component_quantity = CASE WHEN x.exact THEN x.per_bundle ELSE l.quantity END,
                       quantity_rule = CASE WHEN x.exact THEN t.quantity_rule ELSE 'Per order' END
                  FROM (SELECT v.per_bundle, crm.component_total(s.quantity_rule, v.per_bundle, w.quantity) = l.quantity AS exact
                          FROM crm.subscription w
                         CROSS JOIN LATERAL (SELECT CASE WHEN s.quantity_rule = 'Per order' THEN l.quantity
                                                         ELSE round(l.quantity / nullif(w.quantity, 0), 2) END) AS v (per_bundle)
                         WHERE w.id = s.parent_subscription_id) x
                 WHERE t.id = s.id AND l.quantity IS DISTINCT FROM s.quantity;
            END IF;
            CONTINUE WHEN l.change_type = 'No change';
            SELECT x.name INTO v_wrong FROM crm.subscription x
             WHERE x.parent_subscription_id = s.id AND NOT x.is_deleted AND x.status = 'Active'
               AND NOT EXISTS (SELECT 1 FROM crm.quote_line WHERE quote_id = p_quote AND subscription_id = x.id AND NOT is_deleted) LIMIT 1;
            IF v_wrong IS NOT NULL THEN
                RAISE EXCEPTION 'line %: component % of this bundle is not in the quote: make a new quote', l.name, v_wrong
                    USING HINT = 'subscription_changed';
            END IF;
            UPDATE crm.subscription
               SET quantity = l.quantity, unit_price = l.unit_price, period_total = round(l.exact_total, 2),
                   discount_percent = l.discount_percent, discount_amount = l.discount_amount,
                   changed_on = l.start_date, version = s.version + 1, pricebook_entry_id = l.pricebook_entry_id,
                   attributes = l.attributes, derived_base = l.sold_base,
                   status = CASE WHEN l.quantity = 0 THEN 'Cancelled' ELSE 'Active' END,
                   cancelled_on = CASE WHEN l.quantity = 0 THEN l.start_date END
             WHERE id = s.id;
            v_id := s.id;
            v_start := l.start_date;
        ELSE
            IF s.id IS NOT NULL AND EXISTS (SELECT 1 FROM crm.subscription WHERE renewed_from_id = s.id AND NOT is_deleted) THEN
                RAISE EXCEPTION 'line %: subscription % is already renewed', l.name, s.name USING HINT = 'subscription_changed';
            END IF;
            -- Строку компонента из продления могли убрать нарочно, но только ту, которая в нём была.
            SELECT x.name INTO v_wrong FROM crm.subscription x
             WHERE x.parent_subscription_id = s.id AND NOT x.is_deleted AND x.status = 'Active' AND x.created_date > l.created_date
               AND NOT EXISTS (SELECT 1 FROM crm.quote_line WHERE quote_id = p_quote AND subscription_id = x.id AND NOT is_deleted) LIMIT 1;
            IF v_wrong IS NOT NULL THEN
                RAISE EXCEPTION 'line %: component % was bought after this quote was made: renew the subscription again', l.name, v_wrong
                    USING HINT = 'subscription_changed';
            END IF;
            v_start := coalesce(l.start_date, q.effective_date, crm.local_date(now()));
            v_end := CASE WHEN l.selling_model = 'Term'
                          THEN coalesce(l.end_date, crm.add_periods(v_start, l.term::integer, l.billing_period) - 1) END;
            -- Строка следующего периода продолжает подписку прошлого, если тот кончается раньше и ничем ещё не продолжен.
            SELECT t.id INTO v_prior FROM crm.quote_line p JOIN crm.subscription t ON t.id = crm.line_subscription(p)
             WHERE p.id = l.previous_line_id AND s.id IS NULL AND t.end_date < v_start AND t.status = 'Active' AND NOT t.is_deleted
               AND t.product_id = l.product_id AND t.account_id = q.account_id
               AND NOT EXISTS (SELECT 1 FROM crm.subscription WHERE renewed_from_id = t.id AND NOT is_deleted);
            -- Компонент той же модели живёт вместе с бандлом; иначе это отдельная подписка.
            SELECT coalesce(CASE WHEN NOT p.is_renewal THEN p.subscription_id END,
                            (SELECT id FROM crm.subscription WHERE quote_line_id = p.id AND NOT is_deleted)) INTO v_whole
              FROM crm.quote_line p WHERE p.id = l.parent_line_id AND p.selling_model = l.selling_model;
            INSERT INTO crm.subscription
                   (account_id, product_id, status, quantity, unit_price, period_total, currency, selling_model, billing_period,
                    start_date, end_date, changed_on, list_price, discount_percent, discount_amount, version,
                    pricebook_entry_id, quote_line_id, renewed_from_id, attributes, derived_base,
                    parent_subscription_id, bundle_component_id, component_quantity, quantity_rule, is_included)
            VALUES (q.account_id, l.product_id, 'Active', l.quantity, l.unit_price, round(l.exact_total, 2), q.currency,
                    l.selling_model, l.billing_period, v_start, v_end, v_start, l.list_price, l.discount_percent,
                    l.discount_amount, 1, l.pricebook_entry_id, l.id, coalesce(s.id, v_prior), l.attributes, l.sold_base,
                    v_whole, CASE WHEN v_whole IS NOT NULL THEN l.bundle_component_id END, CASE WHEN v_whole IS NOT NULL THEN l.component_quantity END,
                    CASE WHEN v_whole IS NOT NULL THEN l.quantity_rule END, v_whole IS NOT NULL AND l.is_included)
            RETURNING id INTO v_id;
        END IF;
        INSERT INTO crm.subscription_change
               (subscription_id, version, quote_line_id, changed_on, quantity, unit_price, period_total, amount)
        VALUES (v_id, CASE WHEN s.id IS NULL OR l.is_renewal THEN 1 ELSE s.version + 1 END, l.id, v_start, l.quantity,
                l.unit_price, l.exact_total, l.total_price);
    END LOOP;
    -- Строки уже стали подписками: отсюда производные знают, за чьим состоянием следить.
    INSERT INTO crm.subscription_base (subscription_id, fixed, sources)
    SELECT o.id, (p.sources ->> 'fixed')::numeric,
           ARRAY(SELECT DISTINCT u.id FROM (
                     SELECT crm.line_subscription(w) FROM crm.quote_line w
                      WHERE w.id IN (SELECT jsonb_array_elements_text(p.sources -> 'lines'))
                     UNION ALL SELECT jsonb_array_elements_text(p.sources -> 'kept')) AS u (id)
                  WHERE u.id IS NOT NULL ORDER BY u.id)
      FROM crm.quote_line x JOIN crm.quote_line_pricing p ON p.line_id = x.id
     CROSS JOIN LATERAL (SELECT crm.line_subscription(x)) AS o (id)
     WHERE x.quote_id = p_quote AND NOT x.is_deleted AND x.selling_model <> 'One-time' AND p.sources IS NOT NULL
       -- Купленная по обычной цене остаётся при ней, пока её не изменят: базы у неё нет.
       AND EXISTS (SELECT 1 FROM crm.subscription z WHERE z.id = o.id AND z.derived_base IS NOT NULL)
        ON CONFLICT (subscription_id) DO UPDATE SET fixed = excluded.fixed, sources = excluded.sources;
    UPDATE crm.quote SET accepted_date = now() WHERE id = p_quote;
END;
$$;

-- 0079 + пакет — тоже, а у части бандла и строки периода — с их начала.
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
      JOIN crm.quote q ON q.id = x.quote_id
      LEFT JOIN crm.quote_group g ON g.id = x.quote_group_id
      LEFT JOIN crm.quote_line p ON p.id = x.parent_line_id
      -- В прошлом пакет не начинается: иначе он забрал бы уже выставленный расход, а сам сгорел бы раньше срока.
     CROSS JOIN LATERAL (SELECT greatest(crm.local_date(now()),
                                         coalesce(x.start_date, p.start_date, g.start_date, q.effective_date))) AS d (day)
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
