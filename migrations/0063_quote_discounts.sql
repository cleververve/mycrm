-- 0063_quote_discounts.sql
-- Скидка на всю квоту и на группу строк, нижняя граница цены (MC-38, docs/quote-discounts.md); группы строк и периоды
-- (docs/quote-groups.md). Считает сервер (server/src/quotes.rs).

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(name, ', ') INTO v_taken FROM (
        SELECT 'object quote_group' AS name WHERE to_regclass('crm.quote_group') IS NOT NULL
        UNION ALL
        SELECT format('field %s of %s', f.column_name, f.object_rel) FROM crm.field f
          JOIN (VALUES ('crm.pricebook_entry'::regclass, ARRAY['floor_price']),
                       ('crm.quote_line', ARRAY['floor_price', 'quote_group_id', 'previous_line_id']),
                       ('crm.quote', ARRAY['discount_percent', 'discount_amount', 'target_total', 'discount_split', 'discount_given',
                                           'discount_error'])) x (rel, names)
            ON x.rel = f.object_rel AND f.column_name = ANY (x.names)) t;
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'quote discounts and groups need names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Нижняя граница
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.pricebook_entry', 'floor_price', 'decimal', 'Lowest Price');
SELECT crm.add_field('crm.quote_line',      'floor_price', 'decimal', 'Lowest Price');
ALTER TABLE crm.pricebook_entry ADD CONSTRAINT pricebook_entry_floor_price_check CHECK (floor_price >= 0);

-- 0061 + нижняя граница.
CREATE OR REPLACE FUNCTION crm.tg_pricebook_entry_derived() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.derived_percent IS NOT NULL THEN
        NEW.derived_scope := coalesce(NEW.derived_scope, 'Quote');
        NEW.unit_price := coalesce(NEW.unit_price, 0);
        IF NEW.floor_price IS NOT NULL THEN
            RAISE EXCEPTION 'a price that is a percent of other lines has no lowest price'
                USING COLUMN = 'floor_price', HINT = 'validation_failed';
        END IF;
        IF NEW.unit_price <> 0 THEN
            RAISE EXCEPTION 'a price that is a percent of other lines has no amount of its own: leave it 0'
                USING COLUMN = 'unit_price', HINT = 'validation_failed';
        END IF;
    ELSIF num_nonnulls(NEW.derived_scope, NEW.derived_product_id, NEW.derived_class_id) > 0 THEN
        RAISE EXCEPTION 'enter the percent of other lines, or clear which lines it is taken from'
            USING COLUMN = 'derived_percent', HINT = 'validation_failed';
    END IF;
    IF NEW.floor_price > NEW.unit_price THEN
        RAISE EXCEPTION 'the lowest price is above the price itself' USING COLUMN = 'floor_price', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Группы строк
-- ---------------------------------------------------------------------------

CREATE TABLE crm.quote_group () INHERITS (crm.sobject);
SELECT crm.register_object('crm.quote_group', '0QG', 'Quote Group');
SELECT crm.add_field('crm.quote_group', 'quote_id',    'masterdetail', 'Quote', p_parent => 'crm.quote');
SELECT crm.add_field('crm.quote_group', 'sort_order',  'integer',  'Order');
SELECT crm.add_field('crm.quote_group', 'start_date',  'date',     'First Day');
SELECT crm.add_field('crm.quote_group', 'end_date',    'date',     'Last Day');
SELECT crm.add_field('crm.quote_group', 'description', 'textarea', 'Description');
COMMENT ON TABLE crm.quote_group IS 'Quote Group — группа строк квоты: место или период со своей скидкой и итогом.';

SELECT crm.add_field('crm.quote_line', 'quote_group_id',   'lookup', 'Group',          p_parent => 'crm.quote_group');
-- Та же позиция в прошлом периоде: её подписку продолжит подписка этой строки.
SELECT crm.add_field('crm.quote_line', 'previous_line_id', 'lookup', 'Continues Line', p_parent => 'crm.quote_line');
CREATE INDEX quote_line_group_idx ON crm.quote_line (quote_group_id) WHERE quote_group_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Скидка квоты и группы: одно из трёх — процент, сумма или итог, который нужен
-- ---------------------------------------------------------------------------

DO $$
DECLARE
    v_table regclass;
