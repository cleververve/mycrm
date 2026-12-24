-- Тестовые данные продаж: люди, клиенты, товары, около пятисот сделок, планы, отчёты и дашборд (docs/demo-data.md).
--
--   docker compose exec -T db psql -U mycrm -d mycrm -v ON_ERROR_STOP=1 < demo/sales.sql
--
-- Даты отсчитываются от сегодняшнего дня. Все имена вымышлены. Прежние записи не меняются; что создано, записано в
-- demo.record, и demo/sales_remove.sql убирает только это.
BEGIN;
SELECT set_config('crm.user_id', crm.system_user_id(), true), set_config('crm.set_audit_fields', 'on', true), setseed(0.49);

-- Второй раз не заливаются: схема уже есть.
CREATE SCHEMA demo;
CREATE TABLE demo.record (id text PRIMARY KEY, kind text NOT NULL, loaded timestamptz NOT NULL DEFAULT now());

DO $$
DECLARE
    v_today    date := current_date;
    v_year     int := extract(year FROM current_date);
    v_role     text;
    v_director text;
    v_managers text[] := '{}';
    v_reps     text[] := '{}';
    v_power    numeric[] := ARRAY[1.35, 1.1, 0.95, 0.7, 1.25, 1.0, 0.85, 0.6];
    v_id       text;
    v_book     text;
    v_entries  text[] := '{}';
    v_prices   numeric[] := '{}';
    v_accounts text[] := '{}';
    v_names    text[] := '{}';
    v_owner    int[] := '{}';
    v_first    text[] := ARRAY['Northwind', 'Blue Harbor', 'Silverline', 'Oakridge', 'Brightfield', 'Granite Peak', 'Riverstone', 'Clearwater',
                               'Ironwood', 'Summit', 'Evergreen', 'Lakeshore', 'Redwood', 'Falcon', 'Meridian', 'Cobalt', 'Harvest', 'Pioneer'];
    v_second   text[] := ARRAY['Logistics', 'Foods', 'Medical', 'Energy', 'Robotics', 'Textiles', 'Software', 'Construction', 'Retail Group', 'Telecom', 'Finance'];
    v_industry text[] := ARRAY['Transportation', 'Food & Beverage', 'Healthcare', 'Energy', 'Machinery', 'Apparel', 'Technology', 'Construction', 'Retail',
                               'Telecommunications', 'Finance'];
    v_city     text[] := ARRAY['Hamburg|Germany', 'Lyon|France', 'Gdansk|Poland', 'Porto|Portugal', 'Utrecht|Netherlands', 'Turku|Finland', 'Bristol|United Kingdom',
                               'Graz|Austria', 'Aarhus|Denmark', 'Bilbao|Spain'];
    v_people   text[] := ARRAY['Laura', 'Peter', 'Nina', 'Oscar', 'Emma', 'Victor', 'Julia', 'Simon', 'Clara', 'Hugo', 'Alice', 'Leon'];
    v_family   text[] := ARRAY['Weber', 'Moreau', 'Kowalski', 'Santos', 'Visser', 'Laine', 'Turner', 'Gruber', 'Jensen', 'Ortega', 'Novak'];
    v_titles   text[] := ARRAY['Chief Financial Officer', 'Head of Procurement', 'IT Director', 'Operations Manager', 'Chief Executive Officer'];
    v_what     text[] := ARRAY['rollout', 'renewal', 'expansion', 'pilot', 'new office', 'migration', 'upgrade'];
    v_stage    text;
    v_close    date;
    v_open     date;
    v_ahead    int;
    v_r        double precision;
    v_n        int;
    v_i        int;
    v_line     int;
    v_deal     text;
    v_rep      int;
