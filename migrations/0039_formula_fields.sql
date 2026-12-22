-- 0039_formula_fields.sql
-- Поля-формулы (MC-26, docs/formula-fields.md): значение вычисляется при чтении.
--
-- Формулу разбирает и переводит в SQL сервер (server/src/formula.rs); здесь хранятся её
-- текст, готовое выражение и поля, которые она читает. Колонки в таблице объекта у
-- формулы нет: выражение входит в представление crm.v_<объект>, поэтому список, фильтр,
-- сортировка, карточка, правила проверки и триггеры видят её как обычное поле.

CREATE TABLE crm.formula (
    object_rel  regclass NOT NULL,
    column_name text     NOT NULL,
    -- Как её написал администратор.
    expression  text     NOT NULL CONSTRAINT formula_expression_check CHECK (btrim(expression) <> ''),
    -- Выражение SQL над строкой объекта (псевдоним t).
    sql         text     NOT NULL,
    PRIMARY KEY (object_rel, column_name),
    CONSTRAINT formula_field_fkey
        FOREIGN KEY (object_rel, column_name) REFERENCES crm.field (object_rel, column_name) ON DELETE CASCADE
);

COMMENT ON TABLE crm.formula IS 'Поля-формулы: текст формулы и выражение SQL, которое её вычисляет.';

-- Поля, которые формула называет сама (в том числе ссылки по пути к чужому полю).
CREATE TABLE crm.formula_reference (
    object_rel  regclass NOT NULL,
    column_name text     NOT NULL,
    used_rel    regclass NOT NULL,
    used_column text     NOT NULL,
    PRIMARY KEY (object_rel, column_name, used_rel, used_column),
    CONSTRAINT formula_reference_formula_fkey
        FOREIGN KEY (object_rel, column_name) REFERENCES crm.formula (object_rel, column_name) ON DELETE CASCADE
);

-- Кто читает это поле: удаление поля, смена разрядности, пересборка зависимых формул.
CREATE INDEX formula_reference_used_idx ON crm.formula_reference (used_rel, used_column);

COMMENT ON TABLE crm.formula_reference IS 'Поля, которые читает формула: по ним поле не удалить, пока оно в ней есть.';

CREATE FUNCTION crm.is_formula(p_object regclass, p_column text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.formula WHERE object_rel = p_object AND column_name = p_column)
$$;

-- Представления других объектов, в которые поле попало через формулы, — и через вложенные.
CREATE FUNCTION crm.formula_views(p_object regclass, p_column text) RETURNS TABLE (object_rel regclass, view_name text)
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE users AS (
        SELECT r.object_rel, r.column_name FROM crm.formula_reference r
         WHERE r.used_rel = p_object AND r.used_column = p_column
        UNION
        SELECT r.object_rel, r.column_name FROM crm.formula_reference r
          JOIN users u ON r.used_rel = u.object_rel AND r.used_column = u.column_name)
    SELECT DISTINCT u.object_rel, format('%I.%I', n.nspname, 'v_' || c.relname)
      FROM users u
      JOIN pg_class c ON c.oid = u.object_rel
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE u.object_rel <> p_object
$$;

-- ---------------------------------------------------------------------------
-- Вычисление. Формула никогда не отказывает: иначе одна запись с нулём в делителе
-- закрыла бы весь список. Чего нельзя вычислить — пусто (NULL).
-- ---------------------------------------------------------------------------

-- Сегодня у пользователя: пояс запроса ставит begin_as (server/src/lib.rs).
CREATE FUNCTION crm.local_zone() RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
    SELECT coalesce(nullif(current_setting('crm.time_zone', true), ''), 'UTC')
$$;

CREATE FUNCTION crm.local_date(p_at timestamptz) RETURNS date
LANGUAGE plpgsql STABLE STRICT PARALLEL SAFE AS $$
DECLARE
    v_date date;
BEGIN
    -- День на краю летоисчисления со сдвигом пояса вышел бы за годы 1–9999.
    IF p_at NOT BETWEEN '0001-01-01 00:00Z' AND '9999-12-31 23:59:59.999999Z' THEN
        RETURN NULL;
    END IF;
    v_date := (p_at AT TIME ZONE crm.local_zone())::date;
    RETURN CASE WHEN v_date BETWEEN '0001-01-01' AND '9999-12-31' THEN v_date END;
