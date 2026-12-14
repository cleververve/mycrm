-- 0008_master_detail.sql
-- Связь master-detail: дочерняя запись не существует без главной.
--
--   SELECT crm.add_master_detail('crm.order_line', 'order_id', 'crm.order');
--   SELECT crm.add_field('crm.order_line', 'order_id', 'masterdetail', 'Order', p_parent => 'crm.order');
--
-- В отличие от lookup:
--   * поле обязательно и после создания записи не меняется (перенос к другой
--     главной записи не поддерживается);
--   * главная запись ушла в корзину — дочерние уходят вместе с ней, восстановили —
--     возвращаются. Дочерние, удалённые раньше по отдельности, остаются в корзине;
--   * пока главная запись в корзине, дочернюю нельзя ни создать, ни восстановить;
--   * главную удалили окончательно — дочерние удаляются окончательно.
-- Каскад идёт на любую глубину (детали деталей) через те же триггеры.
--
-- У объекта может быть несколько главных (объект-связка): запись живёт, только
-- пока в корзине нет ни одной из её главных записей.

ALTER TABLE crm.relationship
    DROP CONSTRAINT relationship_type_check,
    ADD CONSTRAINT relationship_type_check CHECK (type IN ('lookup', 'masterdetail'));

ALTER TABLE crm.field
    DROP CONSTRAINT field_type_check,
    DROP CONSTRAINT field_references_check,
    ADD CONSTRAINT field_type_check CHECK (type IN (
        'id', 'autonumber', 'text', 'textarea', 'integer', 'decimal', 'checkbox',
        'date', 'datetime', 'picklist', 'multipicklist', 'lookup', 'masterdetail')),
    ADD CONSTRAINT field_references_check
        CHECK ((type IN ('lookup', 'masterdetail')) = (references_rel IS NOT NULL));

-- Какие записи попали в корзину не сами, а вслед за главной: именно их
-- возвращает восстановление главной записи.
CREATE TABLE crm.cascade_delete (
    record_id crm.record_id PRIMARY KEY,
    master_id crm.record_id NOT NULL
);

CREATE INDEX cascade_delete_master_id_idx ON crm.cascade_delete (master_id);

COMMENT ON TABLE crm.cascade_delete IS 'Записи, ушедшие в корзину вслед за главной записью master-detail.';

-- ---------------------------------------------------------------------------
-- Триггер дочернего объекта, по одному на каждое поле master-detail.
-- Аргумент — имя колонки.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_master_detail() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_column text := TG_ARGV[0];
    v_master text := to_jsonb(NEW) ->> v_column;
    v_parent regclass;
    v_alive  boolean;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF v_master IS DISTINCT FROM (to_jsonb(OLD) ->> v_column) THEN
            RAISE EXCEPTION 'field "%" is a master-detail relationship and cannot be changed (record %)',
                v_column, OLD.id;
        END IF;
        -- Дальше проверяется только восстановление из корзины.
        IF NOT (OLD.is_deleted AND NOT NEW.is_deleted) THEN
            RETURN NEW;
        END IF;
    END IF;
    IF v_master IS NULL THEN
        RETURN NEW;  -- об обязательности скажет NOT NULL
    END IF;

    SELECT parent_rel INTO STRICT v_parent
      FROM crm.relationship WHERE child_rel = TG_RELID AND column_name = v_column;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE id = $1 AND NOT is_deleted)', v_parent)
       INTO v_alive USING v_master;
    IF NOT v_alive THEN
        IF TG_OP = 'INSERT' THEN
            RAISE EXCEPTION 'master record % not found (field "%")', v_master, v_column;
        END IF;
        RAISE EXCEPTION 'record % cannot be restored while its master record % is in the recycle bin',
            OLD.id, v_master
            USING HINT = 'Restore the master record: its detail records come back with it';
    END IF;
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Триггер главного объекта: срабатывает, когда запись уходит в корзину или
-- возвращается из неё.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_cascade_bin() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r record;
    o record;
BEGIN
    FOR r IN SELECT child_rel, column_name
               FROM crm.relationship
              WHERE parent_rel = TG_RELID AND type = 'masterdetail'
    LOOP
        IF NEW.is_deleted THEN
            EXECUTE format(
                'WITH moved AS (UPDATE %s SET is_deleted = true
                                 WHERE %I = $1 AND NOT is_deleted RETURNING id)
                 INSERT INTO crm.cascade_delete (record_id, master_id) SELECT id, $1 FROM moved',
                r.child_rel, r.column_name) USING NEW.id;
        ELSE
            -- Объект-связка: если другая главная запись ещё в корзине, дочерняя
            -- остаётся там же и теперь ждёт её восстановления.
            FOR o IN SELECT column_name, parent_rel
                       FROM crm.relationship
                      WHERE child_rel = r.child_rel AND type = 'masterdetail'
                        AND column_name <> r.column_name
            LOOP
                EXECUTE format(
                    'UPDATE crm.cascade_delete x SET master_id = c.%2$I
                       FROM %1$s c JOIN %3$s p ON p.id = c.%2$I
                      WHERE x.record_id = c.id AND x.master_id = $1 AND c.%4$I = $1 AND p.is_deleted',
                    r.child_rel, o.column_name, o.parent_rel, r.column_name) USING NEW.id;
            END LOOP;
            EXECUTE format(
                'WITH back AS (UPDATE %s c SET is_deleted = false
                                 FROM crm.cascade_delete x
                                WHERE x.record_id = c.id AND x.master_id = $1
                                  AND c.%I = $1 AND c.is_deleted
                            RETURNING c.id)
                 DELETE FROM crm.cascade_delete x USING back WHERE x.record_id = back.id',
                r.child_rel, r.column_name) USING NEW.id;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Окончательное удаление: дочерние записи master-detail удаляются вместе с
