-- 0042_price_rules.sql
-- Правила цены (MC-31, docs/price-rules.md): сами правила, их таблицы, право роли вести их и срок
-- действия у цены прайс-листа. Считает сервер (server/src/pricing.rs, quotes.rs).

-- ---------------------------------------------------------------------------
-- Правило. Применяются в порядке position; что значат поля — docs/price-rules.md.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.price_rule (
    id          uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
    label       text    NOT NULL
        CONSTRAINT price_rule_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    position    integer NOT NULL,
    is_active   boolean NOT NULL DEFAULT false,
    valid_from  date,
    valid_to    date,
    -- Формат фильтра; ни одного условия — правило действует на все строки.
    condition   jsonb   NOT NULL
        CONSTRAINT price_rule_condition_check CHECK (jsonb_typeof(condition -> 'conditions') = 'array'),
    effect      text    NOT NULL CONSTRAINT price_rule_effect_check
        CHECK (effect IN ('discount_percent', 'discount_amount', 'markup_percent', 'markup_amount', 'price')),
    base        text    NOT NULL DEFAULT 'current'
        CONSTRAINT price_rule_base_check CHECK (base IN ('list', 'current')),
    -- {"kind": "number", "value": "10"} | {"kind": "formula", "expression": "…"}
    -- | {"kind": "table", "keys": […], "measure": …, "scope": …, "tiers": …}
    value       jsonb   NOT NULL CONSTRAINT price_rule_value_check
        CHECK (value ->> 'kind' IN ('number', 'formula', 'table')),
    -- Из правил одной группы действует одно — самое выгодное клиенту.
    best_of     text    CONSTRAINT price_rule_best_of_check
        CHECK (btrim(best_of) = best_of AND char_length(best_of) BETWEEN 1 AND 80),
    -- Сработало — следующие правила не смотрятся.
    is_last     boolean NOT NULL DEFAULT false,
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT price_rule_dates_check CHECK (valid_to >= valid_from)
);

COMMENT ON TABLE crm.price_rule IS 'Правила цены: скидки и наценки строк квоты; считает сервер.';

CREATE UNIQUE INDEX price_rule_label_key ON crm.price_rule (lower(label));

-- Таблица правила. Пустой ключ — «любое». Сортировка "C" — как у Id записей, с которыми ключи сравнивают:
-- с обычной индекс не работал бы.
CREATE TABLE crm.price_rule_row (
    rule_id       uuid NOT NULL REFERENCES crm.price_rule (id) ON DELETE CASCADE,
    key1          text COLLATE "C" NOT NULL DEFAULT '',
    key2          text COLLATE "C" NOT NULL DEFAULT '',
    key3          text COLLATE "C" NOT NULL DEFAULT '',
    key4          text COLLATE "C" NOT NULL DEFAULT '',
    quantity_from numeric NOT NULL DEFAULT 0 CONSTRAINT price_rule_row_from_check CHECK (quantity_from >= 0),
    value         numeric NOT NULL CONSTRAINT price_rule_row_value_check CHECK (value >= 0),
    PRIMARY KEY (rule_id, key1, key2, key3, key4, quantity_from)
);

COMMENT ON TABLE crm.price_rule_row IS 'Строки таблицы правила цены: ключи, порог «от» и значение.';

-- Поля, которые правило называет: такое поле не удалить, а его правка в строке или шапке меняет цену.
CREATE TABLE crm.price_rule_field (
    rule_id     uuid     NOT NULL REFERENCES crm.price_rule (id) ON DELETE CASCADE,
    used_rel    regclass NOT NULL,
    used_column text     NOT NULL,
    PRIMARY KEY (rule_id, used_rel, used_column),
    CONSTRAINT price_rule_field_fkey
        FOREIGN KEY (used_rel, used_column) REFERENCES crm.field (object_rel, column_name)
);

CREATE INDEX price_rule_field_used_idx ON crm.price_rule_field (used_rel, used_column);

-- От каких полей зависят названные: сами поля, поля внутри формул и слагаемые сводных полей.
CREATE FUNCTION crm.fields_behind(p_rels regclass[], p_columns text[]) RETURNS TABLE (used_rel regclass, used_column text)
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE behind (rel, col) AS (
        SELECT * FROM unnest(p_rels, p_columns)
        UNION
        SELECT n.rel, n.col
          FROM behind b
         CROSS JOIN LATERAL (
              SELECT r.used_rel, r.used_column FROM crm.formula_reference r
               WHERE r.object_rel = b.rel AND r.column_name = b.col
              UNION ALL
              SELECT u.child_rel, coalesce(u.summarized_column, u.relationship_column) FROM crm.rollup u
               WHERE u.object_rel = b.rel AND u.column_name = b.col) AS n (rel, col)
    )
    SELECT rel, col FROM behind
