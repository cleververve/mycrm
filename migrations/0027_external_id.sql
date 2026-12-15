-- 0027_external_id.sql
-- Свой ключ записи — External ID (MC-12, docs/import-by-key.md). Поле-ключ
-- уникально без учёта регистра и пробелов по краям; импорт находит по нему
-- записи, а ссылки в импорте — связанные записи (server/src/import.rs).
--
-- Уникальность держит уникальный индекс на таблице объекта, поэтому дубль не
-- заводится ни формой, ни через API, ни импортом, ни триггером. В индекс входят
-- и записи из корзины: удалённая запись держит свой ключ, и её возврат не
-- упрётся в дубль. Индекс уходит вместе с колонкой (DROP COLUMN) и таблицей.

ALTER TABLE crm.field ADD COLUMN is_external_id boolean NOT NULL DEFAULT false;

-- Ключом бывает только то, что вводят, — текст или целое; не Name и не
-- системное поле, не автономер, не сводное и не другое поле только для чтения.
-- Ограничение держит и смену типа поля: у ключа её не будет, пока флажок не снят.
ALTER TABLE crm.field ADD CONSTRAINT field_external_id_check
    CHECK (NOT is_external_id
           OR (type IN ('text', 'integer') AND NOT is_system AND NOT is_read_only AND column_name <> 'name'));

COMMENT ON COLUMN crm.field.is_external_id IS
    'Поле — свой ключ записи (External ID): уникально без учёта регистра и пробелов по краям; меняется только через crm.set_field_external_id.';

-- ---------------------------------------------------------------------------
-- Индекс ключа: <таблица>_<номер колонки>_extid. Номер колонки, а не имя:
-- <таблица>_<колонка> разных объектов может совпасть (account + y_x и
-- account_y + x), а номер — число без подчёркиваний, так что имя однозначно
-- делится на таблицу и колонку. Таблица — не длиннее 40 знаков (create_object),
-- номер — не больше 1600, поэтому до предела Postgres в 63 байта имя не
-- обрезается. Суффикс _extid не встречается у других индексов и ограничений
-- (_idx, _trgm, _key, _pkey, _check).
--
-- По имени индекса из ответа базы на нарушение уникальности сервер находит
-- поле-ключ (server/src/records.rs).
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.external_id_index_name(p_rel regclass, p_column text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT c.relname || '_' || a.attnum || '_extid'
      FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = p_column AND NOT a.attisdropped
     WHERE c.oid = p_rel
$$;

-- ---------------------------------------------------------------------------
-- Флажок «External ID». Отказы — RAISE с HINT одним словом (код ответа) и
-- COLUMN = 'external_id' (поле ответа), см. server/src/error.rs:
--   not_external_id — поле не может быть ключом (при любом значении флажка);
--   too_many_keys   — у объекта уже 3 ключа;
--   duplicate_key   — в таблице, считая корзину, уже есть одинаковые ключи.
-- Включение ставит уникальный индекс, выключение снимает его. Индекс ставится и
-- снимается по факту наличия, а не по флажку: повтор в обычном состоянии ничего
-- не делает, а пропавший индекс повторное включение ставит обратно.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.set_field_external_id(p_object regclass, p_column text, p_on boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    -- Клиент предела не знает: отказ too_many_keys он показывает у флажка.
    c_max_keys CONSTANT integer := 3;
    f          crm.field;
    v_schema   text;
    v_index    text;
    v_exists   boolean;
    v_count    bigint;
    v_value    text;
BEGIN
    -- Два администратора, отмечающие поля одного объекта, не превысят предел вдвоём.
    PERFORM 1 FROM crm.object_type WHERE rel = p_object FOR NO KEY UPDATE;
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;
    IF p_column = 'name' OR f.is_system THEN
        RAISE EXCEPTION 'field "%" cannot be an external ID: it is a system field', f.label
            USING HINT = 'not_external_id', COLUMN = 'external_id';
    ELSIF f.type NOT IN ('text', 'integer') THEN
        RAISE EXCEPTION 'field "%" cannot be an external ID: only text and integer fields can', f.label
            USING HINT = 'not_external_id', COLUMN = 'external_id';
    ELSIF f.is_read_only THEN
        RAISE EXCEPTION 'field "%" cannot be an external ID: its value is set by the system', f.label
            USING HINT = 'not_external_id', COLUMN = 'external_id';
    END IF;

    SELECT n.nspname INTO STRICT v_schema
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_object;
    v_index := crm.external_id_index_name(p_object, p_column);
    -- Индекс именно этой таблицы с этим именем.
    SELECT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                    WHERE i.indrelid = p_object AND ic.relname = v_index)
      INTO v_exists;

    IF NOT p_on THEN
        IF f.is_external_id THEN
            UPDATE crm.field SET is_external_id = false WHERE object_rel = p_object AND column_name = p_column;
        END IF;
        IF v_exists THEN
            EXECUTE format('DROP INDEX %I.%I', v_schema, v_index);
        END IF;
        RETURN;
    END IF;

    IF NOT f.is_external_id THEN
        IF (SELECT count(*) FROM crm.field WHERE object_rel = p_object AND is_external_id) >= c_max_keys THEN
            RAISE EXCEPTION 'an object can have at most % external IDs: switch it off for another field first',
                c_max_keys
                USING HINT = 'too_many_keys', COLUMN = 'external_id';
        END IF;
        UPDATE crm.field SET is_external_id = true WHERE object_rel = p_object AND column_name = p_column;
    END IF;
    IF v_exists THEN
        RETURN;
    END IF;

    -- Тот же замок, что возьмёт CREATE INDEX: между проверкой и индексом дубль не появится.
    EXECUTE format('LOCK TABLE %s IN SHARE MODE', p_object);
    EXECUTE format(
        'SELECT k, count(*) FROM (SELECT %s AS k FROM %s WHERE %I IS NOT NULL) d
          GROUP BY k HAVING count(*) > 1 ORDER BY count(*) DESC, k LIMIT 1',
        CASE WHEN f.type = 'text' THEN format('lower(btrim(%I))', p_column) ELSE format('%I::text', p_column) END,
        p_object, p_column)
       INTO v_value, v_count;
    IF v_count IS NOT NULL THEN
        RAISE EXCEPTION '% share "%"; make the values unique first', crm.counted(v_count, 'record'), v_value
            USING HINT = 'duplicate_key', COLUMN = 'external_id';
    END IF;
    EXECUTE format('CREATE UNIQUE INDEX %I ON %s (%s)', v_index, p_object,
                   CASE WHEN f.type = 'text' THEN format('lower(btrim(%I))', p_column) ELSE format('%I', p_column) END);
END;
$$;
