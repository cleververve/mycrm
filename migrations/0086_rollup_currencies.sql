-- MC-62. Сводные поля по суммам в разных валютах (docs/currencies.md).
-- Стандартные сводные поля складывают строки своей же записи, валюта у них одна: они считаются как раньше. Пересчитываются свои
-- поля с признаком «Money» по полю с таким же признаком.

ALTER TABLE crm.currency_settings ADD COLUMN rollups_on date;
COMMENT ON COLUMN crm.currency_settings.rollups_on IS 'День (UTC), на который сводные суммы пересчитаны по курсам: курс, введённый на будущее, вступает в силу сам.';

-- Откуда у записей объекта валюта и день курса — то же, что currencies::moneys (server/src/currencies.rs). {c} — сама запись, {r} —
-- запись, у которой валюта (root), root_id — её Id. Строки нет — суммы в валюте компании; day пуст — сегодня.
-- Дни здесь — по UTC: число хранится одно на всех, и пояс того, кто сохранял, на него влиять не должен.
CREATE FUNCTION crm.money_source(p_rel regclass) RETURNS TABLE (root regclass, root_id text, currency text, day text)
LANGUAGE sql STABLE AS $$
    WITH roots (rel, currency, day) AS (VALUES
        ('crm.opportunity',      '{r}.currency', '{r}.close_date'),
        ('crm.quote',            '{r}.currency', '({r}.accepted_date AT TIME ZONE ''UTC'')::date'),
        ('crm.sales_order',      '{r}.currency', '{r}.order_date'),
        ('crm.invoice',          '{r}.currency', '{r}.issue_date'),
        ('crm.subscription',     '{r}.currency', '{r}.start_date'),
        ('crm.pricebook',        '{r}.currency', NULL),
        ('crm.contracted_price', '{r}.currency', NULL),
        ('crm.product',          'coalesce({r}.cost_currency, ''USD'')', NULL)
    ), parts (rel, root, root_id, day) AS (VALUES
        ('crm.opportunity_product', 'crm.opportunity', '{c}.opportunity_id', NULL),
        ('crm.quote_line',          'crm.quote',       '{c}.quote_id',       NULL),
        ('crm.quote_group',         'crm.quote',       '{c}.quote_id',       NULL),
        ('crm.order_line',          'crm.sales_order', '{c}.sales_order_id', NULL),
        ('crm.invoice_line',        'crm.invoice',     '{c}.invoice_id',     NULL),
        ('crm.payment',             'crm.invoice',     '{c}.invoice_id',     '{c}.paid_on'),
        ('crm.pricebook_entry',     'crm.pricebook',   '{c}.pricebook_id',   NULL),
        ('crm.usage_tier',          'crm.pricebook',   '(SELECT e.pricebook_id FROM crm.pricebook_entry e WHERE e.id = {c}.pricebook_entry_id)', NULL)
    )
    SELECT r.rel::regclass, '{c}.id', r.currency, r.day FROM roots r WHERE r.rel::regclass = p_rel
    UNION ALL
    SELECT r.rel::regclass, p.root_id, r.currency, coalesce(p.day, r.day)
      FROM parts p JOIN roots r ON r.rel = p.root WHERE p.rel::regclass = p_rel
$$;

-- Колонки, из которых взято выражение money_source: p_alias — «c» или «r».
CREATE FUNCTION crm.money_columns(p_expression text, p_alias text) RETURNS text[]
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(array_agg(m[1]), '{}') FROM regexp_matches(p_expression, '\{' || p_alias || '\}\.(\w+)', 'g') m
$$;

-- Сводные поля, чьи слагаемые приводятся к одной валюте.
CREATE VIEW crm.currency_rollup AS
SELECT r.* FROM crm.rollup r
  JOIN crm.field f ON f.object_rel = r.object_rel AND f.column_name = r.column_name AND f.is_custom AND f.is_money
  JOIN crm.field s ON s.object_rel = r.child_rel AND s.column_name = r.summarized_column AND s.is_money
 WHERE r.function <> 'count';

