-- 0004_fields.sql
-- Реестр полей объектов и создание полей в рантайме.
--
--   SELECT crm.add_field('crm.account', 'rating', 'picklist', 'Rating');
--   SELECT crm.add_field('crm.account', 'sla_hours', 'integer', 'SLA, hours', p_required => false);
--   SELECT crm.add_field('crm.account', 'partner_id', 'lookup', 'Partner', p_parent => 'crm.account');
--
-- add_field добавляет настоящую колонку (ALTER TABLE), запись в crm.field и
-- пересоздаёт представление crm.v_<объект>.
--
-- Типы полей и их хранение:
--   text          text + проверка длины (по умолчанию 255)
--   textarea      text (длина не ограничена, если не задана)
--   integer       bigint
--   decimal       numeric(precision, scale), по умолчанию (18, 2)
--   checkbox      boolean NOT NULL DEFAULT false
--   date          date
--   datetime      timestamptz
--   picklist      text
--   multipicklist text[]
--   lookup        crm.record_id + связь в crm.relationship
--
-- Значения пиклистов база НЕ ограничивает: списки значений (crm.picklist_value)
-- и зависимости между пиклистами (crm.picklist_dependency) — это метаданные,
-- которые проверяет приложение.

-- ---------------------------------------------------------------------------
-- Реестр полей.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.field (
    object_rel        regclass NOT NULL REFERENCES crm.object_type (rel),
    column_name       text     NOT NULL,
    label             text     NOT NULL CONSTRAINT field_label_check CHECK (btrim(label) <> ''),
    type              text     NOT NULL
        CONSTRAINT field_type_check CHECK (type IN (
            'id', 'autonumber', 'text', 'textarea', 'integer', 'decimal', 'checkbox',
            'date', 'datetime', 'picklist', 'multipicklist', 'lookup')),
    is_required       boolean  NOT NULL DEFAULT false,
    -- Значение ставит система, пользователь его не редактирует.
    is_read_only      boolean  NOT NULL DEFAULT false,
    -- Системное поле, общее для всех объектов.
    is_system         boolean  NOT NULL DEFAULT false,
    length            integer,
    precision         integer,
    scale             integer,
    -- Для lookup: объект, на запись которого ссылается поле.
    references_rel    regclass REFERENCES crm.object_type (rel),
    -- Для зависимого пиклиста: поле того же объекта, от которого зависят значения.
    controlling_field text,
    PRIMARY KEY (object_rel, column_name),
    CONSTRAINT field_controlling_field_fkey
        FOREIGN KEY (object_rel, controlling_field) REFERENCES crm.field (object_rel, column_name),
    CONSTRAINT field_controlling_not_self_check CHECK (controlling_field <> column_name),
    CONSTRAINT field_references_check CHECK ((type = 'lookup') = (references_rel IS NOT NULL))
);

COMMENT ON TABLE crm.field IS 'Реестр полей объектов: тип, подпись и свойства каждой колонки.';

CREATE FUNCTION crm.tg_field_validate() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_controlling_type text;
BEGIN
    IF NEW.controlling_field IS NOT NULL THEN
        IF NEW.type NOT IN ('picklist', 'multipicklist') THEN
            RAISE EXCEPTION 'only picklist fields can have a controlling field (%.%)',
                NEW.object_rel, NEW.column_name;
        END IF;
        SELECT type INTO v_controlling_type
          FROM crm.field
         WHERE object_rel = NEW.object_rel AND column_name = NEW.controlling_field;
        IF v_controlling_type NOT IN ('picklist', 'checkbox') THEN
            RAISE EXCEPTION 'controlling field must be a picklist or a checkbox (%.%)',
                NEW.object_rel, NEW.controlling_field;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER field_validate BEFORE INSERT OR UPDATE ON crm.field
    FOR EACH ROW EXECUTE FUNCTION crm.tg_field_validate();

-- ---------------------------------------------------------------------------
-- Пиклисты: списки значений и зависимости. Данные в колонках ими не ограничены.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.picklist_value (
    object_rel  regclass NOT NULL,
    column_name text     NOT NULL,
    value       text     NOT NULL CONSTRAINT picklist_value_value_check CHECK (btrim(value) <> ''),
    label       text     NOT NULL CONSTRAINT picklist_value_label_check CHECK (btrim(label) <> ''),
    sort_order  integer  NOT NULL DEFAULT 0,
    is_active   boolean  NOT NULL DEFAULT true,
    is_default  boolean  NOT NULL DEFAULT false,
    PRIMARY KEY (object_rel, column_name, value),
    CONSTRAINT picklist_value_field_fkey
        FOREIGN KEY (object_rel, column_name) REFERENCES crm.field (object_rel, column_name) ON DELETE CASCADE
);