BEGIN
    FOREACH v_table IN ARRAY ARRAY['crm.quote', 'crm.quote_group']::regclass[] LOOP
        PERFORM crm.add_field(v_table, 'discount_percent', 'decimal',  'Discount (%)', p_precision => 5, p_scale => 2);
        PERFORM crm.add_field(v_table, 'discount_amount',  'decimal',  'Discount Amount');
        PERFORM crm.add_field(v_table, 'target_total',     'decimal',  'Target Total');
        PERFORM crm.add_field(v_table, 'discount_split',   'picklist', 'Split the Discount');
        PERFORM crm.set_picklist_values(v_table, 'discount_split', ARRAY['Proportionally', 'Equally']);
        PERFORM crm.add_field(v_table, 'discount_given',   'decimal',  'Discount Given', p_precision => 24, p_scale => 2);
        PERFORM crm.add_field(v_table, 'discount_error',   'textarea', 'Discount Problem');
    END LOOP;
END;
$$;
ALTER TABLE crm.quote
    ADD CONSTRAINT quote_discount_percent_check CHECK (discount_percent BETWEEN 0 AND 100),
    ADD CONSTRAINT quote_discount_amount_check CHECK (discount_amount >= 0),
    ADD CONSTRAINT quote_target_total_check CHECK (target_total >= 0);
ALTER TABLE crm.quote_group
    ADD CONSTRAINT quote_group_discount_percent_check CHECK (discount_percent BETWEEN 0 AND 100),
    ADD CONSTRAINT quote_group_discount_amount_check CHECK (discount_amount >= 0),
    ADD CONSTRAINT quote_group_target_total_check CHECK (target_total >= 0);

SELECT crm.add_rollup('crm.quote_group', 'total', 'Total', 'crm.quote_line', 'sum', 'total_price', 'quote_group_id');

UPDATE crm.field SET is_read_only = true
 WHERE (object_rel IN ('crm.quote'::regclass, 'crm.quote_group'::regclass) AND column_name IN ('discount_given', 'discount_error'))
    OR (object_rel = 'crm.quote_line'::regclass AND column_name IN ('floor_price', 'previous_line_id'));

CREATE FUNCTION crm.tg_one_discount() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF num_nonnulls(NEW.discount_percent, NEW.discount_amount, NEW.target_total) > 1 THEN
        RAISE EXCEPTION 'choose one: a percent, an amount or the target total'
            USING HINT = 'validation_failed',
                  COLUMN = CASE WHEN NEW.discount_percent IS NULL THEN 'target_total' WHEN NEW.discount_amount IS NULL THEN 'target_total'
                                ELSE 'discount_amount' END;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER one_discount BEFORE INSERT OR UPDATE ON crm.quote       FOR EACH ROW EXECUTE FUNCTION crm.tg_one_discount();
CREATE TRIGGER one_discount BEFORE INSERT OR UPDATE ON crm.quote_group FOR EACH ROW EXECUTE FUNCTION crm.tg_one_discount();

