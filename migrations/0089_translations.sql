-- MC-67. Языки и переводы (docs/translations.md): тексты интерфейса, названия настроек, свои надписи и данные продуктов.

DO $$
DECLARE
    v_object text;
    v_taken  text;
BEGIN
    SELECT string_agg(n, ', ') INTO v_taken
      FROM unnest(ARRAY['language', 'language_settings', 'translation', 'custom_label', 'text_version']) n
     WHERE to_regclass('crm.' || n) IS NOT NULL;
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'translations need names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
    SELECT string_agg(o.label, ' and ' ORDER BY o.label) INTO v_object
      FROM crm.field f JOIN crm.object_type o ON o.rel = f.object_rel
     WHERE f.object_rel IN ('crm.app_user'::regclass, 'crm.account'::regclass, 'crm.quote'::regclass) AND f.column_name = 'language';
    IF v_object IS NOT NULL THEN
        RAISE EXCEPTION 'this version adds its own field "language" to User, Account and Quote, and % already has a custom one: start the previous version, move the values to a field with another name, delete the field "language", then update again', v_object;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Языки
-- ---------------------------------------------------------------------------

CREATE TABLE crm.language (
    code       text    PRIMARY KEY CHECK (code ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$' AND char_length(code) <= 20),
    -- На нём самом: так его узнает тот, кто его ищет.
    name       text    NOT NULL CHECK (btrim(name) = name AND char_length(name) BETWEEN 1 AND 60),
    -- Правила записи чисел и дат, как у Intl; пусто — как принято у языка, а у английского — по настройкам браузера.
    locale     text    CHECK (locale ~ '^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$' AND char_length(locale) <= 60),
    direction  text    NOT NULL DEFAULT 'ltr' CHECK (direction IN ('ltr', 'rtl')),
    is_active  boolean NOT NULL DEFAULT true,
    sort_order integer NOT NULL DEFAULT 0,
    -- Исходный язык: на нём написаны тексты CRM.
    CHECK (code <> 'en' OR is_active)
);
COMMENT ON TABLE crm.language IS 'Языки CRM; английский — исходный. Словарь из поставки — locale/<code>.';

CREATE TABLE crm.language_settings (
    id               boolean PRIMARY KEY DEFAULT true CHECK (id),
    company_language text    NOT NULL REFERENCES crm.language (code)
);
COMMENT ON TABLE crm.language_settings IS 'Язык компании; строка одна.';

-- ---------------------------------------------------------------------------
-- Переводы
-- ---------------------------------------------------------------------------

-- `owner` и `part` — что переведено:
--   object   quote                  label          field     quote.total           label
--   value    quote.status           <значение>     section   quote | Id приложения <исходный заголовок>
--   app      Id приложения          label          activity  <вид активности>      label
--   rule     Id правила проверки    message        template  Id шаблона документа  terms | seller
--   label    <имя надписи>          value          record    Id записи             <колонка>
--   interface, message, document — тексты самой CRM: owner пуст, part — исходный текст.
CREATE TABLE crm.translation (
    language            text        NOT NULL REFERENCES crm.language (code) ON DELETE CASCADE,
    kind                text        NOT NULL CHECK (kind IN ('object', 'field', 'value', 'section', 'app', 'activity', 'rule', 'template',
                                                             'label', 'record', 'interface', 'message', 'document')),
    owner               text        COLLATE "C" NOT NULL,
    part                text        COLLATE "C" NOT NULL CHECK (octet_length(part) <= 2000),
    -- Исходный текст, с которого переводили: изменился — перевод устарел.
    source              text        NOT NULL,
    text                text        NOT NULL CHECK (btrim(text) <> '' AND char_length(text) <= 20000),
    last_modified_by_id crm.record_id,
    last_modified_date  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (language, kind, owner, part)
);
CREATE INDEX translation_owner_idx ON crm.translation (kind, owner);

-- Надписи, которые администратор завёл для своих триггеров и шаблонов.
CREATE TABLE crm.custom_label (
    name                text        PRIMARY KEY CHECK (name ~ '^[A-Za-z][A-Za-z0-9_]{0,79}$'),
    value               text        NOT NULL CHECK (btrim(value) <> '' AND char_length(value) <= 5000),
    description         text        CHECK (char_length(description) <= 1000),
    last_modified_by_id crm.record_id,
    last_modified_date  timestamptz NOT NULL DEFAULT now()
);

-- Сервер держит переводы в памяти и перечитывает их, когда номер другой. Строка, а не последовательность: новый номер виден
-- только вместе с самими изменениями.
CREATE TABLE crm.text_version (
    id      boolean PRIMARY KEY DEFAULT true CHECK (id),
    version bigint  NOT NULL
);
INSERT INTO crm.text_version (version) VALUES (1);

CREATE FUNCTION crm.tg_texts_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- Переводы записей в памяти не лежат.
    IF TG_TABLE_NAME = 'translation' THEN
        IF NOT EXISTS (SELECT 1 FROM changed WHERE kind <> 'record') THEN
            RETURN NULL;
        END IF;
    END IF;
    UPDATE crm.text_version SET version = version + 1;
    RETURN NULL;
END;
$$;
CREATE TRIGGER texts_ins AFTER INSERT ON crm.translation REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_texts_changed();
CREATE TRIGGER texts_upd AFTER UPDATE ON crm.translation REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_texts_changed();
CREATE TRIGGER texts_del AFTER DELETE ON crm.translation REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_texts_changed();
CREATE TRIGGER texts AFTER INSERT OR UPDATE OR DELETE ON crm.custom_label FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_texts_changed();
CREATE TRIGGER texts AFTER INSERT OR UPDATE OR DELETE ON crm.language FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_texts_changed();
CREATE TRIGGER texts AFTER UPDATE ON crm.language_settings FOR EACH STATEMENT EXECUTE FUNCTION crm.tg_texts_changed();

-- Нет того, что переводили, — не нужен и перевод.
CREATE FUNCTION crm.tg_forget_translations() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_kind  text := TG_ARGV[0];
    v_old   jsonb := to_jsonb(OLD);
    -- Таблицы объекта уже может не быть: имя — без схемы и как его пишет regclass.
    v_table text := regexp_replace(replace(v_old ->> CASE v_kind WHEN 'object' THEN 'rel' ELSE 'object_rel' END, '"', ''), '^crm\.', '');
BEGIN
    IF v_kind = 'object' THEN
        DELETE FROM crm.translation WHERE kind IN ('object', 'section') AND owner = v_table;
    ELSIF v_kind = 'field' THEN
        DELETE FROM crm.translation WHERE kind IN ('field', 'value') AND owner = v_table || '.' || OLD.column_name;
    ELSIF v_kind = 'value' THEN
        DELETE FROM crm.translation WHERE kind = 'value' AND owner = v_table || '.' || OLD.column_name AND part = OLD.value;
    ELSIF v_kind = 'app' THEN
        DELETE FROM crm.translation WHERE kind IN ('app', 'section') AND owner = OLD.id::text;
    ELSE
        DELETE FROM crm.translation WHERE kind = v_kind AND owner = v_old ->> TG_ARGV[1];
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER forget_translations AFTER DELETE ON crm.object_type FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('object');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.field FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('field');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.picklist_value FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('value');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.app FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('app');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.activity_kind FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('activity', 'key');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.validation_rule FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('rule', 'id');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.quote_template FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('template', 'id');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.custom_label FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('label', 'name');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.product FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('record', 'id');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.product_class FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('record', 'id');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.attribute FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('record', 'id');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.bundle_group FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('record', 'id');
CREATE TRIGGER forget_translations AFTER DELETE ON crm.usage_type FOR EACH ROW EXECUTE FUNCTION crm.tg_forget_translations('record', 'id');

-- ---------------------------------------------------------------------------
-- Язык пользователя, клиента и квоты
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.app_user', 'language', 'picklist', 'Language');
SELECT crm.add_field('crm.account', 'language', 'picklist', 'Language');
SELECT crm.add_field('crm.quote', 'language', 'picklist', 'Language');
COMMENT ON COLUMN crm.app_user.language IS 'На нём пользователь видит CRM; пусто — язык компании.';
COMMENT ON COLUMN crm.account.language IS 'На нём печатаются его документы; пусто — язык компании.';
COMMENT ON COLUMN crm.quote.language IS 'На нём печатается квота; у новой — язык клиента, пусто — язык клиента на день печати.';

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT role_id, object_rel, 'language', can_edit FROM crm.field_permission
 WHERE (object_rel, column_name) IN (('crm.account'::regclass, 'billing_country'), ('crm.quote'::regclass, 'valid_until'))
ON CONFLICT DO NOTHING;

-- До правки, а не после: внешний ключ иначе откажет раньше и непонятно.
CREATE FUNCTION crm.tg_language_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF (TG_OP = 'DELETE' OR NOT NEW.is_active)
       AND EXISTS (SELECT 1 FROM crm.language_settings WHERE company_language = OLD.code) THEN
        RAISE EXCEPTION '"%" is the language of the company: choose another one first', OLD.name USING COLUMN = 'code', HINT = 'validation_failed';
    END IF;
    IF TG_OP = 'DELETE' THEN
        IF OLD.code = 'en' THEN
            RAISE EXCEPTION 'English is the language CRM is written in and cannot be deleted' USING HINT = 'validation_failed';
        ELSIF EXISTS (SELECT 1 FROM crm.app_user WHERE language = OLD.code) OR EXISTS (SELECT 1 FROM crm.account WHERE language = OLD.code)
           OR EXISTS (SELECT 1 FROM crm.quote WHERE language = OLD.code) THEN
            RAISE EXCEPTION '"%" is chosen for users, accounts or quotes: make it inactive instead of deleting it', OLD.name USING HINT = 'validation_failed';
        END IF;
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER language_guard BEFORE UPDATE OR DELETE ON crm.language FOR EACH ROW EXECUTE FUNCTION crm.tg_language_guard();

-- Значения трёх полей следуют за списком языков.
CREATE FUNCTION crm.tg_language_values() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        DELETE FROM crm.picklist_value
         WHERE object_rel IN ('crm.app_user'::regclass, 'crm.account'::regclass, 'crm.quote'::regclass) AND column_name = 'language' AND value = OLD.code;
        RETURN NULL;
    END IF;
    INSERT INTO crm.picklist_value (object_rel, column_name, value, label, sort_order, is_active)
    SELECT r.rel, 'language', NEW.code, NEW.name, NEW.sort_order, NEW.is_active
      FROM (VALUES ('crm.app_user'::regclass), ('crm.account'::regclass), ('crm.quote'::regclass)) AS r (rel)
        ON CONFLICT (object_rel, column_name, value) DO UPDATE
       SET label = excluded.label, sort_order = excluded.sort_order, is_active = excluded.is_active;
    RETURN NULL;
END;
$$;
CREATE TRIGGER language_values AFTER INSERT OR UPDATE OR DELETE ON crm.language FOR EACH ROW EXECUTE FUNCTION crm.tg_language_values();

INSERT INTO crm.language (code, name, locale, direction, is_active, sort_order) VALUES
    ('en', 'English', NULL, 'ltr', true, 1),
    ('uk', 'Українська', 'uk-UA', 'ltr', true, 2),
    ('ru', 'Русский', 'ru-RU', 'ltr', true, 3),
    ('da', 'Dansk', 'da-DK', 'ltr', true, 4),
    ('nb', 'Norsk bokmål', 'nb-NO', 'ltr', true, 5),
    ('pl', 'Polski', 'pl-PL', 'ltr', true, 6),
    ('tr', 'Türkçe', 'tr-TR', 'ltr', true, 7),
    -- Справа налево; цифры и календарь — привычные для деловых документов. Словаря в поставке пока нет.
    ('ar', 'العربية', 'ar-u-ca-gregory-nu-latn', 'rtl', false, 8);
INSERT INTO crm.language_settings (company_language) VALUES ('en');

-- Квота берёт язык клиента. Имя триггера — после того, что заполняет клиента из сделки: они срабатывают по алфавиту.
CREATE FUNCTION crm.tg_quote_language() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.language := coalesce(NEW.language, (SELECT language FROM crm.account WHERE id = NEW.account_id));
    RETURN NEW;
END;
$$;
CREATE TRIGGER quote_z_language BEFORE INSERT ON crm.quote FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_language();

-- ---------------------------------------------------------------------------
-- Страницы «Languages» и «Custom labels» — в приложении Setup, если его не переделали под себя.
-- ---------------------------------------------------------------------------

UPDATE crm.app SET tabs = tabs || '[{"type": "page", "name": "languages"}, {"type": "page", "name": "custom_labels"}]'
 WHERE label = 'Setup' AND audience = 'admins' AND jsonb_array_length(tabs) < 39 AND tabs @> '[{"type": "page", "name": "currencies"}]';

-- Текст записи на языке запроса (`crm.language` ставит `begin_as`) или документа; исходный — когда языка или перевода нет.
CREATE FUNCTION crm.record_text(p_id text, p_column text, p_source text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN coalesce(current_setting('crm.language', true), '') = '' THEN p_source
                ELSE coalesce((SELECT text FROM crm.translation
                                WHERE language = current_setting('crm.language', true) AND kind = 'record' AND owner = p_id AND part = p_column), p_source) END
$$;

-- Название записи прайс-листа — «Seat (Retail, Term, Year, from 2027-01-01)»: переводятся продукт и слова (`crm.entry_words` ставит `begin_as`).
CREATE FUNCTION crm.entry_text(p_product text, p_name text) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_words jsonb := nullif(current_setting('crm.entry_words', true), '')::jsonb;
    v_name  text;
    v_rest  text;
    v_parts text[];
BEGIN
    IF coalesce(current_setting('crm.language', true), '') = '' THEN
        RETURN p_name;
    END IF;
    SELECT crm.record_text(p.id, 'name', p.name), substr(p_name, char_length(p.name) + 1) INTO v_name, v_rest
      FROM crm.product p WHERE p.id = p_product AND starts_with(p_name, p.name);
    IF v_name IS NULL THEN
        RETURN p_name;
    END IF;
    v_parts := regexp_match(v_rest, '^(.*?)(?:, (Term|Evergreen))?(?:, (Month|Quarter|Year))?(?:, from (\d{4}-\d\d-\d\d))?\)$');
    IF v_words IS NOT NULL AND v_parts IS NOT NULL THEN
        v_rest := concat_ws(', ', v_parts[1], v_words ->> v_parts[2], v_words ->> v_parts[3], replace(v_words ->> 'from {date}', '{date}', v_parts[4])) || ')';
    END IF;
    RETURN v_name || v_rest;
END;
$$;
