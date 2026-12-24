-- 0074_orders.sql
-- Заказы (MC-48, docs/orders.md): что надо исполнить по принятой квоте. Заказ и его строки создаёт само принятие
-- (crm.accept_with_order), подписки — по-прежнему crm.accept_quote.

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(n, ', ') INTO v_taken
      FROM unnest(ARRAY['sales_order', 'order_line', 'product_plan']) n WHERE to_regclass('crm.' || n) IS NOT NULL;
    SELECT concat_ws(', ', v_taken, string_agg(format('%s.%s', c.relname, a.attname), ', ')) INTO v_taken
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
     WHERE a.attrelid IN ('crm.task'::regclass, 'crm.event'::regclass) AND a.attname IN ('sales_order_id', 'order_line_id') AND NOT a.attisdropped
       AND NOT (a.attrelid = 'crm.event'::regclass AND a.attname = 'order_line_id');
    IF v_taken <> '' THEN
        RAISE EXCEPTION 'orders need names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Объекты
-- ---------------------------------------------------------------------------

CREATE TABLE crm.sales_order () INHERITS (crm.sobject);
SELECT crm.register_object('crm.sales_order', '0SO', 'Order', 'ORD-{000000}');
SELECT crm.add_owner_field('crm.sales_order', 'Owner');
SELECT crm.add_field('crm.sales_order', 'account_id',     'lookup',   'Account',     p_parent => 'crm.account');
SELECT crm.add_field('crm.sales_order', 'opportunity_id', 'lookup',   'Opportunity', p_parent => 'crm.opportunity');
SELECT crm.add_field('crm.sales_order', 'quote_id',       'lookup',   'Quote',       p_parent => 'crm.quote');
SELECT crm.add_field('crm.sales_order', 'status',         'picklist', 'Status');
SELECT crm.add_field('crm.sales_order', 'order_date',     'date',     'Order Date');
SELECT crm.add_field('crm.sales_order', 'due_date',       'date',     'Due Date');
SELECT crm.add_field('crm.sales_order', 'completed_on',   'date',     'Completed On');
SELECT crm.add_field('crm.sales_order', 'currency',       'text',     'Currency', p_length => 40);
SELECT crm.add_field('crm.sales_order', 'description',    'textarea', 'Description');
SELECT crm.set_picklist_values('crm.sales_order', 'status', ARRAY['Not started', 'In progress', 'Completed', 'Cancelled'], 'Not started');
SELECT crm.set_sharing('crm.sales_order', 'related');
CREATE UNIQUE INDEX sales_order_quote_key ON crm.sales_order (quote_id) WHERE quote_id IS NOT NULL AND NOT is_deleted;
COMMENT ON TABLE crm.sales_order IS 'Order — что надо исполнить по принятой квоте. Состояние складывается из строк.';

CREATE TABLE crm.order_line () INHERITS (crm.sobject);
SELECT crm.register_object('crm.order_line', '0OL', 'Order Line', 'OL-{000000}');
SELECT crm.add_field('crm.order_line', 'sales_order_id',     'masterdetail', 'Order', p_parent => 'crm.sales_order');
SELECT crm.add_field('crm.order_line', 'product_id',         'lookup',   'Product', p_parent => 'crm.product');
SELECT crm.add_field('crm.order_line', 'action',             'picklist', 'Action');
SELECT crm.add_field('crm.order_line', 'quantity',           'decimal',  'Quantity to Fulfil', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.order_line', 'fulfilled_quantity', 'decimal',  'Fulfilled', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.order_line', 'status',             'picklist', 'Status');
SELECT crm.add_field('crm.order_line', 'completed_on',       'date',     'Completed On');
SELECT crm.add_field('crm.order_line', 'sold_quantity',      'decimal',  'Quantity Sold', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.order_line', 'prior_quantity',     'decimal',  'Quantity Before', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.order_line', 'total_price',        'decimal',  'Total', p_precision => 24, p_scale => 2);
SELECT crm.add_field('crm.order_line', 'start_date',         'date',     'Start Date');
SELECT crm.add_field('crm.order_line', 'end_date',           'date',     'End Date');
SELECT crm.add_field('crm.order_line', 'quote_line_id',      'lookup',   'Quote Line', p_parent => 'crm.quote_line');
SELECT crm.add_field('crm.order_line', 'quote_group_id',     'lookup',   'Group', p_parent => 'crm.quote_group');
SELECT crm.add_field('crm.order_line', 'subscription_id',    'lookup',   'Subscription', p_parent => 'crm.subscription');
SELECT crm.add_field('crm.order_line', 'parent_line_id',     'lookup',   'Part Of', p_parent => 'crm.order_line');
SELECT crm.add_field('crm.order_line', 'sort_order',         'integer',  'Sort Order');
SELECT crm.add_field('crm.order_line', 'description',        'textarea', 'Description');
-- Add — поставить, Remove — убрать, Change — переделать: другие характеристики. None — только деньги или срок.
SELECT crm.set_picklist_values('crm.order_line', 'action', ARRAY['Add', 'Remove', 'Change', 'None']);
SELECT crm.set_picklist_values('crm.order_line', 'status', ARRAY['Not started', 'In progress', 'Completed', 'Cancelled'], 'Not started');
ALTER TABLE crm.order_line
    ALTER COLUMN fulfilled_quantity SET DEFAULT 0,
    ADD CONSTRAINT order_line_quantity_check CHECK (quantity >= 0);