-- 0046 + скидка принятой квоты.
CREATE OR REPLACE FUNCTION crm.tg_quote_accepted() RETURNS trigger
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
    ELSIF OLD.accepted_date IS NOT NULL
          AND ROW(NEW.discount_percent, NEW.discount_amount, NEW.target_total, NEW.discount_split)
              IS DISTINCT FROM ROW(OLD.discount_percent, OLD.discount_amount, OLD.target_total, OLD.discount_split) THEN
        RAISE EXCEPTION 'this quote is accepted, and its discount cannot change: make a new quote instead' USING HINT = 'quote_accepted';
    ELSIF NEW.account_id IS DISTINCT FROM OLD.account_id
          AND EXISTS (SELECT 1 FROM crm.quote_line WHERE quote_id = NEW.id AND subscription_id IS NOT NULL AND NOT is_deleted) THEN
        RAISE EXCEPTION 'the account cannot be changed while the quote has lines about its subscriptions'
            USING COLUMN = 'account_id', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION crm.tg_quote_group() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_quote crm.quote;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.quote_id <> OLD.quote_id THEN
        RAISE EXCEPTION 'a group cannot be moved to another quote' USING COLUMN = 'quote_id';
    END IF;
    SELECT * INTO v_quote FROM crm.quote WHERE id = NEW.quote_id;
    -- Вместе с самой квотой группа уходит в корзину и возвращается всегда.
    IF NOT v_quote.is_deleted THEN
        IF v_quote.accepted_date IS NOT NULL
           AND (TG_OP = 'INSERT' OR NEW.is_deleted > OLD.is_deleted
                OR ROW(NEW.start_date, NEW.end_date, NEW.discount_percent, NEW.discount_amount, NEW.target_total, NEW.discount_split)
                   IS DISTINCT FROM
                   ROW(OLD.start_date, OLD.end_date, OLD.discount_percent, OLD.discount_amount, OLD.target_total, OLD.discount_split)) THEN
            RAISE EXCEPTION 'this quote is accepted, and its groups cannot change: make a new quote instead' USING HINT = 'quote_accepted';
        ELSIF TG_OP = 'UPDATE' AND NEW.is_deleted AND NOT OLD.is_deleted
              AND EXISTS (SELECT 1 FROM crm.quote_line WHERE quote_group_id = NEW.id AND NOT is_deleted) THEN
            RAISE EXCEPTION 'the group "%" has lines: delete them or move them out of the group first', NEW.name USING HINT = 'validation_failed';
        END IF;
    END IF;
    IF NEW.end_date IS NOT NULL AND NEW.start_date IS NULL THEN
        RAISE EXCEPTION 'a group with a last day needs a first day' USING COLUMN = 'start_date', HINT = 'validation_failed';
    ELSIF NEW.end_date < NEW.start_date THEN
        RAISE EXCEPTION 'the group ends before it starts' USING COLUMN = 'end_date', HINT = 'validation_failed';
    END IF;
    IF TG_OP = 'INSERT' THEN
        -- Расчёт удаляет группы последними: сколько их уйдёт, он говорит заранее.
        IF (SELECT count(*) FROM crm.quote_group WHERE quote_id = NEW.quote_id AND NOT is_deleted)
           >= 100 + coalesce(nullif(current_setting('crm.leaving_groups', true), ''), '0')::integer THEN
            RAISE EXCEPTION 'a quote can have at most 100 groups' USING HINT = 'validation_failed';
        END IF;
        NEW.sort_order := coalesce(NEW.sort_order,
            (SELECT max(sort_order) FROM crm.quote_group WHERE quote_id = NEW.quote_id AND NOT is_deleted) + 1, 1);
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER quote_group_check BEFORE INSERT OR UPDATE ON crm.quote_group FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_group();

-- Даты строки, какими их видит срок строки (crm.line_dates): у строки группы-периода — от группы. Изменение купленной подписки
-- (p_amends) живёт по её датам, и всё, что под ней, — тоже (crm.part_amends).
CREATE FUNCTION crm.group_dates(g crm.quote_group, p_model text, p_amends boolean, p_term bigint, p_start date, p_end date,
                                p_old_term bigint, p_old_end date,
                                OUT term bigint, OUT start_date date, OUT end_date date, OUT old_term bigint, OUT old_end date)
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN x.ends THEN NULL ELSE p_term END,
           CASE WHEN x.follows THEN coalesce(g.start_date, p_start) ELSE p_start END,
           CASE WHEN x.ends THEN g.end_date ELSE p_end END,
           CASE WHEN x.ends THEN NULL ELSE p_old_term END,
           CASE WHEN x.ends THEN NULL ELSE p_old_end END
      FROM (SELECT f.follows, f.follows AND p_model = 'Term' AND g.end_date IS NOT NULL AS ends
              FROM (SELECT g.id IS NOT NULL AND NOT coalesce(p_amends, false) AND coalesce(p_model <> 'One-time', false)) AS f (follows)) x
$$;

-- Стоит ли компонент под строкой p_parent в бандле, который меняет купленную подписку.
CREATE FUNCTION crm.part_amends(p_parent text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.quote_line p JOIN crm.quote_line m ON m.id = coalesce(p.root_line_id, p.id)
                    WHERE p.id = p_parent AND m.subscription_id IS NOT NULL AND NOT m.is_renewal)
$$;

