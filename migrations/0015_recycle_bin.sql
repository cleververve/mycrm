-- 0015_recycle_bin.sql
-- Корзина одним списком: GET /api/recycle-bin собирает удалённые записи всех
-- объектов сразу (server/src/recycle_bin.rs).
--
-- Кто и когда удалил запись, отдельно не хранится: пока она в корзине, менять её
-- нельзя, поэтому last_modified_by_id и last_modified_date — это и есть удаление.
-- Системные обновления (пересчёт сводных полей, очистка lookup) их не сдвигают.

-- Записей в корзине мало, а таблицы бывают большими: без индекса каждый показ
-- корзины читал бы их целиком.
CREATE FUNCTION crm.add_recycle_bin_index(p_rel regclass) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    EXECUTE format('CREATE INDEX %I ON %s (last_modified_date) WHERE is_deleted',
                   (SELECT relname FROM pg_class WHERE oid = p_rel) || '_recycle_bin_idx', p_rel);
END;
$$;

SELECT crm.add_recycle_bin_index(rel) FROM crm.object_type;

-- Прежняя версия (0001) плюс индекс корзины.
CREATE OR REPLACE FUNCTION crm.register_object(
    p_rel         regclass,
    p_key_prefix  text,
    p_label       text,
    p_name_format text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_schema text;
    v_table  text;
    v_seq    regclass;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_inherits
                    WHERE inhrelid = p_rel AND inhparent = 'crm.sobject'::regclass) THEN
        RAISE EXCEPTION 'table % must be created with INHERITS (crm.sobject)', p_rel;
    END IF;

    SELECT n.nspname, c.relname INTO STRICT v_schema, v_table
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_rel;

    EXECUTE format('ALTER TABLE %s ADD PRIMARY KEY (id), '
                   'ADD CONSTRAINT %I CHECK (left(id, 3) = %L)',
                   p_rel, v_table || '_id_prefix_check', p_key_prefix);
    -- Отдельной командой: для crm.app_user ключ ссылается на только что созданный PK.
    EXECUTE format('ALTER TABLE %s '
                   'ADD CONSTRAINT %I FOREIGN KEY (created_by_id) REFERENCES crm.app_user (id), '
                   'ADD CONSTRAINT %I FOREIGN KEY (last_modified_by_id) REFERENCES crm.app_user (id)',
                   p_rel, v_table || '_created_by_id_fkey', v_table || '_last_modified_by_id_fkey');
    EXECUTE format('CREATE INDEX %I ON %s (name)', v_table || '_name_idx', p_rel);
    EXECUTE format('CREATE INDEX %I ON %s (system_modstamp)', v_table || '_system_modstamp_idx', p_rel);
    PERFORM crm.add_recycle_bin_index(p_rel);

    IF p_name_format IS NOT NULL THEN
        EXECUTE format('CREATE SEQUENCE %I.%I OWNED BY %s.name', v_schema, v_table || '_name_seq', p_rel);
        v_seq := format('%I.%I', v_schema, v_table || '_name_seq')::regclass;
    END IF;

    INSERT INTO crm.object_type (key_prefix, rel, label, name_format, name_seq)
    VALUES (p_key_prefix, p_rel, p_label, p_name_format, v_seq);

    -- Имя с подчёркивания: срабатывает раньше BEFORE-триггеров с именами на строчную
    -- букву, так что те уже видят заполненные NEW.id и поля аудита.
    EXECUTE format('CREATE TRIGGER _system_fields BEFORE INSERT OR UPDATE ON %s '
                   'FOR EACH ROW EXECUTE FUNCTION crm.tg_system_fields(%s)',
                   p_rel,
                   quote_literal(p_key_prefix)
                       || CASE WHEN p_name_format IS NOT NULL THEN ', ''autonumber''' ELSE '' END);
    EXECUTE format('CREATE TRIGGER _recycle_bin BEFORE DELETE ON %s '
                   'FOR EACH ROW EXECUTE FUNCTION crm.tg_before_delete()', p_rel);

    PERFORM crm.refresh_object_view(p_rel);
END;
$$;