-- Они же по порядку пересчёта: сначала записи, которые складывают, потом те, у которых итог. Так же, от дочерней к главной, блокирует
-- записи обычное сохранение, а итог итогов считается по готовым. У одного объекта — по порядку создания: складывают уже созданное.
CREATE FUNCTION crm.ordered_currency_rollups() RETURNS SETOF crm.rollup
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE up (rel, path) AS (
        SELECT DISTINCT child_rel, ARRAY[child_rel] FROM crm.currency_rollup
        UNION
        SELECT r.object_rel, up.path || r.object_rel FROM up JOIN crm.currency_rollup r ON r.child_rel = up.rel WHERE r.object_rel <> ALL (up.path)
    )
    SELECT r.object_rel, r.column_name, r.child_rel, r.relationship_column, r.function, r.summarized_column
      FROM crm.currency_rollup r JOIN pg_attribute a ON a.attrelid = r.object_rel AND a.attname = r.column_name
     ORDER BY (SELECT max(cardinality(path)) FROM up WHERE up.rel = r.object_rel), r.object_rel::text, a.attnum
$$;

-- Слагаемые: главная запись, валюта её итога, сумма, её валюта, день, не посчитан ли итог, который складывают (unready), и сумма после
-- пересчёта; NULL — курса на этот день нет.
-- $1 — главные записи, NULL — все.
CREATE FUNCTION crm.currency_rollup_items(p_object regclass, p_column text) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r        crm.rollup;
    v_source record;
    v_target record;
BEGIN
    SELECT * INTO STRICT r FROM crm.rollup WHERE object_rel = p_object AND column_name = p_column;
    SELECT * INTO v_source FROM crm.money_source(r.child_rel);
    SELECT * INTO v_target FROM crm.money_source(p_object);
    RETURN format(
        'SELECT i.*, CASE WHEN i.amount = 0 THEN 0 ELSE crm.convert_currency(i.amount, i.currency, i.target, i.day) END AS converted
           FROM (SELECT p.id AS parent_id, coalesce(%1$s, s.company_currency) AS target, c.%2$I::numeric AS amount,
                        coalesce(%3$s, s.company_currency) AS currency, coalesce(%4$s, (now() AT TIME ZONE ''UTC'')::date) AS day, %10$s AS unready
                   FROM %5$s p CROSS JOIN crm.currency_settings s %6$s
                   LEFT JOIN %7$s c ON c.%8$I = p.id AND NOT c.is_deleted %9$s
                  WHERE $1 IS NULL OR p.id = ANY ($1)) i',
        coalesce(replace(v_target.currency, '{r}', 'pr'), 'NULL'),
        r.summarized_column,
        coalesce(replace(v_source.currency, '{r}', 'cr'), 'NULL'),
        coalesce(replace(replace(v_source.day, '{r}', 'cr'), '{c}', 'c'), 'NULL'),
        p_object,
        CASE WHEN v_target.root IS NOT NULL THEN format('LEFT JOIN %s pr ON pr.id = %s', v_target.root, replace(v_target.root_id, '{c}', 'p')) END,
        r.child_rel, r.relationship_column,
        CASE WHEN v_source.root IS NOT NULL THEN format('LEFT JOIN %s cr ON cr.id = %s', v_source.root, replace(v_source.root_id, '{c}', 'c')) END,
        CASE WHEN EXISTS (SELECT 1 FROM crm.currency_rollup WHERE object_rel = r.child_rel AND column_name = r.summarized_column)
             THEN format('c.id IS NOT NULL AND c.%I IS NULL AND crm.total_unready(%L, %L, c.id)', r.summarized_column, r.child_rel, r.summarized_column)
             ELSE 'false' END);
END;
$$;

-- Почему пуст итог записи: складывать было что (true) или нечего. Спрашивать только о пустом.
CREATE FUNCTION crm.total_unready(p_object regclass, p_column text, p_id text) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_unready boolean;
BEGIN
    EXECUTE format('SELECT bool_or(i.unready OR i.amount IS NOT NULL) FROM (%s) i', crm.currency_rollup_items(p_object, p_column))
       INTO v_unready USING ARRAY[p_id];
    RETURN coalesce(v_unready, false);
END;
$$;

-- Итог в числе поля; не помещается — пусто: иначе один курс, введённый с лишними нулями, не дал бы сохранить никакой.
CREATE FUNCTION crm.fit_number(p_value numeric, p_precision integer, p_scale integer) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN abs(round(p_value, coalesce(p_scale, 0))) < CASE WHEN p_precision IS NULL THEN 9e18 ELSE power(10::numeric, p_precision - p_scale) END
                THEN round(p_value, coalesce(p_scale, 0)) END
$$;