END;
$$;

-- Итог формулы-числа: 38 цифр, как у самого длинного поля, — больше, бесконечность и NaN пусты.
CREATE FUNCTION crm.fx_round(p_value numeric, p_scale integer) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
BEGIN
    RETURN CASE WHEN abs(p_value) < 1e38 THEN round(p_value, p_scale) END;
END;
$$;

-- Число как счётчик символов или знаков: целая часть в пределах от p_min до p_max.
CREATE FUNCTION crm.fx_int(p_value numeric, p_min integer, p_max integer) RETURNS integer
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
BEGIN
    RETURN CASE WHEN p_value = 'NaN' THEN p_min ELSE trunc(least(greatest(p_value, p_min), p_max))::integer END;
END;
$$;

-- От нуля до целого: -2.5 — это -3.
CREATE FUNCTION crm.fx_ceiling(p_value numeric) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
BEGIN
    RETURN sign(p_value) * ceil(abs(p_value));
END;
$$;

-- Место части в тексте с единицы, поиск — с места p_start; нет — 0.
CREATE FUNCTION crm.fx_find(p_part text, p_text text, p_start numeric) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
    v_start integer := crm.fx_int(p_start, 1, 100000000);
    v_found integer;
BEGIN
    IF p_part = '' THEN
        RETURN 0;
    END IF;
    v_found := strpos(CASE WHEN v_start = 1 THEN p_text ELSE substr(p_text, v_start) END, p_part);
    RETURN CASE WHEN v_found = 0 THEN 0 ELSE v_found + v_start - 1 END;
END;
$$;

CREATE FUNCTION crm.fx_sqrt(p_value numeric) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
BEGIN
    RETURN CASE WHEN p_value >= 0 THEN sqrt(p_value) END;
END;
$$;

-- Число из текста; не число — пусто.
CREATE FUNCTION crm.fx_number(p_text text) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
BEGIN
    IF length(p_text) <= 100 AND btrim(p_text) ~ '^[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)$' THEN
        RETURN btrim(p_text)::numeric;
    END IF;
    RETURN NULL;
END;
$$;

CREATE FUNCTION crm.fx_date(p_year numeric, p_month numeric, p_day numeric) RETURNS date
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
    v_first date;
BEGIN
    IF trunc(p_year) NOT BETWEEN 1 AND 9999 OR trunc(p_month) NOT BETWEEN 1 AND 12 OR trunc(p_day) NOT BETWEEN 1 AND 31 THEN
        RETURN NULL;
    END IF;
    v_first := make_date(trunc(p_year)::integer, trunc(p_month)::integer, 1);
    -- 30 февраля нет.
    IF trunc(p_day) > extract(day FROM v_first + interval '1 month' - interval '1 day') THEN
        RETURN NULL;
    END IF;
    RETURN v_first + (trunc(p_day)::integer - 1);
END;
$$;

CREATE FUNCTION crm.fx_date_of(p_text text) RETURNS date
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
BEGIN
    IF btrim(p_text) !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        RETURN NULL;
    END IF;
    RETURN crm.fx_date(substr(btrim(p_text), 1, 4)::numeric, substr(btrim(p_text), 6, 2)::numeric,
                       substr(btrim(p_text), 9, 2)::numeric);
END;
$$;

-- Сдвиг на дни. Даты вне годов 1–9999 пусты: больше клиент не показывает.
CREATE FUNCTION crm.fx_add_days(p_date date, p_days numeric) RETURNS date
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
BEGIN
    IF p_days = 'NaN' OR (p_date - date '0001-01-01') + trunc(p_days) NOT BETWEEN 0 AND 3652058 THEN
        RETURN NULL;
    END IF;
    RETURN p_date + trunc(p_days)::integer;
END;
$$;

CREATE FUNCTION crm.fx_add_days(p_at timestamptz, p_days numeric) RETURNS timestamptz
LANGUAGE plpgsql STABLE STRICT PARALLEL SAFE AS $$
BEGIN
    IF p_days = 'NaN'
       OR extract(epoch FROM p_at) + p_days * 86400 NOT BETWEEN -62135596800 AND 253402300799 THEN
        RETURN NULL;
    END IF;
    RETURN to_timestamp((extract(epoch FROM p_at) + p_days * 86400)::double precision);
END;
$$;

