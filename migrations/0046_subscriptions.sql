-- 0046_subscriptions.sql
-- Подписки (MC-32, docs/subscriptions.md): что клиент купил на срок или бессрочно. Создаёт и меняет их
-- принятая квота.

-- ---------------------------------------------------------------------------
-- Подписка: нынешнее состояние. Все её поля ставит принятие квоты.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.subscription () INHERITS (crm.sobject);
SELECT crm.register_object('crm.subscription', '0SB', 'Subscription', 'SUB-{000000}');

SELECT crm.add_field('crm.subscription', 'account_id',         'masterdetail', 'Account', p_parent => 'crm.account');
SELECT crm.add_field('crm.subscription', 'product_id',         'lookup',   'Product', p_parent => 'crm.product');
SELECT crm.add_field('crm.subscription', 'status',             'picklist', 'Status');
SELECT crm.add_field('crm.subscription', 'quantity',           'decimal',  'Quantity', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.subscription', 'unit_price',         'decimal',  'Net Price', p_precision => 24, p_scale => 6);
SELECT crm.add_field('crm.subscription', 'period_total',       'decimal',  'Total Per Period');
SELECT crm.add_field('crm.subscription', 'currency',           'text',     'Currency', p_length => 40);
SELECT crm.add_field('crm.subscription', 'selling_model',      'text',     'Selling Model', p_length => 40);
SELECT crm.add_field('crm.subscription', 'billing_period',     'text',     'Price Per', p_length => 40);
SELECT crm.add_field('crm.subscription', 'start_date',         'date',     'Start Date');
SELECT crm.add_field('crm.subscription', 'end_date',           'date',     'End Date');
SELECT crm.add_field('crm.subscription', 'changed_on',         'date',     'In Effect From');
SELECT crm.add_field('crm.subscription', 'cancelled_on',       'date',     'Cancelled On');
SELECT crm.add_field('crm.subscription', 'list_price',         'decimal',  'List Price at Purchase');
SELECT crm.add_field('crm.subscription', 'discount_percent',   'decimal',  'Discount (%)', p_precision => 5, p_scale => 2);
SELECT crm.add_field('crm.subscription', 'discount_amount',    'decimal',  'Discount Per Unit');
SELECT crm.add_field('crm.subscription', 'version',            'integer',  'Version');
SELECT crm.add_field('crm.subscription', 'pricebook_entry_id', 'lookup',   'Price Book Entry', p_parent => 'crm.pricebook_entry');
SELECT crm.add_field('crm.subscription', 'quote_line_id',      'lookup',   'Bought With', p_parent => 'crm.quote_line');
SELECT crm.add_field('crm.subscription', 'renewed_from_id',    'lookup',   'Renewal Of', p_parent => 'crm.subscription');

SELECT crm.set_picklist_values('crm.subscription', 'status', ARRAY['Active', 'Cancelled']);
UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.subscription'::regclass AND NOT is_system AND column_name <> 'account_id';

CREATE UNIQUE INDEX subscription_renewed_key ON crm.subscription (renewed_from_id)
    WHERE renewed_from_id IS NOT NULL AND NOT is_deleted;

COMMENT ON TABLE crm.subscription IS 'Subscription — что клиент купил на срок или бессрочно: количество, цена, даты.';

-- Подписка без квоты не знала бы, за что и сколько взято.
CREATE FUNCTION crm.tg_subscription() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF coalesce(current_setting('crm.system_update', true), '') <> 'on' THEN
        IF TG_OP = 'INSERT' THEN
            RAISE EXCEPTION 'a subscription is made by an accepted quote';
        ELSIF NEW.account_id <> OLD.account_id THEN
            RAISE EXCEPTION 'a subscription cannot be moved to another account' USING COLUMN = 'account_id';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER made_by_quote BEFORE INSERT OR UPDATE ON crm.subscription
    FOR EACH ROW EXECUTE FUNCTION crm.tg_subscription();

-- Чем подписка была после каждой квоты. Суммы — точные: по округлённой цене возврат разошёлся бы с продажей.
CREATE TABLE crm.subscription_change (
    subscription_id crm.record_id NOT NULL REFERENCES crm.subscription (id) ON DELETE CASCADE,
    version         integer NOT NULL,
    quote_line_id   crm.record_id UNIQUE,
    -- С какого дня.
    changed_on      date    NOT NULL,
    quantity        numeric NOT NULL,
    unit_price      numeric NOT NULL,
    -- Количество × цена за период, до округления.
    period_total    numeric NOT NULL,
    -- Сумма строки квоты.
    amount          numeric NOT NULL,
    PRIMARY KEY (subscription_id, version)
);
COMMENT ON TABLE crm.subscription_change IS 'История подписки: состояние после каждой принятой квоты.';

-- ---------------------------------------------------------------------------
-- Строка квоты о подписке: изменение или продление.
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.quote_line', 'subscription_id', 'lookup',   'Subscription', p_parent => 'crm.subscription');
SELECT crm.add_field('crm.quote_line', 'is_renewal',      'checkbox', 'Renewal');
SELECT crm.add_field('crm.quote_line', 'change_type',     'picklist', 'Change');
SELECT crm.add_field('crm.quote_line', 'prior_quantity',  'decimal',  'Prior Quantity', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'prior_price',     'decimal',  'Prior Net Price', p_precision => 24, p_scale => 6);
SELECT crm.add_field('crm.quote_line', 'prior_version',   'integer',  'Subscription Version');
SELECT crm.set_picklist_values('crm.quote_line', 'change_type',
    ARRAY['New', 'No change', 'Increase', 'Decrease', 'New terms', 'Cancellation', 'Renewal', 'Changed renewal']);
UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.quote_line'::regclass
   AND column_name IN ('change_type', 'prior_quantity', 'prior_price', 'prior_version');
ALTER TABLE crm.quote_line DISABLE TRIGGER USER;
UPDATE crm.quote_line SET change_type = 'New';
ALTER TABLE crm.quote_line ENABLE TRIGGER USER;

-- Ноль — отмена подписки; остальным строкам его запрещает триггер.
ALTER TABLE crm.quote_line DROP CONSTRAINT quote_line_quantity_check,
    ADD CONSTRAINT quote_line_quantity_check CHECK (quantity >= 0);
ALTER TABLE crm.opportunity_product DROP CONSTRAINT opportunity_product_quantity_check,
    ADD CONSTRAINT opportunity_product_quantity_check CHECK (quantity > 0 OR (quantity = 0 AND quote_line_id IS NOT NULL));

CREATE UNIQUE INDEX quote_line_subscription_key ON crm.quote_line (quote_id, subscription_id)
    WHERE subscription_id IS NOT NULL AND NOT is_deleted;

ALTER TABLE crm.quote_line_pricing ADD COLUMN period_total numeric;
COMMENT ON COLUMN crm.quote_line_pricing.period_total IS 'Количество × цена за период, до округления: с этой суммой подписка уходит в расчёт изменений.';

SELECT crm.add_field('crm.quote', 'accepted_date', 'datetime', 'Accepted On');
UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.quote'::regclass AND column_name = 'accepted_date';

-- Статус квоты, который значит «клиент согласился», отмечает администратор.
ALTER TABLE crm.picklist_value ADD COLUMN is_accepted boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT picklist_value_accepted_check
        CHECK (NOT is_accepted OR (object_rel = 'crm.quote'::regclass AND column_name = 'status'));
UPDATE crm.picklist_value SET is_accepted = true
 WHERE object_rel = 'crm.quote'::regclass AND column_name = 'status' AND value = 'Accepted';

-- ---------------------------------------------------------------------------
-- Даты, срок и вид строки. Одни и те же функции у триггера и у расчёта цены.
-- ---------------------------------------------------------------------------

-- Что строка делает с подпиской.
CREATE FUNCTION crm.line_change(s crm.subscription, p_renewal boolean, p_quantity numeric, p_percent numeric, p_amount numeric)
RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN s.id IS NULL THEN 'New'
                WHEN p_renewal THEN CASE WHEN p_quantity = s.quantity AND same THEN 'Renewal' ELSE 'Changed renewal' END
                WHEN p_quantity = 0 THEN 'Cancellation'
                WHEN p_quantity > s.quantity THEN 'Increase'
                WHEN p_quantity < s.quantity THEN 'Decrease'
                WHEN same THEN 'No change'
                ELSE 'New terms' END
      FROM (SELECT ROW(nullif(p_percent, 0), nullif(p_amount, 0))
                   IS NOT DISTINCT FROM ROW(nullif(s.discount_percent, 0), nullif(s.discount_amount, 0))) AS x (same)
$$;

-- Изменение подписки кончается вместе с ней; продление начинается на следующий день после её конца.
CREATE FUNCTION crm.line_dates(p_model text, p_term bigint, p_start date, p_end date, p_old_term bigint, p_old_end date,
                               s crm.subscription, p_renewal boolean,
                               OUT term bigint, OUT start_date date, OUT end_date date)
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN s.id IS NULL OR p_renewal THEN t.term END,
           coalesce(p_start, CASE WHEN s.id IS NULL THEN NULL WHEN p_renewal THEN s.end_date + 1
                                  ELSE greatest(crm.local_date(now()), s.changed_on) END),
           CASE WHEN s.id IS NULL OR p_renewal THEN t.end_date ELSE s.end_date END
      FROM crm.line_term(p_model, p_term, p_end, p_old_term, p_old_end) t
$$;

-- Сколько периодов подписки осталось с p_from. Отсчёт от её начала, поэтому прошедшее и оставшееся всегда
-- складываются в целый срок. Бессрочную считают за один период.
CREATE FUNCTION crm.subscription_periods(s crm.subscription, p_from date) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN s.end_date IS NULL THEN 1
                ELSE coalesce(crm.periods_between(s.start_date, s.end_date, s.billing_period)
                              - crm.periods_between(s.start_date, p_from - 1, s.billing_period), 0) END
$$;

-- 0044 + изменение подписки: у него срок — остаток.
CREATE FUNCTION crm.line_periods(p_model text, p_period text, p_term bigint, p_start date, p_end date,
                                 p_subscription text, p_renewal boolean) RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_subscription IS NULL OR p_renewal
                THEN crm.line_periods(p_model, p_period, p_term, p_start, p_end)
                ELSE (SELECT crm.subscription_periods(s, p_start) FROM crm.subscription s WHERE s.id = p_subscription) END
$$;

-- Срок для порогов правил, в периодах: у изменения — весь срок подписки, а не остаток. Скидка за три года или за сумму
-- не пропадает оттого, что подписка подходит к концу.
CREATE FUNCTION crm.line_whole_periods(p_model text, p_period text, p_term bigint, p_start date, p_end date,
                                       p_subscription text, p_renewal boolean) RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_subscription IS NULL OR p_renewal
                THEN crm.line_periods(p_model, p_period, p_term, p_start, p_end)
                ELSE (SELECT crm.subscription_periods(s, s.start_date) FROM crm.subscription s WHERE s.id = p_subscription) END
$$;

CREATE FUNCTION crm.line_months(p_model text, p_period text, p_term bigint, p_start date, p_end date,
                                p_subscription text, p_renewal boolean) RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_model IS DISTINCT FROM 'Term' THEN 0
                ELSE crm.period_months(p_period)
                     * crm.line_whole_periods(p_model, p_period, p_term, p_start, p_end, p_subscription, p_renewal) END
$$;

-- Точная сумма подписки за период и что вернуть, если отменить её с p_from: использованное минус всё проданное.
-- Остатком, а не долей: полная отмена возвращает ровно то, что взяли. Каждая продажа оплачивает срок от своей даты до
-- конца подписки, и использована та её часть, что прошла. Считают от самой продажи: процедура могла взять неполный
-- период как целый или один период за весь срок. Где округлили только итог, берут его точное значение.
CREATE FUNCTION crm.subscription_state(s crm.subscription, p_from date, OUT period_total numeric, OUT refund numeric)
LANGUAGE sql STABLE AS $$
    SELECT (array_agg(c.period_total ORDER BY c.version DESC))[1],
           CASE WHEN s.end_date IS NULL THEN -round((array_agg(c.period_total ORDER BY c.version DESC))[1], 2)
                ELSE round(sum(CASE WHEN c.amount = round(c.added * c.periods, 2) THEN c.added * c.periods ELSE c.amount END
                               * (c.periods - crm.subscription_periods(s, p_from)) / nullif(c.periods, 0)), 2) - sum(c.amount) END
      FROM (SELECT x.*, x.period_total - lag(x.period_total, 1, 0) OVER (ORDER BY x.version) AS added,
                   crm.subscription_periods(s, x.changed_on) AS periods
              FROM crm.subscription_change x WHERE x.subscription_id = s.id) c
$$;

-- Почему строке нельзя менять или продлевать подписку в её нынешнем состоянии; NULL — можно.
-- p_prior — prior_version строки: у строки о подписке он есть всегда, поэтому без самой подписки выдаёт, что её
-- удалили окончательно. Иначе изменение стало бы новой продажей.
CREATE FUNCTION crm.subscription_refusal(s crm.subscription, p_start date, p_renewal boolean, p_prior bigint,
                                         OUT field text, OUT message text)
LANGUAGE sql IMMUTABLE AS $$
    SELECT x.field, x.message
      FROM (VALUES
            (s.id IS NULL AND p_prior IS NOT NULL, NULL, 'the subscription of this line was deleted: remove this line'),
            (s.is_deleted OR s.status = 'Cancelled', 'subscription_id',
             format('subscription %s is cancelled: remove this line', s.name)),
            (s.id IS NOT NULL AND p_renewal AND s.end_date IS NULL, 'is_renewal',
             format('subscription %s has no end and needs no renewal', s.name)),
            (p_renewal AND p_start <= s.end_date, 'start_date',
             format('subscription %s runs until %s: the renewal must start later', s.name, s.end_date)),
            -- Задним числом клиенту вернули бы и то, чего он ещё не покупал.
            (NOT p_renewal AND p_start < s.changed_on, 'start_date',
             format('subscription %s is in effect from %s: choose that day or a later one', s.name, s.changed_on)),
            (NOT p_renewal AND p_start > s.end_date, 'start_date',
             format('subscription %s ended on %s: renew it instead', s.name, s.end_date))) AS x (wrong, field, message)
     WHERE x.wrong LIMIT 1
$$;

CREATE FUNCTION crm.check_subscription_line(l crm.quote_line, q crm.quote, s crm.subscription) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_entry   crm.pricebook_entry;
    v_refusal record;
BEGIN
    SELECT * INTO v_entry FROM crm.pricebook_entry WHERE id = l.pricebook_entry_id;
    SELECT * INTO v_refusal FROM crm.subscription_refusal(s, l.start_date, l.is_renewal, NULL);
    IF q.account_id IS DISTINCT FROM s.account_id::text THEN
        RAISE EXCEPTION 'subscription % belongs to another account', s.name USING COLUMN = 'subscription_id', HINT = 'validation_failed';
    ELSIF ROW(v_entry.product_id::text, v_entry.selling_model, v_entry.billing_period, q.currency)
          IS DISTINCT FROM ROW(s.product_id::text, s.selling_model, s.billing_period, s.currency) THEN
        RAISE EXCEPTION 'the price must have the same product, selling model, billing period and currency as subscription %', s.name
            USING COLUMN = 'pricebook_entry_id', HINT = 'validation_failed';
    ELSIF EXISTS (SELECT 1 FROM crm.quote_line
                   WHERE quote_id = l.quote_id AND subscription_id = s.id AND id <> l.id AND NOT is_deleted) THEN
        RAISE EXCEPTION 'subscription % is already in this quote', s.name USING COLUMN = 'subscription_id', HINT = 'validation_failed';
    ELSIF v_refusal.message IS NOT NULL THEN
        RAISE EXCEPTION '%', v_refusal.message USING COLUMN = v_refusal.field, HINT = 'validation_failed';
    END IF;
END;
$$;

-- 0044 + подписки и принятая квота.
CREATE OR REPLACE FUNCTION crm.tg_quote_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_entry crm.pricebook_entry;
    v_quote crm.quote;
    v_sub   crm.subscription;
    v_with_quote boolean := false;
BEGIN
    -- Подписку удалили окончательно: ссылку на неё очищает сама база (crm.clear_lookups).
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 AND NEW.subscription_id IS NULL AND OLD.subscription_id IS NOT NULL THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.quote_id <> OLD.quote_id THEN
        RAISE EXCEPTION 'a line cannot be moved to another quote' USING COLUMN = 'quote_id';
    END IF;
    SELECT * INTO v_quote FROM crm.quote WHERE id = NEW.quote_id;
    -- Возвращается вместе со своей квотой, а не сама по себе.
    IF TG_OP = 'UPDATE' AND OLD.is_deleted AND NOT NEW.is_deleted THEN
        v_with_quote := EXISTS (SELECT 1 FROM crm.cascade_delete WHERE record_id = NEW.id AND master_id = NEW.quote_id);
    END IF;
    -- На строках принятой квоты держатся подписки. Удаление и возврат вместе с самой квотой им не мешают.
    IF v_quote.accepted_date IS NOT NULL AND NOT v_quote.is_deleted
       AND (TG_OP = 'INSERT' OR (NEW.is_deleted <> OLD.is_deleted AND NOT v_with_quote)
            OR ROW(NEW.pricebook_entry_id, NEW.subscription_id, NEW.is_renewal, NEW.quantity, NEW.term, NEW.start_date, NEW.end_date,
                   NEW.discount_percent, NEW.discount_amount, NEW.list_price, NEW.unit_price, NEW.total_price)
               IS DISTINCT FROM
               ROW(OLD.pricebook_entry_id, OLD.subscription_id, OLD.is_renewal, OLD.quantity, OLD.term, OLD.start_date, OLD.end_date,
                   OLD.discount_percent, OLD.discount_amount, OLD.list_price, OLD.unit_price, OLD.total_price)) THEN
        RAISE EXCEPTION 'this quote is accepted, and its lines cannot change: make a new quote instead'
            USING HINT = 'quote_accepted';
    END IF;
    IF TG_OP = 'UPDATE' AND ROW(NEW.subscription_id, NEW.is_renewal) IS DISTINCT FROM ROW(OLD.subscription_id, OLD.is_renewal) THEN
        RAISE EXCEPTION 'the subscription of a line cannot be changed: add another line'
            USING COLUMN = 'subscription_id', HINT = 'validation_failed';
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
    SELECT * INTO v_sub FROM crm.subscription WHERE id = NEW.subscription_id;
    -- Строка об удалённой подписке хранит даты, какие были.
    IF NEW.subscription_id IS NOT NULL OR NEW.prior_version IS NULL THEN
        SELECT t.term, t.start_date, t.end_date INTO NEW.term, NEW.start_date, NEW.end_date
          FROM crm.line_dates(NEW.selling_model, NEW.term, NEW.start_date, NEW.end_date, OLD.term, OLD.end_date,
                              v_sub, NEW.is_renewal) t;
    END IF;
    -- Подписку проверяют, когда строку пишут по существу; правка описания о ней не спрашивает, а квоту возвращают из
    -- корзины и тогда, когда подписка с тех пор изменилась: принять такую не дадут.
    IF v_sub.id IS NOT NULL AND NOT NEW.is_deleted
       AND (TG_OP = 'INSERT' OR (OLD.is_deleted AND NOT v_with_quote)
            OR ROW(NEW.pricebook_entry_id, NEW.quantity, NEW.start_date, NEW.end_date)
               IS DISTINCT FROM ROW(OLD.pricebook_entry_id, OLD.quantity, OLD.start_date, OLD.end_date)) THEN
        PERFORM crm.check_subscription_line(NEW, v_quote, v_sub);
    END IF;
    -- Записанный ноль не трогаем: подписку отмены могли удалить окончательно, а квоту всё ещё удаляют и возвращают.
    IF NEW.quantity = 0 AND (v_sub.id IS NULL OR NEW.is_renewal) AND (TG_OP = 'INSERT' OR OLD.quantity <> 0) THEN
        RAISE EXCEPTION 'the quantity must be more than zero' USING COLUMN = 'quantity', HINT = 'validation_failed';
    END IF;
    IF NEW.end_date IS NOT NULL AND NEW.start_date IS NULL THEN
        RAISE EXCEPTION 'a line with an end date needs a start date' USING COLUMN = 'start_date', HINT = 'validation_failed';
    ELSIF NEW.end_date < NEW.start_date THEN
        RAISE EXCEPTION 'the line ends before it starts' USING COLUMN = 'end_date', HINT = 'validation_failed';
    END IF;
    IF TG_OP = 'INSERT' THEN
        NEW.sort_order := coalesce(NEW.sort_order,
            (SELECT max(sort_order) FROM crm.quote_line WHERE quote_id = NEW.quote_id AND NOT is_deleted) + 1, 1);
    END IF;
    RETURN NEW;
END;
$$;

-- 0041 + принятая квота: её строку не удалить окончательно в обход квоты, пока та лежит в корзине.
CREATE OR REPLACE FUNCTION crm.tg_quote_line_purge() RETURNS trigger
LANGUAGE plpgsql
SET crm.quote_sync = 'on'
AS $$
BEGIN
    IF OLD.is_deleted THEN
        IF pg_trigger_depth() = 1
           AND EXISTS (SELECT 1 FROM crm.quote WHERE id = OLD.quote_id AND accepted_date IS NOT NULL)
           AND EXISTS (SELECT 1 FROM crm.cascade_delete WHERE record_id = OLD.id AND master_id = OLD.quote_id) THEN
            RAISE EXCEPTION 'the quote of this line is accepted: delete the quote itself' USING HINT = 'quote_accepted';
        END IF;
        UPDATE crm.opportunity_product SET is_deleted = true WHERE quote_line_id = OLD.id AND NOT is_deleted;
        DELETE FROM crm.opportunity_product WHERE quote_line_id = OLD.id;
    END IF;
    RETURN OLD;
END;
$$;

-- Принятую квоту не вернуть, а клиента не сменить, пока в квоте есть строки о его подписках.
CREATE FUNCTION crm.tg_quote_accepted() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Клиента удалили окончательно: ссылку на него очищает сама база.
    IF pg_trigger_depth() > 1 AND NEW.account_id IS NULL AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;
    END IF;
    IF OLD.accepted_date IS NOT NULL
       AND ROW(NEW.status, NEW.account_id) IS DISTINCT FROM ROW(OLD.status, OLD.account_id) THEN
        RAISE EXCEPTION 'this quote is accepted and has changed the subscriptions of its account: make a new quote instead'
            USING HINT = 'quote_accepted', COLUMN = CASE WHEN NEW.status IS DISTINCT FROM OLD.status THEN 'status' ELSE 'account_id' END;
    ELSIF NEW.account_id IS DISTINCT FROM OLD.account_id
          AND EXISTS (SELECT 1 FROM crm.quote_line WHERE quote_id = NEW.id AND subscription_id IS NOT NULL AND NOT is_deleted) THEN
        RAISE EXCEPTION 'the account cannot be changed while the quote has lines about its subscriptions'
            USING COLUMN = 'account_id', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER quote_accepted BEFORE UPDATE ON crm.quote
    FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_accepted();

-- 0045 + подписка.
CREATE OR REPLACE FUNCTION crm.save_line_prices(p_prices jsonb) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    UPDATE crm.quote_line l
       SET list_price = x.list_price, contracted_price = x.contracted_price, unit_price = x.unit_price,
           total_price = x.total_price, change_type = x.change_type, prior_quantity = x.prior_quantity,
           prior_price = x.prior_price, prior_version = x.prior_version
      FROM jsonb_to_recordset(p_prices)
           AS x (id text, list_price numeric, contracted_price numeric, unit_price numeric, total_price numeric,
                 change_type text, prior_quantity numeric, prior_price numeric, prior_version bigint)
     WHERE l.id = x.id
       AND ROW(l.list_price, l.contracted_price, l.unit_price, l.total_price, l.change_type, l.prior_quantity, l.prior_price,
               l.prior_version)
           IS DISTINCT FROM ROW(x.list_price, x.contracted_price, x.unit_price, x.total_price, x.change_type, x.prior_quantity,
                                x.prior_price, x.prior_version);
    PERFORM crm.save_line_steps(p_prices);
END;
$$;

-- p_steps: [{"id", "steps", "period_total"}, …]
CREATE FUNCTION crm.save_line_steps(p_steps jsonb) RETURNS void
LANGUAGE sql AS $$
    INSERT INTO crm.quote_line_pricing (line_id, steps, period_total)
    SELECT x.id, x.steps, x.period_total FROM jsonb_to_recordset(p_steps) AS x (id text, steps jsonb, period_total numeric)
        ON CONFLICT (line_id) DO UPDATE SET steps = excluded.steps, period_total = excluded.period_total
$$;

-- ---------------------------------------------------------------------------
-- Принятие квоты.
-- ---------------------------------------------------------------------------

-- Ждёт ли квота, чтобы её приняли: основная, статус значит «принята», а подписок по ней ещё нет.
CREATE FUNCTION crm.awaits_acceptance(q crm.quote) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT q.is_primary AND NOT q.is_deleted AND q.accepted_date IS NULL
       AND EXISTS (SELECT 1 FROM crm.picklist_value v
                    WHERE v.object_rel = 'crm.quote'::regclass AND v.column_name = 'status' AND v.value = q.status AND v.is_accepted)
       AND EXISTS (SELECT 1 FROM crm.quote_line l WHERE l.quote_id = q.id AND NOT l.is_deleted)
$$;

-- Создаёт и меняет подписки по строкам квоты. Цены — те, что в строках: их уже видел клиент.
CREATE FUNCTION crm.accept_quote(p_quote text) RETURNS void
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
BEGIN
    SELECT * INTO q FROM crm.quote WHERE id = p_quote FOR NO KEY UPDATE;
    -- Другая квота могла изменить ту же подписку: по очереди и всегда в одном порядке.
    PERFORM 1 FROM crm.subscription
      WHERE id IN (SELECT subscription_id FROM crm.quote_line WHERE quote_id = p_quote AND NOT is_deleted)
      ORDER BY id FOR NO KEY UPDATE;
    FOR l IN SELECT x.*, coalesce(p.period_total, x.quantity * x.unit_price) AS exact_total
               FROM crm.quote_line x LEFT JOIN crm.quote_line_pricing p ON p.line_id = x.id
              WHERE x.quote_id = p_quote AND NOT x.is_deleted AND x.selling_model <> 'One-time'
              ORDER BY x.sort_order, x.id
    LOOP
        SELECT * INTO s FROM crm.subscription WHERE id = l.subscription_id;
        SELECT message INTO v_wrong FROM crm.subscription_refusal(s, l.start_date, l.is_renewal, l.prior_version);
        IF v_wrong IS NOT NULL THEN
            RAISE EXCEPTION 'line %: %', l.name, v_wrong USING HINT = 'subscription_changed';
        ELSIF s.version IS DISTINCT FROM l.prior_version THEN
            RAISE EXCEPTION 'line %: subscription % has changed since the quote was made: update the prices of the quote first',
                l.name, s.name USING HINT = 'subscription_changed';
        END IF;
        IF q.account_id IS NULL THEN
            RAISE EXCEPTION 'choose the account of the quote: its subscriptions belong to it'
                USING COLUMN = 'account_id', HINT = 'validation_failed';
        END IF;
        IF s.id IS NOT NULL AND NOT l.is_renewal THEN
            CONTINUE WHEN l.change_type = 'No change';
            UPDATE crm.subscription
               SET quantity = l.quantity, unit_price = l.unit_price, period_total = round(l.exact_total, 2),
                   discount_percent = l.discount_percent, discount_amount = l.discount_amount,
                   changed_on = l.start_date, version = s.version + 1, pricebook_entry_id = l.pricebook_entry_id,
                   status = CASE WHEN l.quantity = 0 THEN 'Cancelled' ELSE 'Active' END,
                   cancelled_on = CASE WHEN l.quantity = 0 THEN l.start_date END
             WHERE id = s.id;
            v_id := s.id;
            v_start := l.start_date;
        ELSE
            IF s.id IS NOT NULL AND EXISTS (SELECT 1 FROM crm.subscription WHERE renewed_from_id = s.id AND NOT is_deleted) THEN
                RAISE EXCEPTION 'line %: subscription % is already renewed', l.name, s.name USING HINT = 'subscription_changed';
            END IF;
            v_start := coalesce(l.start_date, crm.local_date(now()));
            v_end := CASE WHEN l.selling_model = 'Term'
                          THEN coalesce(l.end_date, crm.add_periods(v_start, l.term::integer, l.billing_period) - 1) END;
            INSERT INTO crm.subscription
                   (account_id, product_id, status, quantity, unit_price, period_total, currency, selling_model, billing_period,
                    start_date, end_date, changed_on, list_price, discount_percent, discount_amount, version,
                    pricebook_entry_id, quote_line_id, renewed_from_id)
            VALUES (q.account_id, l.product_id, 'Active', l.quantity, l.unit_price, round(l.exact_total, 2), q.currency,
                    l.selling_model, l.billing_period, v_start, v_end, v_start, l.list_price, l.discount_percent,
                    l.discount_amount, 1, l.pricebook_entry_id, l.id, s.id)
            RETURNING id INTO v_id;
        END IF;
        INSERT INTO crm.subscription_change
               (subscription_id, version, quote_line_id, changed_on, quantity, unit_price, period_total, amount)
        VALUES (v_id, CASE WHEN s.id IS NULL OR l.is_renewal THEN 1 ELSE s.version + 1 END, l.id, v_start, l.quantity,
                l.unit_price, l.exact_total, l.total_price);
    END LOOP;
    UPDATE crm.quote SET accepted_date = now() WHERE id = p_quote;
END;
$$;

UPDATE crm.price_procedure
   SET steps = '[{"kind": "price", "from": ["contracted", "list"]}, {"kind": "rules"}, {"kind": "manual_discount"},
                 {"kind": "amendment", "mode": "replace"}, {"kind": "term"}]'
 WHERE is_standard;

