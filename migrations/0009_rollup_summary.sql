-- 0009_rollup_summary.sql
-- Сводные поля (roll-up summary): поле родительского объекта хранит итог по
-- дочерним записям и пересчитывается само.
--
--   SELECT crm.add_rollup('crm.invoice', 'total', 'Total', 'crm.invoice_line', 'sum', 'amount');
--   SELECT crm.add_rollup('crm.account', 'contact_count', 'Contacts', 'crm.contact', 'count');
--
-- Механизм общий: работает по любой связи из crm.relationship (master-detail и
-- lookup) между любыми объектами.
--
--   * функции: count, sum, min, max;
--   * поле — настоящая колонка, доступная только для чтения; её тип — тип
--     результата (count — integer, sum/min/max — как у исходного поля), поэтому
--     списки, сортировка и формы работают с ним как с обычным числом или датой;
--   * записи в корзине в итог не входят;
--   * пересчёт — системное обновление: у родителя сдвигается только
--     system_modstamp, а last_modified_* остаются прежними;
--   * сводное поле может быть источником другого сводного поля уровнем выше.
--
-- Пересчитывают триггеры уровня команды на дочернем объекте: сколько бы строк
-- команда ни затронула, каждый родитель пересчитывается один раз. Команды,
-- адресованные crm.sobject, а не таблице объекта, эти триггеры не запускают.

CREATE TABLE crm.rollup (
    object_rel          regclass NOT NULL,
    column_name         text     NOT NULL,
    child_rel           regclass NOT NULL,
    -- Колонка дочернего объекта, которая ссылается на родителя.
    relationship_column text     NOT NULL,
    function            text     NOT NULL
        CONSTRAINT rollup_function_check CHECK (function IN ('count', 'sum', 'min', 'max')),
    -- Что суммируется; у count — пусто.
    summarized_column   text,
    PRIMARY KEY (object_rel, column_name),
    CONSTRAINT rollup_field_fkey
        FOREIGN KEY (object_rel, column_name) REFERENCES crm.field (object_rel, column_name) ON DELETE CASCADE,
    CONSTRAINT rollup_relationship_fkey
        FOREIGN KEY (child_rel, relationship_column) REFERENCES crm.relationship (child_rel, column_name),
    CONSTRAINT rollup_summarized_fkey
        FOREIGN KEY (child_rel, summarized_column) REFERENCES crm.field (object_rel, column_name),
    CONSTRAINT rollup_summarized_check CHECK ((function = 'count') = (summarized_column IS NULL))
);

CREATE INDEX rollup_child_rel_idx ON crm.rollup (child_rel);

COMMENT ON TABLE crm.rollup IS 'Сводные поля: какой итог по каким дочерним записям хранит поле родительского объекта.';