-- Период группы: самая ранняя из групп квоты с теми же датами. Пусто — у группы нет дат. Сдвиг дат его не меняет.
CREATE FUNCTION crm.period_place(p_group text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT ':' || min(o.id::text) FROM crm.quote_group g
      JOIN crm.quote_group o ON o.quote_id = g.quote_id AND NOT o.is_deleted AND o.start_date = g.start_date
                            AND o.end_date IS NOT DISTINCT FROM g.end_date
     WHERE g.id = p_group
$$;

-- Что складывают пороги правил: строки одного периода — групп с одинаковыми датами, а вне периодов — остальные строки квоты. «За 300 мест» — это не по 100
-- мест три года подряд.
CREATE FUNCTION crm.line_period(p_group text, p_quote text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT coalesce(crm.period_place(p_group), p_quote)
$$;

-- 0051 + группа и её даты.
CREATE OR REPLACE FUNCTION crm.tg_quote_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_entry crm.pricebook_entry;
    v_quote crm.quote;
    v_sub   crm.subscription;
    v_parent crm.quote_line;
    v_group crm.quote_group;
    v_with_quote boolean := false;
BEGIN
    -- Подписку, позицию бандла или строку удалили окончательно: ссылку на них очищает сама база (crm.clear_lookups).
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND (NEW.subscription_id IS NULL AND OLD.subscription_id IS NOT NULL
            OR NEW.bundle_component_id IS NULL AND OLD.bundle_component_id IS NOT NULL
            OR NEW.parent_line_id IS NULL AND OLD.parent_line_id IS NOT NULL
            OR NEW.root_line_id IS NULL AND OLD.root_line_id IS NOT NULL
            OR NEW.quote_group_id IS NULL AND OLD.quote_group_id IS NOT NULL
            OR NEW.previous_line_id IS NULL AND OLD.previous_line_id IS NOT NULL) THEN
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
                   NEW.discount_percent, NEW.discount_amount, NEW.list_price, NEW.unit_price, NEW.total_price, NEW.attributes,
                   NEW.quote_group_id)
               IS DISTINCT FROM
               ROW(OLD.pricebook_entry_id, OLD.subscription_id, OLD.is_renewal, OLD.quantity, OLD.term, OLD.start_date, OLD.end_date,
                   OLD.discount_percent, OLD.discount_amount, OLD.list_price, OLD.unit_price, OLD.total_price, OLD.attributes,
                   OLD.quote_group_id)) THEN
        RAISE EXCEPTION 'this quote is accepted, and its lines cannot change: make a new quote instead'
            USING HINT = 'quote_accepted';
    END IF;
    -- Место в бандле строка получает при создании и навсегда.
    IF TG_OP = 'UPDATE' AND ROW(NEW.parent_line_id, NEW.bundle_component_id) IS DISTINCT FROM ROW(OLD.parent_line_id, OLD.bundle_component_id) THEN
        RAISE EXCEPTION 'a line cannot be moved to another place in a bundle: add another line'
            USING COLUMN = CASE WHEN NEW.parent_line_id IS DISTINCT FROM OLD.parent_line_id THEN 'parent_line_id' ELSE 'bundle_component_id' END,
                  HINT = 'validation_failed';
    END IF;
    IF NEW.parent_line_id IS NOT NULL AND (TG_OP = 'INSERT' OR (OLD.is_deleted AND NOT NEW.is_deleted AND NOT v_with_quote)) THEN
        SELECT * INTO v_parent FROM crm.quote_line WHERE id = NEW.parent_line_id;
        IF v_parent.quote_id IS DISTINCT FROM NEW.quote_id THEN
            RAISE EXCEPTION 'choose a line of the same quote' USING COLUMN = 'parent_line_id', HINT = 'validation_failed';
        ELSIF v_parent.is_deleted THEN
            RAISE EXCEPTION 'line %, which this one is a part of, is in the recycle bin; restore it first', v_parent.name
                USING HINT = 'master_in_recycle_bin';
        END IF;
        NEW.root_line_id := coalesce(v_parent.root_line_id, v_parent.id);
    END IF;
    -- Компонент стоит в группе своего бандла.
    IF NEW.parent_line_id IS NOT NULL THEN
        SELECT quote_group_id INTO NEW.quote_group_id FROM crm.quote_line WHERE id = NEW.parent_line_id;
    END IF;
    SELECT * INTO v_group FROM crm.quote_group WHERE id = NEW.quote_group_id;
    IF v_group.id IS NOT NULL AND v_group.quote_id <> NEW.quote_id THEN
        RAISE EXCEPTION 'choose a group of the same quote' USING COLUMN = 'quote_group_id', HINT = 'validation_failed';
    ELSIF v_group.is_deleted AND NOT NEW.is_deleted AND NOT v_with_quote THEN
        IF TG_OP = 'INSERT' OR NEW.quote_group_id IS DISTINCT FROM OLD.quote_group_id THEN
            RAISE EXCEPTION 'this group is in the recycle bin' USING COLUMN = 'quote_group_id', HINT = 'validation_failed';
        END IF;
        -- Строку вернули, а её группы уже нет.
        NEW.quote_group_id := NULL;
        v_group := NULL;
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
            IF TG_OP = 'UPDATE' AND NEW.product_id IS DISTINCT FROM OLD.product_id
               AND EXISTS (SELECT 1 FROM crm.quote_line WHERE parent_line_id = NEW.id AND NOT is_deleted) THEN
                RAISE EXCEPTION 'this line has components: delete it and add another product'
                    USING COLUMN = 'pricebook_entry_id', HINT = 'validation_failed';
            END IF;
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
          FROM crm.group_dates(v_group, NEW.selling_model, v_sub.id IS NOT NULL AND NOT NEW.is_renewal OR crm.part_amends(NEW.parent_line_id),
                               NEW.term, NEW.start_date, NEW.end_date, OLD.term, OLD.end_date) d
         CROSS JOIN LATERAL crm.line_dates(NEW.selling_model, d.term, d.start_date, d.end_date, d.old_term, d.old_end,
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
    -- У компонента ноль бывает и без подписки: бандл отменяют.
    IF NEW.quantity = 0 AND (v_sub.id IS NULL OR NEW.is_renewal) AND NEW.parent_line_id IS NULL AND (TG_OP = 'INSERT' OR OLD.quantity <> 0) THEN
        RAISE EXCEPTION 'the quantity must be more than zero' USING COLUMN = 'quantity', HINT = 'validation_failed';
    END IF;
    IF NEW.end_date IS NOT NULL AND NEW.start_date IS NULL THEN
        RAISE EXCEPTION 'a line with an end date needs a start date' USING COLUMN = 'start_date', HINT = 'validation_failed';
    ELSIF NEW.end_date < NEW.start_date THEN
        RAISE EXCEPTION 'the line ends before it starts' USING COLUMN = 'end_date', HINT = 'validation_failed';
    END IF;
    NEW.problem_count := num_nonnulls(NEW.configuration_error, NEW.bundle_error);
    IF TG_OP = 'INSERT' THEN
        NEW.sort_order := coalesce(NEW.sort_order,
            (SELECT max(sort_order) FROM crm.quote_line WHERE quote_id = NEW.quote_id AND NOT is_deleted) + 1, 1);
    END IF;
    RETURN NEW;
END;
$$;

-- 0061 + группа, её даты и нижняя граница.
CREATE OR REPLACE FUNCTION crm.settle_bundles(p_quote text, OUT changed boolean, OUT refused jsonb)
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    v_parents text[];
    v_parts   text[];
    v_count   bigint;
BEGIN
    changed := false;
    IF EXISTS (SELECT 1 FROM crm.quote WHERE id = p_quote AND (accepted_date IS NOT NULL OR is_deleted)) THEN
        RETURN;
    END IF;
    -- Даты строкам группы-периода ставит триггер строки.
    UPDATE crm.quote_line l SET quote_group_id = l.quote_group_id
      FROM crm.quote_group g
     WHERE g.id = l.quote_group_id AND l.quote_id = p_quote AND NOT l.is_deleted AND (l.subscription_id IS NULL OR l.is_renewal)
       AND NOT crm.part_amends(l.parent_line_id)
       AND ((l.selling_model <> 'One-time' AND l.start_date IS DISTINCT FROM g.start_date AND g.start_date IS NOT NULL)
            OR (l.selling_model = 'Term' AND l.end_date IS DISTINCT FROM g.end_date AND g.end_date IS NOT NULL));
    GET DIAGNOSTICS v_count = ROW_COUNT;
    changed := v_count > 0;
    v_parents := ARRAY(SELECT DISTINCT p.id::text FROM crm.quote_line p JOIN crm.quote_line x ON x.parent_line_id = p.id AND NOT x.is_deleted
                        WHERE p.quote_id = p_quote AND p.parent_line_id IS NULL AND NOT p.is_deleted);
    WHILE v_parents <> '{}' LOOP
        v_parts := ARRAY(SELECT id::text FROM crm.quote_line WHERE parent_line_id = ANY (v_parents) AND NOT is_deleted);
        SELECT jsonb_object_agg(coalesce(l.root_line_id, l.id), format('line %s: %s', l.name, d.message)) INTO refused
          FROM crm.quote_line l JOIN crm.quote_line p ON p.id = l.parent_line_id
         CROSS JOIN LATERAL crm.component_dates(p, l.selling_model, l.billing_period, l.term, l.start_date, l.end_date) d
         WHERE l.id = ANY (v_parts) AND d.message IS NOT NULL;
        IF refused IS NOT NULL THEN
            RETURN;
        END IF;
        UPDATE crm.quote_line l
           SET quantity = x.quantity, term = x.term, start_date = x.start_date, end_date = x.end_date,
               list_price = CASE WHEN l.is_included OR NOT x.sold THEN l.list_price ELSE x.unit_price END,
               derived_percent = CASE WHEN l.is_included OR NOT x.sold THEN l.derived_percent ELSE x.derived_percent END,
               contracted_price = CASE WHEN l.is_included OR NOT x.sold THEN l.contracted_price ELSE x.contracted END,
               contracted_discount = CASE WHEN l.is_included OR NOT x.sold THEN l.contracted_discount ELSE x.discount END,
               unit_cost = CASE WHEN x.sold THEN x.unit_cost ELSE l.unit_cost END,
               cost_period = CASE WHEN x.sold THEN x.cost_period ELSE l.cost_period END,
               floor_price = CASE WHEN l.is_included OR NOT x.sold THEN l.floor_price ELSE x.floor_price END
          FROM (SELECT c.id, t.quantity, d.term, d.start_date, d.end_date, crm.is_on_sale(e) AS sold, e.unit_price, e.derived_percent, e.floor_price,
                       coalesce(a.unit_price, round(e.unit_price * (1 - a.discount_percent / 100), 6)) AS contracted,
                       a.discount_percent AS discount, k.unit_cost, k.cost_period
                  FROM crm.quote_line c
                  JOIN crm.quote_line p ON p.id = c.parent_line_id
                  JOIN crm.quote q ON q.id = c.quote_id
                  LEFT JOIN crm.pricebook_entry e ON e.id = c.pricebook_entry_id
                 CROSS JOIN LATERAL (SELECT crm.component_total(c.quantity_rule, c.component_quantity, p.quantity)) AS t (quantity)
                 CROSS JOIN LATERAL crm.component_dates(p, c.selling_model, c.billing_period, c.term, c.start_date, c.end_date) d
                  LEFT JOIN LATERAL crm.contracted_price_of(q.account_id, q.currency, e.product_id, e.selling_model, e.billing_period,
                                                            t.quantity) a ON true
                  LEFT JOIN LATERAL crm.product_cost(e.product_id, q.currency) k ON true
                 WHERE c.id = ANY (v_parts)
                   AND ROW(c.quantity, c.term, c.start_date, c.end_date) IS DISTINCT FROM ROW(t.quantity, d.term, d.start_date, d.end_date)) x
         WHERE l.id = x.id;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        changed := changed OR v_count > 0;
        UPDATE crm.quote_line l SET quote_group_id = p.quote_group_id FROM crm.quote_line p
         WHERE l.id = ANY (v_parts) AND p.id = l.parent_line_id AND l.quote_group_id IS DISTINCT FROM p.quote_group_id;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        changed := changed OR v_count > 0;
        v_parents := v_parts;
    END LOOP;
    UPDATE crm.quote_line l SET bundle_error = x.problem
      FROM (SELECT t.id, crm.bundle_problem(t) AS problem FROM crm.quote_line t
             WHERE t.quote_id = p_quote AND NOT t.is_deleted
               AND (t.bundle_error IS NOT NULL
                    OR EXISTS (SELECT 1 FROM crm.bundle_component c WHERE c.product_id = t.product_id AND NOT c.is_deleted))) x
     WHERE l.id = x.id AND l.bundle_error IS DISTINCT FROM x.problem;
END;
$$;

-- 0061 + нижняя граница.
CREATE OR REPLACE FUNCTION crm.save_line_prices(p_prices jsonb) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    UPDATE crm.quote_line l
       SET list_price = x.list_price, contracted_price = x.contracted_price, unit_price = x.unit_price,
           total_price = x.total_price, change_type = x.change_type, prior_quantity = x.prior_quantity,
           prior_price = x.prior_price, prior_version = x.prior_version, derived_percent = x.derived_percent,
           derived_base = x.derived_base, contracted_discount = x.contracted_discount, price_error = x.price_error,
           unit_cost = x.unit_cost, cost_period = x.cost_period, total_cost = x.total_cost, floor_price = x.floor_price
      FROM jsonb_to_recordset(p_prices)
           AS x (id text, list_price numeric, contracted_price numeric, unit_price numeric, total_price numeric,
                 change_type text, prior_quantity numeric, prior_price numeric, prior_version bigint, derived_percent numeric,
                 derived_base numeric, contracted_discount numeric, price_error text, unit_cost numeric, cost_period text, total_cost numeric,
                 floor_price numeric)
     WHERE l.id = x.id
       AND ROW(l.list_price, l.contracted_price, l.unit_price, l.total_price, l.change_type, l.prior_quantity, l.prior_price,
               l.prior_version, l.derived_percent, l.derived_base, l.contracted_discount, l.price_error, l.unit_cost, l.cost_period, l.total_cost,
               l.floor_price)
           IS DISTINCT FROM ROW(x.list_price, x.contracted_price, x.unit_price, x.total_price, x.change_type, x.prior_quantity,
                                x.prior_price, x.prior_version, x.derived_percent, x.derived_base, x.contracted_discount, x.price_error,
                                x.unit_cost, x.cost_period, x.total_cost, x.floor_price);
    PERFORM crm.save_line_steps(p_prices);
END;
$$;

-- Что дала скидка: [{"id": квота или группа, "given", "error"}].
CREATE FUNCTION crm.save_discounts(p_discounts jsonb) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    UPDATE crm.quote_group g SET discount_given = x.given, discount_error = x.error
      FROM jsonb_to_recordset(p_discounts) AS x (id text, given numeric, error text)
     WHERE g.id = x.id AND ROW(g.discount_given, g.discount_error) IS DISTINCT FROM ROW(x.given, x.error);
    UPDATE crm.quote q SET discount_given = x.given, discount_error = x.error
      FROM jsonb_to_recordset(p_discounts) AS x (id text, given numeric, error text)
     WHERE q.id = x.id AND ROW(q.discount_given, q.discount_error) IS DISTINCT FROM ROW(x.given, x.error);
END;
$$;

-- Связи новых строк с прошлым периодом: {"Id строки": "Id строки, которую она продолжает"}.
CREATE FUNCTION crm.link_periods(p_lines jsonb) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    v_name text;
BEGIN
    -- Бессрочная подписка идёт и дальше: вторая стала бы оплатой за то же ещё раз.
    SELECT p.name INTO v_name FROM jsonb_each_text(p_lines) AS x (id, previous) JOIN crm.quote_line p ON p.id = x.previous
     WHERE p.selling_model = 'Evergreen' LIMIT 1;
    IF v_name IS NOT NULL THEN
        RAISE EXCEPTION 'line % has no end, so no other line continues it: change its quantity instead', v_name USING HINT = 'validation_failed';
    END IF;
    UPDATE crm.quote_line l SET previous_line_id = p.id
      FROM jsonb_each_text(p_lines) AS x (id, previous) JOIN crm.quote_line p ON p.id = x.previous
     WHERE l.id = x.id AND p.quote_id = l.quote_id AND p.id <> l.id;
END;
$$;

-- Копия квоты: что дала скидка и какую строку продолжает эта. p_groups и p_lines — {"Id прежней": "Id новой"}.
CREATE FUNCTION crm.carry_groups(p_quote text, p_copy text, p_groups jsonb, p_lines jsonb) RETURNS void
LANGUAGE sql
SET crm.system_update = 'on'
AS $$
    UPDATE crm.quote q SET discount_given = o.discount_given, discount_error = o.discount_error
      FROM crm.quote o WHERE o.id = p_quote AND q.id = p_copy;
    UPDATE crm.quote_group g SET discount_given = o.discount_given, discount_error = o.discount_error
      FROM jsonb_each_text(p_groups) AS x (old, new) JOIN crm.quote_group o ON o.id = x.old WHERE g.id = x.new;
    SELECT crm.link_periods(coalesce(jsonb_object_agg(x.new, p_lines ->> o.previous_line_id), '{}'))
      FROM jsonb_each_text(p_lines) AS x (old, new) JOIN crm.quote_line o ON o.id = x.old WHERE p_lines ? o.previous_line_id;
$$;

-- 0061 + подписка следующего периода продолжает прошлую; база производной цены — после скидки квоты.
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
            v_start := coalesce(l.start_date, crm.local_date(now()));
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

-- ---------------------------------------------------------------------------
-- Процедуры расчёта: скидка квоты и нижняя граница — перед изменением подписки и сроком. Скидок и границ ещё ни у кого нет,
-- поэтому цены прежние.
-- ---------------------------------------------------------------------------

UPDATE crm.price_procedure p
   SET steps = (SELECT jsonb_agg(s.step ORDER BY s.place, s.n) FROM (
                    SELECT step, n, CASE WHEN step ->> 'kind' IN ('amendment', 'term') THEN 2 ELSE 0 END AS place
                      FROM jsonb_array_elements(p.steps) WITH ORDINALITY AS u (step, n)
                    UNION ALL VALUES ('{"kind": "quote_discount"}'::jsonb, 1, 1), ('{"kind": "floor"}', 2, 1)) s);

-- Те же условия, что у строк (0041): даты группы — это даты её строк.
INSERT INTO crm.validation_rule (object_rel, label, is_active, condition, message, error_field) VALUES
    ('crm.quote_group', 'Only draft quotes can be changed', true,
     '{"expression": "1 AND (2 OR 3 OR 4 OR 5)", "conditions": [
         {"field": "quote_id.status", "op": "ne", "value": "Draft"},
         {"field": "$record", "op": "new"},
         {"field": "$record", "op": "existing"},
         {"field": "$record", "op": "deleted"},
         {"field": "$record", "op": "restored"}]}',
     'This quote is no longer a draft: its groups are frozen.', NULL),
    ('crm.quote', 'A quote whose discount could not be given cannot be sent', true,
     '{"logic": "and", "conditions": [
         {"field": "status", "op": "changed"},
         {"field": "status", "op": "not_in", "value": ["Draft", "Rejected"]},
         {"field": "discount_error", "op": "not_empty"}]}',
     'The total is not the one you asked for: open the lines and change the discount.', 'status');