BEGIN
    SELECT id INTO v_role FROM crm.role WHERE NOT is_deleted ORDER BY (name = 'Standard User') DESC, id LIMIT 1;

    -- Команда: директор, два руководителя, у каждого четыре менеджера. Пароля нет: войти под ними нельзя, пока его не задал администратор.
    INSERT INTO crm.app_user (name, username, email, role_id) VALUES ('Helen Brooks', 'demo.helen', 'helen.brooks@example.com', v_role) RETURNING id INTO v_director;
    INSERT INTO demo.record VALUES (v_director, 'app_user');
    FOR v_i IN 1..2 LOOP
        INSERT INTO crm.app_user (name, username, email, role_id, manager_id)
        VALUES ((ARRAY['Martin Hale', 'Sofia Lind'])[v_i], (ARRAY['demo.martin', 'demo.sofia'])[v_i], (ARRAY['martin.hale', 'sofia.lind'])[v_i] || '@example.com', v_role, v_director)
        RETURNING id INTO v_id;
        INSERT INTO demo.record VALUES (v_id, 'app_user');
        v_managers := v_managers || v_id;
    END LOOP;
    FOR v_i IN 1..8 LOOP
        v_id := (ARRAY['Daniel Reed', 'Olivia Stone', 'Marcus Webb', 'Ivy Chen', 'Lucas Ferro', 'Hannah Wolf', 'Adam Kaya', 'Grace Miller'])[v_i];
        INSERT INTO crm.app_user (name, username, email, role_id, manager_id)
        VALUES (v_id, 'demo.' || lower(split_part(v_id, ' ', 1)), lower(replace(v_id, ' ', '.')) || '@example.com', v_role, v_managers[1 + (v_i - 1) / 4])
        RETURNING id INTO v_id;
        INSERT INTO demo.record VALUES (v_id, 'app_user');
        v_reps := v_reps || v_id;
    END LOOP;

    INSERT INTO crm.pricebook (name, description) VALUES ('Demo Price Book', 'Test data') RETURNING id INTO v_book;
    INSERT INTO demo.record VALUES (v_book, 'pricebook');
    FOR v_i IN 1..8 LOOP
        INSERT INTO crm.product (name, product_code, family)
        VALUES ((ARRAY['Platform License', 'Analytics Add-on', 'Mobile Workplace', 'Integration Pack', 'Onboarding Service', 'Premium Support', 'Field Tablet', 'Training Day'])[v_i],
                'DEMO-' || lpad(v_i::text, 3, '0'), (ARRAY['Software', 'Software', 'Software', 'Software', 'Services', 'Services', 'Hardware', 'Services'])[v_i])
        RETURNING id INTO v_id;
        INSERT INTO demo.record VALUES (v_id, 'product');
        v_prices := v_prices || (ARRAY[480, 190, 120, 3500, 6200, 4800, 640, 950])[v_i]::numeric;
        INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (v_book, v_id, v_prices[v_i]) RETURNING id INTO v_id;
        INSERT INTO demo.record VALUES (v_id, 'pricebook_entry');
        v_entries := v_entries || v_id;
    END LOOP;

    -- 72 клиента: каждая пара слов встречается один раз.
    FOR v_i IN 0..71 LOOP
        v_n := 1 + v_i % 11;
        v_rep := 1 + v_i % 8;
        v_names := v_names || (v_first[1 + v_i % 18] || ' ' || v_second[v_n]);
        v_owner := v_owner || v_rep;
        v_id := v_city[1 + (v_i * 7) % 10];
        INSERT INTO crm.account (name, owner_id, type, industry, phone, website, annual_revenue, number_of_employees, billing_city, billing_country, created_date)
        VALUES (v_names[v_i + 1], v_reps[v_rep], CASE WHEN v_i % 5 = 0 THEN 'Prospect' ELSE 'Customer - Direct' END, v_industry[v_n],
                '+00 555 ' || lpad((1000 + v_i * 37)::text, 4, '0'), 'https://' || lower(replace(v_names[v_i + 1], ' ', '-')) || '.example.com',
                round((2 + 90 * random() ^ 2)::numeric, 1) * 1000000, 20 + (1800 * random() ^ 2)::int, split_part(v_id, '|', 1), split_part(v_id, '|', 2),
                (v_today - 900 + v_i * 4)::timestamptz)
        RETURNING id INTO v_id;
        INSERT INTO demo.record VALUES (v_id, 'account');
        v_accounts := v_accounts || v_id;
        FOR v_line IN 1..1 + v_i % 2 LOOP
            INSERT INTO crm.contact (account_id, owner_id, first_name, last_name, title, email)
            VALUES (v_accounts[v_i + 1], v_reps[v_rep], v_people[1 + (v_i * 5 + v_line) % 12], v_family[1 + (v_i * 3 + v_line * 4) % 11], v_titles[1 + (v_i + v_line) % 5],
                    lower(v_people[1 + (v_i * 5 + v_line) % 12] || '.' || v_family[1 + (v_i * 3 + v_line * 4) % 11]) || '@' || lower(replace(v_names[v_i + 1], ' ', '-')) || '.example.com')
            RETURNING id INTO v_id;
            INSERT INTO demo.record VALUES (v_id, 'contact');
        END LOOP;
    END LOOP;

    -- Сделки: с начала прошлого года на девять месяцев вперёд; в конце квартала их больше, к концу периода компания растёт.
    FOR v_i IN 1..520 LOOP
        v_close := make_date(v_year - 1, 1, 1) + (random() ^ 0.85 * (v_today + 270 - make_date(v_year - 1, 1, 1)))::int;
        IF random() < 0.3 THEN
            v_close := (date_trunc('quarter', v_close::timestamp) + interval '3 months')::date - 1 - (random() * 12)::int;
        END IF;
        v_ahead := v_close - v_today;
        v_open := least(v_close - 25 - (random() * 120)::int, v_today - 1 - (random() ^ 1.5 * 150)::int);
        v_r := random();
        v_stage := CASE
            WHEN v_ahead BETWEEN -60 AND -1 AND v_r < 0.12 THEN 'Negotiation/Review'  -- просроченные: дату не передвинули
            WHEN v_ahead < 0 THEN CASE WHEN v_r < 0.55 THEN 'Closed Won' ELSE 'Closed Lost' END
            WHEN v_ahead < 45 THEN (ARRAY['Negotiation/Review', 'Negotiation/Review', 'Proposal/Price Quote', 'Perception Analysis'])[1 + floor(v_r * 4)::int]
            WHEN v_ahead < 120 THEN (ARRAY['Negotiation/Review', 'Proposal/Price Quote', 'Perception Analysis', 'Id. Decision Makers', 'Value Proposition', 'Needs Analysis'])[1 + floor(v_r * 6)::int]
            ELSE (ARRAY['Value Proposition', 'Needs Analysis', 'Needs Analysis', 'Qualification', 'Qualification', 'Prospecting', 'Prospecting'])[1 + floor(v_r * 7)::int]
        END;
        -- Чем сильнее менеджер, тем больше сделок у его клиентов.
        LOOP
            v_n := 1 + floor(random() * 72)::int;
            EXIT WHEN random() * 1.35 < v_power[v_owner[v_n]];
        END LOOP;
        INSERT INTO crm.opportunity (name, account_id, owner_id, close_date, stage, pricebook_id, type, lead_source, next_step, created_date)
        VALUES (v_names[v_n] || ' – ' || v_what[1 + floor(random() * 7)::int], v_accounts[v_n], v_reps[v_owner[v_n]], v_close, v_stage, v_book,
                CASE WHEN random() < 0.4 THEN 'New Customer' ELSE 'Existing Customer - Upgrade' END,
                (ARRAY['Web', 'Phone Inquiry', 'Partner Referral', 'Partner Referral', 'Other'])[1 + floor(random() * 5)::int],
                CASE WHEN v_stage LIKE 'Closed%' THEN NULL ELSE (ARRAY['Send the quote', 'Call the buyer', 'Demo for the team', 'Agree on the terms'])[1 + floor(random() * 4)::int] END,
                v_open::timestamptz)
        RETURNING id INTO v_deal;
        INSERT INTO demo.record VALUES (v_deal, 'opportunity');
        FOR v_line IN 1..1 + floor(random() * 3)::int LOOP
            v_n := 1 + floor(random() * 8)::int;
            INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity, discount)
            VALUES (v_deal, v_entries[v_n], CASE WHEN v_prices[v_n] > 900 THEN 1 + floor(random() * 5) ELSE 10 + floor(90 * random() ^ 1.6) END,
                    (ARRAY[0, 0, 5, 10, 15])[1 + floor(random() * 5)::int])
            RETURNING id INTO v_id;
            INSERT INTO demo.record VALUES (v_id, 'opportunity_product');
        END LOOP;
        -- Пятая часть открытых сделок: менеджер оценил их сам, не по стадии.
        IF v_stage NOT LIKE 'Closed%' AND random() < 0.2 THEN
            UPDATE crm.opportunity SET probability = least(95, greatest(5, probability + (ARRAY[-15, -10, 10, 15])[1 + floor(random() * 4)::int])) WHERE id = v_deal;
        END IF;
    END LOOP;

    -- Планы: от выигранного за год, чтобы кто-то перевыполнил, а кто-то недобрал; в конце квартала — больше. На следующий год — рост на пятую часть.
    FOR v_i IN 1..8 LOOP
        FOR v_n IN -1..1 LOOP
            INSERT INTO crm.sales_plan (user_id, month, amount, last_modified_by_id)
            SELECT v_reps[v_i], make_date(v_year + v_n, m, 1),
                   round(won.total * (ARRAY[0.9, 1.05, 0.95, 1.4, 0.85, 1.1, 1.25, 1.0])[v_i] * CASE WHEN v_n = 1 THEN 1.2 ELSE 1 END
                         * CASE m % 3 WHEN 0 THEN 0.11 WHEN 1 THEN 0.065 ELSE 0.075 END, -2), crm.system_user_id()
              FROM generate_series(1, 12) AS m,
                   LATERAL (SELECT greatest(60000, coalesce(sum(o.amount), 0)) AS total FROM crm.opportunity o
                             WHERE o.owner_id = v_reps[v_i] AND o.is_won AND extract(year FROM o.close_date) = v_year + least(v_n, 0)) AS won;
        END LOOP;
    END LOOP;
    -- У второго руководителя план свой, с запасом против суммы команды; у первого и у директора складывается из планов подчинённых.
    INSERT INTO crm.sales_plan (user_id, month, amount, last_modified_by_id)
    SELECT v_managers[2], p.month, round(sum(p.amount) * 1.05, -2), crm.system_user_id() FROM crm.sales_plan p WHERE p.user_id = ANY (v_reps[5:8]) GROUP BY p.month;