-- 0009 + суммы в разных валютах: хоть одну пересчитать нечем — итог пуст. Неполное число приняли бы за верное формулы, фильтры и правила.
CREATE OR REPLACE FUNCTION crm.recompute_rollup(p_object regclass, p_column text, p_ids text[] DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    r           crm.rollup;
    f           crm.field;
    u           record;
    v_ids       text[];
    v_converted boolean;
    v_totals    text;
    -- Записи, которые прямо сейчас окончательно удаляются: их менять нельзя и незачем.
    v_purging   text[] := string_to_array(nullif(current_setting('crm.purging', true), ''), ',');
BEGIN
    -- Сначала блокировка родителей, затем подсчёт отдельной командой: она увидит дочерние записи, зафиксированные параллельной
    -- транзакцией, пока мы ждали. Порядок по id исключает взаимные блокировки. И когда считают все: сохранение, начатое до смены
    -- курса или признака «Money», записало бы итог по-прежнему поверх нового. Признак поэтому читаем тоже после неё.
    EXECUTE format('SELECT 1 FROM %s WHERE ($1 IS NULL OR id = ANY ($1)) AND ($2 IS NULL OR id <> ALL ($2))
                     ORDER BY id FOR NO KEY UPDATE', p_object)
      USING p_ids, v_purging;

    SELECT * INTO STRICT r FROM crm.rollup WHERE object_rel = p_object AND column_name = p_column;
    v_converted := EXISTS (SELECT 1 FROM crm.currency_rollup WHERE object_rel = p_object AND column_name = p_column);
    IF v_converted THEN
        SELECT * INTO STRICT f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
        v_totals := format(
            'SELECT i.parent_id AS id, CASE WHEN bool_or(i.unready OR (i.amount IS NOT NULL AND i.converted IS NULL)) THEN NULL
                                            ELSE crm.fit_number(%s, %L, %L) END AS v FROM (%s) i GROUP BY 1',
            CASE r.function WHEN 'sum' THEN 'coalesce(sum(i.converted), 0)' ELSE format('%s(i.converted)', r.function) END,
            f.precision, f.scale, crm.currency_rollup_items(p_object, p_column));
    ELSE
        v_totals := format(
            'SELECT m.id, (SELECT %s FROM %s c WHERE c.%I = m.id AND NOT c.is_deleted) AS v FROM %s m WHERE $1 IS NULL OR m.id = ANY ($1)',
            CASE r.function
                WHEN 'count' THEN 'count(*)'
                WHEN 'sum'   THEN format('coalesce(sum(c.%I), 0)', r.summarized_column)
                ELSE format('%s(c.%I)', r.function, r.summarized_column)
            END, r.child_rel, r.relationship_column, p_object);
    END IF;

    EXECUTE format(
        'UPDATE %1$s p SET %2$I = s.v FROM (%3$s) s
          WHERE p.id = s.id AND p.%2$I IS DISTINCT FROM s.v AND ($2 IS NULL OR p.id <> ALL ($2))',
        p_object, p_column, v_totals)
      USING p_ids, v_purging;

    -- Пустые min и max: было нечего складывать, стало нельзя посчитать — значение то же, и tg_rollup итога итогов не пересчитает.
    IF v_converted AND r.function IN ('min', 'max') THEN
        FOR u IN SELECT * FROM crm.ordered_currency_rollups() WHERE child_rel = p_object AND summarized_column = p_column LOOP
            EXECUTE format('SELECT array_agg(DISTINCT c.%1$I::text) FROM %2$s c WHERE ($1 IS NULL OR c.id = ANY ($1)) AND c.%1$I IS NOT NULL AND NOT c.is_deleted',
                           u.relationship_column, p_object) INTO v_ids USING p_ids;
            IF v_ids IS NOT NULL THEN
                PERFORM crm.recompute_rollup(u.object_rel, u.column_name, v_ids);
            END IF;
        END LOOP;
    END IF;
END;
$$;

-- 0017 + у min и max денег цифр не меньше, чем у суммы.
CREATE OR REPLACE FUNCTION crm.add_rollup(
    p_object       regclass,
    p_column       text,
    p_label        text,
    p_child        regclass,
    p_function     text,
    p_summarized   text DEFAULT NULL,
    p_relationship text DEFAULT NULL,
    p_custom       boolean DEFAULT false
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_relationship text := p_relationship;
    v_count        integer;
    v_source       crm.field;
    v_type         text;
    v_precision    integer;
    v_scale        integer;
    v_sql_type     text;
BEGIN
    IF p_column !~ '^[a-z][a-z0-9_]*$' THEN
        RAISE EXCEPTION 'invalid column name "%"', p_column
            USING HINT = 'Use lowercase latin letters, digits and underscores, starting with a letter';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object) THEN
        RAISE EXCEPTION 'table % is not a registered object', p_object;
    END IF;
    IF EXISTS (SELECT 1 FROM crm.field WHERE object_rel = p_object AND column_name = p_column)
       OR EXISTS (SELECT 1 FROM pg_attribute
                   WHERE attrelid = p_object AND attname = p_column AND NOT attisdropped) THEN
        RAISE EXCEPTION 'field %.% already exists', p_object, p_column;
    END IF;
    IF p_function IS NULL OR p_function NOT IN ('count', 'sum', 'min', 'max') THEN
        RAISE EXCEPTION 'unsupported roll-up function "%"', p_function
            USING HINT = 'Use count, sum, min or max';
    END IF;

    -- Связь, по которой собираются дочерние записи.
    IF v_relationship IS NULL THEN
        SELECT count(*), min(column_name) INTO v_count, v_relationship
          FROM crm.relationship WHERE child_rel = p_child AND parent_rel = p_object;
        IF v_count = 0 THEN
            RAISE EXCEPTION '% has no relationship to %', p_child, p_object;
        ELSIF v_count > 1 THEN
            RAISE EXCEPTION '% has several relationships to %: name the field to roll up by', p_child, p_object;
        END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM crm.relationship
                       WHERE child_rel = p_child AND column_name = v_relationship AND parent_rel = p_object) THEN
        RAISE EXCEPTION 'field %.% is not a relationship to %', p_child, v_relationship, p_object;
    END IF;

    -- Тип результата.
    IF p_function = 'count' THEN
        IF p_summarized IS NOT NULL THEN
            RAISE EXCEPTION 'count does not take a field to summarize';
        END IF;
        v_type := 'integer';
        v_sql_type := 'bigint NOT NULL DEFAULT 0';
    ELSE
        SELECT * INTO v_source FROM crm.field WHERE object_rel = p_child AND column_name = p_summarized;
        IF NOT FOUND THEN
            RAISE EXCEPTION '% needs a field of % to summarize', p_function, p_child;
        END IF;
        IF v_source.type NOT IN ('integer', 'decimal')
           AND NOT (p_function IN ('min', 'max') AND v_source.type IN ('date', 'datetime')) THEN
            RAISE EXCEPTION '% cannot summarize a % field (%.%)', p_function, v_source.type, p_child, p_summarized
                USING HINT = 'sum works on integer and decimal fields; min and max also on date and datetime';
        END IF;
        v_type := v_source.type;
        v_precision := v_source.precision;
        v_scale := v_source.scale;
        IF v_type = 'decimal' AND (p_function = 'sum' OR v_source.is_money) THEN
            -- Сумма длиннее слагаемых, а в другой валюте длиннее и одно число.
            v_precision := greatest(v_precision, 18);
        END IF;
        v_sql_type := CASE v_type
                          WHEN 'integer'  THEN 'bigint'
                          WHEN 'decimal'  THEN format('numeric(%s, %s)', v_precision, v_scale)
                          WHEN 'date'     THEN 'date'
                          WHEN 'datetime' THEN 'timestamptz'
                      END
                      || CASE WHEN p_function = 'sum' THEN ' NOT NULL DEFAULT 0' ELSE '' END;
    END IF;

    EXECUTE format('ALTER TABLE %s ADD COLUMN %I %s', p_object, p_column, v_sql_type);
    INSERT INTO crm.field (object_rel, column_name, label, type, is_read_only, precision, scale, is_custom)
    VALUES (p_object, p_column, p_label, v_type, true, v_precision, v_scale, p_custom);
    INSERT INTO crm.rollup (object_rel, column_name, child_rel, relationship_column, function, summarized_column)
    VALUES (p_object, p_column, p_child, v_relationship, p_function, p_summarized);

    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = p_child AND tgname = 'rollup_ins') THEN
        EXECUTE format('CREATE TRIGGER rollup_ins AFTER INSERT ON %s
                            REFERENCING NEW TABLE AS new_rows
                            FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_rollup()', p_child);
        EXECUTE format('CREATE TRIGGER rollup_upd AFTER UPDATE ON %s
                            REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
                            FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_rollup()', p_child);
    END IF;

    PERFORM crm.refresh_object_view(p_object);
    -- Итог по уже существующим записям.
    PERFORM crm.recompute_rollup(p_object, p_column);
END;
$$;

-- 0077 + своё сводное поле у строки: курс меняют и тогда, когда её счёт уже выставлен.
CREATE OR REPLACE FUNCTION crm.tg_invoice_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_system  boolean := crm.is_system_update();
    v_invoice crm.invoice;
    v_totals  text[];
BEGIN
    -- Продукт, подписку или строку заказа удалили окончательно: ссылку очищает сама база.
    IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1
       AND to_jsonb(NEW) - ARRAY['product_id', 'subscription_id', 'order_line_id', 'system_modstamp']
           = to_jsonb(OLD) - ARRAY['product_id', 'subscription_id', 'order_line_id', 'system_modstamp'] THEN
        RETURN NEW;
    END IF;
    -- Пересчитан только итог своего сводного поля: содержание выставленного счёта прежнее.
    IF TG_OP = 'UPDATE' AND v_system THEN
        SELECT array_agg(column_name) || 'system_modstamp'::text INTO v_totals FROM crm.rollup WHERE object_rel = TG_RELID;
        IF to_jsonb(NEW) - v_totals = to_jsonb(OLD) - v_totals THEN
            RETURN NEW;
        END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.invoice_id <> OLD.invoice_id THEN
        RAISE EXCEPTION 'a line cannot be moved to another invoice' USING COLUMN = 'invoice_id', HINT = 'validation_failed';
    END IF;
    -- Выставляют счёт и правят его строки по очереди.
    SELECT * INTO v_invoice FROM crm.invoice WHERE id = NEW.invoice_id FOR NO KEY UPDATE;
    -- Вместе со своим черновиком строка уходит и возвращается.
    IF v_invoice.status <> 'Draft' THEN
        RAISE EXCEPTION 'this invoice is issued and cannot change: credit it instead' USING HINT = 'invoice_issued';
    END IF;
    IF NOT v_system THEN
        IF TG_OP = 'INSERT' THEN
            NEW.is_generated := false;
            NEW.subscription_id := NULL;
            NEW.order_line_id := NULL;
            NEW.is_usage := false;
        ELSIF OLD.is_generated THEN
            IF NEW.is_deleted <> OLD.is_deleted AND NOT v_invoice.is_deleted
               AND NOT EXISTS (SELECT 1 FROM crm.cascade_delete WHERE record_id = NEW.id AND master_id = NEW.invoice_id) THEN
                RAISE EXCEPTION 'CRM prepared this line from what the account has bought: it cannot be deleted' USING HINT = 'validation_failed';
            ELSIF ROW(NEW.product_id, NEW.quantity, NEW.unit_price, NEW.amount, NEW.period_start, NEW.period_end)
                  IS DISTINCT FROM ROW(OLD.product_id, OLD.quantity, OLD.unit_price, OLD.amount, OLD.period_start, OLD.period_end) THEN
                RAISE EXCEPTION 'CRM prepared this line from what the account has bought: add a line of your own to correct the sum'
                    USING HINT = 'validation_failed';
            END IF;
        END IF;
    END IF;
    IF NOT NEW.is_generated THEN
        IF NEW.quantity IS NOT NULL AND NEW.unit_price IS NOT NULL THEN
            NEW.amount := round(NEW.quantity * NEW.unit_price, 2);
        ELSIF NEW.amount IS NULL THEN
            RAISE EXCEPTION 'enter the amount, or the quantity and the price' USING COLUMN = 'amount', HINT = 'validation_failed';
        END IF;
        IF NEW.period_end < NEW.period_start THEN
            RAISE EXCEPTION 'the line ends before it starts' USING COLUMN = 'period_end', HINT = 'validation_failed';
        END IF;
    END IF;
    NEW.description := coalesce(nullif(btrim(NEW.description), ''), (SELECT left(name, 255) FROM crm.product WHERE id = NEW.product_id));
    IF NEW.description IS NULL THEN
        RAISE EXCEPTION 'say what this line is for' USING COLUMN = 'description', HINT = 'validation_failed';
    END IF;
    IF TG_OP = 'INSERT' THEN
        NEW.sort_order := coalesce(NEW.sort_order, (SELECT max(sort_order) FROM crm.invoice_line WHERE invoice_id = NEW.invoice_id AND NOT is_deleted) + 1, 1);
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION crm.recompute_currency_rollups() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    r record;
BEGIN
    FOR r IN SELECT object_rel, column_name FROM crm.ordered_currency_rollups() LOOP
        PERFORM crm.recompute_rollup(r.object_rel, r.column_name);
    END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- Когда пересчитывать. Изменение самих сумм видит tg_rollup (0009).
-- ---------------------------------------------------------------------------

-- Сменились валюта или день. Имена колонок — в аргументах триггера.
CREATE FUNCTION crm.tg_rollup_currency() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r         record;
    v_changed text[];
    v_ids     text[];
    v_root    text;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM crm.currency_rollup) THEN
        RETURN NULL;
    END IF;
    EXECUTE format('SELECT array_agg(n.id::text) FROM new_rows n JOIN old_rows o USING (id) WHERE ROW(%s) IS DISTINCT FROM ROW(%s)',
                   (SELECT string_agg(format('n.%I', a), ', ') FROM unnest(TG_ARGV) a), (SELECT string_agg(format('o.%I', a), ', ') FROM unnest(TG_ARGV) a))
       INTO v_changed;
    IF v_changed IS NULL THEN
        RETURN NULL;
    END IF;
    FOR r IN SELECT * FROM crm.ordered_currency_rollups() LOOP
        -- Слагаемые: у самой записи или у её частей.
        SELECT CASE WHEN r.child_rel = TG_RELID THEN 'c.id' ELSE replace(m.root_id, '{c}', 'c') END INTO v_root
          FROM crm.money_source(r.child_rel) m WHERE r.child_rel = TG_RELID OR m.root = TG_RELID;
        IF FOUND THEN
            EXECUTE format('SELECT array_agg(DISTINCT c.%1$I::text) FROM %2$s c WHERE %3$s = ANY ($1) AND c.%1$I IS NOT NULL AND NOT c.is_deleted',
                           r.relationship_column, r.child_rel, v_root) INTO v_ids USING v_changed;
            IF v_ids IS NOT NULL THEN
                PERFORM crm.recompute_rollup(r.object_rel, r.column_name, v_ids);
            END IF;
        END IF;
        -- Валюта самого итога.
        SELECT replace(m.root_id, '{c}', 'p') INTO v_root FROM crm.money_source(r.object_rel) m WHERE m.root = TG_RELID;
        IF FOUND THEN
            EXECUTE format('SELECT array_agg(p.id::text) FROM %s p WHERE %s = ANY ($1)', r.object_rel, v_root) INTO v_ids USING v_changed;
            IF v_ids IS NOT NULL THEN
                PERFORM crm.recompute_rollup(r.object_rel, r.column_name, v_ids);
            END IF;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

DO $$
DECLARE
    t record;
BEGIN
    FOR t IN SELECT * FROM (VALUES
        ('opportunity', '''currency'', ''close_date'''), ('quote', '''currency'', ''accepted_date'''), ('sales_order', '''currency'', ''order_date'''),
        ('invoice', '''currency'', ''issue_date'''), ('subscription', '''currency'', ''start_date'''), ('pricebook', '''currency'''),
        ('contracted_price', '''currency'''), ('product', '''cost_currency'''), ('payment', '''paid_on''')) AS x (name, columns)
    LOOP
        EXECUTE format('CREATE TRIGGER rollup_currency_upd AFTER UPDATE ON crm.%I REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
                            FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_rollup_currency(%s)', t.name, t.columns);
    END LOOP;
END $$;

-- Курсы и валюта компании: один раз в конце транзакции, сколько бы строк в ней ни поменяли. (После SET CONSTRAINTS … IMMEDIATE второй
-- раз не посчитает; в CRM его нет.)
CREATE FUNCTION crm.tg_rates_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF coalesce(current_setting('crm.rates_recomputed', true), '') <> pg_current_xact_id()::text THEN
        PERFORM set_config('crm.rates_recomputed', pg_current_xact_id()::text, true);
        -- Запись, которую тем временем создаёт другая транзакция, отсюда не видна, а та не видит курса: ближайший проход сервера
        -- (currencies::tick) пересчитает ещё раз.
        UPDATE crm.currency_settings SET rollups_on = NULL WHERE rollups_on IS NOT NULL;
        PERFORM crm.recompute_currency_rollups();
    END IF;
    RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER rates_changed AFTER INSERT OR UPDATE OR DELETE ON crm.exchange_rate
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION crm.tg_rates_changed();
CREATE CONSTRAINT TRIGGER rates_changed AFTER UPDATE ON crm.currency_settings
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.company_currency <> NEW.company_currency) EXECUTE FUNCTION crm.tg_rates_changed();

-- Признак «Money» включили или сняли — у самого сводного поля или у того, что оно складывает.
CREATE FUNCTION crm.tg_rollup_money() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r record;
BEGIN
    -- Итога, который не посчитать, нет: ноль на его месте был бы неправдой. Сначала у всех: итог итогов опустеет вместе со своими.
    FOR r IN SELECT object_rel, column_name FROM crm.currency_rollup
              WHERE (object_rel, column_name) = (NEW.object_rel, NEW.column_name) OR (child_rel, summarized_column) = (NEW.object_rel, NEW.column_name)
    LOOP
        EXECUTE format('ALTER TABLE %s ALTER COLUMN %I DROP NOT NULL', r.object_rel, r.column_name);
    END LOOP;
    FOR r IN SELECT x.object_rel, x.column_name FROM crm.rollup x JOIN crm.field f USING (object_rel, column_name)
              WHERE f.is_custom AND ((x.object_rel, x.column_name) = (NEW.object_rel, NEW.column_name)
                                     OR (x.child_rel, x.summarized_column) = (NEW.object_rel, NEW.column_name))
              ORDER BY (x.object_rel, x.column_name) <> (NEW.object_rel, NEW.column_name), x.object_rel::text, x.column_name
    LOOP
        PERFORM crm.recompute_rollup(r.object_rel, r.column_name);
    END LOOP;
    RETURN NULL;
END;
$$;
CREATE TRIGGER rollup_money AFTER UPDATE ON crm.field
    FOR EACH ROW WHEN (OLD.is_money <> NEW.is_money) EXECUTE FUNCTION crm.tg_rollup_money();

-- ---------------------------------------------------------------------------
-- Что сказать об итогах записи: {поле: {"currency", "reason", "missing"}}. reason — почему пусто: "rates" — нет курсов (каких и с
-- какого дня — missing), "totals" — не посчитан итог, который складывают, "too_large" — число не помещается; null — итог посчитан или складывать нечего.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.record_totals(p_object regclass, p_id text) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r        record;
    v_total  jsonb;
    v_all    jsonb := '{}';
BEGIN
    FOR r IN SELECT column_name FROM crm.currency_rollup WHERE object_rel = p_object ORDER BY column_name LOOP
        EXECUTE format(
            'WITH i AS (%1$s), gaps AS (
                SELECT g.currency, min(i.day) AS date, count(*) AS records
                  FROM i CROSS JOIN LATERAL (SELECT DISTINCT x AS currency FROM unnest(ARRAY[i.currency, i.target]) x
                                              WHERE crm.exchange_rate_on(x, i.day) IS NULL) g
                 WHERE i.amount IS NOT NULL AND i.converted IS NULL GROUP BY 1)
             SELECT jsonb_build_object(
                 ''currency'', (SELECT target FROM i LIMIT 1),
                 ''reason'', CASE WHEN EXISTS (SELECT 1 FROM gaps) THEN ''rates''
                                  WHEN EXISTS (SELECT 1 FROM i WHERE unready) THEN ''totals''
                                  WHEN p.%2$I IS NULL AND EXISTS (SELECT 1 FROM i WHERE amount IS NOT NULL) THEN ''too_large'' END,
                 ''missing'', (SELECT coalesce(jsonb_agg(to_jsonb(gaps) ORDER BY date, currency), ''[]'') FROM gaps))
               FROM %3$s p WHERE p.id = $1[1]',
            crm.currency_rollup_items(p_object, r.column_name), r.column_name, p_object)
          INTO v_total USING ARRAY[p_id];
        IF v_total IS NOT NULL THEN
            v_all := v_all || jsonb_build_object(r.column_name, v_total);
        END IF;
    END LOOP;
    RETURN v_all;
END;
$$;

-- Свои сводные суммы, заведённые раньше.
DO $$
DECLARE
    r record;
BEGIN
    FOR r IN SELECT object_rel, column_name FROM crm.currency_rollup LOOP
        EXECUTE format('ALTER TABLE %s ALTER COLUMN %I DROP NOT NULL', r.object_rel, r.column_name);
    END LOOP;
    PERFORM crm.recompute_currency_rollups();
END $$;