-- ---------------------------------------------------------------------------
-- Права: группы — как строки, скидки — как скидка строки, границу видит тот, кто видит прайсовую цену.
-- ---------------------------------------------------------------------------

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT role_id, 'crm.quote_group'::regclass, can_read, can_create, can_edit, can_delete, view_all, modify_all
  FROM crm.object_permission WHERE object_rel = 'crm.quote_line'::regclass
ON CONFLICT DO NOTHING;

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND ((f.object_rel = 'crm.quote_group'::regclass
         AND f.column_name NOT IN ('discount_percent', 'discount_amount', 'target_total', 'discount_split', 'discount_given', 'discount_error', 'total'))
        OR (f.object_rel = 'crm.quote_line'::regclass AND f.column_name IN ('quote_group_id', 'previous_line_id')))
ON CONFLICT DO NOTHING;

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT p.role_id, f.object_rel, f.column_name, p.can_edit AND NOT f.is_read_only
  FROM crm.field_permission p CROSS JOIN crm.field f
 WHERE (p.object_rel = 'crm.quote_line'::regclass AND p.column_name = 'discount_percent'
        AND f.object_rel IN ('crm.quote'::regclass, 'crm.quote_group'::regclass)
        AND f.column_name IN ('discount_percent', 'discount_amount', 'target_total', 'discount_split', 'discount_given', 'discount_error'))
    OR (p.object_rel = 'crm.quote'::regclass AND p.column_name = 'total' AND f.object_rel = 'crm.quote_group'::regclass AND f.column_name = 'total')
    OR (p.object_rel = 'crm.pricebook_entry'::regclass AND p.column_name = 'unit_price'
        AND f.object_rel = p.object_rel AND f.column_name = 'floor_price')
    OR (p.object_rel = 'crm.quote_line'::regclass AND p.column_name = 'list_price'
        AND f.object_rel = p.object_rel AND f.column_name = 'floor_price')
ON CONFLICT DO NOTHING;