-- Сдвиг на месяцы, как в Salesforce: последний день месяца остаётся последним.
CREATE FUNCTION crm.fx_add_months(p_date date, p_months numeric) RETURNS date
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
    v_month integer;
    v_first date;
    v_last  date;
BEGIN
    IF p_months = 'NaN' OR abs(p_months) > 120000 THEN
        RETURN NULL;
    END IF;
    v_month := (extract(year FROM p_date) * 12 + extract(month FROM p_date) - 1)::integer + trunc(p_months)::integer;
    v_first := crm.fx_date(div(v_month, 12), mod(v_month, 12) + 1, 1);
    IF v_first IS NULL THEN
        RETURN NULL;
    END IF;
    v_last := (v_first + interval '1 month' - interval '1 day')::date;
    IF extract(month FROM p_date + 1) <> extract(month FROM p_date) THEN
        RETURN v_last;
    END IF;
    RETURN least(v_first + (extract(day FROM p_date)::integer - 1), v_last);
END;
$$;

-- Замена текста; итог длиннее миллиона символов (вложенные замены растут как степень) — пусто.
CREATE FUNCTION crm.fx_substitute(p_text text, p_old text, p_new text) RETURNS text
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
    v_text text;
    v_kept integer;
BEGIN
    IF coalesce(p_text, '') = '' OR coalesce(p_old, '') = '' THEN
        RETURN p_text;
    END IF;
    v_text := left(p_text, 100000);
    v_kept := length(replace(v_text, p_old, ''));
    IF v_kept + (length(v_text) - v_kept)::numeric / length(p_old) * length(coalesce(p_new, '')) > 1000000 THEN
        RETURN NULL;
    END IF;
    RETURN left(replace(v_text, p_old, coalesce(p_new, '')), 100000);
END;
$$;

-- ---------------------------------------------------------------------------
-- Создание и правка. Зовёт сервер: выражение уже переведено, поля найдены.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.add_formula(
    p_object regclass, p_column text, p_label text, p_type text, p_scale integer
) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p_column !~ '^[a-z][a-z0-9_]*$' THEN
        RAISE EXCEPTION 'invalid column name "%"', p_column
            USING HINT = 'Use lowercase latin letters, digits and underscores, starting with a letter';
    END IF;
    IF p_type NOT IN ('text', 'decimal', 'checkbox', 'date', 'datetime') THEN
        RAISE EXCEPTION 'a formula cannot give "%"', p_type;
    END IF;
    IF (p_type = 'decimal') <> (p_scale IS NOT NULL) OR p_scale NOT BETWEEN 0 AND 18 THEN
        RAISE EXCEPTION 'a number formula needs 0 to 18 decimal places, other formulas have none';
    END IF;
    EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', p_object);
    IF EXISTS (SELECT 1 FROM crm.field WHERE object_rel = p_object AND column_name = p_column)
       OR EXISTS (SELECT 1 FROM pg_attribute
                   WHERE attrelid = p_object AND attname = p_column AND NOT attisdropped)
       OR p_column IN ('last_viewed_date', 'last_referenced_date') THEN
        RAISE EXCEPTION 'field %.% already exists', p_object, p_column;
    END IF;
    INSERT INTO crm.field (object_rel, column_name, label, type, is_read_only, precision, scale, is_custom)
    VALUES (p_object, p_column, p_label, p_type, true, CASE WHEN p_type = 'decimal' THEN 38 END, p_scale, true);
END;
$$;

