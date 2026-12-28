-- MC-92. Количество и цена подписки на сегодня (docs/subscriptions.md). Сама подписка хранит последнее принятое изменение,
-- даже если оно вступит позже. Здесь — формулы, а не колонки: прежние значения берутся из истории подписки
-- (crm.subscription_change), которую пишет принятие квоты и по которой идут счета. Ни одна запись не меняется.

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(format('"%s"', column_name), ', ' ORDER BY column_name) INTO v_taken FROM crm.field
     WHERE object_rel = 'crm.subscription'::regclass AND column_name IN ('quantity_today', 'unit_price_today', 'period_total_today');
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'this version adds fields whose names are already taken by custom ones: % of Subscription; start the previous version, move their values to fields with other names, delete them, then update again', v_taken;
    END IF;
END $$;

DO $$
DECLARE
    f record;
    -- Как его собирает сервер (formula.rs, as_of_today).
    v_sql constant text := $sql$(CASE WHEN t.start_date <= (SELECT crm.local_date(now())) AND coalesce(t.end_date >= (SELECT crm.local_date(now())), true) AND coalesce(t.cancelled_on > (SELECT crm.local_date(now())), true) THEN CASE WHEN t.changed_on > (SELECT crm.local_date(now())) THEN coalesce((SELECT round(h.%1$s, %2$s) FROM crm.subscription_change h WHERE h.subscription_id = t.id AND h.changed_on <= (SELECT crm.local_date(now())) ORDER BY h.version DESC LIMIT 1), t.%1$s) ELSE t.%1$s END END)::numeric$sql$;
BEGIN
    FOR f IN SELECT * FROM (VALUES
        ('quantity',     'Quantity Today',         2, 'BLANKVALUE(ASOFTODAY(quantity), 0)',     'crm.fx_round(coalesce(%s, 0::numeric), 2)'),
        ('unit_price',   'Net Price Today',        6, 'ASOFTODAY(unit_price)',                 'crm.fx_round(%s, 6)'),
        ('period_total', 'Total Per Period Today', 2, 'BLANKVALUE(ASOFTODAY(period_total), 0)', 'crm.fx_round(coalesce(%s, 0::numeric), 2)')
        ) AS x (source, label, scale, expression, whole)
    LOOP
        PERFORM crm.add_formula('crm.subscription', f.source || '_today', f.label, 'decimal', f.scale);
        PERFORM crm.set_formula('crm.subscription', f.source || '_today', f.expression, format(f.whole, format(v_sql, f.source, f.scale)),
            array_fill('crm.subscription'::regclass, ARRAY[5]), ARRAY[f.source, 'start_date', 'end_date', 'cancelled_on', 'changed_on']);
        -- Валюта суммы — валюта подписки, как и у исходного поля.
        UPDATE crm.field SET is_custom = false, is_money = f.source <> 'quantity'
         WHERE object_rel = 'crm.subscription'::regclass AND column_name = f.source || '_today';
        -- Видит тот, кому видно всё, из чего значение складывается.
        INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
        SELECT role_id, object_rel, f.source || '_today', false FROM crm.field_permission
         WHERE object_rel = 'crm.subscription'::regclass AND column_name IN (f.source, 'start_date', 'end_date', 'cancelled_on', 'changed_on')
         GROUP BY role_id, object_rel HAVING count(*) = 5
        ON CONFLICT DO NOTHING;
    END LOOP;
    PERFORM crm.refresh_object_view('crm.subscription');
END $$;
