-- 0001_system_fields.sql
-- Базовая модель данных mycrm: системные поля, общие для всех объектов CRM.
--
--   Id, Name, IsDeleted                       -> колонки crm.sobject (наследуются всеми объектами)
--   CreatedById, CreatedDate,
--   LastModifiedById, LastModifiedDate,
--   SystemModstamp                            -> колонки crm.sobject, заполняются триггером
--   LastViewedDate, LastReferencedDate        -> свои у каждого пользователя: crm.recently_viewed,
--                                                видны как колонки представления crm.v_<объект>
--
-- Новый объект:
--   CREATE TABLE crm.account (phone text) INHERITS (crm.sobject);
--   SELECT crm.register_object('crm.account', '001', 'Account');
--
-- Текущий пользователь задаётся на транзакцию:
--   SET LOCAL crm.user_id = '<id из crm.app_user>';
--
-- Проверено на PostgreSQL 16.
--
-- Миграции применяет сервер при запуске (каждую в своей транзакции). Вручную:
--   psql -1 -v ON_ERROR_STOP=1 -f migrations/0001_system_fields.sql

CREATE SCHEMA crm;

-- ---------------------------------------------------------------------------
-- Id: 18 символов, как в Salesforce.
--   3 — префикс объекта, 2 — инстанс, 1 — резерв, 9 — номер записи в base62,
--   3 — контрольный суффикс, делающий Id уникальным без учёта регистра.
-- ---------------------------------------------------------------------------

CREATE DOMAIN crm.record_id AS text COLLATE "C"
    CONSTRAINT record_id_format CHECK (VALUE ~ '^[0-9A-Za-z]{18}$');

-- Одна последовательность на все объекты; 62^9 - 1 — максимум для 9 символов base62.
CREATE SEQUENCE crm.record_id_seq MAXVALUE 13537086546263551;

CREATE FUNCTION crm.base62(p_n bigint, p_width int) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
    c_alphabet CONSTANT text := '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    v_result   text := '';
BEGIN
    IF p_n < 0 THEN
        RAISE EXCEPTION 'base62: negative number %', p_n;
    END IF;
    LOOP
        v_result := substr(c_alphabet, (p_n % 62)::int + 1, 1) || v_result;
        p_n := p_n / 62;
        EXIT WHEN p_n = 0;
    END LOOP;
    IF length(v_result) > p_width THEN
        RAISE EXCEPTION 'base62: value does not fit into % characters', p_width;
    END IF;
    RETURN lpad(v_result, p_width, '0');
END;
$$;

