-- 0076_billing.sql
-- Счета (MC-50, docs/billing.md). Что пора выставить, считает crm.invoice_due: сколько причитается за период минус сколько
-- выставлено. Черновики по ней готовит сервер (crm.prepare_invoices), выставляет их человек.

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(n, ', ') INTO v_taken
      FROM unnest(ARRAY['invoice', 'invoice_line', 'payment', 'billing_settings', 'billing_queue', 'subscription_billing']) n
     WHERE to_regclass('crm.' || n) IS NOT NULL;
    SELECT nullif(concat_ws(', ', v_taken, string_agg(format('%s.%s', x.rel, x.col), ', ')), '') INTO v_taken
      FROM (VALUES ('crm.account', 'payment_days'), ('crm.account', 'is_billing_on_hold'), ('crm.product', 'invoice_on'),
                   ('crm.quote', 'invoice_frequency'), ('crm.subscription', 'invoice_frequency'), ('crm.order_line', 'invoice_on')) AS x (rel, col)
     WHERE EXISTS (SELECT 1 FROM crm.field WHERE object_rel = x.rel::regclass AND column_name = x.col);
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'billing needs names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Настройка
-- ---------------------------------------------------------------------------

CREATE TABLE crm.billing_settings (
    id             boolean PRIMARY KEY DEFAULT true CHECK (id),
    invoice_format text    NOT NULL DEFAULT 'INV-{000000}' CONSTRAINT billing_settings_invoice_format_check CHECK (invoice_format ~ '\{0+\}'),
    credit_format  text    NOT NULL DEFAULT 'CN-{000000}'  CONSTRAINT billing_settings_credit_format_check CHECK (credit_format ~ '\{0+\}'),
    -- Номера — из строки, а не из последовательности: отменённая транзакция не оставляет пропуска.
    next_invoice   bigint  NOT NULL DEFAULT 1 CHECK (next_invoice > 0),
    next_credit    bigint  NOT NULL DEFAULT 1 CHECK (next_credit > 0),
    payment_days   integer NOT NULL DEFAULT 30 CONSTRAINT billing_settings_payment_days_check CHECK (payment_days BETWEEN 0 AND 365),
    -- В каком поясе наступает день счёта; пусто, пока не принята первая квота.
    time_zone      text
);
INSERT INTO crm.billing_settings DEFAULT VALUES;
COMMENT ON TABLE crm.billing_settings IS 'Номера счетов, срок оплаты и пояс; строка одна.';