COMMENT ON TABLE crm.picklist_value IS 'Значения пиклистов и мульти-пиклистов; value хранится в записи, label показывается пользователю.';

CREATE FUNCTION crm.tg_picklist_value_validate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM crm.field
                    WHERE object_rel = NEW.object_rel AND column_name = NEW.column_name
                      AND type IN ('picklist', 'multipicklist')) THEN
        RAISE EXCEPTION 'field %.% is not a picklist', NEW.object_rel, NEW.column_name;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER picklist_value_validate BEFORE INSERT OR UPDATE ON crm.picklist_value
    FOR EACH ROW EXECUTE FUNCTION crm.tg_picklist_value_validate();

-- Строка разрешает значение value зависимого пиклиста при значении controlling_value
-- управляющего поля (crm.field.controlling_field); для чекбокса это 'true' / 'false'.
CREATE TABLE crm.picklist_dependency (
    object_rel        regclass NOT NULL,
    column_name       text     NOT NULL,
    controlling_value text     NOT NULL,
    value             text     NOT NULL,
    PRIMARY KEY (object_rel, column_name, controlling_value, value),
    CONSTRAINT picklist_dependency_value_fkey
        FOREIGN KEY (object_rel, column_name, value)
        REFERENCES crm.picklist_value (object_rel, column_name, value) ON DELETE CASCADE
);

COMMENT ON TABLE crm.picklist_dependency IS 'Зависимые пиклисты: какие значения доступны при каком значении управляющего поля.';

-- ---------------------------------------------------------------------------
-- Системные поля попадают в реестр при регистрации объекта.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.add_system_fields(p_object regclass) RETURNS void
LANGUAGE sql AS $$
    INSERT INTO crm.field (object_rel, column_name, label, type, is_required, is_read_only,
                           is_system, length, references_rel)
    SELECT p_object, f.column_name, f.label,
           CASE WHEN f.column_name = 'name' AND o.name_format IS NOT NULL THEN 'autonumber' ELSE f.type END,
           f.is_required,
           f.is_read_only OR (f.column_name = 'name' AND o.name_format IS NOT NULL),
           true,
           CASE WHEN f.column_name = 'name' THEN 255 END,
           CASE WHEN f.type = 'lookup' THEN 'crm.app_user'::regclass END
      FROM crm.object_type o,
           (VALUES
                ('id',                   'Record ID',            'id',       true,  true),
                ('name',                 'Name',                 'text',     true,  false),
                ('is_deleted',           'Deleted',              'checkbox', false, true),
                ('created_by_id',        'Created By',           'lookup',   true,  true),
                ('created_date',         'Created Date',         'datetime', true,  true),
                ('last_modified_by_id',  'Last Modified By',     'lookup',   true,  true),
                ('last_modified_date',   'Last Modified Date',   'datetime', true,  true),
                ('system_modstamp',      'System Modstamp',      'datetime', true,  true),
                ('last_viewed_date',     'Last Viewed Date',     'datetime', false, true),
                ('last_referenced_date', 'Last Referenced Date', 'datetime', false, true)
           ) AS f (column_name, label, type, is_required, is_read_only)
     WHERE o.rel = p_object
$$;

CREATE FUNCTION crm.tg_object_type_fields() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM crm.add_system_fields(NEW.rel);
    RETURN NULL;
END;
$$;

CREATE TRIGGER object_type_fields AFTER INSERT ON crm.object_type
    FOR EACH ROW EXECUTE FUNCTION crm.tg_object_type_fields();

-- ---------------------------------------------------------------------------
-- Создание поля.
-- ---------------------------------------------------------------------------

