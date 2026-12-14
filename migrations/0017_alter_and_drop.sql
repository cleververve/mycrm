-- 0017_alter_and_drop.sql
-- Менеджер объектов: правка и удаление полей и объектов.
--
--   SELECT crm.alter_field('crm.project', 'code', p_label => 'Project Code', p_required => true);
--   SELECT crm.drop_field('crm.project', 'code');
--   SELECT crm.alter_object('crm.project', p_label => 'Initiative');
--   SELECT crm.drop_object('crm.project');
--
-- Стандартное и своё. Объекты и поля, пришедшие с миграциями, — стандартные: на
-- них опирается код сервера (конвертация лида, права, сводная сумма сделки),
-- поэтому удалить их нельзя, а изменить можно только подпись. Свои — те, что
-- созданы в менеджере объектов: crm.create_object и функции создания полей с
-- p_custom => true. Миграция, добавляющая стандартное поле, p_custom не передаёт.
--
-- Имя объекта и поля (имя таблицы и колонки) не меняется никогда: на него
-- ссылаются формы, представления списков, триггеры и внешние программы.
--
-- Удаление поля — это DROP COLUMN: значения пропадают насовсем, корзины у полей
-- нет. Что при этом происходит с упоминаниями поля:
--   * формы записей и представления списков (колонки, сортировка, условия, в том
--     числе по этому полю через ссылку из другого объекта) перестают его
--     упоминать сами: чужие личные представления администратор поправить не может;
--   * сводное поле, которое считается по этому полю, зависимый пиклист и
--     закрытый доступ к чужим записям (для поля владельца) удаление запрещают:
--     сначала надо убрать их;
--   * код триггеров не разбирается: crm.field_usage лишь называет триггеры, в
--     тексте которых встречается имя поля.
--
-- Удаление объекта — DROP TABLE вместе с записями, корзиной, представлениями,
-- формой, триггерами и правами ролей. Пока на объект ссылаются поля других
-- объектов или по его записям считаются чужие сводные поля, удалить его нельзя.

-- ---------------------------------------------------------------------------
-- Стандартное и своё.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.object_type ADD COLUMN is_custom boolean NOT NULL DEFAULT false;
ALTER TABLE crm.field       ADD COLUMN is_custom boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN crm.object_type.is_custom IS 'Объект создан в менеджере объектов, а не миграцией: его можно удалить.';
COMMENT ON COLUMN crm.field.is_custom IS 'Поле создано в менеджере объектов, а не миграцией: его можно менять и удалить.';

-- До этой миграции признака не было. Стандартное — то, что создают миграции
-- 0001–0016; всё остальное уже добавлено в менеджере объектов.
CREATE TEMPORARY TABLE standard_field ON COMMIT DROP AS
SELECT format('crm.%I', s.object)::regclass AS object_rel, unnest(s.columns) AS column_name
  FROM (VALUES
        ('app_user', ARRAY['username', 'email', 'is_active', 'is_admin', 'role_id']),
        ('role',     ARRAY['description']),
        ('account',  ARRAY['owner_id', 'parent_id', 'account_number', 'type', 'industry', 'phone', 'fax',
                           'website', 'annual_revenue', 'number_of_employees', 'billing_street', 'billing_city',
                           'billing_state', 'billing_postal_code', 'billing_country', 'shipping_street',
                           'shipping_city', 'shipping_state', 'shipping_postal_code', 'shipping_country',
                           'description']),
        ('contact',  ARRAY['owner_id', 'account_id', 'reports_to_id', 'salutation', 'first_name', 'last_name',
                           'title', 'department', 'email', 'phone', 'mobile_phone', 'birthdate',
                           'mailing_street', 'mailing_city', 'mailing_state', 'mailing_postal_code',
                           'mailing_country', 'description']),
        ('lead',     ARRAY['owner_id', 'salutation', 'first_name', 'last_name', 'company', 'title', 'email',
                           'phone', 'mobile_phone', 'website', 'status', 'lead_source', 'industry', 'rating',
                           'annual_revenue', 'number_of_employees', 'street', 'city', 'state', 'postal_code',
                           'country', 'description', 'is_converted', 'converted_date', 'converted_account_id',
                           'converted_contact_id', 'converted_opportunity_id']),
        ('product',  ARRAY['product_code', 'family', 'is_active', 'description']),
        ('pricebook', ARRAY['is_active', 'is_standard', 'description']),
        ('pricebook_entry', ARRAY['pricebook_id', 'product_id', 'unit_price', 'is_active']),
        ('opportunity', ARRAY['owner_id', 'account_id', 'close_date', 'stage', 'amount', 'probability', 'type',
                              'lead_source', 'next_step', 'pricebook_id', 'description']),
        ('opportunity_product', ARRAY['opportunity_id', 'pricebook_entry_id', 'product_id', 'quantity',
                                      'unit_price', 'discount', 'total_price', 'description'])
       ) AS s (object, columns);

