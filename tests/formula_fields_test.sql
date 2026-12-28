-- Поля-формулы (0039): вычисляющие функции не отказывают, представления следуют за полями.
BEGIN;
SELECT set_config('crm.user_id', crm.system_user_id(), true);

DO $$
DECLARE
    n numeric;
    d date;
BEGIN
    ASSERT crm.fx_round(2.345, 2) = 2.35 AND crm.fx_round(1e38, 0) IS NULL AND crm.fx_round('NaN', 2) IS NULL
           AND crm.fx_round('-Infinity', 2) IS NULL, 'round';
    FOREACH n IN ARRAY ARRAY['NaN', 'Infinity', '-Infinity', 1e100, -1e100, 0.5]::numeric[] LOOP
        PERFORM crm.fx_int(n, 0, 1000), crm.fx_ceiling(n), crm.fx_find('a', 'ba', n), crm.fx_sqrt(n), crm.fx_date(n, n, n), crm.fx_add_days(date '2024-01-01', n),
                crm.fx_add_days(now(), n), crm.fx_add_months(date '2024-01-01', n);
    END LOOP;
    ASSERT crm.fx_int(2.9, 0, 9) = 2 AND crm.fx_int(-2.9, -9, 9) = -2 AND crm.fx_int(1e100, 0, 9) = 9
           AND crm.fx_int(-1e100, 0, 9) = 0, 'int';
    ASSERT crm.fx_number(' -1.50 ') = -1.5 AND crm.fx_number('1e5') IS NULL AND crm.fx_number('') IS NULL
           AND crm.fx_number('.') IS NULL AND crm.fx_number(repeat('9', 101)) IS NULL, 'number';
    -- Дата собирается и разбирается одинаково, несуществующей не бывает.
    FOR d IN SELECT generate_series(date '1999-12-01', date '2001-03-31', interval '1 day')::date LOOP
        ASSERT crm.fx_date(extract(year FROM d), extract(month FROM d), extract(day FROM d)) = d, d::text;
        ASSERT crm.fx_date_of(d::text) = d, d::text;
        ASSERT crm.fx_add_days(d, 45) = d + 45, d::text;
        -- Кроме последнего дня месяца — как у PostgreSQL.
        IF extract(month FROM d + 1) = extract(month FROM d) THEN
            ASSERT crm.fx_add_months(d, 5) = (d + interval '5 months')::date, d::text;
            ASSERT crm.fx_add_months(d, -14) = (d - interval '14 months')::date, d::text;
        END IF;
    END LOOP;
    ASSERT crm.fx_date(2023, 2, 29) IS NULL AND crm.fx_date(2023, 13, 1) IS NULL AND crm.fx_date(0, 1, 1) IS NULL
           AND crm.fx_date(9999, 12, 31) = '9999-12-31' AND crm.fx_date_of('2023-02-30') IS NULL, 'no such date';
    ASSERT crm.fx_add_days(date '9999-12-31', 1) IS NULL AND crm.fx_add_days(date '9999-12-31', 0) = '9999-12-31'
           AND crm.fx_add_days(date '0001-01-01', -1) IS NULL, 'edges';
    ASSERT crm.fx_add_months('9999-12-01', 1) IS NULL AND crm.fx_add_months('0001-01-31', -1) IS NULL, 'month edges';
    ASSERT crm.fx_add_days(timestamptz '2024-01-01 00:00Z', 0.5) = '2024-01-01 12:00Z', 'hours';
    ASSERT crm.fx_substitute('aXbX', 'X', NULL) = 'ab' AND crm.fx_substitute('a', '', 'b') = 'a'
           AND crm.fx_substitute(repeat('a', 2000), 'a', repeat('b', 1000)) IS NULL
           AND length(crm.fx_substitute(repeat('a', 50000), 'aa', 'bbbbb')) = 100000, 'substitute';
    PERFORM set_config('crm.time_zone', '', true);
    ASSERT crm.local_zone() = 'UTC', 'zone';
    PERFORM set_config('crm.time_zone', 'Asia/Tokyo', true);
    ASSERT crm.local_date('2024-01-01 20:00Z') = '2024-01-02' AND crm.local_date('9999-12-31 20:00Z') IS NULL
           AND crm.local_date('infinity') IS NULL, 'local date';
END;
$$;

SELECT crm.create_object('gauge', 'Gauge');
SELECT crm.add_field('crm.gauge', 'level', 'decimal', 'Level', p_precision => 6, p_scale => 2);
SELECT crm.add_field('crm.account', 'gauge_id', 'lookup', 'Gauge', p_parent => 'crm.gauge');
UPDATE crm.field SET is_custom = true WHERE object_rel = 'crm.gauge'::regclass AND column_name = 'level';
SELECT crm.add_formula('crm.account', 'high', 'High', 'checkbox', NULL);
SELECT crm.set_formula('crm.account', 'high', 'gauge_id.level > 5',
    'coalesce((SELECT g.level FROM crm.gauge g WHERE g.id = t.gauge_id AND NOT g.is_deleted) > 5, false)',
    '{crm.account,crm.gauge}', '{gauge_id,level}');
SELECT crm.refresh_object_view('crm.account');

DO $$
DECLARE
    v_gauge text;
BEGIN
    INSERT INTO crm.gauge (name, level) VALUES ('G', 7) RETURNING id INTO v_gauge;
    INSERT INTO crm.account (name, gauge_id) VALUES ('A', v_gauge);
    ASSERT (SELECT high FROM crm.v_account WHERE name = 'A'), 'the view calculates';
    -- Разрядность держит представление другого объекта.
    PERFORM crm.alter_field('crm.gauge', 'level', p_precision => 9, p_scale => 3);
    ASSERT (SELECT high FROM crm.v_account WHERE name = 'A'), 'the view is back';
    ASSERT crm.field_blockers('crm.gauge', 'level') = ARRAY['formula field "High" of Account uses it'], 'blocker';
    BEGIN
        PERFORM crm.set_formula('crm.account', 'high', 'nope', 'false', '{crm.account}', '{nope}');
        ASSERT false, 'a missing field is refused';
    EXCEPTION WHEN raise_exception THEN NULL;
    END;
    BEGIN
        PERFORM crm.add_field('crm.account', 'high', 'text', 'High', p_length => 10);
        ASSERT false, 'the name is taken';
    EXCEPTION WHEN raise_exception THEN NULL;
    END;
    PERFORM crm.drop_field('crm.account', 'high');
    ASSERT NOT EXISTS (SELECT 1 FROM crm.formula WHERE column_name NOT IN ('on_sale', 'is_overdue', 'is_in_effect', 'quantity_today', 'unit_price_today', 'period_total_today')),
        'the formula goes with its field';
    ASSERT NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'crm.v_account'::regclass AND attname = 'high'), 'no column';
    ASSERT crm.field_blockers('crm.gauge', 'level') = '{}', 'nothing holds the field';
END;
$$;
ROLLBACK;
