-- 0005_create_object.sql
-- Создание объекта в рантайме (менеджер объектов):
--
--   SELECT crm.create_object('project', 'Project');              -- Name вводится текстом
--   SELECT crm.create_object('invoice', 'Invoice', 'INV-{0000}'); -- Name нумеруется
--
-- Создаёт таблицу crm.<имя>, наследницу crm.sobject, выдаёт объекту свободный
-- префикс Id вида 'aXX' и регистрирует его. Префиксы стандартных объектов
-- ('001', '003', '005', ...) задаются миграциями.

CREATE SEQUENCE crm.custom_key_prefix_seq MINVALUE 0 START 0 MAXVALUE 3843;

CREATE FUNCTION crm.create_object(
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
    RETURN v_rel;
END;
$$;
