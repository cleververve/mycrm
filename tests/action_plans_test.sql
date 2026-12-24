-- Планы действий (MC-45): дни повторений и рабочие дни. Ход планов — в server/tests/api.rs.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/action_plans_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

-- Первые n дней правила, если искать с p_from.
CREATE FUNCTION pg_temp.days(p_repeat jsonb, p_from date, n integer) RETURNS date[]
LANGUAGE plpgsql AS $$
DECLARE
    v_first date   := crm.repeat_first(p_repeat, p_from);
    v_days  date[] := ARRAY[v_first];
BEGIN
    WHILE cardinality(v_days) < n LOOP
        v_days := v_days || crm.repeat_next(p_repeat, v_first, v_days[cardinality(v_days)]);
    END LOOP;
    RETURN v_days;
END;
$$;

DO $$
DECLARE
    r     record;
    v_got date[];
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('first Thursday of every month', '{"unit": "month", "every": 1, "nth": 1, "weekday": 4}'::jsonb, date '2026-12-24',
         '{2027-01-07,2027-02-04,2027-03-04,2027-04-01}'::date[]),
        ('the day itself is the first Thursday', '{"unit": "month", "every": 1, "nth": 1, "weekday": 4}', '2027-01-07',
         '{2027-01-07,2027-02-04}'),
        ('last Friday of every quarter', '{"unit": "month", "every": 3, "nth": "last", "weekday": 5}', '2026-12-26',
         '{2027-01-29,2027-04-30,2027-07-30}'),
        ('the 31st, or the last day of a shorter month', '{"unit": "month", "every": 1, "day": 31}', '2027-01-15',
         '{2027-01-31,2027-02-28,2027-03-31,2027-04-30}'),
        ('February of a leap year', '{"unit": "month", "every": 12, "day": "last"}', '2027-02-10',
         '{2027-02-28,2028-02-29,2029-02-28}'),
        ('Monday and Thursday of every other week', '{"unit": "week", "every": 2, "weekdays": [1, 4]}', '2026-12-22',
         '{2026-12-24,2027-01-04,2027-01-07,2027-01-18}'),
        ('every three days', '{"unit": "day", "every": 3}', '2026-12-30', '{2026-12-30,2027-01-02,2027-01-05}')
    ) AS x (label, rule, start, want) LOOP
        v_got := pg_temp.days(r.rule, r.start, cardinality(r.want));
        ASSERT v_got = r.want, format('%s: %s', r.label, v_got);
    END LOOP;

    -- Давний план находит ближайший день, не сбиваясь со счёта «каждые N».
    ASSERT crm.repeat_next('{"unit": "month", "every": 5, "day": 1}', '2000-01-01', '2026-12-24') = '2027-02-01';
    ASSERT crm.repeat_next('{"unit": "week", "every": 2, "weekdays": [1]}', '2026-12-07', '2027-12-06') = '2027-12-20';

    -- Рабочие дни: 2026-12-24 — четверг.
    ASSERT crm.plan_day('2026-12-24', 3, false) = '2026-12-27';
    ASSERT crm.plan_day('2026-12-24', 3, true) = '2026-12-29';
    ASSERT crm.plan_day('2026-12-26', 0, true) = '2026-12-28', 'Saturday moves to Monday';
    ASSERT crm.plan_day('2026-12-26', 1, true) = '2026-12-28', 'one working day after Saturday';
    ASSERT crm.plan_day('2026-12-24', 0, true) = '2026-12-24';
    ASSERT crm.plan_day('2026-12-24', 3650, true) = '2040-12-20', crm.plan_day('2026-12-24', 3650, true);

    -- Ежедневная задача в рабочие дни: выходные не дают три понедельника подряд.
    ASSERT crm.plan_dates('{"unit": "day", "every": 1}', '2026-12-25', 0, true, '2026-12-24')
           = '{2026-12-25,2026-12-28,2026-12-29}'::date[];
    ASSERT crm.plan_dates('{"unit": "day", "every": 1, "count": 2}', '2026-12-25', 0, false, '2026-12-24')
           = '{2026-12-25,2026-12-26}'::date[];
    RAISE NOTICE 'ok';
END;
$$;

ROLLBACK;