-- Клиенты, чьи черновики пора пересчитать.
CREATE TABLE crm.billing_queue (
    account_id  crm.record_id PRIMARY KEY REFERENCES crm.account (id) ON DELETE CASCADE,
    retry_after timestamptz,
    queued_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Когда у подписки следующий счёт. Не поле: само по себе оно никого не извещает и не меняет подписку.
CREATE TABLE crm.subscription_billing (
    subscription_id crm.record_id PRIMARY KEY REFERENCES crm.subscription (id) ON DELETE CASCADE,
    next_on         date
);
CREATE INDEX subscription_billing_next_idx ON crm.subscription_billing (next_on) WHERE next_on IS NOT NULL;

CREATE FUNCTION crm.queue_billing(p_account text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO crm.billing_queue (account_id) SELECT id FROM crm.account WHERE id = p_account
        ON CONFLICT (account_id) DO UPDATE SET retry_after = NULL, queued_at = excluded.queued_at;
    PERFORM pg_notify('crm_billing', '');
END;
$$;

-- ---------------------------------------------------------------------------
-- Объекты
-- ---------------------------------------------------------------------------

CREATE TABLE crm.invoice () INHERITS (crm.sobject);
-- Номер счёта ставит выставление; до него запись зовётся черновиком.
SELECT crm.register_object('crm.invoice', '0IV', 'Invoice', 'DRAFT-{000000}');
SELECT crm.add_owner_field('crm.invoice', 'Owner');
SELECT crm.add_field('crm.invoice', 'account_id',          'lookup',   'Account', p_parent => 'crm.account');
SELECT crm.add_field('crm.invoice', 'kind',                'picklist', 'Kind');
SELECT crm.add_field('crm.invoice', 'status',              'picklist', 'Status');
SELECT crm.add_field('crm.invoice', 'currency',            'text',     'Currency', p_length => 40);
SELECT crm.add_field('crm.invoice', 'issue_date',          'date',     'Issue Date');
SELECT crm.add_field('crm.invoice', 'due_date',            'date',     'Due Date');
SELECT crm.add_field('crm.invoice', 'paid_on',             'date',     'Paid On');
SELECT crm.add_field('crm.invoice', 'balance',             'decimal',  'Balance Due', p_precision => 24, p_scale => 2);
SELECT crm.add_field('crm.invoice', 'reference',           'text',     'Customer Reference', p_length => 255);
SELECT crm.add_field('crm.invoice', 'bill_to',             'textarea', 'Bill To');
SELECT crm.add_field('crm.invoice', 'credited_invoice_id', 'lookup',   'Credit For', p_parent => 'crm.invoice');
SELECT crm.add_field('crm.invoice', 'is_written_off',      'checkbox', 'Written Off');
SELECT crm.add_field('crm.invoice', 'is_generated',        'checkbox', 'Prepared by CRM');
SELECT crm.add_field('crm.invoice', 'description',         'textarea', 'Description');
SELECT crm.set_picklist_values('crm.invoice', 'kind', ARRAY['Invoice', 'Credit note'], 'Invoice');
SELECT crm.set_picklist_values('crm.invoice', 'status', ARRAY['Draft', 'Issued', 'Paid'], 'Draft');
SELECT crm.set_sharing('crm.invoice', 'related');
ALTER TABLE crm.invoice ALTER COLUMN balance SET DEFAULT 0;
CREATE UNIQUE INDEX invoice_draft_key ON crm.invoice (account_id, currency) WHERE is_generated AND status = 'Draft' AND NOT is_deleted;
CREATE UNIQUE INDEX invoice_credited_key ON crm.invoice (credited_invoice_id) WHERE credited_invoice_id IS NOT NULL AND NOT is_deleted;
COMMENT ON TABLE crm.invoice IS 'Invoice — счёт или кредит-нота. Выставленный не меняется.';

CREATE TABLE crm.invoice_line () INHERITS (crm.sobject);
SELECT crm.register_object('crm.invoice_line', '0IL', 'Invoice Line', 'IL-{000000}');
SELECT crm.add_field('crm.invoice_line', 'invoice_id',      'masterdetail', 'Invoice', p_parent => 'crm.invoice');
SELECT crm.add_field('crm.invoice_line', 'description',     'text',     'Description', p_length => 255);
SELECT crm.add_field('crm.invoice_line', 'product_id',      'lookup',   'Product', p_parent => 'crm.product');
SELECT crm.add_field('crm.invoice_line', 'quantity',        'decimal',  'Quantity', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.invoice_line', 'unit_price',      'decimal',  'Price', p_precision => 24, p_scale => 6);
SELECT crm.add_field('crm.invoice_line', 'amount',          'decimal',  'Amount', p_precision => 24, p_scale => 2);
SELECT crm.add_field('crm.invoice_line', 'period_start',    'date',     'From');
SELECT crm.add_field('crm.invoice_line', 'period_end',      'date',     'To');
SELECT crm.add_field('crm.invoice_line', 'subscription_id', 'lookup',   'Subscription', p_parent => 'crm.subscription');
SELECT crm.add_field('crm.invoice_line', 'order_line_id',   'lookup',   'Order Line', p_parent => 'crm.order_line');
SELECT crm.add_field('crm.invoice_line', 'is_generated',    'checkbox', 'Prepared by CRM');
SELECT crm.add_field('crm.invoice_line', 'sort_order',      'integer',  'Sort Order');
COMMENT ON TABLE crm.invoice_line IS 'Invoice Line — за что и сколько: период подписки, разовая продажа или своя строка.';

CREATE TABLE crm.payment () INHERITS (crm.sobject);
SELECT crm.register_object('crm.payment', '0PM', 'Payment', 'PAY-{000000}');
SELECT crm.add_field('crm.payment', 'invoice_id',        'masterdetail', 'Invoice', p_parent => 'crm.invoice');
SELECT crm.add_field('crm.payment', 'amount',            'decimal',  'Amount', p_required => true, p_precision => 24, p_scale => 2);
SELECT crm.add_field('crm.payment', 'paid_on',           'date',     'Paid On');
SELECT crm.add_field('crm.payment', 'method',            'picklist', 'Method');
SELECT crm.add_field('crm.payment', 'reference',         'text',     'Reference', p_length => 255);
SELECT crm.add_field('crm.payment', 'offset_payment_id', 'lookup',   'Offset By', p_parent => 'crm.payment');
SELECT crm.set_picklist_values('crm.payment', 'method', ARRAY['Bank transfer', 'Card', 'Cash', 'Credit note', 'Other'], 'Bank transfer');
COMMENT ON TABLE crm.payment IS 'Payment — оплата счёта, возврат по кредит-ноте (минус) или зачёт одного другим: тогда записей две.';

SELECT crm.add_rollup('crm.invoice', 'total', 'Total', 'crm.invoice_line', 'sum', 'amount', 'invoice_id');
SELECT crm.add_rollup('crm.invoice', 'paid', 'Paid', 'crm.payment', 'sum', 'amount', 'invoice_id');

UPDATE crm.field SET is_read_only = true
 WHERE NOT is_system
   AND ((object_rel = 'crm.invoice'::regclass
         AND column_name IN ('kind', 'issue_date', 'paid_on', 'balance', 'credited_invoice_id', 'is_written_off', 'is_generated'))
     OR (object_rel = 'crm.invoice_line'::regclass AND column_name IN ('subscription_id', 'order_line_id', 'is_generated'))
     OR (object_rel = 'crm.payment'::regclass AND column_name = 'offset_payment_id'));

SELECT crm.add_formula('crm.invoice', 'is_overdue', 'Overdue', 'checkbox', NULL);
SELECT crm.set_formula('crm.invoice', 'is_overdue', 'balance > 0 && due_date < TODAY()',
    $sql$(coalesce(t."balance"::numeric > 0::numeric, false) AND coalesce((CASE WHEN t."due_date" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."due_date" END) < crm.local_date(now()), false))$sql$,
    ARRAY['crm.invoice', 'crm.invoice']::regclass[], ARRAY['balance', 'due_date']);
UPDATE crm.field SET is_custom = false WHERE object_rel = 'crm.invoice'::regclass AND column_name = 'is_overdue';
SELECT crm.refresh_object_view('crm.invoice');

-- Как выставлять: клиент, продукт, квота. Подписка и строка заказа помнят то, что было при принятии.
SELECT crm.add_field('crm.account',      'payment_days',       'integer',  'Days to Pay');
SELECT crm.add_field('crm.account',      'is_billing_on_hold', 'checkbox', 'Do Not Invoice');
SELECT crm.add_field('crm.product',      'invoice_on',         'picklist', 'Invoice On');
SELECT crm.add_field('crm.quote',        'invoice_frequency',  'picklist', 'Invoice Every');
SELECT crm.add_field('crm.subscription', 'invoice_frequency',  'text',     'Invoice Every', p_length => 40);
SELECT crm.add_field('crm.order_line',   'invoice_on',         'text',     'Invoice On', p_length => 40);
SELECT crm.set_picklist_values('crm.product', 'invoice_on', ARRAY['Acceptance', 'Fulfilment']);
SELECT crm.set_picklist_values('crm.quote', 'invoice_frequency', ARRAY['Month', 'Quarter', 'Year', 'Full term']);
UPDATE crm.field SET is_read_only = true
 WHERE (object_rel, column_name) IN (('crm.subscription'::regclass, 'invoice_frequency'), ('crm.order_line'::regclass, 'invoice_on'));
ALTER TABLE crm.account ADD CONSTRAINT account_payment_days_check CHECK (payment_days BETWEEN 0 AND 365);
-- Частоту считают периодами: другой база не знает.
ALTER TABLE crm.quote ADD CONSTRAINT quote_invoice_frequency_check CHECK (invoice_frequency IN ('Month', 'Quarter', 'Year', 'Full term'));
ALTER TABLE crm.subscription ADD CONSTRAINT subscription_invoice_frequency_check CHECK (invoice_frequency IN ('Month', 'Quarter', 'Year', 'Full term'));

-- ---------------------------------------------------------------------------
-- Сколько причитается
-- ---------------------------------------------------------------------------

-- Периоды счёта подписки, начавшиеся не позже p_until, и сколько за каждый причитается по изменениям, вступившим к этому дню.
-- Полный период стоит столько, сколько прежняя или новая плата; всё остальное от суммы изменения — доплата или возврат за
-- начатый период и копейки округления — попадает в период, в котором изменение вступило. Поэтому сумма периодов всегда
-- равна сумме строк квот. Вес периода — в периодах цены, как её считала квота; короче периода цены — равными долями его.
-- Квота считает возврат по дням, а доли равны, поэтому у годовой цены с помесячными счетами отмена с начала месяца
-- оставляет в нём небольшую разницу.
CREATE FUNCTION crm.subscription_schedule(s crm.subscription, p_until date)
RETURNS TABLE (period_start date, period_end date, amount numeric)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_every  text := CASE WHEN s.end_date IS NULL AND s.invoice_frequency = 'Full term' THEN s.billing_period ELSE s.invoice_frequency END;
    v_from   date[] := '{}';
    v_to     date[] := '{}';
    v_part   numeric[] := '{}';
    v_months integer := crm.period_months(v_every);
    v_priced integer := crm.period_months(s.billing_period);
    v_split  numeric;
    v_cover  numeric;
    v_sum    numeric[] := '{}';
    v_whole  numeric := 0;
    v_ratio  numeric := 1;
    v_next   date;
    v_rate   numeric := 0;
    v_prior  numeric := 0;
    v_rest   numeric;
    v_new    numeric;
    n        integer := 0;
    q        integer;
    c        record;
BEGIN
    IF v_every IS NULL OR s.start_date IS NULL OR s.start_date > p_until THEN
        RETURN;
    END IF;
    IF v_every = 'Full term' THEN
        SELECT sum(x.amount) INTO v_new FROM crm.subscription_change x WHERE x.subscription_id = s.id AND x.changed_on <= p_until;
        RETURN QUERY SELECT s.start_date, s.end_date, round(v_new, 2);
        RETURN;
    END IF;
    -- Срочной нужны все периоды: остаток за начатый — это сумма минус остальные.
    LOOP
        v_next := crm.add_periods(s.start_date, n, v_every);
        EXIT WHEN v_next IS NULL OR v_next > coalesce(s.end_date, p_until);
        n := n + 1;
        v_from[n] := v_next;
        v_to[n] := least(crm.add_periods(s.start_date, n, v_every) - 1, s.end_date);
        IF v_months >= v_priced THEN
            v_part[n] := crm.periods_between(s.start_date, v_to[n], s.billing_period) - crm.periods_between(s.start_date, v_from[n] - 1, s.billing_period);
        ELSE
            v_part[n] := (v_to[n] - v_from[n] + 1)::numeric / (crm.add_periods(s.start_date, n, v_every) - v_from[n]) * v_months / v_priced;
        END IF;
        v_sum[n] := 0;
    END LOOP;
    -- Неполный последний период цены: на его счета приходится ровно та доля, которую насчитала квота.
    IF v_months < v_priced AND s.end_date IS NOT NULL THEN
        q := (n - 1) / (v_priced / v_months);
        SELECT sum(v_part[i]) INTO v_split FROM generate_series(q * (v_priced / v_months) + 1, n) i;
        v_cover := crm.periods_between(s.start_date, s.end_date, s.billing_period) - q;
        FOR i IN q * (v_priced / v_months) + 1 .. n LOOP
            v_part[i] := v_part[i] * v_cover / v_split;
        END LOOP;
    END IF;
    SELECT coalesce(sum(x), 0) INTO v_whole FROM unnest(v_part) x;
    FOR c IN SELECT x.* FROM crm.subscription_change x WHERE x.subscription_id = s.id AND x.changed_on <= p_until ORDER BY x.version LOOP
        -- Своя процедура могла взять за весь срок один период: доля — от того, что продано на самом деле.
        IF c.version = 1 AND s.end_date IS NOT NULL AND c.period_total <> 0 AND v_whole <> 0 THEN
            v_ratio := c.amount / (c.period_total * v_whole);
        END IF;
        v_rate := c.period_total * v_ratio;
        SELECT max(i) INTO q FROM generate_series(1, n) i WHERE v_from[i] <= c.changed_on;
        v_rest := 0;
        FOR i IN q + 1 .. n LOOP
            v_new := round(v_rate * v_part[i], 2);
            v_rest := v_rest + v_new - v_sum[i];
            v_sum[i] := v_new;
        END LOOP;
        IF s.end_date IS NOT NULL THEN
            v_sum[q] := v_sum[q] + round(c.amount, 2) - v_rest;
        ELSIF c.changed_on = v_from[q] THEN
            v_sum[q] := round(v_rate * v_part[q], 2);
        ELSE
            v_sum[q] := v_sum[q] + round((v_rate - v_prior) * v_part[q] * (v_to[q] - c.changed_on + 1) / (v_to[q] - v_from[q] + 1), 2);
        END IF;
        v_prior := v_rate;
    END LOOP;
    RETURN QUERY SELECT v_from[i], v_to[i], v_sum[i] FROM generate_series(1, n) i WHERE v_from[i] <= p_until;
END;
$$;

-- Когда у подписки появится что выставить в следующий раз после p_after.
CREATE FUNCTION crm.subscription_next_invoice(s crm.subscription, p_after date) RETURNS date
LANGUAGE sql STABLE AS $$
    SELECT least(CASE WHEN s.start_date > p_after THEN s.start_date
                      WHEN s.status = 'Cancelled' AND s.cancelled_on <= p_after THEN NULL
                      WHEN s.invoice_frequency = 'Full term' AND s.end_date IS NOT NULL THEN NULL
                      ELSE (SELECT d FROM crm.add_periods(s.start_date, floor(crm.periods_between(s.start_date, p_after - 1, x.every))::integer + 1, x.every) d
                             WHERE d <= coalesce(s.end_date, d)) END,
                 (SELECT min(c.changed_on) FROM crm.subscription_change c WHERE c.subscription_id = s.id AND c.changed_on > p_after))
      FROM (SELECT CASE WHEN s.invoice_frequency = 'Full term' THEN s.billing_period ELSE s.invoice_frequency END) AS x (every)
     WHERE s.invoice_frequency IS NOT NULL
$$;

-- За что уже выставлено. Черновики не в счёт; кредит-нота с повторным выставлением возвращает сумму к причитающимся, а
-- без него — прощает: forgiven. Плюс в такой ноте отменяет возврат: он причитается снова.
CREATE FUNCTION crm.invoiced(p_account text)
RETURNS TABLE (subscription_id text, order_line_id text, period_start date, amount numeric, forgiven numeric)
LANGUAGE sql STABLE AS $$
    SELECT l.subscription_id::text, l.order_line_id::text, l.period_start,
           coalesce(sum(l.amount) FILTER (WHERE i.is_written_off IS NOT TRUE OR l.amount > 0), 0),
           -coalesce(sum(l.amount) FILTER (WHERE i.is_written_off AND l.amount < 0), 0)
      FROM crm.invoice i JOIN crm.invoice_line l ON l.invoice_id = i.id AND NOT l.is_deleted
     WHERE i.account_id = p_account AND NOT i.is_deleted AND i.status <> 'Draft'
       AND (l.subscription_id IS NOT NULL OR l.order_line_id IS NOT NULL)
     GROUP BY 1, 2, 3
$$;

-- Сколько выставить сейчас. Стало причитаться меньше — возвращают только то, за что клиенту и правда выставлено:
-- прощённого он не платил.
CREATE FUNCTION crm.left_to_invoice(p_due numeric, p_invoiced numeric, p_forgiven numeric) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
    -- held — что за клиентом числится. Больше причитающегося — вернуть; меньше, чем причитается сверх прощённого, — выставить.
    SELECT CASE WHEN held > p_due THEN p_due - held WHEN held < least_due THEN least_due - held ELSE 0 END
      FROM (SELECT coalesce(p_invoiced, 0) - coalesce(p_forgiven, 0), least(p_due, greatest(p_due - coalesce(p_forgiven, 0), 0))) AS x (held, least_due)
$$;

-- Сколько причитается за разовую строку заказа: сразу или по исполненному. Отменённая стоит столько, сколько сделано.
CREATE FUNCTION crm.order_line_due(l crm.order_line) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN l.invoice_on IS NULL THEN 0
                WHEN l.invoice_on = 'Acceptance' AND l.status IS DISTINCT FROM 'Cancelled' THEN l.total_price
                ELSE coalesce(round(l.total_price * l.fulfilled_quantity / nullif(l.quantity, 0), 2), 0) END
$$;

-- Что выставить клиенту к дню p_until: причитающееся минус выставленное.
CREATE FUNCTION crm.invoice_due(p_account text, p_until date)
RETURNS TABLE (currency text, subscription_id text, order_line_id text, product_id text, description text,
               period_start date, period_end date, quantity numeric, amount numeric, place text)
LANGUAGE sql STABLE AS $$
    WITH done AS MATERIALIZED (SELECT * FROM crm.invoiced(p_account))
    SELECT s.currency, s.id, NULL, s.product_id, left(coalesce(p.name, 'Subscription ' || s.name) || CASE WHEN x.fresh THEN '' ELSE ' — change' END, 255),
           t.period_start, t.period_end,
           -- Доплата за уже выставленный период — просто сумма.
           CASE WHEN x.fresh THEN (SELECT c.quantity FROM crm.subscription_change c
                                             WHERE c.subscription_id = s.id AND c.changed_on <= p_until ORDER BY c.version DESC LIMIT 1) END,
           x.amount, s.name
      FROM crm.subscription s
     CROSS JOIN LATERAL crm.subscription_schedule(s, p_until) t
      LEFT JOIN crm.product p ON p.id = s.product_id
      LEFT JOIN done d ON d.subscription_id = s.id AND d.period_start = t.period_start
     CROSS JOIN LATERAL (SELECT crm.left_to_invoice(t.amount, d.amount, d.forgiven), coalesce(d.amount, 0) = 0) AS x (amount, fresh)
     WHERE s.account_id = p_account AND NOT s.is_deleted AND s.invoice_frequency IS NOT NULL AND x.amount <> 0
    UNION ALL
    SELECT o.currency, NULL, l.id, l.product_id, left(coalesce(p.name, 'Order line ' || l.name) || CASE WHEN x.amount < 0 THEN ' — change' ELSE '' END, 255),
           NULL, NULL,
           CASE WHEN l.total_price <> 0 THEN nullif(round(l.quantity * x.amount / l.total_price, 2), 0) END,
           x.amount, l.name
      FROM crm.sales_order o
      JOIN crm.order_line l ON l.sales_order_id = o.id AND NOT l.is_deleted AND l.invoice_on IS NOT NULL
      LEFT JOIN crm.product p ON p.id = l.product_id
      LEFT JOIN done d ON d.order_line_id = l.id
     CROSS JOIN LATERAL (SELECT crm.left_to_invoice(crm.order_line_due(l), d.amount, d.forgiven)) AS x (amount)
     WHERE o.account_id = p_account AND NOT o.is_deleted AND x.amount <> 0
$$;

-- ---------------------------------------------------------------------------
-- Счёт, его строки и оплаты
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_invoice() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_system   boolean := crm.is_system_update();
    v_settings crm.billing_settings;
    v_account  crm.account;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.account_id IS NULL THEN
            RAISE EXCEPTION 'choose the account of the invoice' USING COLUMN = 'account_id', HINT = 'validation_failed';
        END IF;
        IF NOT v_system THEN
            IF coalesce(NEW.status, 'Draft') <> 'Draft' THEN
                RAISE EXCEPTION 'a new invoice is a draft: add its lines, then issue it' USING COLUMN = 'status', HINT = 'validation_failed';
            END IF;
            NEW.is_generated := false;
            NEW.credited_invoice_id := NULL;
            NEW.is_written_off := false;
        ELSE
            NEW.owner_id := coalesce((SELECT u.id FROM crm.account a JOIN crm.app_user u ON u.id = a.owner_id AND u.is_active AND NOT u.is_deleted
                                       WHERE a.id = NEW.account_id), NEW.owner_id, crm.current_user_id(true));
        END IF;
        NEW.status := 'Draft';
        NEW.kind := 'Invoice';
        NEW.balance := 0;
        NEW.issue_date := NULL;
        NEW.paid_on := NULL;
    ELSE
        IF OLD.status <> 'Draft' THEN
            IF NEW.is_deleted AND NOT OLD.is_deleted THEN
                RAISE EXCEPTION 'an issued invoice is not deleted: credit it instead' USING HINT = 'invoice_issued';
            -- Клиента удалили окончательно: ссылку очищает сама база.
            ELSIF (NEW.account_id IS DISTINCT FROM OLD.account_id AND NOT (NEW.account_id IS NULL AND pg_trigger_depth() > 1))
                  OR ROW(NEW.currency, NEW.total, NEW.issue_date, NEW.bill_to, NEW.kind, NEW.description, NEW.is_written_off)
                     IS DISTINCT FROM ROW(OLD.currency, OLD.total, OLD.issue_date, OLD.bill_to, OLD.kind, OLD.description, OLD.is_written_off) THEN
                RAISE EXCEPTION 'this invoice is issued and cannot change: credit it instead' USING HINT = 'invoice_issued';
            ELSIF NEW.due_date IS NULL THEN
                RAISE EXCEPTION 'an issued invoice needs a due date' USING COLUMN = 'due_date', HINT = 'validation_failed';
            ELSIF NEW.status = 'Draft' THEN
                RAISE EXCEPTION 'an issued invoice cannot become a draft: credit it instead' USING COLUMN = 'status', HINT = 'invoice_issued';
            ELSIF NEW.status IS DISTINCT FROM OLD.status AND NOT v_system THEN
                RAISE EXCEPTION 'an invoice is paid when its payments are recorded' USING COLUMN = 'status', HINT = 'validation_failed';
            END IF;
        ELSE
            IF OLD.is_generated AND NOT v_system AND ROW(NEW.account_id, NEW.currency) IS DISTINCT FROM ROW(OLD.account_id, OLD.currency) THEN
                RAISE EXCEPTION 'CRM prepared this invoice from what the account has bought: its account and currency do not change'
                    USING COLUMN = 'account_id', HINT = 'validation_failed';
            ELSIF NEW.status IS NULL OR (NEW.status NOT IN ('Draft', 'Issued')) THEN
                RAISE EXCEPTION 'issue the invoice first' USING COLUMN = 'status', HINT = 'validation_failed';
            END IF;
            IF OLD.is_deleted AND NOT NEW.is_deleted AND NEW.is_generated
               AND EXISTS (SELECT 1 FROM crm.invoice WHERE account_id = NEW.account_id AND currency = NEW.currency AND id <> NEW.id
                                                       AND is_generated AND status = 'Draft' AND NOT is_deleted) THEN
                RAISE EXCEPTION 'CRM has already prepared another draft for this account: add your lines to it' USING HINT = 'validation_failed';
            END IF;
            NEW.kind := CASE WHEN NEW.total < 0 THEN 'Credit note' ELSE 'Invoice' END;
        END IF;
    END IF;
    IF NEW.status = 'Draft' AND (TG_OP = 'INSERT' OR NEW.currency IS DISTINCT FROM OLD.currency) THEN
        NEW.currency := coalesce(NEW.currency, (SELECT currency FROM crm.pricebook WHERE is_active AND NOT is_deleted ORDER BY created_date LIMIT 1), 'USD');
        IF NOT EXISTS (SELECT 1 FROM crm.picklist_value WHERE object_rel = 'crm.pricebook'::regclass AND column_name = 'currency' AND value = NEW.currency) THEN
            RAISE EXCEPTION 'there is no currency "%"', NEW.currency USING COLUMN = 'currency', HINT = 'validation_failed';
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'Draft' AND NEW.status = 'Issued' THEN
        IF NEW.is_deleted THEN
            RAISE EXCEPTION 'restore the invoice first' USING HINT = 'validation_failed';
        ELSIF NEW.account_id IS NULL THEN
            RAISE EXCEPTION 'choose the account of the invoice' USING COLUMN = 'account_id', HINT = 'validation_failed';
        ELSIF NOT EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = NEW.id AND NOT is_deleted) THEN
            RAISE EXCEPTION 'this invoice has no lines' USING HINT = 'validation_failed';
        END IF;
        SELECT * INTO v_account FROM crm.account WHERE id = NEW.account_id;
        IF NEW.kind = 'Credit note' THEN
            UPDATE crm.billing_settings SET next_credit = next_credit + 1 RETURNING * INTO v_settings;
            NEW.name := crm.format_auto_number(v_settings.credit_format, v_settings.next_credit - 1);
        ELSE
            UPDATE crm.billing_settings SET next_invoice = next_invoice + 1 RETURNING * INTO v_settings;
            NEW.name := crm.format_auto_number(v_settings.invoice_format, v_settings.next_invoice - 1);
        END IF;
        -- По дням биллинга, а не выставляющего: у следующего номера дата не раньше.
        NEW.issue_date := (now() AT TIME ZONE coalesce(v_settings.time_zone, 'UTC'))::date;
        NEW.due_date := coalesce(NEW.due_date, CASE WHEN NEW.kind = 'Credit note' THEN NEW.issue_date END,
                                 NEW.issue_date + coalesce(v_account.payment_days, v_settings.payment_days)::integer);
        IF NEW.due_date < NEW.issue_date THEN
            RAISE EXCEPTION 'the due date is before the issue date' USING COLUMN = 'due_date', HINT = 'validation_failed';
        END IF;
        -- Каким клиент был в день счёта.
        NEW.bill_to := coalesce(nullif(btrim(NEW.bill_to), ''),
            concat_ws(E'\n', v_account.name, nullif(v_account.billing_street, ''),
                      nullif(concat_ws(' ', nullif(v_account.billing_postal_code, ''), nullif(v_account.billing_city, ''), nullif(v_account.billing_state, '')), ''),
                      nullif(v_account.billing_country, '')));
    END IF;
    IF NEW.status <> 'Draft' THEN
        NEW.balance := NEW.total - NEW.paid;
        -- Оплаты одной пачки не видят друг друга, их сумму — видно только здесь.
        IF NEW.balance * sign(NEW.total) < 0 OR (NEW.total = 0 AND NEW.paid <> 0) THEN
            RAISE EXCEPTION 'these payments are more than what is left to pay' USING HINT = 'validation_failed';
        END IF;
        NEW.status := CASE WHEN NEW.balance = 0 THEN 'Paid' ELSE 'Issued' END;
        NEW.paid_on := CASE WHEN NEW.balance = 0
                            THEN coalesce((SELECT max(paid_on) FROM crm.payment WHERE invoice_id = NEW.id AND NOT is_deleted), NEW.issue_date) END;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER invoice BEFORE INSERT OR UPDATE ON crm.invoice FOR EACH ROW EXECUTE FUNCTION crm.tg_invoice();

-- Черновик, который CRM подготовила сама, удалять незачем: причитающееся вернётся новым.
CREATE FUNCTION crm.tg_invoice_binned() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM crm.queue_billing(NEW.account_id);
    RETURN NULL;
END;
$$;
CREATE TRIGGER invoice_binned AFTER UPDATE ON crm.invoice
    FOR EACH ROW WHEN (NEW.is_generated AND NEW.is_deleted <> OLD.is_deleted) EXECUTE FUNCTION crm.tg_invoice_binned();

CREATE FUNCTION crm.tg_invoice_line() RETURNS trigger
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

CREATE TRIGGER invoice_line BEFORE INSERT OR UPDATE ON crm.invoice_line FOR EACH ROW EXECUTE FUNCTION crm.tg_invoice_line();

CREATE FUNCTION crm.tg_payment() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_system  boolean := crm.is_system_update();
    v_invoice crm.invoice;
    v_open    numeric;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        -- Вторую запись зачёта удалили окончательно: ссылку очищает сама база.
        IF NEW.offset_payment_id IS NULL AND OLD.offset_payment_id IS NOT NULL AND pg_trigger_depth() > 1 THEN
            RETURN NEW;
        ELSIF NEW.invoice_id <> OLD.invoice_id THEN
            RAISE EXCEPTION 'a payment cannot be moved to another invoice: delete it and record it again' USING COLUMN = 'invoice_id', HINT = 'validation_failed';
        ELSIF NOT v_system AND (OLD.offset_payment_id IS NOT NULL OR OLD.method = 'Credit note')
              AND ROW(NEW.amount, NEW.method) IS DISTINCT FROM ROW(OLD.amount, OLD.method) THEN
            RAISE EXCEPTION 'this is an applied credit: delete it and apply the credit again' USING HINT = 'validation_failed';
        ELSIF OLD.is_deleted AND NOT NEW.is_deleted AND NEW.method = 'Credit note' AND NOT v_system THEN
            RAISE EXCEPTION 'an applied credit is not restored: apply the credit again' USING HINT = 'validation_failed';
        END IF;
    ELSIF NOT v_system THEN
        NEW.offset_payment_id := NULL;
    END IF;
    IF NOT v_system AND NEW.method = 'Credit note' AND (TG_OP = 'INSERT' OR OLD.method IS DISTINCT FROM NEW.method) THEN
        RAISE EXCEPTION 'to pay with a credit note, apply it on the page of the invoice' USING COLUMN = 'method', HINT = 'validation_failed';
    END IF;
    NEW.paid_on := coalesce(NEW.paid_on, crm.local_date(now()));
    IF NEW.is_deleted OR (TG_OP = 'UPDATE' AND NEW.amount IS NOT DISTINCT FROM OLD.amount AND NOT OLD.is_deleted) THEN
        RETURN NEW;
    END IF;
    -- Две оплаты одного счёта — по очереди: вторая видит остаток после первой.
    PERFORM 1 FROM crm.invoice WHERE id = NEW.invoice_id FOR NO KEY UPDATE;
    SELECT * INTO v_invoice FROM crm.invoice WHERE id = NEW.invoice_id;
    IF v_invoice.status = 'Draft' THEN
        RAISE EXCEPTION 'issue the invoice before recording its payment' USING COLUMN = 'invoice_id', HINT = 'validation_failed';
    END IF;
    v_open := v_invoice.balance + CASE WHEN TG_OP = 'UPDATE' AND NOT OLD.is_deleted THEN OLD.amount ELSE 0 END;
    -- Сколько именно осталось, не называем: остаток видят не все, кто отмечает оплаты.
    IF v_open = 0 THEN
        RAISE EXCEPTION '% has nothing left to pay', v_invoice.name USING COLUMN = 'amount', HINT = 'validation_failed';
    ELSIF v_open > 0 AND (coalesce(NEW.amount, 0) <= 0 OR NEW.amount > v_open) THEN
        RAISE EXCEPTION 'the payment must be more than 0 and at most what is left to pay' USING COLUMN = 'amount', HINT = 'validation_failed';
    ELSIF v_open < 0 AND (coalesce(NEW.amount, 0) >= 0 OR NEW.amount < v_open) THEN
        RAISE EXCEPTION 'this is a credit note: enter the refund below 0, and no more than what is left' USING COLUMN = 'amount', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER payment BEFORE INSERT OR UPDATE ON crm.payment FOR EACH ROW EXECUTE FUNCTION crm.tg_payment();

-- Зачёт — две записи: убрали одну — уходит и другая.
CREATE FUNCTION crm.tg_payment_offset() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE crm.payment SET is_deleted = true WHERE id = NEW.offset_payment_id AND NOT is_deleted;
    RETURN NULL;
END;
$$;
CREATE TRIGGER payment_offset AFTER UPDATE ON crm.payment
    FOR EACH ROW WHEN (NEW.is_deleted AND NOT OLD.is_deleted AND NEW.offset_payment_id IS NOT NULL) EXECUTE FUNCTION crm.tg_payment_offset();

-- ---------------------------------------------------------------------------
-- Что делает CRM
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.drop_draft_record(p_id text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM crm.delete_record(p_id);
    PERFORM crm.purge_record(p_id);
END;
$$;

-- Приводит черновики клиента к тому, что причитается сегодня: по одному на валюту. Свои строки пользователя не трогает.
CREATE FUNCTION crm.prepare_invoices(p_account text) RETURNS void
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
                                   AND ROW(d.subscription_id, d.order_line_id, d.period_start)
                                       IS NOT DISTINCT FROM ROW(l.subscription_id::text, l.order_line_id::text, l.period_start)) LOOP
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
               description = CASE WHEN (l.quantity IS NULL) = (d.quantity IS NULL) THEN l.description ELSE d.description END
          FROM pg_temp.billing_due d
         WHERE l.invoice_id = v_draft AND l.is_generated AND NOT l.is_deleted AND d.currency = r.currency
           AND ROW(d.subscription_id, d.order_line_id, d.period_start) IS NOT DISTINCT FROM ROW(l.subscription_id::text, l.order_line_id::text, l.period_start)
           AND ROW(l.amount, l.quantity) IS DISTINCT FROM ROW(d.amount, d.quantity::numeric(12, 2));
        INSERT INTO crm.invoice_line (invoice_id, description, product_id, quantity, unit_price, amount, period_start, period_end,
                                      subscription_id, order_line_id, is_generated, sort_order)
        SELECT v_draft, d.description, d.product_id, d.quantity, round(d.amount / nullif(d.quantity, 0), 6), d.amount, d.period_start, d.period_end,
               d.subscription_id, d.order_line_id, true,
               coalesce((SELECT max(sort_order) FROM crm.invoice_line WHERE invoice_id = v_draft AND is_generated AND NOT is_deleted), 0)
                   + row_number() OVER (ORDER BY d.place, d.period_start)
          FROM pg_temp.billing_due d
         WHERE d.currency = r.currency
           AND NOT EXISTS (SELECT 1 FROM crm.invoice_line l
                            WHERE l.invoice_id = v_draft AND l.is_generated AND NOT l.is_deleted
                              AND ROW(d.subscription_id, d.order_line_id, d.period_start)
                                  IS NOT DISTINCT FROM ROW(l.subscription_id::text, l.order_line_id::text, l.period_start))
         ORDER BY d.place, d.period_start;
    END LOOP;
    -- Опустевший черновик, в который никто ничего не добавил.
    FOR r IN SELECT i.id FROM crm.invoice i
              WHERE i.account_id = p_account AND i.is_generated AND i.status = 'Draft' AND NOT i.is_deleted
                AND NOT EXISTS (SELECT 1 FROM crm.invoice_line WHERE invoice_id = i.id AND NOT is_deleted) LOOP
        PERFORM crm.drop_draft_record(r.id);
    END LOOP;
    INSERT INTO crm.subscription_billing (subscription_id, next_on)
    SELECT s.id, crm.subscription_next_invoice(s, v_today)
      FROM crm.subscription s WHERE s.account_id = p_account AND NOT s.is_deleted AND s.invoice_frequency IS NOT NULL
        ON CONFLICT (subscription_id) DO UPDATE SET next_on = excluded.next_on WHERE crm.subscription_billing.next_on IS DISTINCT FROM excluded.next_on;
END;
$$;

-- Зачёт кредит-ноты в счёт: p_amount — сколько, пусто — сколько можно.
CREATE FUNCTION crm.apply_credit(p_invoice text, p_credit text, p_amount numeric) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    i        crm.invoice;
    k        crm.invoice;
    v_most   numeric;
    v_first  crm.record_id;
    v_second crm.record_id;
BEGIN
    PERFORM 1 FROM crm.invoice WHERE id IN (p_invoice, p_credit) ORDER BY id FOR NO KEY UPDATE;
    SELECT * INTO i FROM crm.invoice WHERE id = p_invoice;
    SELECT * INTO k FROM crm.invoice WHERE id = p_credit;
    IF i.account_id IS DISTINCT FROM k.account_id OR i.currency IS DISTINCT FROM k.currency THEN
        RAISE EXCEPTION '% belongs to another account or has another currency', k.name USING HINT = 'validation_failed';
    ELSIF i.balance <= 0 OR k.balance >= 0 THEN
        RAISE EXCEPTION 'there is nothing to apply: % is paid or % is used up', i.name, k.name USING HINT = 'validation_failed';
    END IF;
    v_most := least(i.balance, -k.balance);
    IF p_amount <> round(p_amount, 2) THEN
        RAISE EXCEPTION 'at most 2 decimal places' USING COLUMN = 'amount', HINT = 'validation_failed';
    ELSIF p_amount <= 0 OR p_amount > v_most THEN
        RAISE EXCEPTION 'the amount must be more than 0 and at most what is left on both' USING COLUMN = 'amount', HINT = 'validation_failed';
    END IF;
    v_most := coalesce(p_amount, v_most);
    INSERT INTO crm.payment (invoice_id, amount, method, reference) VALUES (i.id, v_most, 'Credit note', k.name) RETURNING id INTO v_first;
    INSERT INTO crm.payment (invoice_id, amount, method, reference, offset_payment_id) VALUES (k.id, -v_most, 'Credit note', i.name, v_first) RETURNING id INTO v_second;
    UPDATE crm.payment SET offset_payment_id = v_second WHERE id = v_first;
END;
$$;

-- Кредит-нота на весь счёт. p_again — то же самое причитается снова и придёт новым черновиком; иначе клиенту это прощают.
CREATE FUNCTION crm.credit_invoice(p_invoice text, p_again boolean, p_reason text) RETURNS text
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
                                  subscription_id, order_line_id, is_generated, sort_order)
    SELECT v_id, l.description, l.product_id, CASE WHEN x.amount = l.amount THEN -l.quantity END, CASE WHEN x.amount = l.amount THEN l.unit_price END,
           -x.amount, l.period_start, l.period_end, l.subscription_id, l.order_line_id, true, l.sort_order
      FROM crm.invoice_line l
      LEFT JOIN crm.invoiced(i.account_id) d ON (d.subscription_id = l.subscription_id AND d.period_start = l.period_start) OR d.order_line_id = l.order_line_id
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
                               AND ((x.subscription_id = l.subscription_id AND x.period_start = l.period_start) OR x.order_line_id = l.order_line_id)) LOOP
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