UPDATE crm.object_type o SET is_custom = true
 WHERE NOT EXISTS (SELECT 1 FROM standard_field s WHERE s.object_rel = o.rel);

UPDATE crm.field f SET is_custom = true
 WHERE NOT f.is_system
   AND NOT EXISTS (SELECT 1 FROM standard_field s
                    WHERE s.object_rel = f.object_rel AND s.column_name = f.column_name);

-- ---------------------------------------------------------------------------
-- Создание объектов и полей запоминает, свои ли они. В остальном функции
-- повторяют прежние версии (0005, 0008, 0009, 0013).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.create_object(
    p_name        text,
    p_label       text,
    p_name_format text DEFAULT NULL
) RETURNS regclass
LANGUAGE plpgsql AS $$
DECLARE
    v_prefix text;
    v_rel    regclass;
BEGIN
    IF p_name IS NULL OR p_name !~ '^[a-z][a-z0-9_]*$' OR length(p_name) > 40 THEN
        RAISE EXCEPTION 'invalid object name "%"', p_name
            USING HINT = 'Use up to 40 lowercase latin letters, digits and underscores, starting with a letter';
    END IF;
    -- Имена v_<объект> заняты представлениями.
    IF p_name LIKE 'v\_%' THEN
        RAISE EXCEPTION 'object name cannot start with "v_" (%)', p_name;
    END IF;
    IF p_label IS NULL OR btrim(p_label) = '' THEN
        RAISE EXCEPTION 'object label is required';
    END IF;
    IF to_regclass(format('crm.%I', p_name)) IS NOT NULL
       OR to_regclass(format('crm.%I', 'v_' || p_name)) IS NOT NULL THEN
        RAISE EXCEPTION 'object "%" already exists', p_name;
    END IF;

    LOOP
        v_prefix := 'a' || crm.base62(nextval('crm.custom_key_prefix_seq'), 2);
        EXIT WHEN NOT EXISTS (SELECT 1 FROM crm.object_type WHERE key_prefix = v_prefix);
    END LOOP;

    EXECUTE format('CREATE TABLE crm.%I () INHERITS (crm.sobject)', p_name);
    v_rel := format('crm.%I', p_name)::regclass;
    PERFORM crm.register_object(v_rel, v_prefix, p_label, p_name_format);
    UPDATE crm.object_type SET is_custom = true WHERE rel = v_rel;
    RETURN v_rel;
END;
$$;

DROP FUNCTION crm.add_field(regclass, text, text, text, boolean, integer, integer, integer, regclass);

