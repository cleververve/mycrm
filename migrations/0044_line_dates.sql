-- 0044_line_dates.sql
-- Даты строки квоты (MC-32, docs/quotes.md): срок либо числом целых периодов, либо датами «с» и «по».

SELECT crm.add_field('crm.quote_line', 'start_date', 'date', 'Start Date');
SELECT crm.add_field('crm.quote_line', 'end_date',   'date', 'End Date');

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND f.object_rel = 'crm.quote_line'::regclass AND f.column_name IN ('start_date', 'end_date')
ON CONFLICT DO NOTHING;

CREATE FUNCTION crm.period_months(p_period text) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE p_period WHEN 'Month' THEN 1 WHEN 'Quarter' THEN 3 WHEN 'Year' THEN 12 END
$$;

-- Первый день периода номер p_count, если нулевой начался p_start. Отсчёт всегда от p_start: 31 января, 1 марта,
-- 31 марта. Нет в месяце такого числа — следующий период начинается с первого дня следующего месяца, поэтому год с
-- 29 февраля кончается 28-го, а месяц с 31 января — последним днём февраля.
CREATE FUNCTION crm.add_periods(p_start date, p_count integer, p_period text) RETURNS date
LANGUAGE sql IMMUTABLE AS $$
    SELECT d + CASE WHEN extract(day FROM d) < extract(day FROM p_start) THEN 1 ELSE 0 END
      FROM (SELECT (p_start + make_interval(months => p_count * crm.period_months(p_period)))::date) AS x (d)
$$;

-- Сколько периодов в днях с p_start по p_end включительно: целые и доля неполного — его дни, делённые на его длину.
CREATE FUNCTION crm.periods_between(p_start date, p_end date, p_period text) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    v_after date := p_end + 1;
    v_count integer;
    v_from  date;
BEGIN
    IF p_start IS NULL OR p_end IS NULL OR p_period IS NULL OR v_after < p_start THEN
        RETURN NULL;
    END IF;
    v_count := ((extract(year FROM v_after) - extract(year FROM p_start)) * 12
                + extract(month FROM v_after) - extract(month FROM p_start))::integer / crm.period_months(p_period);
    IF crm.add_periods(p_start, v_count, p_period) > v_after THEN
        v_count := v_count - 1;
    END IF;
    v_from := crm.add_periods(p_start, v_count, p_period);
    RETURN round(v_count + (v_after - v_from)::numeric / (crm.add_periods(p_start, v_count + 1, p_period) - v_from), 18);
END;
$$;

-- Срок строки: число периодов или дата конца — что поменяли последним; прислали оба — дата.
CREATE FUNCTION crm.line_term(p_model text, p_term bigint, p_end date, p_old_term bigint, p_old_end date,
                              OUT term bigint, OUT end_date date)
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_model = 'Term' AND by_date IS NOT TRUE THEN coalesce(p_term, 1) END,
           CASE WHEN p_model = 'Term' AND by_date THEN p_end END
      FROM (SELECT p_end IS NOT NULL
                   AND NOT (p_end IS NOT DISTINCT FROM p_old_end AND p_term IS NOT NULL
                            AND p_term IS DISTINCT FROM p_old_term)) AS x (by_date)
$$;

-- Сколько периодов оплачивает строка.
CREATE FUNCTION crm.line_periods(p_model text, p_period text, p_term bigint, p_start date, p_end date) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_model IS DISTINCT FROM 'Term' THEN 1
                WHEN p_end IS NULL THEN coalesce(p_term, 1)
                ELSE coalesce(crm.periods_between(p_start, p_end, p_period), 1) END
$$;

-- 0041 + даты.
CREATE OR REPLACE FUNCTION crm.tg_quote_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_entry crm.pricebook_entry;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.quote_id <> OLD.quote_id THEN
        RAISE EXCEPTION 'a line cannot be moved to another quote' USING COLUMN = 'quote_id';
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
    SELECT t.term, t.end_date INTO NEW.term, NEW.end_date
      FROM crm.line_term(NEW.selling_model, NEW.term, NEW.end_date, OLD.term, OLD.end_date) t;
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