-- ---------------------------------------------------------------------------
-- От чего черновики меняются
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_order_line_billing() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM crm.queue_billing((SELECT account_id FROM crm.sales_order WHERE id = NEW.sales_order_id));
    RETURN NULL;
END;
$$;
CREATE TRIGGER order_line_billing AFTER UPDATE ON crm.order_line
    FOR EACH ROW WHEN (NEW.invoice_on IS NOT NULL
                       AND (NEW.status, NEW.fulfilled_quantity, NEW.is_deleted) IS DISTINCT FROM (OLD.status, OLD.fulfilled_quantity, OLD.is_deleted))
    EXECUTE FUNCTION crm.tg_order_line_billing();

CREATE FUNCTION crm.tg_account_billing() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM crm.queue_billing(CASE TG_TABLE_NAME WHEN 'account' THEN NEW.id ELSE (to_jsonb(NEW) ->> 'account_id') END);
    RETURN NULL;
END;
$$;
CREATE TRIGGER account_billing AFTER UPDATE ON crm.account
    FOR EACH ROW WHEN (NEW.is_billing_on_hold IS DISTINCT FROM OLD.is_billing_on_hold OR NEW.is_deleted <> OLD.is_deleted) EXECUTE FUNCTION crm.tg_account_billing();
CREATE TRIGGER subscription_billing AFTER UPDATE ON crm.subscription
    FOR EACH ROW WHEN (NEW.is_deleted <> OLD.is_deleted) EXECUTE FUNCTION crm.tg_account_billing();