-- Контрольный суффикс: 15 символов делятся на три пятёрки; в каждой пятёрке
-- заглавные буквы дают биты (первый символ — младший бит), число 0..31
-- кодируется символом из A-Z0-5.
CREATE FUNCTION crm.id_checksum(p_id15 text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT string_agg(
               substr('ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
                      1 + (SELECT coalesce(sum(1 << (i - 1)), 0)::int
                             FROM generate_series(1, 5) AS i
                            WHERE ascii(substr(p_id15, chunk * 5 + i, 1)) BETWEEN 65 AND 90),
                      1),
               '' ORDER BY chunk)
      FROM generate_series(0, 2) AS chunk
$$;

CREATE FUNCTION crm.new_id(p_key_prefix text) RETURNS crm.record_id
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
    v_id15 text := p_key_prefix || '00' || '0' || crm.base62(nextval('crm.record_id_seq'), 9);
BEGIN
    RETURN v_id15 || crm.id_checksum(v_id15);
END;
$$;

-- ---------------------------------------------------------------------------
-- Текущий пользователь сессии.
-- ---------------------------------------------------------------------------

-- p_strict = false возвращает NULL вместо ошибки, если пользователь не задан.
CREATE FUNCTION crm.current_user_id(p_strict boolean DEFAULT true) RETURNS crm.record_id
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_id text := nullif(current_setting('crm.user_id', true), '');
BEGIN
    IF v_id IS NULL AND p_strict THEN
        RAISE EXCEPTION 'current user is not set'
            USING HINT = 'Run: SET LOCAL crm.user_id = ''<crm.app_user id>''';
    END IF;
    RETURN v_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- Базовая таблица: все объекты CRM наследуют её колонки.
-- Сама строк не хранит; SELECT из неё возвращает записи всех объектов сразу.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.sobject (
    id                  crm.record_id NOT NULL,
    name                text          NOT NULL
        CONSTRAINT sobject_name_check CHECK (btrim(name) <> '' AND char_length(name) <= 255),
    is_deleted          boolean       NOT NULL DEFAULT false,
    created_by_id       crm.record_id NOT NULL,
    created_date        timestamptz   NOT NULL,
    last_modified_by_id crm.record_id NOT NULL,
    last_modified_date  timestamptz   NOT NULL,
    system_modstamp     timestamptz   NOT NULL,
    CONSTRAINT sobject_is_abstract CHECK (false) NO INHERIT
);

COMMENT ON TABLE  crm.sobject IS 'Базовая таблица с системными полями; объекты CRM наследуют её через INHERITS.';
COMMENT ON COLUMN crm.sobject.id IS 'Уникальный идентификатор записи (есть у каждого объекта).';
COMMENT ON COLUMN crm.sobject.name IS 'Название записи: текст либо автонумерация (формат задаётся при регистрации объекта).';
COMMENT ON COLUMN crm.sobject.is_deleted IS 'Логический флаг: перемещена ли запись в корзину.';
COMMENT ON COLUMN crm.sobject.created_by_id IS 'Ссылка на пользователя, создавшего запись.';
COMMENT ON COLUMN crm.sobject.created_date IS 'Дата и время создания записи.';
COMMENT ON COLUMN crm.sobject.last_modified_by_id IS 'Ссылка на пользователя, последним изменившего запись.';
COMMENT ON COLUMN crm.sobject.last_modified_date IS 'Дата и время последнего изменения записи пользователем.';
COMMENT ON COLUMN crm.sobject.system_modstamp IS 'Системная метка времени последнего изменения записи (пользователем или системным процессом).';

-- Реестр объектов: по префиксу Id находится таблица.
CREATE TABLE crm.object_type (
    key_prefix  text COLLATE "C" PRIMARY KEY
        CONSTRAINT object_type_key_prefix_check CHECK (key_prefix ~ '^[0-9A-Za-z]{3}$'),
    rel         regclass NOT NULL UNIQUE,
    label       text     NOT NULL,
    -- Формат автонумерации Name, например 'INV-{0000}'; NULL — Name вводится текстом.
    name_format text
        CONSTRAINT object_type_name_format_check CHECK (name_format ~ '\{0+\}'),
    name_seq    regclass,
    CONSTRAINT object_type_name_seq_check CHECK ((name_format IS NULL) = (name_seq IS NULL))
);

CREATE FUNCTION crm.object_rel(p_id crm.record_id) RETURNS regclass
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_rel regclass;
BEGIN
    SELECT rel INTO v_rel FROM crm.object_type WHERE key_prefix = left(p_id, 3);
    IF v_rel IS NULL THEN
        RAISE EXCEPTION 'unknown object key prefix in id %', p_id;
    END IF;
    RETURN v_rel;
END;
$$;

CREATE FUNCTION crm.format_auto_number(p_format text, p_n bigint) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
    v_zeros text := (regexp_match(p_format, '\{(0+)\}'))[1];
BEGIN
    RETURN replace(p_format, '{' || v_zeros || '}',
                   lpad(p_n::text, greatest(length(v_zeros), length(p_n::text)), '0'));
END;
$$;

-- ---------------------------------------------------------------------------
-- LastViewedDate / LastReferencedDate — у каждого пользователя свои.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.recently_viewed (
    user_id              crm.record_id NOT NULL,
    record_id            crm.record_id NOT NULL,
    last_viewed_date     timestamptz,
    last_referenced_date timestamptz   NOT NULL,
    PRIMARY KEY (user_id, record_id)
);

CREATE INDEX recently_viewed_record_id_idx ON crm.recently_viewed (record_id);

COMMENT ON COLUMN crm.recently_viewed.last_viewed_date IS 'Дата и время последнего просмотра записи пользователем.';
COMMENT ON COLUMN crm.recently_viewed.last_referenced_date IS 'Дата и время последнего обращения к записи (просмотра или упоминания в связанных записях).';

-- ---------------------------------------------------------------------------
-- Триггеры системных полей.
-- ---------------------------------------------------------------------------

-- Аргументы триггера: [0] — префикс объекта, [1] = 'autonumber', если Name нумеруется.
-- Флаги сессии:
--   crm.set_audit_fields = on — импорт: при INSERT сохраняются переданные id и поля аудита;
--   crm.system_update    = on — системный процесс: UPDATE двигает только system_modstamp.
CREATE FUNCTION crm.tg_system_fields() RETURNS trigger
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
    IF OLD.is_deleted AND NEW.is_deleted THEN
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

-- Физически удалить можно только запись, уже лежащую в корзине.
CREATE FUNCTION crm.tg_before_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT OLD.is_deleted THEN
        RAISE EXCEPTION 'record % is not in the recycle bin', OLD.id
            USING HINT = 'Use crm.delete_record(id) to move it to the recycle bin, then crm.purge_record(id)';
    END IF;
    DELETE FROM crm.recently_viewed WHERE record_id = OLD.id;
    RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- Регистрация объекта.
-- ---------------------------------------------------------------------------

-- Пересоздаёт crm.v_<объект>: записи не из корзины плюс last_viewed_date и
-- last_referenced_date текущего пользователя. Вызывать после ALTER TABLE ... ADD COLUMN.
CREATE FUNCTION crm.refresh_object_view(p_rel regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_schema text;
    v_table  text;
BEGIN
    SELECT n.nspname, c.relname INTO STRICT v_schema, v_table
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_rel;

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
                   AND rv.record_id = t.id) AS last_referenced_date
          FROM %s t
         WHERE NOT t.is_deleted
        $sql$, v_schema, 'v_' || v_table, p_rel);