-- Записывает формулу и поля, которые она читает. Представление пересобирает вызвавший —
-- когда записаны все зависимые формулы.
CREATE FUNCTION crm.set_formula(
    p_object regclass, p_column text, p_expression text, p_sql text, p_used_rels regclass[], p_used_columns text[]
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    r record;
BEGIN
    -- Поле, которое формула читает, могли удалять: дождаться и проверить, что оно осталось.
    FOR r IN SELECT DISTINCT u.rel FROM unnest(p_used_rels) AS u (rel) ORDER BY u.rel LOOP
        EXECUTE format('LOCK TABLE %s IN ACCESS SHARE MODE', r.rel);
    END LOOP;
    FOR r IN SELECT u.rel, u.col FROM unnest(p_used_rels, p_used_columns) AS u (rel, col)
              WHERE NOT EXISTS (SELECT 1 FROM crm.field f WHERE f.object_rel = u.rel AND f.column_name = u.col)
    LOOP
        RAISE EXCEPTION 'field "%" is gone', r.col USING HINT = 'invalid_formula', COLUMN = 'formula';
    END LOOP;
    -- Само поле тоже: пока ждали очереди на правку формул, его могли удалить.
    PERFORM 1 FROM crm.field WHERE object_rel = p_object AND column_name = p_column FOR KEY SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field "%" is gone', p_column USING HINT = 'invalid_formula', COLUMN = 'formula';
    END IF;
    INSERT INTO crm.formula (object_rel, column_name, expression, sql)
    VALUES (p_object, p_column, p_expression, p_sql)
    ON CONFLICT (object_rel, column_name) DO UPDATE SET expression = EXCLUDED.expression, sql = EXCLUDED.sql;
    DELETE FROM crm.formula_reference WHERE object_rel = p_object AND column_name = p_column;
    INSERT INTO crm.formula_reference (object_rel, column_name, used_rel, used_column)
    SELECT p_object, p_column, u.rel, u.col FROM unnest(p_used_rels, p_used_columns) AS u (rel, col);
END;
$$;

-- Читает ли роль записи объекта. Пользователей, роли и группы читают все, без строк прав.
CREATE FUNCTION crm.role_reads(p_role text, p_object regclass) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT p_object IN ('crm.app_user'::regclass, 'crm.role'::regclass, 'crm.user_group'::regclass)
        OR EXISTS (SELECT 1 FROM crm.object_permission
                    WHERE role_id = p_role AND object_rel = p_object AND can_read)
$$;

-- Видит ли роль поле: читает объект, и поле открыто всегда или ей.
CREATE FUNCTION crm.role_reads_field(p_role text, f crm.field) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT crm.role_reads(p_role, f.object_rel)
       AND (crm.field_is_open(f)
            OR EXISTS (SELECT 1 FROM crm.field_permission
                        WHERE role_id = p_role AND object_rel = f.object_rel AND column_name = f.column_name))
$$;

-- ---------------------------------------------------------------------------
-- Чего с формулой нельзя: индекса поиска и сводного поля по ней нет — у неё нет колонки.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_formula_not_searchable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF crm.is_formula(NEW.object_rel, NEW.column_name) THEN
        RAISE EXCEPTION 'field "%" cannot be searched: it is a formula', NEW.label USING HINT = 'not_searchable';
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER formula_not_searchable AFTER UPDATE OF is_searchable ON crm.field
    FOR EACH ROW WHEN (NEW.is_searchable) EXECUTE FUNCTION crm.tg_formula_not_searchable();

CREATE FUNCTION crm.tg_rollup_not_of_formula() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF crm.is_formula(NEW.child_rel, NEW.summarized_column) THEN
        RAISE EXCEPTION 'field "%" is a formula: a roll-up summary cannot be calculated from it', NEW.summarized_column;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER rollup_not_of_formula BEFORE INSERT ON crm.rollup
    FOR EACH ROW EXECUTE FUNCTION crm.tg_rollup_not_of_formula();

-- ---------------------------------------------------------------------------
-- Прежние функции, которым надо знать о формулах. Тело — копия последней версии.
-- ---------------------------------------------------------------------------

-- 0001 + выражения формул.
CREATE OR REPLACE FUNCTION crm.refresh_object_view(p_rel regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_schema text;
    v_table  text;
    v_formulas text;
BEGIN
    SELECT n.nspname, c.relname INTO STRICT v_schema, v_table
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_rel;

    -- Формулы — выражения над псевдонимом t, готовые к вставке (server/src/formula.rs).
    SELECT coalesce(string_agg(format(E',\n               %s AS %I', x.sql, x.column_name), '' ORDER BY x.column_name), '')
      INTO v_formulas
      FROM crm.formula x WHERE x.object_rel = p_rel;

    IF to_regclass(format('%I.%I', v_schema, 'v_' || v_table)) IS NOT NULL THEN
        EXECUTE format('DROP VIEW %I.%I', v_schema, 'v_' || v_table);
    END IF;
    EXECUTE format($sql$
        CREATE VIEW %I.%I AS
        SELECT t.*,
               (SELECT rv.last_viewed_date
                  FROM crm.recently_viewed rv
                 WHERE rv.user_id = crm.current_user_id(false)
                   AND rv.record_id = t.id) AS last_viewed_date,
               (SELECT rv.last_referenced_date
                  FROM crm.recently_viewed rv
                 WHERE rv.user_id = crm.current_user_id(false)
                   AND rv.record_id = t.id) AS last_referenced_date%s
          FROM %s t
         WHERE NOT t.is_deleted
        $sql$, v_schema, 'v_' || v_table, v_formulas, p_rel);
END;
$$;

-- 0017 + формула меняется не здесь; представления, читающие поле по ссылке.
CREATE OR REPLACE FUNCTION crm.alter_field(
    p_object    regclass,
    p_column    text,
    p_label     text    DEFAULT NULL,
    p_required  boolean DEFAULT NULL,
    p_length    integer DEFAULT NULL,
    p_precision integer DEFAULT NULL,
    p_scale     integer DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    f           crm.field;
    v_schema    text;
    v_table     text;
    v_required  boolean;
    v_length    integer;
    v_precision integer;
    v_scale     integer;
    v_count     bigint;
    v_total     bigint;
    v_reason    text;
    -- Имя ограничения длины — то же, что даёт add_field.
    v_check     text;
    r           record;
BEGIN
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;

    IF p_label IS NOT NULL THEN
        IF btrim(p_label) = '' THEN
            RAISE EXCEPTION 'field label is required';
        END IF;
        UPDATE crm.field SET label = btrim(p_label) WHERE object_rel = p_object AND column_name = p_column;
    END IF;

    v_required  := coalesce(p_required, f.is_required);
    v_length    := CASE WHEN p_length = 0 THEN NULL ELSE coalesce(p_length, f.length) END;
    v_precision := coalesce(p_precision, f.precision);
    v_scale     := coalesce(p_scale, f.scale);
    IF v_required = f.is_required AND v_length IS NOT DISTINCT FROM f.length
       AND v_precision IS NOT DISTINCT FROM f.precision AND v_scale IS NOT DISTINCT FROM f.scale THEN
        RETURN;
    END IF;

    v_reason := CASE
                    WHEN f.is_system THEN 'a system field'
                    WHEN NOT f.is_custom THEN 'a standard field'
                    WHEN EXISTS (SELECT 1 FROM crm.rollup
                                  WHERE object_rel = p_object AND column_name = p_column)
                        THEN 'a roll-up summary field'
                    WHEN crm.is_formula(p_object, p_column) THEN 'a formula field'
                END;
    IF v_reason IS NOT NULL THEN
        RAISE EXCEPTION 'field "%" is %: only its label can be changed', f.label, v_reason;
    END IF;

    EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', p_object);
    SELECT n.nspname, c.relname INTO STRICT v_schema, v_table
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_object;
    v_check := v_table || '_' || p_column || '_length_check';

    IF v_required <> f.is_required THEN
        IF f.type = 'checkbox' THEN
            RAISE EXCEPTION 'a checkbox field cannot be required: it is always true or false';
        ELSIF f.type = 'masterdetail' THEN
            RAISE EXCEPTION 'a master-detail field is always required';
        ELSIF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass THEN
            RAISE EXCEPTION 'a record always has an owner: the owner field stays required';
        END IF;
        IF v_required THEN
            EXECUTE format('SELECT count(*) FILTER (WHERE %I IS NULL), count(*) FROM %s', p_column, p_object)
               INTO v_count, v_total;
            IF v_count > 0 THEN
                RAISE EXCEPTION
                    'field "%" cannot be made required: % without a value (out of %, the recycle bin included)',
                    f.label, crm.counted(v_count, 'record'), v_total;
            END IF;
            EXECUTE format('ALTER TABLE %s ALTER COLUMN %I SET NOT NULL', p_object, p_column);
        ELSE
            EXECUTE format('ALTER TABLE %s ALTER COLUMN %I DROP NOT NULL', p_object, p_column);
        END IF;
    END IF;

    IF v_length IS DISTINCT FROM f.length THEN
        IF f.type NOT IN ('text', 'textarea') THEN
            RAISE EXCEPTION 'length applies only to text and textarea fields';
        ELSIF f.type = 'text' AND (v_length IS NULL OR v_length NOT BETWEEN 1 AND 255) THEN
            RAISE EXCEPTION 'text field length must be between 1 and 255; use textarea for longer text';
        ELSIF v_length < 1 THEN
            RAISE EXCEPTION 'textarea field length must be positive';
        END IF;
        IF v_length IS NOT NULL THEN
            EXECUTE format('SELECT count(*) FROM %s WHERE char_length(%I) > $1', p_object, p_column)
               INTO v_count USING v_length;
            IF v_count > 0 THEN
                RAISE EXCEPTION
                    'field "%" cannot be limited to %: % with longer text (the recycle bin included)',
                    f.label, crm.counted(v_length, 'character'), crm.counted(v_count, 'record');
            END IF;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = p_object AND conname = v_check::name) THEN
            EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', p_object, v_check);
        END IF;
        IF v_length IS NOT NULL THEN
            EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (char_length(%I) <= %s)',
                           p_object, v_check, p_column, v_length);
        END IF;
    END IF;

    IF v_precision IS DISTINCT FROM f.precision OR v_scale IS DISTINCT FROM f.scale THEN
        IF f.type <> 'decimal' THEN
            RAISE EXCEPTION 'precision and scale apply only to decimal fields';
        ELSIF v_precision NOT BETWEEN 1 AND 38 OR v_scale NOT BETWEEN 0 AND v_precision THEN
            RAISE EXCEPTION 'decimal field needs precision 1..38 and scale 0..precision';
        END IF;
        -- Тип сводного поля выведен из этого: менять их врозь нельзя.
        SELECT format('roll-up summary field "%s" of %s', rf.label, o.label) INTO v_reason
          FROM crm.rollup ru
          JOIN crm.field rf ON rf.object_rel = ru.object_rel AND rf.column_name = ru.column_name
          JOIN crm.object_type o ON o.rel = ru.object_rel
         WHERE ru.child_rel = p_object AND ru.summarized_column = p_column
         ORDER BY o.label, rf.label
         LIMIT 1;
        IF v_reason IS NOT NULL THEN
            RAISE EXCEPTION 'the digits of field "%" cannot be changed: % is calculated from it', f.label, v_reason;
        END IF;
        -- Молча округлять или обрезать уже введённое нельзя.
        EXECUTE format('SELECT count(*) FROM %1$s
                         WHERE %2$I <> round(%2$I, $1) OR abs(%2$I) >= power(10::numeric, $2::numeric)',
                       p_object, p_column)
           INTO v_count USING v_scale, v_precision - v_scale;
        IF v_count > 0 THEN
            RAISE EXCEPTION
                'field "%" cannot be changed to % in total and %: % with values that do not fit (the recycle bin included)',
                f.label, crm.counted(v_precision, 'digit'), crm.counted(v_scale, 'decimal place'),
                crm.counted(v_count, 'record');
        END IF;
        EXECUTE format('DROP VIEW IF EXISTS %I.%I', v_schema, 'v_' || v_table);
        -- Колонку держат и представления других объектов: их формулы читают это поле по ссылке.
        FOR r IN SELECT * FROM crm.formula_views(p_object, p_column) LOOP
            EXECUTE format('DROP VIEW IF EXISTS %s', r.view_name);
        END LOOP;
        EXECUTE format('ALTER TABLE %s ALTER COLUMN %I TYPE numeric(%s, %s)', p_object, p_column, v_precision, v_scale);
        PERFORM crm.refresh_object_view(p_object);
        FOR r IN SELECT * FROM crm.formula_views(p_object, p_column) LOOP
            PERFORM crm.refresh_object_view(r.object_rel);
        END LOOP;
    END IF;

    UPDATE crm.field
       SET is_required = v_required, length = v_length, precision = v_precision, scale = v_scale
     WHERE object_rel = p_object AND column_name = p_column;
END;
$$;

-- 0030 + у формулы нет колонки.
CREATE OR REPLACE FUNCTION crm.drop_field(p_object regclass, p_column text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_blockers text[];
    v_schema   text;
    v_table    text;
    v_type     text;
    r          record;
BEGIN
    -- Сразу та блокировка, которую всё равно возьмёт DROP COLUMN: два удаления
    -- подряд не встанут друг другу поперёк.
    EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', p_object);
    v_blockers := crm.field_blockers(p_object, p_column);
    IF cardinality(v_blockers) > 0 THEN
        RAISE EXCEPTION 'field "%" cannot be deleted: %',
            (SELECT label FROM crm.field WHERE object_rel = p_object AND column_name = p_column),
            array_to_string(v_blockers, '; ');
    END IF;
    SELECT n.nspname, c.relname INTO STRICT v_schema, v_table
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_object;

    -- Представления списков и форма перестают упоминать поле. По одному имени за
    -- раз: у объекта, ссылающегося на себя, их несколько.
    FOR r IN SELECT * FROM crm.field_paths(p_object, p_column) LOOP
        UPDATE crm.list_view v
           SET filter  = crm.filter_without(v.filter, r.exact, r.prefix),
               sort    = CASE WHEN crm.path_matches(ltrim(v.sort, '-'), r.exact, r.prefix) THEN 'name' ELSE v.sort END,
               -- Не осталось ни одной колонки — стандартный набор.
               columns = (SELECT array_agg(x.col ORDER BY x.n)
                            FROM unnest(v.columns) WITH ORDINALITY AS x (col, n)
                           WHERE NOT crm.path_matches(x.col, r.exact, r.prefix))
         WHERE v.object_rel = r.view_rel;
    END LOOP;
    UPDATE crm.record_layout
       SET page = crm.page_map(page, 'crm.block_without_field', p_column)
     WHERE object_rel = p_object;

    SELECT type INTO v_type FROM crm.relationship WHERE child_rel = p_object AND column_name = p_column;
    IF v_type = 'masterdetail' THEN
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', 'master_' || p_column, p_object);
        -- Записи, ушедшие в корзину вслед за этой главной, больше с ней не связаны.
        -- У объекта-связки они теперь ждут другую главную запись, если та тоже в
        -- корзине; остальные остаются в корзине сами по себе.
        FOR r IN SELECT column_name, parent_rel
                   FROM crm.relationship
                  WHERE child_rel = p_object AND type = 'masterdetail' AND column_name <> p_column
        LOOP
            EXECUTE format(
                'UPDATE crm.cascade_delete x SET master_id = c.%2$I
                   FROM %1$s c JOIN %3$s p ON p.id = c.%2$I
                  WHERE x.record_id = c.id AND x.master_id = c.%4$I AND p.is_deleted',
                p_object, r.column_name, r.parent_rel, p_column);
        END LOOP;
        EXECUTE format('DELETE FROM crm.cascade_delete x USING %s c
                         WHERE x.record_id = c.id AND x.master_id = c.%I', p_object, p_column);
    END IF;
    DELETE FROM crm.relationship WHERE child_rel = p_object AND column_name = p_column;

    -- Без владельца ручного доступа нет: перечни объекта стираются, как при смене
    -- владельца, а триггер смены владельца держит колонку — уходит раньше неё.
    IF p_column = 'owner_id' AND crm.has_owner(p_object) THEN
        EXECUTE format('DROP TRIGGER IF EXISTS _owner_change ON %s', p_object);
        DELETE FROM crm.record_share WHERE object_rel = p_object;
    END IF;

    -- У формулы колонки нет: она живёт только в представлении объекта.
    IF crm.is_formula(p_object, p_column) THEN
        DELETE FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
        PERFORM crm.refresh_object_view(p_object);
        RETURN;
    END IF;

    -- Представление объекта держит колонку; ограничения и индексы уходят с ней.
    EXECUTE format('DROP VIEW IF EXISTS %I.%I', v_schema, 'v_' || v_table);
    EXECUTE format('ALTER TABLE %s DROP COLUMN %I', p_object, p_column);
    PERFORM crm.refresh_object_view(p_object);

    -- Значения пиклиста и описание сводного поля удаляются следом.
    DELETE FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
END;
$$;

-- 0022 + формулы, которые читают поле.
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

    IF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND sharing = 'private') THEN
        v_blockers := v_blockers || 'records of other users are private, and that needs an owner'::text;
    END IF;
    RETURN v_blockers;
END;
$$;

-- 0019 + у формулы нет введённых значений.
CREATE OR REPLACE FUNCTION crm.field_usage(p_object regclass, p_column text) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_blockers text[] := crm.field_blockers(p_object, p_column);
    f          crm.field;
    v_name     text;
    v_records  bigint;
    v_layout   jsonb;
    v_views    jsonb;
    v_personal bigint;
    v_triggers jsonb;
    v_lists    jsonb;
BEGIN
    SELECT * INTO STRICT f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
    SELECT relname INTO STRICT v_name FROM pg_class WHERE oid = p_object;

    IF f.is_custom AND NOT EXISTS (SELECT 1 FROM crm.rollup
                                    WHERE object_rel = p_object AND column_name = p_column)
       AND NOT crm.is_formula(p_object, p_column) THEN
        EXECUTE format('SELECT count(*) FROM %s WHERE %s', p_object,
                       CASE f.type
                           WHEN 'checkbox'      THEN format('%I', p_column)
                           WHEN 'multipicklist' THEN format('cardinality(%I) > 0', p_column)
                           ELSE format('%I IS NOT NULL', p_column)
                       END)
           INTO v_records;
    END IF;

    SELECT jsonb_build_object(
               'placed', EXISTS (SELECT 1 FROM crm.page_fields(l.page) AS x (name) WHERE x.name = p_column),
               'conditions', (SELECT count(*) FROM crm.page_condition_fields(l.page) AS x (name)
                               WHERE x.name = p_column))
      INTO v_layout
      FROM crm.record_layout l
     WHERE l.object_rel = p_object;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'object', c.relname, 'object_label', o.label, 'label', u.label,
                        'filter', u.in_filter, 'sort', u.in_sort, 'columns', u.in_columns)
                        ORDER BY o.label, lower(u.label)) FILTER (WHERE u.owner_id IS NULL), '[]'::jsonb),
           count(*) FILTER (WHERE u.owner_id IS NOT NULL)
      INTO v_views, v_personal
      FROM (SELECT v.id, v.object_rel, v.label, v.owner_id,
                   bool_or(EXISTS (
                       SELECT 1
                         FROM jsonb_array_elements(
                                  CASE WHEN jsonb_typeof(v.filter -> 'conditions') = 'array'
                                       THEN v.filter -> 'conditions' ELSE '[]'::jsonb END) AS e (c)
                        WHERE crm.path_matches(e.c ->> 'field', p.exact, p.prefix))) AS in_filter,
                   bool_or(crm.path_matches(ltrim(v.sort, '-'), p.exact, p.prefix)) AS in_sort,
                   bool_or(EXISTS (
                       SELECT 1 FROM unnest(v.columns) AS col
                        WHERE crm.path_matches(col, p.exact, p.prefix))) AS in_columns
              FROM crm.list_view v
              JOIN crm.field_paths(p_object, p_column) p ON p.view_rel = v.object_rel
             GROUP BY v.id) u
      JOIN crm.object_type o ON o.rel = u.object_rel
      JOIN pg_class c ON c.oid = o.rel
     WHERE u.in_filter OR u.in_sort OR u.in_columns;

    SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'id', t.id, 'object', c.relname, 'object_label', o.label, 'label', t.label)
                        ORDER BY o.label, lower(t.label)), '[]'::jsonb)
      INTO v_triggers
      FROM crm.record_trigger t
      JOIN crm.object_type o ON o.rel = t.object_rel
      JOIN pg_class c ON c.oid = o.rel
     WHERE t.source ~ ('\m' || p_column || '\M')
       AND (t.object_rel = p_object OR t.source ~ ('\m' || v_name || '\M'));

    -- Связанные списки с записями этого объекта на страницах других объектов.
    SELECT coalesce(jsonb_agg(jsonb_build_object(
                        'object', c.relname, 'object_label', o.label,
                        'columns', coalesce(b.block -> 'columns', '[]'::jsonb) ? p_column,
                        'sort', ltrim(b.block ->> 'sort', '-') = p_column)
                        ORDER BY o.label, b.n), '[]'::jsonb)
      INTO v_lists
      FROM crm.record_layout l
      JOIN crm.object_type o ON o.rel = l.object_rel
      JOIN pg_class c ON c.oid = o.rel
     CROSS JOIN LATERAL crm.page_blocks(l.page) b
     WHERE b.block ->> 'type' = 'related_list'
       AND b.block ->> 'object' = v_name
       AND (coalesce(b.block -> 'columns', '[]'::jsonb) ? p_column OR ltrim(b.block ->> 'sort', '-') = p_column);

    RETURN jsonb_build_object(
        'records', v_records, 'blockers', to_jsonb(v_blockers), 'layout', v_layout,
        'views', v_views, 'personal_views', v_personal, 'triggers', v_triggers, 'related_lists', v_lists);
END;
$$;