-- 0074 + счета: чем и когда выставлять проданное этой квотой.
CREATE FUNCTION crm.start_billing(p_quote text, p_order text) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    UPDATE crm.billing_settings SET time_zone = current_setting('crm.time_zone', true) WHERE time_zone IS NULL AND current_setting('crm.time_zone', true) <> '';
    -- Изменённая подписка выставляется как прежде.
    UPDATE crm.subscription s SET invoice_frequency = coalesce(q.invoice_frequency, s.billing_period)
      FROM crm.quote q
     WHERE q.id = p_quote AND s.quote_line_id IN (SELECT id FROM crm.quote_line WHERE quote_id = p_quote AND NOT is_deleted) AND s.version = 1;
    UPDATE crm.order_line l SET invoice_on = coalesce(p.invoice_on, 'Acceptance')
      FROM crm.quote_line x LEFT JOIN crm.product p ON p.id = x.product_id
     WHERE l.sales_order_id = p_order AND x.id = l.quote_line_id AND x.selling_model = 'One-time';
    PERFORM crm.queue_billing((SELECT account_id FROM crm.quote WHERE id = p_quote));
END;
$$;

CREATE FUNCTION crm.accept_and_bill(p_quote text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    v_order text := crm.accept_with_order(p_quote);
BEGIN
    PERFORM crm.start_billing(p_quote, v_order);
    RETURN v_order;
END;
$$;

-- ---------------------------------------------------------------------------
-- Документ: у счёта свой шаблон.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.quote_template ADD COLUMN document text NOT NULL DEFAULT 'quote'
    CONSTRAINT quote_template_document_check CHECK (document IN ('quote', 'invoice'));
DROP INDEX crm.quote_template_default_key;
CREATE UNIQUE INDEX quote_template_default_key ON crm.quote_template (document) WHERE is_default;
DROP INDEX crm.quote_template_label_key;
CREATE UNIQUE INDEX quote_template_label_key ON crm.quote_template (document, lower(label));
-- Кто продаёт — тот и выставляет.
INSERT INTO crm.quote_template (label, is_default, seller, logo, document) SELECT 'Standard', true, seller, logo, 'invoice' FROM crm.quote_template WHERE is_default;

-- ---------------------------------------------------------------------------
-- Значения, на которые опирается счёт
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_billing_values() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_gone text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF (NEW.object_rel, NEW.column_name) IN (('crm.invoice'::regclass, 'status'), ('crm.invoice'::regclass, 'kind'), ('crm.product'::regclass, 'invoice_on'),
                                                 ('crm.quote'::regclass, 'invoice_frequency'))
           AND NEW.value NOT IN ('Draft', 'Issued', 'Paid', 'Invoice', 'Credit note', 'Acceptance', 'Fulfilment', 'Month', 'Quarter', 'Year', 'Full term') THEN
            RAISE EXCEPTION 'billing does not know the value "%": this list cannot be extended', NEW.value USING HINT = 'validation_failed', COLUMN = NEW.column_name;
        END IF;
        RETURN NULL;
    END IF;
    SELECT x.value INTO v_gone
      FROM (VALUES ('crm.invoice', 'status', 'Draft'), ('crm.invoice', 'status', 'Issued'), ('crm.invoice', 'status', 'Paid'),
                   ('crm.invoice', 'kind', 'Invoice'), ('crm.invoice', 'kind', 'Credit note'), ('crm.payment', 'method', 'Credit note'),
                   ('crm.product', 'invoice_on', 'Acceptance'), ('crm.product', 'invoice_on', 'Fulfilment'),
                   ('crm.quote', 'invoice_frequency', 'Month'), ('crm.quote', 'invoice_frequency', 'Quarter'),
                   ('crm.quote', 'invoice_frequency', 'Year'), ('crm.quote', 'invoice_frequency', 'Full term')) AS x (rel, col, value)
     WHERE x.rel::regclass = OLD.object_rel AND x.col = OLD.column_name
       AND NOT EXISTS (SELECT 1 FROM crm.picklist_value WHERE object_rel = OLD.object_rel AND column_name = OLD.column_name AND value = x.value AND is_active)
     LIMIT 1;
    IF FOUND AND EXISTS (SELECT 1 FROM crm.field WHERE object_rel = OLD.object_rel AND column_name = OLD.column_name) THEN
        RAISE EXCEPTION 'billing uses the value "%": it can be renamed, but not removed', v_gone USING HINT = 'validation_failed', COLUMN = OLD.column_name;
    END IF;
    RETURN NULL;
END;
$$;
-- К концу транзакции: список значений заменяют целиком.
CREATE CONSTRAINT TRIGGER billing_values AFTER INSERT OR UPDATE OR DELETE ON crm.picklist_value DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION crm.tg_billing_values();

-- ---------------------------------------------------------------------------
-- Права: счета видит тот, кто видит квоты, строки — кто строки квот. Выставлять и отмечать оплату роли разрешают отдельно.
-- ---------------------------------------------------------------------------

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT p.role_id, o.rel, p.can_read, false, false, false, p.view_all, false
  FROM crm.object_permission p
  JOIN (VALUES ('crm.invoice'::regclass, 'crm.quote'::regclass), ('crm.payment', 'crm.quote'), ('crm.invoice_line', 'crm.quote_line')) AS o (rel, like_rel)
    ON o.like_rel = p.object_rel
ON CONFLICT DO NOTHING;

-- Суммы — тому, кто видит их в строке квоты; «не выставлять» и срок оплаты меняет администратор, пока роли не разрешат.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only AND f.object_rel <> 'crm.account'::regclass
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND (f.object_rel IN ('crm.invoice'::regclass, 'crm.invoice_line'::regclass, 'crm.payment'::regclass)
        OR (f.object_rel, f.column_name) IN (('crm.account'::regclass, 'payment_days'), ('crm.account'::regclass, 'is_billing_on_hold'),
                                             ('crm.product'::regclass, 'invoice_on'), ('crm.quote'::regclass, 'invoice_frequency'),
                                             ('crm.subscription'::regclass, 'invoice_frequency'), ('crm.order_line'::regclass, 'invoice_on')))
   AND (f.column_name NOT IN ('total', 'paid', 'balance', 'amount', 'unit_price', 'is_overdue')
        OR EXISTS (SELECT 1 FROM crm.field_permission p
                      JOIN crm.object_permission q ON q.role_id = p.role_id AND q.object_rel = p.object_rel AND q.can_read
                    WHERE p.role_id = r.id AND p.object_rel = 'crm.quote_line'::regclass AND p.column_name = 'total_price'))
ON CONFLICT DO NOTHING;