END;
$$;

-- Отчёты общие: их видят все, и у каждого числа свои — по сделкам, которые ему открыты, и по плану его команды.
CREATE TEMPORARY TABLE wanted (n int, width int, label text, definition jsonb) ON COMMIT DROP;
INSERT INTO wanted
SELECT n, width, label, jsonb_build_object('object', 'opportunity', 'split', NULL, 'order', 'natural', 'filter', '{"conditions": []}'::jsonb) || definition
  FROM (VALUES
    (1, 1, 'Demo: closed this year', '{"chart": "number", "group": null, "plan": true, "measure": {"function": "sum", "field": "amount"},
        "filter": {"conditions": [{"field": "close_date", "op": "eq", "value": "this_year"}, {"field": "is_won", "op": "eq", "value": true}]}}'::jsonb),
    (2, 1, 'Demo: closed this quarter', '{"chart": "number", "group": null, "plan": true, "measure": {"function": "sum", "field": "amount"},
        "filter": {"conditions": [{"field": "close_date", "op": "eq", "value": "this_quarter"}, {"field": "is_won", "op": "eq", "value": true}]}}'),
    (3, 1, 'Demo: expected next quarter', '{"chart": "number", "group": null, "plan": true, "measure": {"function": "sum", "field": "expected_revenue"},
        "filter": {"conditions": [{"field": "close_date", "op": "eq", "value": "next_quarter"}]}}'),
    (4, 3, 'Demo: sales funnel with the forecast', '{"chart": "funnel", "group": {"field": "stage"}, "measure": {"function": "sum", "field": "amount"},
        "compare": {"function": "sum", "field": "expected_revenue"}, "filter": {"conditions": [{"field": "is_closed", "op": "eq", "value": false}]}}'),
    (5, 2, 'Demo: closed against the plan by month', '{"chart": "bar", "group": {"field": "close_date", "by": "month"}, "plan": true, "measure": {"function": "sum", "field": "amount"},
        "filter": {"conditions": [{"field": "close_date", "op": "eq", "value": "this_year"}, {"field": "is_won", "op": "eq", "value": true}]}}'),
    (6, 1, 'Demo: closed this year by industry', '{"chart": "pie", "order": "desc", "group": {"field": "account_id.industry"}, "measure": {"function": "sum", "field": "amount"},
        "filter": {"conditions": [{"field": "close_date", "op": "eq", "value": "this_year"}, {"field": "is_won", "op": "eq", "value": true}]}}'),
    (7, 2, 'Demo: next year by forecast category against the plan', '{"chart": "bar", "group": {"field": "close_date", "by": "quarter"}, "split": {"field": "forecast_category"}, "plan": true,
        "measure": {"function": "sum", "field": "amount"},
        "filter": {"conditions": [{"field": "close_date", "op": "eq", "value": "next_year"}, {"field": "forecast_category", "op": "ne", "value": "Omitted"}]}}'),
    (8, 1, 'Demo: open deals by owner, amount and forecast', '{"chart": "horizontal_bar", "order": "desc", "group": {"field": "owner_id"}, "measure": {"function": "sum", "field": "amount"},
        "compare": {"function": "sum", "field": "expected_revenue"}, "filter": {"conditions": [{"field": "is_closed", "op": "eq", "value": false}]}}')
  ) AS r (n, width, label, definition);
WITH made AS (
    INSERT INTO crm.report (object_rel, label, definition) SELECT 'crm.opportunity', label, definition FROM wanted ORDER BY n RETURNING id, label
), board AS (
    INSERT INTO crm.dashboard (label) VALUES ('Demo: plan and forecast') RETURNING id
), noted AS (
    INSERT INTO demo.record SELECT id::text, 'report' FROM made UNION ALL SELECT id::text, 'dashboard' FROM board
)
INSERT INTO demo.record SELECT 'tile ' || w.n, made.id::text FROM made JOIN wanted w USING (label);
INSERT INTO crm.dashboard_item (dashboard_id, position, report_id, width)
SELECT d.id::uuid, w.n, t.kind::uuid, w.width FROM wanted w JOIN demo.record t ON t.id = 'tile ' || w.n CROSS JOIN demo.record d WHERE d.kind = 'dashboard';
DELETE FROM demo.record WHERE id LIKE 'tile %';

SELECT kind, count(*) FROM demo.record GROUP BY kind ORDER BY kind;
COMMIT;
