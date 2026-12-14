-- 0003_lookup_relationships.sql
-- Связи между объектами: реестр crm.relationship и тип lookup.
--
--   SELECT crm.add_lookup('crm.contact', 'account_id', 'crm.account');
--
-- добавляет колонку (если её ещё нет), внешний ключ, индекс и запись в реестре.
--
-- Поведение lookup при удалении родителя:
--   * родитель в корзине — ссылка сохраняется, поэтому восстановление ничего не теряет;
--   * родитель удалён окончательно — ссылка у дочерних записей очищается (NULL).
--
-- Тип master-detail (с каскадным удалением дочерних записей) появится отдельной миграцией.

CREATE TABLE crm.relationship (
    child_rel   regclass NOT NULL REFERENCES crm.object_type (rel),
    column_name text     NOT NULL,
    parent_rel  regclass NOT NULL REFERENCES crm.object_type (rel),
    type        text     NOT NULL
        CONSTRAINT relationship_type_check CHECK (type IN ('lookup')),
    PRIMARY KEY (child_rel, column_name)
);

CREATE INDEX relationship_parent_rel_idx ON crm.relationship (parent_rel);

COMMENT ON TABLE crm.relationship IS 'Реестр связей между объектами: колонка дочернего объекта ссылается на id родительского.';

-- ---------------------------------------------------------------------------
-- Системный процесс может менять запись, лежащую в корзине (нужно для очистки
-- ссылок). В остальном функция повторяет версию из 0001.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_system_fields() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_auto   boolean := TG_NARGS > 1 AND TG_ARGV[1] = 'autonumber';
    v_import boolean := coalesce(current_setting('crm.set_audit_fields', true), '') = 'on';
    v_system boolean := coalesce(current_setting('crm.system_update', true), '') = 'on';
    v_seq    regclass;
    v_format text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF v_import THEN
            NEW.id                  := coalesce(NEW.id, crm.new_id(TG_ARGV[0]));
            NEW.created_by_id       := coalesce(NEW.created_by_id, crm.current_user_id());
            NEW.created_date        := coalesce(NEW.created_date, now());
            NEW.last_modified_by_id := coalesce(NEW.last_modified_by_id, NEW.created_by_id);
            NEW.last_modified_date  := coalesce(NEW.last_modified_date, NEW.created_date);
        ELSE
            -- Значения, переданные клиентом, игнорируются.
            NEW.id                  := crm.new_id(TG_ARGV[0]);
            NEW.created_by_id       := crm.current_user_id();
            NEW.created_date        := now();
            NEW.last_modified_by_id := NEW.created_by_id;
            NEW.last_modified_date  := NEW.created_date;
            NEW.is_deleted          := false;
        END IF;
        NEW.system_modstamp := now();

        IF v_auto AND (NOT v_import OR NEW.name IS NULL) THEN
            SELECT name_seq, name_format INTO STRICT v_seq, v_format
              FROM crm.object_type WHERE rel = TG_RELID;
            NEW.name := crm.format_auto_number(v_format, nextval(v_seq));
        END IF;
        RETURN NEW;
    END IF;

    -- UPDATE
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
       OR NEW.created_date IS DISTINCT FROM OLD.created_date THEN
        RAISE EXCEPTION 'id, created_by_id and created_date are read-only (record %)', OLD.id;
    END IF;
    IF v_auto AND NEW.name IS DISTINCT FROM OLD.name THEN
        RAISE EXCEPTION 'name is auto-numbered and read-only (record %)', OLD.id;
    END IF;
    IF OLD.is_deleted AND NEW.is_deleted AND NOT v_system THEN
        RAISE EXCEPTION 'record % is in the recycle bin and cannot be modified', OLD.id
            USING HINT = 'Restore it first: SELECT crm.undelete_record(id)';
    END IF;

    NEW.system_modstamp := now();
    IF v_system THEN
        NEW.last_modified_by_id := OLD.last_modified_by_id;
        NEW.last_modified_date  := OLD.last_modified_date;
    ELSE
        NEW.last_modified_by_id := crm.current_user_id();
        NEW.last_modified_date  := now();
    END IF;
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Очистка lookup-ссылок на окончательно удаляемую запись.
-- ---------------------------------------------------------------------------

-- Выполняется как системное обновление: у дочерних записей сдвигается только
-- system_modstamp, а last_modified_* остаются прежними.
CREATE FUNCTION crm.clear_lookups(p_parent regclass, p_id crm.record_id) RETURNS void
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    r record;
BEGIN
    FOR r IN SELECT child_rel, column_name
               FROM crm.relationship
              WHERE parent_rel = p_parent AND type = 'lookup'
    LOOP
        EXECUTE format('UPDATE %s SET %I = NULL WHERE %I = $1',
                       r.child_rel, r.column_name, r.column_name) USING p_id;
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION crm.tg_before_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT OLD.is_deleted THEN
        RAISE EXCEPTION 'record % is not in the recycle bin', OLD.id
            USING HINT = 'Use crm.delete_record(id) to move it to the recycle bin, then crm.purge_record(id)';
    END IF;
    PERFORM crm.clear_lookups(TG_RELID, OLD.id);
    DELETE FROM crm.recently_viewed WHERE record_id = OLD.id;
    RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- Создание lookup-связи.
-- ---------------------------------------------------------------------------

-- Колонка p_column объекта p_child ссылается на запись объекта p_parent.
-- Если колонки нет, она создаётся; существующая должна иметь тип crm.record_id.
CREATE FUNCTION crm.add_lookup(p_child regclass, p_column text, p_parent regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_table text;
    v_type  regtype;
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

    SELECT relname INTO STRICT v_table FROM pg_class WHERE oid = p_child;

    SELECT atttypid::regtype INTO v_type
      FROM pg_attribute
     WHERE attrelid = p_child AND attname = p_column AND NOT attisdropped;

    IF v_type IS NULL THEN
        EXECUTE format('ALTER TABLE %s ADD COLUMN %I crm.record_id', p_child, p_column);
    ELSIF v_type <> 'crm.record_id'::regtype THEN
        RAISE EXCEPTION 'column %.% must have type crm.record_id', p_child, p_column;
    END IF;

    EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s (id)',
                   p_child, v_table || '_' || p_column || '_fkey', p_column, p_parent);
    IF p_child = p_parent THEN
        EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (%I <> id)',
                       p_child, v_table || '_' || p_column || '_not_self_check', p_column);
    END IF;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %s (%I)',
                   v_table || '_' || p_column || '_idx', p_child, p_column);

    INSERT INTO crm.relationship (child_rel, column_name, parent_rel, type)
    VALUES (p_child, p_column, p_parent, 'lookup');

    IF v_type IS NULL THEN
        PERFORM crm.refresh_object_view(p_child);
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Связи Account и Contact из 0002 становятся lookup.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.account
    DROP CONSTRAINT account_parent_id_fkey,
    DROP CONSTRAINT account_parent_not_self_check;

ALTER TABLE crm.contact
    DROP CONSTRAINT contact_account_id_fkey,
    DROP CONSTRAINT contact_reports_to_id_fkey,
    DROP CONSTRAINT contact_reports_to_not_self_check;

SELECT crm.add_lookup('crm.account', 'parent_id', 'crm.account');
SELECT crm.add_lookup('crm.contact', 'account_id', 'crm.account');
SELECT crm.add_lookup('crm.contact', 'reports_to_id', 'crm.contact');