CREATE FUNCTION crm.add_field(
    p_object    regclass,
    p_column    text,
    p_type      text,
    p_label     text,
    p_required  boolean  DEFAULT false,
    p_length    integer  DEFAULT NULL,
    p_precision integer  DEFAULT NULL,
    p_scale     integer  DEFAULT NULL,
    p_parent    regclass DEFAULT NULL,
    -- Поле создано в менеджере объектов: его можно менять и удалить.
    p_custom    boolean  DEFAULT false
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_table     text;
    v_sql_type  text;
    v_length    integer := p_length;
    v_precision integer := p_precision;
    v_scale     integer := p_scale;
    v_suffix    text := '';
    -- Поле master-detail обязательно всегда.
    v_required  boolean := p_required OR p_type = 'masterdetail';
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
    IF p_length IS NOT NULL AND p_type NOT IN ('text', 'textarea') THEN
        RAISE EXCEPTION 'length applies only to text and textarea fields';
    END IF;
    IF (p_precision IS NOT NULL OR p_scale IS NOT NULL) AND p_type <> 'decimal' THEN
        RAISE EXCEPTION 'precision and scale apply only to decimal fields';
    END IF;
    IF (p_parent IS NOT NULL) <> (p_type IN ('lookup', 'masterdetail')) THEN
        RAISE EXCEPTION 'lookup and master-detail fields require p_parent, other field types do not accept it';
    END IF;
    IF p_required AND p_type = 'checkbox' THEN
        RAISE EXCEPTION 'a checkbox field cannot be required: it is always true or false';
    END IF;

    SELECT relname INTO STRICT v_table FROM pg_class WHERE oid = p_object;

    CASE p_type
        WHEN 'text' THEN
            v_length := coalesce(p_length, 255);
            IF v_length NOT BETWEEN 1 AND 255 THEN
                RAISE EXCEPTION 'text field length must be between 1 and 255; use textarea for longer text';
            END IF;
            v_sql_type := 'text';
        WHEN 'textarea' THEN
            IF p_length < 1 THEN
                RAISE EXCEPTION 'textarea field length must be positive';
            END IF;
            v_sql_type := 'text';
        WHEN 'integer' THEN
            v_sql_type := 'bigint';
        WHEN 'decimal' THEN
            v_precision := coalesce(p_precision, 18);
            v_scale     := coalesce(p_scale, 2);
            IF v_precision NOT BETWEEN 1 AND 38 OR v_scale NOT BETWEEN 0 AND v_precision THEN
                RAISE EXCEPTION 'decimal field needs precision 1..38 and scale 0..precision';
            END IF;
            v_sql_type := format('numeric(%s, %s)', v_precision, v_scale);
        WHEN 'checkbox' THEN
            v_sql_type := 'boolean';
            v_suffix   := ' NOT NULL DEFAULT false';
        WHEN 'date' THEN
            v_sql_type := 'date';
        WHEN 'datetime' THEN
            v_sql_type := 'timestamptz';
        WHEN 'picklist' THEN
            v_sql_type := 'text';
        WHEN 'multipicklist' THEN
            v_sql_type := 'text[]';
        WHEN 'lookup', 'masterdetail' THEN
            NULL;
        ELSE
            RAISE EXCEPTION 'unsupported field type "%"', p_type;
    END CASE;

    IF p_type = 'masterdetail' THEN
        PERFORM crm.add_master_detail(p_object, p_column, p_parent);
    ELSIF p_type = 'lookup' THEN
        PERFORM crm.add_lookup(p_object, p_column, p_parent);
        IF p_required THEN
            EXECUTE format('ALTER TABLE %s ALTER COLUMN %I SET NOT NULL', p_object, p_column);
        END IF;
    ELSE
        IF p_required THEN
            v_suffix := ' NOT NULL';
        END IF;
        IF v_length IS NOT NULL THEN
            v_suffix := v_suffix || format(' CONSTRAINT %I CHECK (char_length(%I) <= %s)',
                                           v_table || '_' || p_column || '_length_check', p_column, v_length);
        END IF;
        EXECUTE format('ALTER TABLE %s ADD COLUMN %I %s%s', p_object, p_column, v_sql_type, v_suffix);
        PERFORM crm.refresh_object_view(p_object);
    END IF;

    INSERT INTO crm.field (object_rel, column_name, label, type, is_required,
                           length, precision, scale, references_rel, is_custom)
    VALUES (p_object, p_column, p_label, p_type, v_required,
            v_length, v_precision, v_scale, p_parent, p_custom);
END;
$$;

DROP FUNCTION crm.add_rollup(regclass, text, text, regclass, text, text, text);

CREATE FUNCTION crm.add_rollup(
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
        IF v_type = 'decimal' AND p_function = 'sum' THEN
            -- Сумма длиннее слагаемых.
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

DROP FUNCTION crm.add_owner_field(regclass, text);

CREATE FUNCTION crm.add_owner_field(p_object regclass, p_label text, p_custom boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF crm.is_detail(p_object) THEN
        RAISE EXCEPTION 'detail records have no owner of their own: they follow their master record';
    END IF;
    PERFORM crm.add_field(p_object, 'owner_id', 'lookup', p_label, p_parent => 'crm.app_user', p_custom => p_custom);
    -- Это не правка записей: даты изменения остаются прежними, корзина не мешает.
    EXECUTE format('ALTER TABLE %s DISABLE TRIGGER USER', p_object);
    EXECUTE format('UPDATE %s SET owner_id = created_by_id', p_object);
    EXECUTE format('ALTER TABLE %s ENABLE TRIGGER USER', p_object);
    EXECUTE format('ALTER TABLE %s ALTER COLUMN owner_id SET NOT NULL, '
                   'ALTER COLUMN owner_id SET DEFAULT crm.current_user_id()', p_object);
    UPDATE crm.field SET is_required = true WHERE object_rel = p_object AND column_name = 'owner_id';
END;
$$;

-- ---------------------------------------------------------------------------
-- Где поле упоминается в представлениях списков.
-- ---------------------------------------------------------------------------

-- Под какими именами поле встречается в представлениях: в своём объекте — само
-- (и всё, что за ним, если это ссылка: `account_id.industry`), в объектах,
-- которые на него ссылаются, — через их поле-ссылку (`account_id.<поле>`).
CREATE FUNCTION crm.field_paths(p_object regclass, p_column text)
RETURNS TABLE (view_rel regclass, exact text, prefix text)
LANGUAGE sql STABLE AS $$
    SELECT p_object, p_column, p_column || '.'
    UNION ALL
    SELECT f.object_rel, f.column_name || '.' || p_column, NULL::text
      FROM crm.field f
     WHERE f.references_rel = p_object
$$;

CREATE FUNCTION crm.path_matches(p_path text, p_exact text, p_prefix text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
    SELECT coalesce(p_path = p_exact OR starts_with(p_path, p_prefix), false)
$$;

-- Условия отбора без условий по полю.
CREATE FUNCTION crm.filter_without(p_filter jsonb, p_exact text, p_prefix text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN jsonb_typeof(p_filter -> 'conditions') = 'array' THEN
               jsonb_set(p_filter, '{conditions}', coalesce((
                   SELECT jsonb_agg(c ORDER BY n)
                     FROM jsonb_array_elements(p_filter -> 'conditions') WITH ORDINALITY AS x (c, n)
                    WHERE NOT crm.path_matches(c ->> 'field', p_exact, p_prefix)), '[]'::jsonb))
           ELSE p_filter END
$$;

-- Условия видимости на форме без условий по полю; не осталось ни одного — null
-- (показывать всегда), как их и хранит сервер.
CREATE FUNCTION crm.visibility_without(p_visibility jsonb, p_column text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN jsonb_typeof(s.v -> 'conditions') = 'array' AND jsonb_array_length(s.v -> 'conditions') > 0
                THEN s.v ELSE 'null'::jsonb END
      FROM (SELECT crm.filter_without(p_visibility, p_column, NULL)) AS s (v)
$$;

-- Секции формы без поля: ни среди показанных, ни в условиях видимости.
CREATE FUNCTION crm.sections_without(p_sections jsonb, p_column text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT jsonb_agg(
               s || jsonb_build_object(
                   'visibility', crm.visibility_without(s -> 'visibility', p_column),
                   'fields', coalesce((
                       SELECT jsonb_agg(
                                  f || jsonb_build_object(
                                           'visibility', crm.visibility_without(f -> 'visibility', p_column))
                                  ORDER BY m)
                         FROM jsonb_array_elements(
                                  CASE WHEN jsonb_typeof(s -> 'fields') = 'array' THEN s -> 'fields' ELSE '[]'::jsonb END)
                              WITH ORDINALITY AS y (f, m)
                        WHERE f ->> 'field' IS DISTINCT FROM p_column), '[]'::jsonb))
               ORDER BY n)
      FROM jsonb_array_elements(p_sections) WITH ORDINALITY AS x (s, n)
$$;

-- ---------------------------------------------------------------------------
-- Что мешает удалить поле и что удаление затронет.
-- ---------------------------------------------------------------------------

-- Причины, по которым поле удалить нельзя; каждая продолжает фразу «… cannot be
-- deleted: ». Пусто — можно.
CREATE FUNCTION crm.field_blockers(p_object regclass, p_column text) RETURNS text[]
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

    SELECT v_blockers || coalesce(array_agg(format('picklist "%s" depends on it', d.label) ORDER BY d.label), '{}')
      INTO v_blockers
      FROM crm.field d
     WHERE d.object_rel = p_object AND d.controlling_field = p_column;

    IF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND sharing = 'private') THEN
        v_blockers := v_blockers || 'records of other users are private, and that needs an owner'::text;
    END IF;
    RETURN v_blockers;
END;
$$;

-- Всё, что администратору стоит знать перед удалением поля:
--   records         в скольких записях (с корзиной) поле заполнено; у сводного — null;
--   blockers        причины, по которым удалить нельзя;
--   layout          настроенная форма: {"placed", "conditions"} либо null, если формы нет;
--   views           общие представления: [{"object", "object_label", "label", "filter", "sort", "columns"}];
--   personal_views  сколько личных представлений (чьи и какие — не говорится);
--   triggers        триггеры, в коде которых встречается имя поля (а у триггеров
--                   других объектов — ещё и имя объекта): [{"id", "object", "object_label", "label"}].
CREATE FUNCTION crm.field_usage(p_object regclass, p_column text) RETURNS jsonb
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
    v_vars     jsonb := jsonb_build_object('name', p_column);
BEGIN
    SELECT * INTO STRICT f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
    SELECT relname INTO STRICT v_name FROM pg_class WHERE oid = p_object;

    IF f.is_custom AND NOT EXISTS (SELECT 1 FROM crm.rollup
                                    WHERE object_rel = p_object AND column_name = p_column) THEN
        EXECUTE format('SELECT count(*) FROM %s WHERE %s', p_object,
                       CASE f.type
                           WHEN 'checkbox'      THEN format('%I', p_column)
                           WHEN 'multipicklist' THEN format('cardinality(%I) > 0', p_column)
                           ELSE format('%I IS NOT NULL', p_column)
                       END)
           INTO v_records;
    END IF;

    SELECT jsonb_build_object(
               'placed', jsonb_path_exists(l.sections, '$[*].fields[*] ? (@.field == $name)', v_vars),
               'conditions',
                   (SELECT count(*) FROM jsonb_path_query(
                        l.sections, '$[*].visibility.conditions[*] ? (@.field == $name)', v_vars))
                   + (SELECT count(*) FROM jsonb_path_query(
                        l.sections, '$[*].fields[*].visibility.conditions[*] ? (@.field == $name)', v_vars)))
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

    RETURN jsonb_build_object(
        'records', v_records, 'blockers', to_jsonb(v_blockers), 'layout', v_layout,
        'views', v_views, 'personal_views', v_personal, 'triggers', v_triggers);
END;
$$;

-- ---------------------------------------------------------------------------
-- Удаление поля.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.drop_field(p_object regclass, p_column text) RETURNS void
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
       SET sections = crm.sections_without(sections, p_column)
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

    -- Представление объекта держит колонку; ограничения и индексы уходят с ней.
    EXECUTE format('DROP VIEW IF EXISTS %I.%I', v_schema, 'v_' || v_table);
    EXECUTE format('ALTER TABLE %s DROP COLUMN %I', p_object, p_column);
    PERFORM crm.refresh_object_view(p_object);

    -- Значения пиклиста и описание сводного поля удаляются следом.
    DELETE FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
END;
$$;

-- «1 record», «3 records» — для сообщений.
CREATE FUNCTION crm.counted(p_count bigint, p_noun text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT p_count || ' ' || p_noun || CASE WHEN p_count = 1 THEN '' ELSE 's' END
$$;

-- ---------------------------------------------------------------------------
-- Правка поля. NULL — не менять; p_length => 0 снимает ограничение длины
-- (только у textarea). У системных, стандартных и сводных полей меняется
-- только подпись. Тип поля не меняется.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.alter_field(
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
        EXECUTE format('ALTER TABLE %s ALTER COLUMN %I TYPE numeric(%s, %s)', p_object, p_column, v_precision, v_scale);
        PERFORM crm.refresh_object_view(p_object);
    END IF;

    UPDATE crm.field
       SET is_required = v_required, length = v_length, precision = v_precision, scale = v_scale
     WHERE object_rel = p_object AND column_name = p_column;
END;
$$;

-- ---------------------------------------------------------------------------
-- Правка объекта: подпись и формат автонумерации. NULL — не менять.
-- ---------------------------------------------------------------------------

-- Новый формат действует на записи, созданные после; счётчик продолжается.
-- Перейти с ручного Name на нумерацию и обратно нельзя: это выбирается при
-- создании объекта.
CREATE FUNCTION crm.alter_object(
    p_object      regclass,
    p_label       text DEFAULT NULL,
    p_name_format text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    o crm.object_type;
BEGIN
    SELECT * INTO o FROM crm.object_type WHERE rel = p_object FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'table % is not a registered object', p_object;
    END IF;
    IF p_label IS NOT NULL THEN
        IF btrim(p_label) = '' THEN
            RAISE EXCEPTION 'object label is required';
        END IF;
        UPDATE crm.object_type SET label = btrim(p_label) WHERE rel = p_object;
    END IF;
    IF p_name_format IS DISTINCT FROM o.name_format AND p_name_format IS NOT NULL THEN
        IF o.name_format IS NULL THEN
            RAISE EXCEPTION 'records of "%" are named by hand: automatic numbering is chosen when the object is created',
                o.label;
        ELSIF p_name_format !~ '\{0+\}' THEN
            RAISE EXCEPTION 'name format needs a place for the number, such as {0000}';
        END IF;
        UPDATE crm.object_type SET name_format = p_name_format WHERE rel = p_object;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Удаление объекта.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.object_blockers(p_object regclass) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    o          crm.object_type;
    v_blockers text[] := '{}';
BEGIN
    SELECT * INTO o FROM crm.object_type WHERE rel = p_object;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'table % is not a registered object', p_object;
    END IF;
    IF NOT o.is_custom THEN
        RETURN ARRAY['it is a standard object'];
    END IF;

    SELECT v_blockers || coalesce(array_agg(
               format('field "%s" of %s refers to it', f.label, fo.label) ORDER BY fo.label, f.label), '{}')
      INTO v_blockers
      FROM crm.field f
      JOIN crm.object_type fo ON fo.rel = f.object_rel
     WHERE f.references_rel = p_object AND f.object_rel <> p_object;

    SELECT v_blockers || coalesce(array_agg(
               format('roll-up summary field "%s" of %s is calculated from its records', rf.label, ro.label)
               ORDER BY ro.label, rf.label), '{}')
      INTO v_blockers
      FROM crm.rollup ru
      JOIN crm.field rf ON rf.object_rel = ru.object_rel AND rf.column_name = ru.column_name
      JOIN crm.object_type ro ON ro.rel = ru.object_rel
     WHERE ru.child_rel = p_object AND ru.object_rel <> p_object;
    RETURN v_blockers;
END;
$$;

-- Что уйдёт вместе с объектом:
--   records, deleted_records  записи и записи в корзине;
--   blockers                  причины, по которым удалить нельзя;
--   fields                    свои (не системные) поля;
--   views, triggers, roles    представления списков (общие и личные), триггеры, роли с правами на объект;
--   layout                    настроена ли форма;
--   mentions                  триггеры других объектов, в коде которых встречается имя объекта.
CREATE FUNCTION crm.object_usage(p_object regclass) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_blockers text[] := crm.object_blockers(p_object);
    v_name     text;
    v_records  bigint;
    v_deleted  bigint;
BEGIN
    SELECT relname INTO STRICT v_name FROM pg_class WHERE oid = p_object;
    EXECUTE format('SELECT count(*) FILTER (WHERE NOT is_deleted), count(*) FILTER (WHERE is_deleted) FROM %s',
                   p_object)
       INTO v_records, v_deleted;
    RETURN jsonb_build_object(
        'records', v_records,
        'deleted_records', v_deleted,
        'blockers', to_jsonb(v_blockers),
        'fields', (SELECT count(*) FROM crm.field WHERE object_rel = p_object AND NOT is_system),
        'views', (SELECT count(*) FROM crm.list_view WHERE object_rel = p_object),
        'triggers', (SELECT count(*) FROM crm.record_trigger WHERE object_rel = p_object),
        'roles', (SELECT count(*) FROM crm.object_permission WHERE object_rel = p_object),
        'layout', EXISTS (SELECT 1 FROM crm.record_layout WHERE object_rel = p_object),
        'mentions', (
            SELECT coalesce(jsonb_agg(jsonb_build_object(
                                'id', t.id, 'object', c.relname, 'object_label', o.label, 'label', t.label)
                                ORDER BY o.label, lower(t.label)), '[]'::jsonb)
              FROM crm.record_trigger t
              JOIN crm.object_type o ON o.rel = t.object_rel
              JOIN pg_class c ON c.oid = o.rel
             WHERE t.object_rel <> p_object AND t.source ~ ('\m' || v_name || '\M')));
END;
$$;

CREATE FUNCTION crm.drop_object(p_object regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    o          crm.object_type;
    v_blockers text[];
    v_schema   text;
    v_table    text;
BEGIN
    EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', p_object);
    v_blockers := crm.object_blockers(p_object);
    SELECT * INTO STRICT o FROM crm.object_type WHERE rel = p_object;
    IF cardinality(v_blockers) > 0 THEN
        RAISE EXCEPTION 'object "%" cannot be deleted: %', o.label, array_to_string(v_blockers, '; ');
    END IF;
    SELECT n.nspname, c.relname INTO STRICT v_schema, v_table
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_object;

    -- Следы записей в служебных таблицах: Id объекта узнаётся по префиксу.
    DELETE FROM crm.recently_viewed WHERE left(record_id, 3) = o.key_prefix;
    DELETE FROM crm.cascade_delete WHERE left(record_id, 3) = o.key_prefix OR left(master_id, 3) = o.key_prefix;

    -- Реестры — пока таблица жива: regclass удалённой таблицы уже ни с чем не сравнить.
    -- Чужих ссылок и сводных полей нет (см. object_blockers), остались свои.
    DELETE FROM crm.rollup WHERE object_rel = p_object OR child_rel = p_object;
    DELETE FROM crm.relationship WHERE child_rel = p_object;
    DELETE FROM crm.field WHERE object_rel = p_object;
    -- Представления списков, форма, триггеры и права ролей уходят каскадом.
    DELETE FROM crm.object_type WHERE rel = p_object;

    EXECUTE format('DROP VIEW IF EXISTS %I.%I', v_schema, 'v_' || v_table);
    EXECUTE format('DROP TABLE %s', p_object);
END;
$$;
