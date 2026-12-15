-- 0024_global_search.sql
-- Глобальный поиск (MC-7, docs/global-search.md): поле поиска в шапке ищет
-- подстроку без учёта регистра в Name и в полях, отмеченных «Searchable», по
-- всем объектам, которые пользователь вправе читать (server/src/search.rs).
--
-- Сравнение — ILIKE '%…%'; ускоряют его индексы pg_trgm (GIN, gin_trgm_ops):
-- на name каждого объекта и на каждом отмеченном поле.

-- Схема расширения — первая из search_path (обычно public); функции ниже
-- находят класс операторов по каталогу, а не по search_path.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

ALTER TABLE crm.field ADD COLUMN is_searchable boolean NOT NULL DEFAULT false;

-- Отметить можно только текст, который вводят: Name ищется всегда, остальные
-- системные поля — не текст.
ALTER TABLE crm.field ADD CONSTRAINT field_searchable_check
    CHECK (NOT is_searchable OR (type IN ('text', 'textarea') AND NOT is_system));

COMMENT ON COLUMN crm.field.is_searchable IS
    'Поле участвует в глобальном поиске; меняется только через crm.set_field_searchable. Name ищется всегда.';

-- ---------------------------------------------------------------------------
-- Индекс поиска по колонке: <таблица>_<номер колонки>_trgm. Номер
-- колонки, а не имя: <таблица>_<колонка> разных объектов может совпасть
-- (account + y_x и account_y + x), а номер — число без подчёркиваний; суффикс
-- _trgm не пересекается с индексами связей (<таблица>_<колонка>_idx). Индекс
-- уходит вместе с колонкой (DROP COLUMN) и таблицей.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.search_index_name(p_rel regclass, p_column text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT c.relname || '_' || a.attnum || '_trgm'
      FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = p_column AND NOT a.attisdropped
     WHERE c.oid = p_rel
$$;

-- Ставит индекс, если его нет, или снимает, если он есть.
CREATE FUNCTION crm.set_search_index(p_rel regclass, p_column text, p_on boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_schema text;
    v_index  text := crm.search_index_name(p_rel, p_column);
    v_ops    text;
    v_exists boolean;
BEGIN
    IF v_index IS NULL THEN
        RAISE EXCEPTION 'column %.% not found', p_rel, p_column;
    END IF;
    SELECT n.nspname INTO STRICT v_schema
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_rel;
    -- Индекс именно этой таблицы с этим именем: чужой объект с таким же именем не в счёт.
    SELECT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                    WHERE i.indrelid = p_rel AND ic.relname = v_index)
      INTO v_exists;
    IF p_on AND NOT v_exists THEN
        SELECT format('%I.gin_trgm_ops', n.nspname) INTO STRICT v_ops
          FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
         WHERE e.extname = 'pg_trgm';
        EXECUTE format('CREATE INDEX %I ON %s USING gin (%I %s)', v_index, p_rel, p_column, v_ops);
    ELSIF NOT p_on AND v_exists THEN
        EXECUTE format('DROP INDEX %I.%I', v_schema, v_index);
    END IF;
END;
$$;

SELECT crm.set_search_index(rel, 'name', true) FROM crm.object_type;

-- Прежняя версия (0015) плюс индекс поиска по Name.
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
    PERFORM crm.set_search_index(p_rel, 'name', true);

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

-- ---------------------------------------------------------------------------
-- Флажок «Searchable». Отметить можно поле text или textarea, кроме системных;
-- Name ищется всегда: отметка его — ничего не меняет, снять её нельзя. У поля
-- не того типа отказ при любом значении. Флажок
-- ставит и снимает индекс поиска; повторная отметка чинит пропавший индекс.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.set_field_searchable(p_object regclass, p_column text, p_on boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    f crm.field;
BEGIN
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;
    IF p_column = 'name' THEN
        IF NOT p_on THEN
            RAISE EXCEPTION 'field "%" is always searched', f.label
                USING HINT = 'not_searchable';
        END IF;
        RETURN;
    END IF;
    IF f.type NOT IN ('text', 'textarea') OR f.is_system THEN
        RAISE EXCEPTION 'field "%" cannot be searched: only text and text area fields can', f.label
            USING HINT = 'not_searchable';
    END IF;
    IF f.is_searchable IS DISTINCT FROM p_on THEN
        UPDATE crm.field SET is_searchable = p_on WHERE object_rel = p_object AND column_name = p_column;
    END IF;
    PERFORM crm.set_search_index(p_object, p_column, p_on);
END;
$$;

-- Поля, которые ищутся по умолчанию.
SELECT crm.set_field_searchable(d.rel::regclass, d.column_name, true)
  FROM (VALUES
            ('crm.account',  'phone'),
            ('crm.account',  'website'),
            ('crm.account',  'account_number'),
            ('crm.contact',  'email'),
            ('crm.contact',  'phone'),
            ('crm.contact',  'mobile_phone'),
            ('crm.lead',     'company'),
            ('crm.lead',     'email'),
            ('crm.lead',     'phone'),
            ('crm.lead',     'mobile_phone'),
            ('crm.product',  'product_code'),
            ('crm.app_user', 'username'),
            ('crm.app_user', 'email')
       ) AS d (rel, column_name);
