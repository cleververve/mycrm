-- sales_forecast_test.sql
-- Стадия сделки и прогноз (0075, docs/sales-forecast.md): вероятность, категория, ожидаемая сумма, закрытые сделки.
BEGIN;
SELECT set_config('crm.user_id', crm.system_user_id(), true);

CREATE FUNCTION pg_temp.expect_error(p_sql text, p_like text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_text text;
BEGIN
    BEGIN
        EXECUTE p_sql;
    EXCEPTION WHEN OTHERS THEN
        v_text := SQLERRM;
    END;
    ASSERT v_text LIKE '%' || p_like || '%', format('expected "%s", got "%s": %s', p_like, v_text, p_sql);
END;
$$;

-- «вероятность категория закрыта выиграна ожидается».
CREATE FUNCTION pg_temp.deal(p_id text) RETURNS text LANGUAGE sql AS $$
    SELECT concat_ws(' ', probability, forecast_category, is_closed, is_won, expected_revenue::numeric(18, 2)) FROM crm.opportunity WHERE id = p_id
$$;
CREATE FUNCTION pg_temp.is_deal(p_id text, p_expected text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    ASSERT pg_temp.deal(p_id) = p_expected, format('%s: %s', p_what, pg_temp.deal(p_id));
END;
$$;

DO $$
DECLARE
    v_book text; v_product text; v_entry text; v_deal text; v_other text;
BEGIN
    INSERT INTO crm.pricebook (name) VALUES ('Retail') RETURNING id INTO v_book;
    INSERT INTO crm.product (name) VALUES ('Seat') RETURNING id INTO v_product;
    INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (v_book, v_product, 100.01) RETURNING id INTO v_entry;

    INSERT INTO crm.opportunity (name, close_date, stage, pricebook_id) VALUES ('Deal', '2027-01-10', 'Value Proposition', v_book) RETURNING id INTO v_deal;
    PERFORM pg_temp.is_deal(v_deal, '50 Pipeline f f 0.00', 'a new deal gets the settings of its stage');
    -- Сумму меняет сводное поле, мимо пути сохранения сделки.
    INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity) VALUES (v_deal, v_entry, 3);
    PERFORM pg_temp.is_deal(v_deal, '50 Pipeline f f 150.02', 'the expected sum follows the amount');

    UPDATE crm.opportunity SET probability = 40, forecast_category = 'Commit' WHERE id = v_deal;
    UPDATE crm.opportunity SET next_step = 'Call' WHERE id = v_deal;
    PERFORM pg_temp.is_deal(v_deal, '40 Commit f f 120.01', 'own values stay while the stage is the same');
    UPDATE crm.opportunity SET stage = 'Perception Analysis' WHERE id = v_deal;
    PERFORM pg_temp.is_deal(v_deal, '70 Best Case f f 210.02', 'another stage brings its own values');
    UPDATE crm.opportunity SET stage = 'Prospecting', probability = 15 WHERE id = v_deal;
    PERFORM pg_temp.is_deal(v_deal, '15 Pipeline f f 45.00', 'a value set together with the stage stays');
    UPDATE crm.opportunity SET probability = NULL, forecast_category = NULL WHERE id = v_deal;
    PERFORM pg_temp.is_deal(v_deal, '10 Pipeline f f 30.00', 'an empty value is the one of the stage');

    PERFORM pg_temp.expect_error(format('UPDATE crm.opportunity SET forecast_category = ''Closed'' WHERE id = %L', v_deal), 'only a won deal');
    PERFORM pg_temp.expect_error(format('UPDATE crm.opportunity SET probability = 101 WHERE id = %L', v_deal), 'opportunity_probability_check');
    UPDATE crm.opportunity SET stage = 'Closed Won', probability = 30, forecast_category = 'Commit' WHERE id = v_deal;
    PERFORM pg_temp.is_deal(v_deal, '100 Closed t t 300.03', 'a won deal is certain');
    UPDATE crm.opportunity SET stage = 'Closed Lost' WHERE id = v_deal;
    PERFORM pg_temp.is_deal(v_deal, '0 Omitted t f 0.00', 'a lost deal is out of the forecast');
    UPDATE crm.opportunity SET stage = 'Negotiation/Review' WHERE id = v_deal;
    PERFORM pg_temp.is_deal(v_deal, '90 Commit f f 270.03', 'an opened deal gets the settings of its stage');

    -- Стадии нет в пиклисте: новая сделка открыта, стоявшая остаётся какой была.
    INSERT INTO crm.opportunity (name, close_date, stage) VALUES ('Odd', '2027-01-10', 'Unheard of') RETURNING id INTO v_other;
    PERFORM pg_temp.is_deal(v_other, '0 Pipeline f f 0.00', 'an unknown stage promises nothing');
    UPDATE crm.opportunity SET stage = 'Closed Won' WHERE id = v_other;
    DELETE FROM crm.picklist_value WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'stage' AND value = 'Closed Won';
    UPDATE crm.opportunity SET next_step = 'x' WHERE id = v_other;
    PERFORM pg_temp.is_deal(v_other, '100 Closed t t 0.00', 'a deal in a removed stage stays won');
    UPDATE crm.opportunity SET probability = 5, forecast_category = 'Pipeline' WHERE id = v_other;
    PERFORM pg_temp.is_deal(v_other, '100 Closed t t 0.00', 'and certain');
    UPDATE crm.opportunity SET stage = 'Unheard of' WHERE id = v_other;
    UPDATE crm.opportunity SET probability = NULL, forecast_category = NULL WHERE id = v_other;
    PERFORM pg_temp.is_deal(v_other, '0 Pipeline f f 0.00', 'an open one is never without a category');
    PERFORM pg_temp.expect_error(format('UPDATE crm.opportunity SET forecast_category = ''Closed'' WHERE id = %L', v_other), 'only a won deal');

    -- Тип стадии сменился: открытая сделка закрывается, удалённую приводит в порядок возврат из корзины.
    PERFORM crm.delete_record(v_deal);
    UPDATE crm.picklist_value SET stage_type = 'won', probability = 100, forecast_category = 'Closed'
     WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'stage' AND value = 'Negotiation/Review';
    PERFORM crm.apply_stage_types();
    PERFORM crm.undelete_record(v_deal);
    PERFORM pg_temp.is_deal(v_deal, '100 Closed t t 300.03', 'a restored deal follows the new type');
    UPDATE crm.picklist_value SET stage_type = 'open', probability = 80, forecast_category = 'Best Case'
     WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'stage' AND value = 'Negotiation/Review';
    PERFORM crm.apply_stage_types();
    PERFORM pg_temp.is_deal(v_deal, '80 Best Case f f 240.02', 'and opens again');

    PERFORM pg_temp.expect_error('UPDATE crm.picklist_value SET probability = 50 WHERE column_name = ''stage'' AND value = ''Closed Lost''', 'picklist_value_stage_check');
    PERFORM pg_temp.expect_error('UPDATE crm.picklist_value SET stage_type = ''open'', probability = 1, forecast_category = ''Commit'' WHERE column_name = ''lead_source''', 'picklist_value_stage_check');
    PERFORM pg_temp.expect_error('INSERT INTO crm.sales_plan (user_id, month, amount) VALUES (crm.system_user_id(), ''2027-01-02'', 1)', 'sales_plan_month_check');
END;
$$;
ROLLBACK;