COMMENT ON TABLE crm.order_line IS 'Order Line — что сделать по строке квоты и сколько уже сделано.';

SELECT crm.add_rollup('crm.sales_order', 'total', 'Total', 'crm.order_line', 'sum', 'total_price', 'sales_order_id');

UPDATE crm.field SET is_read_only = true
 WHERE NOT is_system
   AND ((object_rel = 'crm.sales_order'::regclass AND column_name NOT IN ('owner_id', 'due_date', 'description'))
     OR (object_rel = 'crm.order_line'::regclass AND column_name NOT IN ('sales_order_id', 'status', 'fulfilled_quantity', 'description')));

-- Задачи по заказу. Поле — и у строки: план действий начинают у неё.
SELECT crm.add_field('crm.task',  'sales_order_id', 'lookup', 'Order',      p_parent => 'crm.sales_order');
SELECT crm.add_field('crm.task',  'order_line_id',  'lookup', 'Order Line', p_parent => 'crm.order_line');
SELECT crm.add_field('crm.event', 'sales_order_id', 'lookup', 'Order',      p_parent => 'crm.sales_order');

-- ---------------------------------------------------------------------------
-- Состояние строки и заказа
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.is_system_update() RETURNS boolean
LANGUAGE sql STABLE AS $$ SELECT coalesce(current_setting('crm.system_update', true), '') = 'on' $$;