-- ---------------------------------------------------------------------------
-- Пересчёт одного сводного поля: у записей p_ids либо у всех (p_ids IS NULL).
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.recompute_rollup(p_object regclass, p_column text, p_ids text[] DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    r         crm.rollup;
    v_agg     text;
    -- Записи, которые прямо сейчас окончательно удаляются: их менять нельзя и незачем.
    v_purging text[] := string_to_array(nullif(current_setting('crm.purging', true), ''), ',');
BEGIN
    SELECT * INTO STRICT r FROM crm.rollup WHERE object_rel = p_object AND column_name = p_column;
    v_agg := CASE r.function
                 WHEN 'count' THEN 'count(*)'
                 WHEN 'sum'   THEN format('coalesce(sum(c.%I), 0)', r.summarized_column)
                 ELSE format('%s(c.%I)', r.function, r.summarized_column)
             END;

    IF p_ids IS NOT NULL THEN
        -- Сначала блокировка родителей, затем подсчёт отдельной командой: она
        -- увидит дочерние записи, зафиксированные параллельной транзакцией, пока
        -- мы ждали. Порядок по id исключает взаимные блокировки.
        EXECUTE format('SELECT 1 FROM %s WHERE id = ANY ($1) AND ($2 IS NULL OR id <> ALL ($2))
                         ORDER BY id FOR NO KEY UPDATE', p_object)
          USING p_ids, v_purging;
    END IF;

    EXECUTE format(
        'UPDATE %1$s p SET %2$I = s.v
           FROM (SELECT m.id,
                        (SELECT %3$s FROM %4$s c WHERE c.%5$I = m.id AND NOT c.is_deleted) AS v
                   FROM %1$s m
                  WHERE $1 IS NULL OR m.id = ANY ($1)) s
          WHERE p.id = s.id AND p.%2$I IS DISTINCT FROM s.v
            AND ($2 IS NULL OR p.id <> ALL ($2))',
        p_object, p_column, v_agg, r.child_rel, r.relationship_column)
      USING p_ids, v_purging;
END;
$$;

-- ---------------------------------------------------------------------------
-- Триггер дочернего объекта (AFTER INSERT / AFTER UPDATE, уровня команды).
-- Окончательное удаление итог не меняет: удалить можно только запись из
-- корзины, а она в итог уже не входит.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_rollup() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r     record;
    v_ids text[];
    v_old text;
    v_new text;
BEGIN
    FOR r IN SELECT * FROM crm.rollup WHERE child_rel = TG_RELID LOOP
        IF TG_OP = 'INSERT' THEN
            EXECUTE format('SELECT array_agg(DISTINCT %1$I::text) FROM new_rows
                             WHERE %1$I IS NOT NULL AND NOT is_deleted', r.relationship_column)
               INTO v_ids;
        ELSE
            -- Родители строк, у которых изменилось то, от чего зависит итог:
            -- ссылка (прежний и новый родитель), корзина или само значение.
            v_old := format('o.%I, o.is_deleted', r.relationship_column);
            v_new := format('n.%I, n.is_deleted', r.relationship_column);
            IF r.summarized_column IS NOT NULL THEN
                v_old := v_old || format(', o.%I', r.summarized_column);
                v_new := v_new || format(', n.%I', r.summarized_column);
            END IF;
            EXECUTE format(
                'SELECT array_agg(DISTINCT x.id)
                   FROM (SELECT unnest(ARRAY[o.%1$I::text, n.%1$I::text]) AS id
                           FROM old_rows o JOIN new_rows n ON n.id = o.id
                          WHERE ROW(%2$s) IS DISTINCT FROM ROW(%3$s)) x
                  WHERE x.id IS NOT NULL',
                r.relationship_column, v_old, v_new)
               INTO v_ids;
        END IF;
        IF v_ids IS NOT NULL THEN
            PERFORM crm.recompute_rollup(r.object_rel, r.column_name, v_ids);
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Окончательное удаление. Заменяет версию из 0008: запоминает, какие записи
-- сейчас удаляются, чтобы пересчёт сводных полей их не трогал (изменить строку
-- из её же триггера BEFORE DELETE нельзя).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_before_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r      record;
    v_prev text := coalesce(current_setting('crm.purging', true), '');
BEGIN
    IF NOT OLD.is_deleted THEN
        RAISE EXCEPTION 'record % is not in the recycle bin', OLD.id
            USING HINT = 'Use crm.delete_record(id) to move it to the recycle bin, then crm.purge_record(id)';
    END IF;
    PERFORM set_config('crm.purging', concat_ws(',', nullif(v_prev, ''), OLD.id), true);
    FOR r IN SELECT child_rel, column_name
               FROM crm.relationship
              WHERE parent_rel = TG_RELID AND type = 'masterdetail'
    LOOP
        -- Дочерние записи уже в корзине вместе с главной. Первая команда —
        -- страховка для записи, созданной параллельно с удалением главной.
        EXECUTE format('UPDATE %s SET is_deleted = true WHERE %I = $1 AND NOT is_deleted',
                       r.child_rel, r.column_name) USING OLD.id;
        EXECUTE format('DELETE FROM %s WHERE %I = $1', r.child_rel, r.column_name) USING OLD.id;
    END LOOP;
    PERFORM crm.clear_lookups(TG_RELID, OLD.id);
    PERFORM set_config('crm.purging', v_prev, true);
    DELETE FROM crm.cascade_delete WHERE record_id = OLD.id;
    DELETE FROM crm.recently_viewed WHERE record_id = OLD.id;
    RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- Создание сводного поля.
-- ---------------------------------------------------------------------------

-- p_relationship нужен, только если дочерний объект ссылается на родителя
-- несколькими полями.
CREATE FUNCTION crm.add_rollup(
    p_object       regclass,
    p_column       text,
    p_label        text,
    p_child        regclass,
    p_function     text,
    p_summarized   text DEFAULT NULL,
    p_relationship text DEFAULT NULL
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
    INSERT INTO crm.field (object_rel, column_name, label, type, is_read_only, precision, scale)
    VALUES (p_object, p_column, p_label, v_type, true, v_precision, v_scale);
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
