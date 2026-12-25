-- quotes_test.sql
-- Продукты сделки из основной квоты (0041): смена основной, корзина, окончательное удаление, валюта.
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

-- Продукты сделки не из корзины: «количество=сумма».
CREATE FUNCTION pg_temp.products(p_deal text) RETURNS text LANGUAGE sql AS $$
    SELECT coalesce(string_agg(quantity::int || '=' || total_price::int, ' ' ORDER BY total_price), '')
      FROM crm.opportunity_product WHERE opportunity_id = p_deal AND NOT is_deleted
$$;

DO $$
DECLARE
    v_book text; v_other text; v_seat text; v_deal text; v_product text; v_entry text; v_term text; v_foreign text;
    v_manual text; v_a text; v_b text; v_line text;
BEGIN
    INSERT INTO crm.pricebook (name) VALUES ('Retail') RETURNING id INTO v_book;
    INSERT INTO crm.pricebook (name, currency) VALUES ('Other', 'EUR') RETURNING id INTO v_other;
    INSERT INTO crm.product (name) VALUES ('Seat') RETURNING id INTO v_product;
    INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (v_book, v_product, 50) RETURNING id INTO v_entry;
    INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price, selling_model, billing_period)
    VALUES (v_book, v_product, 1000, 'Term', 'Year') RETURNING id INTO v_term;
    ASSERT (SELECT name FROM crm.pricebook_entry WHERE id = v_term) = 'Seat (Retail, Term, Year)', 'the model is in the name';
    PERFORM pg_temp.expect_error(format('INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (%L, %L, 1)', v_book, v_product), 'pricebook_entry_product_key');
    PERFORM pg_temp.expect_error(format('INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price, selling_model) VALUES (%L, %L, 1, ''Evergreen'')', v_book, v_product), 'billing_period_check');
    INSERT INTO crm.opportunity (name, close_date, stage, pricebook_id) VALUES ('Deal', current_date, 'Prospecting', v_book) RETURNING id INTO v_deal;

    -- Валюта: пока строк нет, пустая квота получает новую.
    INSERT INTO crm.quote (opportunity_id) VALUES (v_deal) RETURNING id INTO v_a;
    UPDATE crm.pricebook SET currency = 'GBP' WHERE id = v_book;
    ASSERT (SELECT currency FROM crm.quote WHERE id = v_a) = 'GBP', 'an empty quote follows the currency';
    INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity) VALUES (v_deal, v_entry, 7) RETURNING id INTO v_manual;
    PERFORM pg_temp.expect_error(format('UPDATE crm.pricebook SET currency = ''EUR'' WHERE id = %L', v_book), 'there are opportunities with prices');
    INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity, term, unit_price, total_price)
    VALUES (v_a, v_term, 1, 2, 1000, 2000) RETURNING id INTO v_line;
    PERFORM pg_temp.expect_error(format('UPDATE crm.pricebook SET currency = ''EUR'' WHERE id = %L', v_book), 'currency cannot be changed');
    ASSERT (SELECT currency FROM crm.quote WHERE id = v_a) = 'GBP', 'a refused currency leaves the quotes alone';
    PERFORM pg_temp.expect_error(format('UPDATE crm.pricebook_entry SET billing_period = ''Month'' WHERE id = %L', v_term), 'cannot be changed');
    PERFORM pg_temp.expect_error(format('UPDATE crm.pricebook_entry SET selling_model = ''Evergreen'' WHERE id = %L', v_term), 'cannot be changed');
    -- Цена, по которой ничего не продавали, свободна.
    UPDATE crm.pricebook_entry SET selling_model = 'Evergreen', billing_period = 'Month' WHERE id = v_entry;
    UPDATE crm.pricebook_entry SET selling_model = 'One-time', billing_period = NULL WHERE id = v_entry;
    ASSERT pg_temp.products(v_deal) = '7=350', 'a quote that is not primary leaves the deal alone';

    -- Основная квота заменяет введённое вручную; другая основная — её.
    UPDATE crm.quote SET is_primary = true WHERE id = v_a;
    ASSERT pg_temp.products(v_deal) = '1=2000', 'the term is counted';
    ASSERT (SELECT amount FROM crm.opportunity WHERE id = v_deal) = 2000, 'amount follows the quote';
    INSERT INTO crm.quote (opportunity_id, is_primary) VALUES (v_deal, true) RETURNING id INTO v_b;
    INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity, unit_price, total_price) VALUES (v_b, v_entry, 3, 50, 150);
    ASSERT pg_temp.products(v_deal) = '3=150' AND NOT (SELECT is_primary FROM crm.quote WHERE id = v_a), 'one primary quote';
    PERFORM pg_temp.expect_error(format('SELECT crm.undelete_record(%L)', v_manual), 'primary quote');

    -- Корзина: сделка возвращается со своими продуктами, прежняя основная — уже не основной.
    PERFORM crm.delete_record(v_deal);
    PERFORM crm.undelete_record(v_deal);
    ASSERT pg_temp.products(v_deal) = '3=150', 'the deal comes back with its products';
    PERFORM crm.delete_record(v_b);
    ASSERT pg_temp.products(v_deal) = '', 'a deleted quote takes its products away';
    UPDATE crm.quote SET is_primary = true WHERE id = v_a;
    PERFORM crm.undelete_record(v_b);
    ASSERT pg_temp.products(v_deal) = '1=2000' AND NOT (SELECT is_primary FROM crm.quote WHERE id = v_b), 'the new primary stays';

    -- Квоту удалили совсем, пока сделка в корзине: копии не становятся ручными продуктами.
    PERFORM crm.delete_record(v_a);
    PERFORM crm.undelete_record(v_a);
    PERFORM crm.delete_record(v_deal);
    PERFORM crm.purge_record(v_a);
    PERFORM crm.undelete_record(v_deal);
    ASSERT pg_temp.products(v_deal) = '', 'a purged quote leaves no products';
    ASSERT (SELECT count(*) FROM crm.opportunity_product WHERE quote_line_id IS NOT NULL) = 0, 'no copies are left';

    -- Строка из корзины не возвращается в квоту, которой сменили прайс-лист.
    SELECT id INTO v_line FROM crm.quote_line WHERE quote_id = v_b;
    PERFORM pg_temp.expect_error(format('UPDATE crm.quote SET pricebook_id = %L WHERE id = %L', v_other, v_b), 'while the quote has lines');
    PERFORM crm.delete_record(v_line);
    UPDATE crm.quote SET pricebook_id = v_other WHERE id = v_b;
    ASSERT (SELECT currency FROM crm.quote WHERE id = v_b) = 'EUR', 'the currency follows the price book';
    PERFORM pg_temp.expect_error(format('SELECT crm.undelete_record(%L)', v_line), 'another price book');

    -- Предел строк держит и возврат из корзины.
    INSERT INTO crm.quote (opportunity_id, pricebook_id) VALUES (v_deal, v_book) RETURNING id INTO v_a;
    INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity, unit_price, total_price)
    VALUES (v_a, v_entry, 1, 50, 50) RETURNING id INTO v_line;
    PERFORM crm.delete_record(v_line);
    INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity, sort_order, unit_price, total_price)
    SELECT v_a, v_entry, 1, n, 50, 50 FROM generate_series(1, 1000) n;
    PERFORM pg_temp.expect_error(format('SELECT crm.undelete_record(%L)', v_line), 'at most 1000 lines');
END;
$$;
ROLLBACK;