-- Состояние и сделанное количество идут вместе: меняют одно — второе следует за ним.
CREATE FUNCTION crm.tg_order_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_status_moved boolean;
    v_done_moved   boolean;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NOT crm.is_system_update() THEN
            RAISE EXCEPTION 'the lines of an order come from the accepted quote' USING HINT = 'validation_failed';
        END IF;
        NEW.status := CASE WHEN NEW.quantity = 0 THEN 'Completed' ELSE 'Not started' END;
        NEW.fulfilled_quantity := 0;
    ELSE
        IF NEW.sales_order_id <> OLD.sales_order_id THEN
            RAISE EXCEPTION 'an order line cannot be moved to another order' USING COLUMN = 'sales_order_id', HINT = 'validation_failed';
        END IF;
        IF NEW.is_deleted AND NOT OLD.is_deleted
           AND NOT EXISTS (SELECT 1 FROM crm.sales_order WHERE id = NEW.sales_order_id AND is_deleted) THEN
            RAISE EXCEPTION 'an order line is not deleted alone: cancel it instead' USING HINT = 'validation_failed';
        END IF;
        NEW.fulfilled_quantity := coalesce(NEW.fulfilled_quantity, 0);
        v_status_moved := NEW.status IS DISTINCT FROM OLD.status;
        v_done_moved := NEW.fulfilled_quantity <> OLD.fulfilled_quantity;
        IF NEW.status IS NULL THEN
            RAISE EXCEPTION 'choose the status of the line' USING COLUMN = 'status', HINT = 'validation_failed';
        ELSIF NEW.fulfilled_quantity < 0 OR NEW.fulfilled_quantity > NEW.quantity THEN
            RAISE EXCEPTION 'the fulfilled quantity must be from 0 to %', trim_scale(NEW.quantity)
                USING COLUMN = 'fulfilled_quantity', HINT = 'validation_failed';
        ELSIF NEW.quantity = 0 AND NEW.status NOT IN ('Completed', 'Cancelled') THEN
            RAISE EXCEPTION 'there is nothing to fulfil in this line: it changes only the price or the term'
                USING COLUMN = 'status', HINT = 'validation_failed';
        ELSIF v_status_moved AND NEW.status = 'Completed' THEN
            IF v_done_moved AND NEW.fulfilled_quantity < NEW.quantity THEN
                RAISE EXCEPTION 'a completed line is fulfilled whole: all %', trim_scale(NEW.quantity)
                    USING COLUMN = 'fulfilled_quantity', HINT = 'validation_failed';
            END IF;
            NEW.fulfilled_quantity := NEW.quantity;
        ELSIF v_status_moved AND NEW.status = 'Not started' THEN
            IF v_done_moved AND NEW.fulfilled_quantity > 0 THEN
                RAISE EXCEPTION 'a line that is not started has nothing fulfilled'
                    USING COLUMN = 'fulfilled_quantity', HINT = 'validation_failed';
            END IF;
            NEW.fulfilled_quantity := 0;
        ELSIF v_status_moved AND NEW.status <> 'Cancelled' AND NEW.fulfilled_quantity = NEW.quantity THEN
            IF v_done_moved THEN
                RAISE EXCEPTION 'a line fulfilled whole is completed' USING COLUMN = 'status', HINT = 'validation_failed';
            END IF;
            -- Работу вернули, а сколько осталось от сделанного, не сказали.
            NEW.fulfilled_quantity := 0;
        ELSIF v_done_moved AND NOT v_status_moved AND NEW.quantity > 0 THEN
            NEW.status := CASE WHEN NEW.fulfilled_quantity = NEW.quantity THEN 'Completed'
                               WHEN OLD.status = 'Completed' AND NEW.fulfilled_quantity = 0 THEN 'Not started'
                               WHEN OLD.status IN ('Not started', 'Completed', 'Cancelled') AND NEW.fulfilled_quantity > 0 THEN 'In progress'
                               ELSE OLD.status END;
        END IF;
    END IF;
    NEW.completed_on := CASE WHEN NEW.status <> 'Completed' THEN NULL
                             WHEN TG_OP = 'UPDATE' AND OLD.status = 'Completed' THEN OLD.completed_on
                             ELSE crm.local_date(now()) END;
    RETURN NEW;
END;
$$;

CREATE TRIGGER order_line BEFORE INSERT OR UPDATE ON crm.order_line FOR EACH ROW EXECUTE FUNCTION crm.tg_order_line();