-- главной, lookup-ссылки очищаются. Заменяет версию из 0003.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_before_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r record;
BEGIN
    IF NOT OLD.is_deleted THEN
        RAISE EXCEPTION 'record % is not in the recycle bin', OLD.id
            USING HINT = 'Use crm.delete_record(id) to move it to the recycle bin, then crm.purge_record(id)';
    END IF;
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
    DELETE FROM crm.cascade_delete WHERE record_id = OLD.id;
    DELETE FROM crm.recently_viewed WHERE record_id = OLD.id;
    RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- Создание связи master-detail.
-- ---------------------------------------------------------------------------

-- Колонка p_column объекта p_child ссылается на главную запись объекта p_parent.
-- Колонка создаётся здесь и обязательна, поэтому у объекта не должно быть записей.
CREATE FUNCTION crm.add_master_detail(p_child regclass, p_column text, p_parent regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_table    text;
    v_has_rows boolean;
BEGIN
    IF p_column !~ '^[a-z][a-z0-9_]*$' THEN
        RAISE EXCEPTION 'invalid column name "%"', p_column
            USING HINT = 'Use lowercase latin letters, digits and underscores, starting with a letter';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_child) THEN
        RAISE EXCEPTION 'table % is not a registered object', p_child;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_parent) THEN
        RAISE EXCEPTION 'table % is not a registered object', p_parent;
    END IF;
    IF p_child = p_parent THEN
        RAISE EXCEPTION 'an object cannot be its own master'
            USING HINT = 'Use a lookup for a hierarchy inside one object';
    END IF;
    -- Круг «главный — дочерний» сделал бы каскад бесконечным.
    IF EXISTS (
        WITH RECURSIVE up AS (
            SELECT parent_rel FROM crm.relationship
             WHERE child_rel = p_parent AND type = 'masterdetail'
            UNION
            SELECT rl.parent_rel FROM crm.relationship rl JOIN up ON rl.child_rel = up.parent_rel
             WHERE rl.type = 'masterdetail'
        )
        SELECT 1 FROM up WHERE parent_rel = p_child
    ) THEN
        RAISE EXCEPTION '% is already a detail of %: the relationship would form a cycle', p_parent, p_child;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_attribute
                WHERE attrelid = p_child AND attname = p_column AND NOT attisdropped) THEN
        RAISE EXCEPTION 'field %.% already exists', p_child, p_column;
    END IF;
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s)', p_child) INTO v_has_rows;
    IF v_has_rows THEN
        RAISE EXCEPTION 'a master-detail field cannot be added while % has records', p_child
            USING HINT = 'Records in the recycle bin count too. Add a lookup instead, or remove the records first';
    END IF;

    SELECT relname INTO STRICT v_table FROM pg_class WHERE oid = p_child;

    EXECUTE format('ALTER TABLE %s ADD COLUMN %I crm.record_id NOT NULL', p_child, p_column);
    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s (id)',
                   p_child, v_table || '_' || p_column || '_fkey', p_column, p_parent);
    EXECUTE format('CREATE INDEX %I ON %s (%I)', v_table || '_' || p_column || '_idx', p_child, p_column);
    -- Имя с буквы: срабатывает после _system_fields.
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON %s
                        FOR EACH ROW EXECUTE FUNCTION crm.tg_master_detail(%L)',
                   'master_' || p_column, p_child, p_column);
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = p_parent AND tgname = '_cascade_bin') THEN
        EXECUTE format('CREATE TRIGGER _cascade_bin AFTER UPDATE ON %s
                            FOR EACH ROW WHEN (OLD.is_deleted IS DISTINCT FROM NEW.is_deleted)
                            EXECUTE FUNCTION crm.tg_cascade_bin()', p_parent);
    END IF;

    INSERT INTO crm.relationship (child_rel, column_name, parent_rel, type)
    VALUES (p_child, p_column, p_parent, 'masterdetail');

    PERFORM crm.refresh_object_view(p_child);
END;
$$;

-- ---------------------------------------------------------------------------
-- add_field узнаёт тип masterdetail. В остальном повторяет версию из 0004.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.add_field(
    p_object    regclass,
    p_column    text,
    p_type      text,
    p_label     text,
    p_required  boolean  DEFAULT false,
    p_length    integer  DEFAULT NULL,
    p_precision integer  DEFAULT NULL,
    p_scale     integer  DEFAULT NULL,
    p_parent    regclass DEFAULT NULL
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
                           length, precision, scale, references_rel)
    VALUES (p_object, p_column, p_label, p_type, v_required,
            v_length, v_precision, v_scale, p_parent);
END;
$$;