$$;

-- 0039 + правила цены.
CREATE OR REPLACE FUNCTION crm.field_blockers(p_object regclass, p_column text) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    f          crm.field;
    v_blockers text[] := '{}';
BEGIN
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;
    IF f.is_system THEN
        RETURN ARRAY['it is a system field'];
    ELSIF NOT f.is_custom THEN
        RETURN ARRAY['it is a standard field'];
    END IF;

    SELECT v_blockers || coalesce(array_agg(
               format('roll-up summary field "%s" of %s is calculated from it', rf.label, o.label)
               ORDER BY o.label, rf.label), '{}')
      INTO v_blockers
      FROM crm.rollup ru
      JOIN crm.field rf ON rf.object_rel = ru.object_rel AND rf.column_name = ru.column_name
      JOIN crm.object_type o ON o.rel = ru.object_rel
     WHERE ru.child_rel = p_object AND p_column IN (ru.summarized_column, ru.relationship_column);

    SELECT v_blockers || coalesce(array_agg(
               format('formula field "%s" of %s uses it', ff.label, o.label) ORDER BY o.label, ff.label), '{}')
      INTO v_blockers
      FROM (SELECT DISTINCT object_rel, column_name FROM crm.formula_reference
             WHERE used_rel = p_object AND used_column = p_column) fr
      JOIN crm.field ff ON ff.object_rel = fr.object_rel AND ff.column_name = fr.column_name
      JOIN crm.object_type o ON o.rel = fr.object_rel;

    SELECT v_blockers || coalesce(array_agg(format('picklist "%s" depends on it', d.label) ORDER BY d.label), '{}')
      INTO v_blockers
      FROM crm.field d
     WHERE d.object_rel = p_object AND d.controlling_field = p_column;

    -- Условие по самому полю, по полю за ним (если это ссылка) или по нему через
    -- ссылку другого объекта; либо сообщение показывается у этого поля.
    SELECT v_blockers || coalesce(array_agg(
               format('validation rule "%s" of %s uses it', r.label, o.label) ORDER BY o.label, lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.validation_rule r
      JOIN crm.object_type o ON o.rel = r.object_rel
     WHERE (r.object_rel = p_object AND r.error_field = p_column)
        OR EXISTS (SELECT 1
                     FROM crm.field_paths(p_object, p_column) p,
                          jsonb_array_elements(r.condition -> 'conditions') AS e (c)
                    WHERE p.view_rel = r.object_rel
                      AND crm.path_matches(e.c ->> 'field', p.exact, p.prefix));

    -- Правило цены называет поле в условии, таблице или формуле.
    SELECT v_blockers || coalesce(array_agg(format('price rule "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.price_rule r
     WHERE EXISTS (SELECT 1 FROM crm.price_rule_field u
                    WHERE u.rule_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    IF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND sharing = 'private') THEN
        v_blockers := v_blockers || 'records of other users are private, and that needs an owner'::text;
    END IF;
    RETURN v_blockers;
END;
$$;

-- ---------------------------------------------------------------------------
-- Право роли «управление ценами»: правила, их таблицы и проверка.
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.role', 'manage_pricing', 'checkbox', 'Manage Price Rules');

CREATE FUNCTION crm.manages_pricing(p_user text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.app_user WHERE id = p_user AND is_admin)
        OR EXISTS (SELECT 1 FROM crm.role WHERE id IN (SELECT crm.user_role_ids(p_user)) AND manage_pricing AND NOT is_deleted)
$$;

-- ---------------------------------------------------------------------------
-- Срок действия цены. У одного продукта может быть несколько цен одной модели, если сроки не пересекаются:
-- будущий прайс заводят заранее.
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.pricebook_entry', 'valid_from', 'date', 'Valid From');
SELECT crm.add_field('crm.pricebook_entry', 'valid_to',   'date', 'Valid To');
ALTER TABLE crm.pricebook_entry
    ADD CONSTRAINT pricebook_entry_dates_check CHECK (valid_to >= valid_from);

DROP INDEX crm.pricebook_entry_product_key;
CREATE UNIQUE INDEX pricebook_entry_product_key
    ON crm.pricebook_entry (pricebook_id, product_id, selling_model, billing_period, valid_from) NULLS NOT DISTINCT
    WHERE NOT is_deleted;

CREATE FUNCTION crm.tg_pricebook_entry_dates() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_other text;
BEGIN
    -- Цены одного продукта заводятся по очереди: встречную, ещё не зафиксированную, запрос ниже не увидел бы.
    PERFORM pg_advisory_xact_lock(hashtextextended('crm.pricebook_entry ' || NEW.pricebook_id || ' ' || NEW.product_id, 0));
    SELECT e.name INTO v_other
      FROM crm.pricebook_entry e
     WHERE e.pricebook_id = NEW.pricebook_id AND e.product_id = NEW.product_id
       AND e.selling_model = NEW.selling_model AND e.billing_period IS NOT DISTINCT FROM NEW.billing_period
       AND e.id <> NEW.id AND NOT e.is_deleted
       -- Одинаковое начало отвергает уникальный индекс: это повтор цены.
       AND e.valid_from IS DISTINCT FROM NEW.valid_from
       AND daterange(e.valid_from, e.valid_to, '[]') && daterange(NEW.valid_from, NEW.valid_to, '[]')
     LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'the dates overlap with another price of this product: %', v_other USING COLUMN = 'valid_from';
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER dates_do_not_overlap
    AFTER INSERT OR UPDATE OF pricebook_id, product_id, selling_model, billing_period, valid_from, valid_to, is_deleted
    ON crm.pricebook_entry
    FOR EACH ROW WHEN (NOT NEW.is_deleted) EXECUTE FUNCTION crm.tg_pricebook_entry_dates();

-- 0041 + начало срока: «Seat (Retail, Term, Year, from 2027-01-01)».
CREATE OR REPLACE FUNCTION crm.tg_pricebook_entry_name() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Если главной записи нет, имя-заглушка даёт дойти до настоящей ошибки —
    -- о незаполненной или неверной ссылке.
    NEW.name := coalesce(
        (SELECT left(p.name || ' (' || concat_ws(', ', b.name, nullif(NEW.selling_model, 'One-time'), NEW.billing_period,
                                                 'from ' || NEW.valid_from)
                     || ')', 255)
           FROM crm.product p, crm.pricebook b
          WHERE p.id = NEW.product_id AND b.id = NEW.pricebook_id),
        'Price Book Entry');
    RETURN NEW;
END;
$$;

-- Продаётся ли цена сегодня — обычная формула: по ней отбирают и подсказки, и списки.
SELECT crm.add_formula('crm.pricebook_entry', 'on_sale', 'On Sale', 'checkbox', NULL);
SELECT crm.set_formula('crm.pricebook_entry', 'on_sale',
    'is_active && (ISBLANK(valid_from) || valid_from <= TODAY()) && (ISBLANK(valid_to) || valid_to >= TODAY())',
    $sql$((coalesce(t."is_active", false) AND (((CASE WHEN t."valid_from" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."valid_from" END) IS NULL) OR coalesce((CASE WHEN t."valid_from" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."valid_from" END) <= crm.local_date(now()), false))) AND (((CASE WHEN t."valid_to" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."valid_to" END) IS NULL) OR coalesce((CASE WHEN t."valid_to" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."valid_to" END) >= crm.local_date(now()), false)))$sql$,
    ARRAY['crm.pricebook_entry', 'crm.pricebook_entry', 'crm.pricebook_entry']::regclass[],
    ARRAY['is_active', 'valid_from', 'valid_to']);
UPDATE crm.field SET is_custom = false
 WHERE object_rel = 'crm.pricebook_entry'::regclass AND column_name = 'on_sale';
SELECT crm.refresh_object_view('crm.pricebook_entry');

-- То же для запросов сервера: цена в корзине не продаётся.
CREATE FUNCTION crm.is_on_sale(e crm.pricebook_entry) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT e.is_active AND NOT e.is_deleted
       AND coalesce(e.valid_from <= crm.local_date(now()), true)
       AND coalesce(e.valid_to >= crm.local_date(now()), true)
$$;

-- Кто видит цену, видит и её срок.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f)
   AND f.object_rel = 'crm.pricebook_entry'::regclass AND f.column_name IN ('valid_from', 'valid_to', 'on_sale')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Цены строк, которых правка не касалась: правило смотрит на всю квоту, поэтому меняются и они. Пишет их
-- сервер, как сводные поля, — автор последнего изменения строки остаётся прежним.
-- ---------------------------------------------------------------------------

-- p_prices: [{"id", "list_price", "unit_price", "total_price", "steps"}, …]
CREATE FUNCTION crm.save_line_prices(p_prices jsonb) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
BEGIN
    UPDATE crm.quote_line l
       SET list_price = x.list_price, unit_price = x.unit_price, total_price = x.total_price
      FROM jsonb_to_recordset(p_prices) AS x (id text, list_price numeric, unit_price numeric, total_price numeric)
     WHERE l.id = x.id
       AND ROW(l.list_price, l.unit_price, l.total_price) IS DISTINCT FROM ROW(x.list_price, x.unit_price, x.total_price);
    INSERT INTO crm.quote_line_pricing (line_id, steps)
    SELECT x.id, x.steps FROM jsonb_to_recordset(p_prices) AS x (id text, steps jsonb)
        ON CONFLICT (line_id) DO UPDATE SET steps = excluded.steps;
END;
$$;