END;
$$;

-- Превращает таблицу-наследницу crm.sobject в объект CRM: первичный ключ,
-- проверка префикса, внешние ключи аудита, индексы, триггеры, представление.
-- p_name_format, например 'INV-{0000}', включает автонумерацию Name.
CREATE FUNCTION crm.register_object(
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
-- Корзина.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.delete_record(p_id crm.record_id) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_count bigint;
BEGIN
    EXECUTE format('UPDATE %s SET is_deleted = true WHERE id = $1 AND NOT is_deleted',
                   crm.object_rel(p_id)) USING p_id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count = 0 THEN
        RAISE EXCEPTION 'record % not found or already in the recycle bin', p_id;
    END IF;
END;
$$;

CREATE FUNCTION crm.undelete_record(p_id crm.record_id) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_count bigint;
BEGIN
    EXECUTE format('UPDATE %s SET is_deleted = false WHERE id = $1 AND is_deleted',
                   crm.object_rel(p_id)) USING p_id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count = 0 THEN
        RAISE EXCEPTION 'record % not found in the recycle bin', p_id;
    END IF;
END;
$$;

-- Окончательное удаление записи из корзины.
CREATE FUNCTION crm.purge_record(p_id crm.record_id) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_count bigint;
BEGIN
    EXECUTE format('DELETE FROM %s WHERE id = $1 AND is_deleted',
                   crm.object_rel(p_id)) USING p_id;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count = 0 THEN
        RAISE EXCEPTION 'record % not found in the recycle bin', p_id;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Отметки просмотра. Саму запись не изменяют (поля аудита не двигаются).
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.touch_recently_viewed(p_id crm.record_id, p_viewed boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_exists boolean;
BEGIN
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE id = $1 AND NOT is_deleted)',
                   crm.object_rel(p_id)) INTO v_exists USING p_id;
    IF NOT v_exists THEN
        RAISE EXCEPTION 'record % not found', p_id;
    END IF;

    INSERT INTO crm.recently_viewed AS rv (user_id, record_id, last_viewed_date, last_referenced_date)
    VALUES (crm.current_user_id(), p_id, CASE WHEN p_viewed THEN now() END, now())
    ON CONFLICT (user_id, record_id) DO UPDATE
       SET last_viewed_date     = coalesce(excluded.last_viewed_date, rv.last_viewed_date),
           last_referenced_date = excluded.last_referenced_date;
END;
$$;

-- Пользователь открыл запись: обновляются LastViewedDate и LastReferencedDate.
CREATE FUNCTION crm.mark_viewed(p_id crm.record_id) RETURNS void
LANGUAGE sql AS $$ SELECT crm.touch_recently_viewed(p_id, true) $$;

-- Запись показана как связанная (в lookup, списке и т. п.): только LastReferencedDate.
CREATE FUNCTION crm.mark_referenced(p_id crm.record_id) RETURNS void
LANGUAGE sql AS $$ SELECT crm.touch_recently_viewed(p_id, false) $$;

-- ---------------------------------------------------------------------------
-- Пользователи — первый объект; на него ссылаются поля аудита всех остальных.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.app_user (
    username  text    NOT NULL,
    email     text,
    is_active boolean NOT NULL DEFAULT true
) INHERITS (crm.sobject);

CREATE UNIQUE INDEX app_user_username_key ON crm.app_user (lower(username));

SELECT crm.register_object('crm.app_user', '005', 'User');

ALTER TABLE crm.recently_viewed
    ADD CONSTRAINT recently_viewed_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES crm.app_user (id) ON DELETE CASCADE;

-- Системный пользователь: создан сам собой, от его имени работают фоновые процессы.
DO $$
DECLARE
    v_id crm.record_id := crm.new_id('005');
BEGIN
    PERFORM set_config('crm.set_audit_fields', 'on', true);
    INSERT INTO crm.app_user (id, name, username, created_by_id, last_modified_by_id)
    VALUES (v_id, 'System', 'system', v_id, v_id);
    PERFORM set_config('crm.set_audit_fields', 'off', true);
END;
$$;

CREATE FUNCTION crm.system_user_id() RETURNS crm.record_id
LANGUAGE sql STABLE AS $$ SELECT id FROM crm.app_user WHERE username = 'system' $$;