-- Состояние заказа. Строки, в которых нечего исполнять, о ходе работ не говорят.
CREATE FUNCTION crm.settle_order(p_order text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_status text;
    v_prior  text := coalesce(current_setting('crm.system_update', true), '');
BEGIN
    -- Сначала заказ, потом его строки отдельным оператором: два одновременных завершения увидят друг друга.
    PERFORM 1 FROM crm.sales_order WHERE id = p_order FOR NO KEY UPDATE;
    SELECT CASE WHEN count(*) = 0 THEN 'Completed'
                WHEN bool_and(status = 'Cancelled') THEN 'Cancelled'
                WHEN bool_and(status IN ('Completed', 'Cancelled')) THEN 'Completed'
                WHEN bool_or(status NOT IN ('Not started', 'Cancelled') OR fulfilled_quantity > 0) THEN 'In progress'
                ELSE 'Not started' END
      INTO v_status
      FROM crm.order_line WHERE sales_order_id = p_order AND NOT is_deleted AND quantity > 0;
    PERFORM set_config('crm.system_update', 'on', true);
    UPDATE crm.sales_order
       SET status = v_status, completed_on = CASE WHEN v_status = 'Completed' THEN crm.local_date(now()) END
     WHERE id = p_order AND status IS DISTINCT FROM v_status;
    PERFORM set_config('crm.system_update', v_prior, true);
END;
$$;

CREATE FUNCTION crm.tg_order_line_settle() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_order text;
BEGIN
    FOR v_order IN SELECT DISTINCT n.sales_order_id FROM changed n JOIN previous o ON o.id = n.id
                    WHERE (n.status, n.fulfilled_quantity) IS DISTINCT FROM (o.status, o.fulfilled_quantity) AND NOT n.is_deleted
                    ORDER BY 1 LOOP
        PERFORM crm.settle_order(v_order);
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER order_line_settle AFTER UPDATE ON crm.order_line
    REFERENCING OLD TABLE AS previous NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_order_line_settle();

-- Окончательно строка удаляется только вместе с заказом. Имя — раньше `_recycle_bin`.
CREATE FUNCTION crm.tg_order_line_purge() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.sales_order_id::text <> ALL (string_to_array(coalesce(current_setting('crm.purging', true), ''), ',')) THEN
        RAISE EXCEPTION 'an order line is not deleted alone: restore the order and cancel the line instead' USING HINT = 'validation_failed';
    END IF;
    RETURN OLD;
END;
$$;

CREATE TRIGGER _order_line_purge BEFORE DELETE ON crm.order_line FOR EACH ROW EXECUTE FUNCTION crm.tg_order_line_purge();

CREATE FUNCTION crm.tg_sales_order() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT crm.is_system_update() THEN
        RAISE EXCEPTION 'an order is made by an accepted quote' USING HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER made_by_quote BEFORE INSERT ON crm.sales_order FOR EACH ROW EXECUTE FUNCTION crm.tg_sales_order();

-- Отменённой строке задачи её планов не нужны: их остановит сервер.
CREATE FUNCTION crm.tg_order_line_cancelled() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('crm_action_plans', '');
    RETURN NULL;
END;
$$;

CREATE TRIGGER order_line_cancelled AFTER UPDATE ON crm.order_line
    FOR EACH ROW WHEN (NEW.status = 'Cancelled' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION crm.tg_order_line_cancelled();

-- ---------------------------------------------------------------------------
-- Планы действий: свой у продукта для каждой работы. Закончен план — исполнена строка.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.product_plan (
    product_id  crm.record_id NOT NULL REFERENCES crm.product (id) ON DELETE CASCADE,
    action      text NOT NULL CONSTRAINT product_plan_action_check CHECK (action IN ('Add', 'Change', 'Remove')),
    template_id uuid NOT NULL REFERENCES crm.action_plan_template (id) ON DELETE CASCADE,
    PRIMARY KEY (product_id, action)
);
CREATE INDEX product_plan_template_idx ON crm.product_plan (template_id);
COMMENT ON TABLE crm.product_plan IS 'Какой план действий начать у строки заказа с этим продуктом.';

CREATE FUNCTION crm.tg_product_plan() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM crm.action_plan_template WHERE id = NEW.template_id AND object_rel = 'crm.order_line'::regclass) THEN
        RAISE EXCEPTION 'choose an action plan template of order lines' USING HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER for_order_lines BEFORE INSERT OR UPDATE ON crm.product_plan FOR EACH ROW EXECUTE FUNCTION crm.tg_product_plan();

-- План, который начал заказ: по нему видно, что со строкой. Начатый вручную строку не меняет.
ALTER TABLE crm.action_plan ADD COLUMN for_order boolean NOT NULL DEFAULT false;

-- Блокировки — от задачи к плану, строке и заказу.
CREATE FUNCTION crm.tg_order_plan() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status = 'active' THEN
        UPDATE crm.order_line SET status = 'In progress' WHERE id = NEW.record_id AND status = 'Completed' AND NOT is_deleted;
    -- Все задачи удалили — сделанным это не считается.
    ELSIF NEW.status = 'completed' AND EXISTS (SELECT 1 FROM crm.action_plan_step WHERE plan_id = NEW.id AND state = 'done') THEN
        UPDATE crm.order_line SET status = 'Completed' WHERE id = NEW.record_id AND status NOT IN ('Completed', 'Cancelled') AND NOT is_deleted;
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER order_plan AFTER UPDATE ON crm.action_plan
    FOR EACH ROW WHEN (NEW.for_order AND NEW.status <> OLD.status) EXECUTE FUNCTION crm.tg_order_plan();

CREATE FUNCTION crm.tg_order_plan_step() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE crm.order_line l SET status = 'In progress'
      FROM crm.action_plan p
     WHERE p.id = NEW.plan_id AND p.for_order AND p.status = 'active' AND l.id = p.record_id AND l.status = 'Not started' AND NOT l.is_deleted;
    RETURN NULL;
END;
$$;
CREATE TRIGGER order_plan_step AFTER UPDATE ON crm.action_plan_step
    FOR EACH ROW WHEN (NEW.state = 'done' AND OLD.state <> 'done') EXECUTE FUNCTION crm.tg_order_plan_step();

-- ---------------------------------------------------------------------------
-- Принятие квоты
-- ---------------------------------------------------------------------------

-- Принимает квоту: подписки, потом заказ. Ответ — его Id; NULL — исполнять и записывать нечего.
CREATE FUNCTION crm.accept_with_order(p_quote text) RETURNS text
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    v_before jsonb;
    v_order  crm.record_id;
    v_level  integer;
BEGIN
    -- Квота, потом подписки — в том же порядке, что в crm.accept_quote: две приёмки идут по очереди.
    PERFORM 1 FROM crm.quote WHERE id = p_quote FOR NO KEY UPDATE;
    PERFORM 1 FROM crm.subscription
      WHERE id IN (SELECT subscription_id FROM crm.quote_line WHERE quote_id = p_quote AND NOT is_deleted)
      ORDER BY id FOR NO KEY UPDATE;
    -- Что у клиента было: принятие это изменит.
    SELECT coalesce(jsonb_object_agg(s.id, jsonb_build_object('quantity', s.quantity, 'attributes', s.attributes)), '{}') INTO v_before
      FROM crm.subscription s WHERE s.id IN (SELECT subscription_id FROM crm.quote_line WHERE quote_id = p_quote AND NOT is_deleted);
    PERFORM crm.accept_quote(p_quote);

    INSERT INTO crm.sales_order (owner_id, account_id, opportunity_id, quote_id, status, order_date, currency)
    SELECT coalesce((SELECT u.id FROM crm.opportunity o JOIN crm.app_user u ON u.id = o.owner_id AND u.is_active AND NOT u.is_deleted
                      WHERE o.id = q.opportunity_id), crm.current_user_id(true)),
           q.account_id, q.opportunity_id, q.id, 'Not started', crm.local_date(now()), q.currency
      FROM crm.quote q
     WHERE q.id = p_quote
       AND EXISTS (SELECT 1 FROM crm.quote_line x WHERE x.quote_id = q.id AND NOT x.is_deleted AND x.change_type IS DISTINCT FROM 'No change')
    RETURNING id INTO v_order;
    IF v_order IS NULL THEN
        RETURN NULL;
    END IF;
    -- Бандл — раньше своих частей: они на него ссылаются.
    FOR v_level IN SELECT DISTINCT crm.line_level(x) FROM crm.quote_line x WHERE x.quote_id = p_quote AND NOT x.is_deleted ORDER BY 1 LOOP
        INSERT INTO crm.order_line
               (sales_order_id, product_id, action, quantity, sold_quantity, prior_quantity, total_price, start_date, end_date,
                quote_line_id, quote_group_id, subscription_id, parent_line_id, sort_order)
        SELECT v_order, x.product_id, w.action,
               CASE w.action WHEN 'None' THEN 0 WHEN 'Change' THEN x.quantity ELSE abs(x.quantity - b.prior) END,
               x.quantity, b.prior, x.total_price,
               -- Срок, заданный числом периодов, днями знает подписка.
               coalesce(x.start_date, n.start_date), coalesce(x.end_date, n.end_date),
               x.id, x.quote_group_id, n.id, (SELECT o.id FROM crm.order_line o WHERE o.quote_line_id = x.parent_line_id), x.sort_order
          FROM crm.quote_line x
          LEFT JOIN crm.subscription n ON x.selling_model <> 'One-time' AND n.id = crm.line_subscription(x)
          -- Следующий период продолжает подписку прошлого, только если так решило принятие: иначе это ещё одна подписка.
          LEFT JOIN crm.subscription p ON x.subscription_id IS NULL AND p.id = n.renewed_from_id
         CROSS JOIN LATERAL (
            SELECT coalesce((v_before -> x.subscription_id::text ->> 'quantity')::numeric, p.quantity, 0),
                   coalesce(nullif(v_before -> x.subscription_id::text -> 'attributes', 'null'), p.attributes, '{}')
                       IS DISTINCT FROM coalesce(x.attributes, '{}')
         ) AS b (prior, differs)
         CROSS JOIN LATERAL (
            SELECT CASE WHEN x.quantity > 0 AND b.prior > 0 AND b.differs THEN 'Change'
                        WHEN x.quantity > b.prior THEN 'Add'
                        WHEN x.quantity < b.prior THEN 'Remove'
                        ELSE 'None' END
         ) AS w (action)
         WHERE x.quote_id = p_quote AND NOT x.is_deleted AND x.change_type IS DISTINCT FROM 'No change' AND crm.line_level(x) = v_level
           -- Компонент отменённого бандла, которого у клиента не было.
           AND (x.quantity > 0 OR b.prior > 0)
         ORDER BY x.sort_order, x.id;
    END LOOP;
    PERFORM crm.settle_order(v_order);
    -- Задачи по ним создаст сервер сразу после принятия: отказ одной из них принять квоту не мешает.
    INSERT INTO crm.action_plan (object_rel, record_id, template_id, label, skip_weekends, tasks, start_date, owner_id, time_zone, next_check, for_order)
    SELECT t.object_rel, o.id, t.id, t.label, t.skip_weekends, t.tasks, d.today, crm.current_user_id(true), current_setting('crm.time_zone'), d.today, true
      FROM crm.order_line o
      JOIN crm.product_plan p ON p.product_id = o.product_id AND p.action = o.action
      JOIN crm.action_plan_template t ON t.id = p.template_id AND t.is_active
     CROSS JOIN (SELECT crm.local_date(now())) AS d (today)
     WHERE o.sales_order_id = v_order AND o.quantity > 0;
    PERFORM pg_notify('crm_action_plans', '');
    RETURN v_order;
END;
$$;

-- ---------------------------------------------------------------------------
-- Значения, на которые опирается ход заказа
-- ---------------------------------------------------------------------------

-- 0060 и состояния заказа.
CREATE OR REPLACE FUNCTION crm.check_picklist_values(p_object regclass, p_column text) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r record;
BEGIN
    IF p_column = 'visibility'
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND record_visibility)
       AND ARRAY(SELECT value FROM crm.picklist_value WHERE object_rel = p_object AND column_name = p_column AND is_active
                  ORDER BY value COLLATE "C") <> ARRAY['Managers', 'Owner', 'Related'] THEN
        RAISE EXCEPTION 'the values of this field decide who sees a record: they can be renamed, but not added or removed'
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
    IF p_object = 'crm.task'::regclass AND p_column = 'status'
       AND NOT EXISTS (SELECT 1 FROM crm.picklist_value
                        WHERE object_rel = p_object AND column_name = p_column AND value = 'Completed' AND is_active) THEN
        RAISE EXCEPTION 'the value "Completed" closes a task: it can be renamed, but not removed'
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
    -- Состояние заказа и работу строки ставит система; у состояния строки могут быть и свои значения: это «в работе».
    SELECT x.value INTO r
      FROM (SELECT unnest(CASE WHEN p_object = 'crm.order_line'::regclass AND p_column = 'action' THEN ARRAY['Add', 'Remove', 'Change', 'None']
                               WHEN p_object IN ('crm.sales_order'::regclass, 'crm.order_line'::regclass) AND p_column = 'status'
                               THEN ARRAY['Not started', 'In progress', 'Completed', 'Cancelled'] END)) AS x (value)
     WHERE NOT EXISTS (SELECT 1 FROM crm.picklist_value
                        WHERE object_rel = p_object AND column_name = p_column AND value = x.value AND is_active) LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'orders use the value "%": it can be renamed, but not removed', r.value
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
    SELECT k.label, m.value INTO r
      FROM crm.activity_kind k CROSS JOIN crm.activity_kind_missing(k) m
     WHERE k.object_rel = p_object AND m.field = p_column
     ORDER BY k.sort_order, k.key LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'the activity type "%" uses the value "%": it can be renamed, but not removed', r.label, r.value
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Права: заказ видит и ведёт тот, кто видит и ведёт квоты, строки — кто строки квот; создаёт его только принятая квота.
-- ---------------------------------------------------------------------------

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT p.role_id, o.rel, p.can_read, false, p.can_edit, false, p.view_all, false
  FROM crm.object_permission p
  JOIN (VALUES ('crm.sales_order'::regclass, 'crm.quote'::regclass), ('crm.order_line', 'crm.quote_line')) AS o (rel, like_rel) ON o.like_rel = p.object_rel
ON CONFLICT DO NOTHING;

-- Суммы — тому, кто видит их в строке квоты.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND (f.object_rel IN ('crm.sales_order'::regclass, 'crm.order_line'::regclass)
        OR (f.object_rel IN ('crm.task'::regclass, 'crm.event'::regclass) AND f.column_name IN ('sales_order_id', 'order_line_id')))
   AND (f.column_name NOT IN ('total', 'total_price')
        OR EXISTS (SELECT 1 FROM crm.field_permission p
                      -- Право на поле остаётся в настройках и у роли, которой сам объект закрыли.
                      JOIN crm.object_permission q ON q.role_id = p.role_id AND q.object_rel = p.object_rel AND q.can_read
                    WHERE p.role_id = r.id AND p.object_rel = 'crm.quote_line'::regclass AND p.column_name = 'total_price'))
ON CONFLICT DO NOTHING;