-- Обязательный lookup нельзя очистить, поэтому запись, на которую он ссылается,
-- окончательно удалить не получится.
CREATE FUNCTION crm.add_field(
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
    IF (p_parent IS NOT NULL) <> (p_type = 'lookup') THEN
        RAISE EXCEPTION 'a lookup field requires p_parent, other field types do not accept it';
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
        WHEN 'lookup' THEN
            NULL;
        ELSE
            RAISE EXCEPTION 'unsupported field type "%"', p_type;
    END CASE;

    IF p_type = 'lookup' THEN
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
    VALUES (p_object, p_column, p_label, p_type, p_required,
            v_length, v_precision, v_scale, p_parent);
END;
$$;

-- ---------------------------------------------------------------------------
-- Описание уже существующих объектов и их колонок.
-- ---------------------------------------------------------------------------

SELECT crm.add_system_fields(rel) FROM crm.object_type;

-- Name у Contact собирается из имени и фамилии.
UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.contact'::regclass AND column_name = 'name';

INSERT INTO crm.field (object_rel, column_name, label, type, is_required)
VALUES ('crm.app_user', 'username',  'Username', 'text',     true),
       ('crm.app_user', 'email',     'Email',    'text',     false),
       ('crm.app_user', 'is_active', 'Active',   'checkbox', false);

INSERT INTO crm.field (object_rel, column_name, label, type, is_required, precision, scale, references_rel)
VALUES ('crm.account', 'owner_id',             'Account Owner',        'lookup',   true,  NULL, NULL, 'crm.app_user'),
       ('crm.account', 'parent_id',            'Parent Account',       'lookup',   false, NULL, NULL, 'crm.account'),
       ('crm.account', 'account_number',       'Account Number',       'text',     false, NULL, NULL, NULL),
       ('crm.account', 'type',                 'Type',                 'picklist', false, NULL, NULL, NULL),
       ('crm.account', 'industry',             'Industry',             'picklist', false, NULL, NULL, NULL),
       ('crm.account', 'phone',                'Phone',                'text',     false, NULL, NULL, NULL),
       ('crm.account', 'fax',                  'Fax',                  'text',     false, NULL, NULL, NULL),
       ('crm.account', 'website',              'Website',              'text',     false, NULL, NULL, NULL),
       ('crm.account', 'annual_revenue',       'Annual Revenue',       'decimal',  false, 18,   2,    NULL),
       ('crm.account', 'number_of_employees',  'Employees',            'integer',  false, NULL, NULL, NULL),
       ('crm.account', 'billing_street',       'Billing Street',       'textarea', false, NULL, NULL, NULL),
       ('crm.account', 'billing_city',         'Billing City',         'text',     false, NULL, NULL, NULL),
       ('crm.account', 'billing_state',        'Billing State',        'text',     false, NULL, NULL, NULL),
       ('crm.account', 'billing_postal_code',  'Billing Postal Code',  'text',     false, NULL, NULL, NULL),
       ('crm.account', 'billing_country',      'Billing Country',      'text',     false, NULL, NULL, NULL),
       ('crm.account', 'shipping_street',      'Shipping Street',      'textarea', false, NULL, NULL, NULL),
       ('crm.account', 'shipping_city',        'Shipping City',        'text',     false, NULL, NULL, NULL),
       ('crm.account', 'shipping_state',       'Shipping State',       'text',     false, NULL, NULL, NULL),
       ('crm.account', 'shipping_postal_code', 'Shipping Postal Code', 'text',     false, NULL, NULL, NULL),
       ('crm.account', 'shipping_country',     'Shipping Country',     'text',     false, NULL, NULL, NULL),
       ('crm.account', 'description',          'Description',          'textarea', false, NULL, NULL, NULL);

INSERT INTO crm.field (object_rel, column_name, label, type, is_required, length, references_rel)
VALUES ('crm.contact', 'owner_id',            'Contact Owner',       'lookup',   true,  NULL, 'crm.app_user'),
       ('crm.contact', 'account_id',          'Account',             'lookup',   false, NULL, 'crm.account'),
       ('crm.contact', 'reports_to_id',       'Reports To',          'lookup',   false, NULL, 'crm.contact'),
       ('crm.contact', 'salutation',          'Salutation',          'picklist', false, NULL, NULL),
       ('crm.contact', 'first_name',          'First Name',          'text',     false, 40,   NULL),
       ('crm.contact', 'last_name',           'Last Name',           'text',     true,  80,   NULL),
       ('crm.contact', 'title',               'Title',               'text',     false, NULL, NULL),
       ('crm.contact', 'department',          'Department',          'text',     false, NULL, NULL),
       ('crm.contact', 'email',               'Email',               'text',     false, NULL, NULL),
       ('crm.contact', 'phone',               'Phone',               'text',     false, NULL, NULL),
       ('crm.contact', 'mobile_phone',        'Mobile',              'text',     false, NULL, NULL),
       ('crm.contact', 'birthdate',           'Birthdate',           'date',     false, NULL, NULL),
       ('crm.contact', 'mailing_street',      'Mailing Street',      'textarea', false, NULL, NULL),
       ('crm.contact', 'mailing_city',        'Mailing City',        'text',     false, NULL, NULL),
       ('crm.contact', 'mailing_state',       'Mailing State',       'text',     false, NULL, NULL),
       ('crm.contact', 'mailing_postal_code', 'Mailing Postal Code', 'text',     false, NULL, NULL),
       ('crm.contact', 'mailing_country',     'Mailing Country',     'text',     false, NULL, NULL),
       ('crm.contact', 'description',         'Description',         'textarea', false, NULL, NULL);