-- ---------------------------------------------------------------------------
-- Права. Подписки видит тот, кто видит квоты; меняет их только принятая квота.
-- ---------------------------------------------------------------------------

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT role_id, 'crm.subscription'::regclass, can_read, false, can_edit, false, view_all, false
  FROM crm.object_permission WHERE object_rel = 'crm.quote'::regclass
ON CONFLICT DO NOTHING;

-- Цены — тому, кто видит их в строке квоты.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND (f.object_rel = 'crm.subscription'::regclass
        OR (f.object_rel = 'crm.quote'::regclass AND f.column_name = 'accepted_date')
        OR (f.object_rel = 'crm.quote_line'::regclass
            AND f.column_name IN ('subscription_id', 'is_renewal', 'change_type', 'prior_quantity', 'prior_price', 'prior_version')))
   AND (f.column_name NOT IN ('unit_price', 'period_total', 'list_price', 'discount_percent', 'discount_amount', 'prior_price')
        OR EXISTS (SELECT 1 FROM crm.field_permission p
                    WHERE p.role_id = r.id AND p.object_rel = 'crm.quote_line'::regclass
                      AND p.column_name = CASE f.column_name WHEN 'prior_price' THEN 'unit_price'
                                                             WHEN 'period_total' THEN 'total_price' ELSE f.column_name END))
ON CONFLICT DO NOTHING;
