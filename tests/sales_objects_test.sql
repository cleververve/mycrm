-- Проверки стандартных объектов продаж: Lead, Product, Pricebook, PricebookEntry,
-- Opportunity, OpportunityProduct.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/sales_objects_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

-- Ожидает, что p_sql упадёт с ошибкой, текст которой содержит p_like.
CREATE FUNCTION pg_temp.expect_error(p_sql text, p_like text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    BEGIN
        EXECUTE p_sql;
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM NOT LIKE '%' || p_like || '%' THEN
            RAISE EXCEPTION 'expected error like "%", got "%"', p_like, SQLERRM;
        END IF;
        RETURN;
    END;
    RAISE EXCEPTION 'expected error like "%", but statement succeeded: %', p_like, p_sql;
END;
$$;

-- Расхождения реестра полей с таблицей: колонка без поля, поле без колонки,
-- несовпадение обязательности.
CREATE FUNCTION pg_temp.field_mismatch(p_object regclass) RETURNS text
LANGUAGE sql AS $$
    SELECT string_agg(coalesce(a.attname::text, '-') || '/' || coalesce(f.column_name, '-'), ', ')
      FROM (SELECT attname, attnotnull FROM pg_attribute
             WHERE attrelid = p_object AND attnum > 0 AND NOT attisdropped) a
      FULL JOIN (SELECT column_name, is_required, type, is_system FROM crm.field
                  WHERE object_rel = p_object AND NOT crm.is_formula(object_rel, column_name)
                    AND column_name NOT IN ('last_viewed_date', 'last_referenced_date')) f
        ON f.column_name = a.attname
     WHERE a.attname IS NULL OR f.column_name IS NULL
        OR (NOT f.is_system AND f.type NOT IN ('checkbox', 'attributes') AND a.attnotnull
            AND NOT f.is_required AND NOT EXISTS (
                SELECT 1 FROM crm.rollup ru WHERE ru.object_rel = p_object AND ru.column_name = f.column_name))
        OR (NOT f.is_system AND f.is_required AND NOT a.attnotnull)
$$;

DO $$
DECLARE
    v_sys    text := crm.system_user_id();
    v_alice  text;
    v_acme   text;
    v_ann   text;
    v_std    text;
    v_promo  text;
    v_laptop text;
    v_mouse  text;
    v_e1     text;
    v_e2     text;
    v_e3     text;
    v_opp    text;
    v_other  text;
    v_line1  text;
    v_line2  text;
    v_obj    regclass;
    r        record;
BEGIN
    -- Объекты зарегистрированы со стандартными префиксами и описаны полностью.
    ASSERT (SELECT string_agg(key_prefix, ',' ORDER BY key_prefix) FROM crm.object_type
             WHERE rel IN ('crm.lead'::regclass, 'crm.product'::regclass, 'crm.pricebook'::regclass,
                           'crm.pricebook_entry'::regclass, 'crm.opportunity'::regclass,
                           'crm.opportunity_product'::regclass)) = '006,00Q,00k,01s,01t,01u', 'key prefixes';
    FOREACH v_obj IN ARRAY ARRAY['crm.lead', 'crm.product', 'crm.pricebook', 'crm.pricebook_entry',
                                 'crm.opportunity', 'crm.opportunity_product']::regclass[] LOOP
        ASSERT pg_temp.field_mismatch(v_obj) IS NULL, v_obj || ': ' || pg_temp.field_mismatch(v_obj);
    END LOOP;
    ASSERT NOT EXISTS (
        SELECT 1 FROM crm.field f
         WHERE f.type IN ('picklist', 'multipicklist')
           AND NOT EXISTS (SELECT 1 FROM crm.picklist_value v
                            WHERE v.object_rel = f.object_rel AND v.column_name = f.column_name)),
        'every picklist has values, Account and Contact included';
    ASSERT (SELECT string_agg(v.column_name || '=' || v.value, ', ' ORDER BY v.column_name)
              FROM crm.picklist_value v
             WHERE v.is_default AND v.object_rel IN ('crm.lead'::regclass, 'crm.opportunity'::regclass))
           = 'stage=Prospecting, status=Open - Not Contacted', 'default picklist values';
    ASSERT (SELECT string_agg(value, ',' ORDER BY sort_order) FROM crm.picklist_value
             WHERE object_rel = 'crm.lead'::regclass AND column_name = 'rating') = 'Hot,Warm,Cold', 'values keep their order';
    ASSERT (SELECT string_agg(rl.column_name || ':' || rl.type, ',' ORDER BY rl.column_name)
              FROM crm.relationship rl WHERE rl.child_rel = 'crm.opportunity_product'::regclass)
           = 'opportunity_id:masterdetail,pricebook_entry_id:lookup,product_id:lookup,quote_line_id:lookup', 'opportunity product relationships';
    ASSERT (SELECT string_agg(rl.column_name || ':' || rl.type, ',' ORDER BY rl.column_name)
              FROM crm.relationship rl WHERE rl.child_rel = 'crm.pricebook_entry'::regclass)
           = 'derived_class_id:lookup,derived_product_id:lookup,pricebook_id:masterdetail,product_id:masterdetail', 'price book entry is a junction';
    ASSERT (SELECT string_agg(rl.column_name || ':' || rl.type, ',' ORDER BY rl.column_name)
              FROM crm.relationship rl WHERE rl.child_rel = 'crm.opportunity'::regclass)
           = 'account_id:lookup,owner_id:lookup,pricebook_id:lookup', 'opportunity relationships';
    SELECT * INTO r FROM crm.rollup WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'amount';
    ASSERT r.child_rel = 'crm.opportunity_product'::regclass AND r.function = 'sum'
           AND r.summarized_column = 'total_price' AND r.relationship_column = 'opportunity_id', 'amount is a rollup';
    ASSERT (SELECT bool_and(is_read_only) FROM crm.field
             WHERE (object_rel, column_name) IN (('crm.opportunity_product'::regclass, 'total_price'),
                                                 ('crm.opportunity_product'::regclass, 'product_id'),
                                                 ('crm.pricebook_entry'::regclass, 'name'),
                                                 ('crm.lead'::regclass, 'name'))), 'computed fields are read-only';

    PERFORM set_config('crm.user_id', v_sys, true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 't_alice') RETURNING id INTO v_alice;
    PERFORM set_config('crm.user_id', v_alice, true);

    -- Lead: имя собирается, владелец и статус по умолчанию, фамилия и компания обязательны.
    INSERT INTO crm.v_lead (first_name, last_name, company) VALUES ('Ann', 'Lee', 'Globex') RETURNING id INTO v_ann;
    SELECT * INTO r FROM crm.v_lead WHERE id = v_ann;
    ASSERT r.id LIKE '00Q%' AND r.name = 'Ann Lee' AND r.owner_id = v_alice AND r.status = 'Open - Not Contacted',
           'lead defaults: ' || r.name || ' / ' || r.status;
    UPDATE crm.lead SET first_name = NULL, last_name = 'Lee-Wong' WHERE id = v_ann;
    ASSERT (SELECT name FROM crm.lead WHERE id = v_ann) = 'Lee-Wong', 'lead name follows the person';
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.lead (last_name) VALUES ('NoCompany')$q$, 'company');
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.lead (company) VALUES ('NoName')$q$, 'last_name');
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.lead (last_name, company) VALUES (' ', 'X')$q$, 'lead_last_name_not_blank_check');
    -- Значения пиклиста база не ограничивает.
    UPDATE crm.lead SET status = 'Something else' WHERE id = v_ann;

    -- Продукты и прайс-листы.
    SELECT id INTO STRICT v_std FROM crm.pricebook WHERE is_standard;
    ASSERT (SELECT name FROM crm.pricebook WHERE id = v_std) = 'Standard Price Book', 'standard price book is seeded';
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.pricebook (name, is_standard) VALUES ('Another standard', true)$q$, 'pricebook_standard_key');
    INSERT INTO crm.pricebook (name) VALUES ('Promo') RETURNING id INTO v_promo;
    ASSERT (SELECT is_active AND NOT is_standard FROM crm.pricebook WHERE id = v_promo), 'price book defaults';
    INSERT INTO crm.product (name, product_code) VALUES ('Laptop', 'LT-1') RETURNING id INTO v_laptop;
    INSERT INTO crm.product (name) VALUES ('Mouse') RETURNING id INTO v_mouse;
    ASSERT (SELECT is_active FROM crm.product WHERE id = v_laptop), 'product is active by default';

    INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (v_std, v_laptop, 1000) RETURNING id INTO v_e1;
    INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (v_std, v_mouse, 19.99) RETURNING id INTO v_e2;
    INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (v_promo, v_laptop, 900) RETURNING id INTO v_e3;
    SELECT * INTO r FROM crm.pricebook_entry WHERE id = v_e1;
    ASSERT r.id LIKE '01u%' AND r.name = 'Laptop (Standard Price Book)' AND r.is_active, 'price book entry: ' || r.name;
    ASSERT (SELECT name FROM crm.pricebook_entry WHERE id = v_e3) = 'Laptop (Promo)', 'entry is named after product and price book';
    -- Переименования доходят до строк, не трогая их last_modified_*.
    PERFORM set_config('crm.user_id', v_sys, true);
    UPDATE crm.product SET name = 'Laptop Pro' WHERE id = v_laptop;
    UPDATE crm.pricebook SET name = 'Promo 2027' WHERE id = v_promo;
    UPDATE crm.pricebook_entry SET name = 'By hand' WHERE id = v_e2;
    PERFORM set_config('crm.user_id', v_alice, true);
    SELECT * INTO r FROM crm.pricebook_entry WHERE id = v_e3;
    ASSERT r.name = 'Laptop Pro (Promo 2027)' AND r.last_modified_by_id = v_alice, 'renamed: ' || r.name;
    ASSERT (SELECT name FROM crm.pricebook_entry WHERE id = v_e1) = 'Laptop Pro (Standard Price Book)'
       AND (SELECT name FROM crm.pricebook_entry WHERE id = v_e2) = 'Mouse (Standard Price Book)', 'name is not typed in';
    UPDATE crm.product SET name = 'Laptop' WHERE id = v_laptop;
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price) VALUES (%L, %L, 5)$q$, v_std, v_laptop),
        'pricebook_entry_product_key');
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.pricebook_entry (pricebook_id, product_id) VALUES (%L, %L)$q$, v_promo, v_mouse), 'unit_price');
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.pricebook_entry (product_id, unit_price) VALUES (%L, 5)$q$, v_mouse), 'pricebook_id');

    -- Сделка: без строк сумма равна нулю.
    INSERT INTO crm.account (name) VALUES ('Acme') RETURNING id INTO v_acme;
    INSERT INTO crm.v_opportunity (name, account_id, close_date, stage, pricebook_id)
    VALUES ('Big deal', v_acme, '2027-03-31', 'Prospecting', v_std) RETURNING id INTO v_opp;
    INSERT INTO crm.opportunity (name, close_date, stage) VALUES ('Other deal', '2027-01-01', 'Qualification')
    RETURNING id INTO v_other;
    SELECT * INTO r FROM crm.v_opportunity WHERE id = v_opp;
    ASSERT r.id LIKE '006%' AND r.owner_id = v_alice AND r.amount = 0, 'new opportunity: amount ' || r.amount;
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.opportunity (name, stage) VALUES ('x', 'Prospecting')$q$, 'close_date');
    PERFORM pg_temp.expect_error($q$INSERT INTO crm.opportunity (name, close_date) VALUES ('x', '2027-01-01')$q$, 'stage');
    PERFORM pg_temp.expect_error(
        $q$INSERT INTO crm.opportunity (name, close_date, stage, probability) VALUES ('x', '2027-01-01', 'P', 101)$q$,
        'opportunity_probability_check');

    -- Строки сделки: продукт и цена берутся из прайс-листа, сумма строки считается сама.
    INSERT INTO crm.v_opportunity_product (opportunity_id, pricebook_entry_id, quantity)
    VALUES (v_opp, v_e1, 2) RETURNING id INTO v_line1;
    SELECT * INTO r FROM crm.opportunity_product WHERE id = v_line1;
    ASSERT r.id LIKE '00k%' AND r.name ~ '^OP-\d{6}$' AND r.product_id = v_laptop
           AND r.unit_price = 1000 AND r.total_price = 2000, 'line defaults: ' || r.unit_price || ' / ' || r.total_price;
    INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity, unit_price, discount)
    VALUES (v_opp, v_e2, 3, 15, 10) RETURNING id INTO v_line2;
    ASSERT (SELECT total_price FROM crm.opportunity_product WHERE id = v_line2) = 40.50, 'own price and a discount';
    ASSERT (SELECT amount FROM crm.opportunity WHERE id = v_opp) = 2040.50, 'amount is the sum of the lines';
    ASSERT (SELECT amount FROM crm.opportunity WHERE id = v_other) = 0, 'another opportunity is untouched';

    UPDATE crm.opportunity_product SET quantity = 1.5, total_price = 1 WHERE id = v_line1;
    ASSERT (SELECT total_price FROM crm.opportunity_product WHERE id = v_line1) = 1500, 'total price cannot be set by hand';
    -- Продукт строки следует за строкой прайс-листа; очищенная цена возвращается к прайсовой.
    UPDATE crm.opportunity_product SET product_id = v_laptop, unit_price = NULL WHERE id = v_line2;
    SELECT * INTO r FROM crm.opportunity_product WHERE id = v_line2;
    ASSERT r.product_id = v_mouse AND r.unit_price = 19.99 AND r.total_price = 53.97, 'line follows its entry: ' || r.total_price;
    UPDATE crm.opportunity_product SET pricebook_entry_id = v_e3, unit_price = 15 WHERE id = v_line2;
    ASSERT (SELECT product_id FROM crm.opportunity_product WHERE id = v_line2) = v_laptop, 'another entry, another product';
    UPDATE crm.opportunity_product SET pricebook_entry_id = v_e2 WHERE id = v_line2;
    ASSERT (SELECT amount FROM crm.opportunity WHERE id = v_opp) = 1540.50, 'amount follows the line';
    UPDATE crm.opportunity_product SET discount = 100 WHERE id = v_line2;
    ASSERT (SELECT amount FROM crm.opportunity WHERE id = v_opp) = 1500, 'full discount';
    -- Цена в прайс-листе изменилась — уже добавленные строки сделок не меняются.
    UPDATE crm.pricebook_entry SET unit_price = 1200 WHERE id = v_e1;
    ASSERT (SELECT amount FROM crm.opportunity WHERE id = v_opp) = 1500, 'list price change does not rewrite deals';

    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity) VALUES (%L, %L, 0)$q$, v_opp, v_e1),
        'opportunity_product_quantity_check');
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.opportunity_product (opportunity_id, pricebook_entry_id, quantity, discount) VALUES (%L, %L, 1, 120)$q$, v_opp, v_e1),
        'opportunity_product_discount_check');
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.opportunity_product (opportunity_id, quantity, unit_price) VALUES (%L, 1, 5)$q$, v_opp),
        'pricebook_entry_id');
    PERFORM pg_temp.expect_error(
        format($q$INSERT INTO crm.opportunity_product (pricebook_entry_id, quantity) VALUES (%L, 1)$q$, v_e1), 'opportunity_id');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.opportunity_product SET opportunity_id = %L WHERE id = %L$q$, v_other, v_line1), 'cannot be changed');

    -- Сделка в корзину и обратно: строки следом, сумма сходится.
    PERFORM crm.delete_record(v_line2);
    ASSERT (SELECT amount FROM crm.opportunity WHERE id = v_opp) = 1500, 'a zero line left';
    PERFORM crm.delete_record(v_opp);
    ASSERT (SELECT is_deleted FROM crm.opportunity_product WHERE id = v_line1), 'lines follow the opportunity';
    PERFORM crm.undelete_record(v_opp);
    ASSERT (SELECT amount FROM crm.opportunity WHERE id = v_opp) = 1500
       AND NOT (SELECT is_deleted FROM crm.opportunity_product WHERE id = v_line1), 'restored with its lines';

    -- Продукт в корзину: его цены уходят из прайс-листов, строки сделок остаются.
    PERFORM crm.delete_record(v_laptop);
    ASSERT (SELECT bool_and(is_deleted) FROM crm.pricebook_entry WHERE product_id = v_laptop), 'entries follow the product';
    ASSERT NOT (SELECT is_deleted FROM crm.pricebook_entry WHERE id = v_e2), 'other products keep their prices';
    ASSERT NOT (SELECT is_deleted FROM crm.opportunity_product WHERE id = v_line1), 'deal lines are not details of a product';
    -- Продукт, который есть в сделках, окончательно не удалить: строка сделки обязана ссылаться на цену.
    PERFORM pg_temp.expect_error(format($q$SELECT crm.purge_record(%L)$q$, v_laptop), 'pricebook_entry_id');
    PERFORM crm.undelete_record(v_laptop);
    ASSERT (SELECT count(*) FROM crm.v_pricebook_entry WHERE product_id = v_laptop) = 2, 'entries restored with the product';

    -- Окончательное удаление сделки уносит строки; затем удаляется и продукт со своими ценами.
    PERFORM crm.delete_record(v_opp);
    PERFORM crm.purge_record(v_opp);
    ASSERT (SELECT count(*) FROM crm.opportunity_product) = 0, 'lines purged with the opportunity';
    PERFORM crm.delete_record(v_laptop);
    PERFORM crm.purge_record(v_laptop);
    ASSERT (SELECT count(*) FROM crm.pricebook_entry) = 1 AND (SELECT count(*) FROM crm.pricebook) = 2,
           'entries purged with the product, price books stay';

    RAISE NOTICE 'sales objects: all checks passed';
END;
$$;

ROLLBACK;
