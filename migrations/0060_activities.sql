-- 0060_activities.sql
-- Активности (MC-41, docs/activities.md): объекты Task и Event, реестр видов активностей,
-- доступ по связанной записи и область видимости у самой записи.
--
-- Правило доступа считает сервер (server/src/access.rs), база хранит настройки и не даёт
-- снять то, на чём оно держится.

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(n, ', ') INTO v_taken
      FROM unnest(ARRAY['task', 'event', 'activity_kind']) n WHERE to_regclass('crm.' || n) IS NOT NULL;
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'activities need object names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Настройки доступа объекта
-- ---------------------------------------------------------------------------

ALTER TABLE crm.object_type
    DROP CONSTRAINT object_type_sharing_check,
    ADD CONSTRAINT object_type_sharing_check CHECK (sharing IN ('private', 'related', 'read', 'read_write')),
    ADD COLUMN manager_access    boolean NOT NULL DEFAULT true,
    ADD COLUMN record_visibility boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN crm.object_type.manager_access IS
    'Получают ли руководители доступ к записям подчинённых и к открытым подчинённым вручную.';
COMMENT ON COLUMN crm.object_type.record_visibility IS
    'Есть ли у записи своя область видимости: поле visibility (Related, Managers, Owner).';

CREATE OR REPLACE FUNCTION crm.set_sharing(p_object regclass, p_sharing text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p_object IN ('crm.app_user'::regclass, 'crm.role'::regclass, 'crm.user_group'::regclass) THEN
        RAISE EXCEPTION 'access to users, roles and groups cannot be changed';
    END IF;
    IF crm.is_detail(p_object) THEN
        RAISE EXCEPTION 'access to detail records follows their master record';
    END IF;
    IF p_sharing IN ('private', 'related') AND NOT crm.has_owner(p_object) THEN
        RAISE EXCEPTION '% access needs an owner field: without it nobody would see the records', p_sharing;
    END IF;
    UPDATE crm.object_type SET sharing = p_sharing WHERE rel = p_object;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'table % is not a registered object', p_object;
    END IF;
END;
$$;

CREATE FUNCTION crm.set_manager_access(p_object regclass, p_on boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF p_object IN ('crm.app_user'::regclass, 'crm.role'::regclass, 'crm.user_group'::regclass) THEN
        RAISE EXCEPTION 'access to users, roles and groups cannot be changed';
    END IF;
    IF NOT p_on AND crm.is_detail(p_object) THEN
        RAISE EXCEPTION 'access to detail records follows their master record';
    END IF;
    IF NOT p_on AND NOT crm.has_owner(p_object) THEN
        RAISE EXCEPTION 'records without an owner have no managers to exclude';
    END IF;
    UPDATE crm.object_type SET manager_access = p_on WHERE rel = p_object;
END;
$$;

-- Кто сменил уровень доступа; created_by_id — кто открыл — при этом прежний.
ALTER TABLE crm.record_share ADD COLUMN level_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL;
CREATE INDEX record_share_level_by_idx ON crm.record_share (level_by_id) WHERE level_by_id IS NOT NULL;

-- Запись закрыли до владельца — остаётся доступ, который открыл он сам: иначе руководитель,
-- заранее открывший запись себе, читал бы её и дальше.
CREATE FUNCTION crm.tg_record_closed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM crm.record_share
     WHERE record_id = NEW.id AND coalesce(level_by_id, created_by_id) IS DISTINCT FROM NEW.owner_id;
    RETURN NULL;
END;
$$;

-- Запись без области видимости не принадлежала бы ни одному её значению.
CREATE FUNCTION crm.tg_visibility_required() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM crm.object_type WHERE rel = NEW.object_rel AND record_visibility) THEN
        RAISE EXCEPTION 'a record always has a visibility: this field stays required';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER visibility_required BEFORE UPDATE ON crm.field
    FOR EACH ROW WHEN (NEW.column_name = 'visibility' AND OLD.is_required AND NOT NEW.is_required)
    EXECUTE FUNCTION crm.tg_visibility_required();

-- Включает или убирает поле visibility. Убрать нельзя, пока им закрыта хоть одна запись, —
-- в том числе в корзине: вместе с полем она открылась бы всем.
CREATE FUNCTION crm.set_record_visibility(p_object regclass, p_on boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_on     boolean;
    v_table  text;
    v_closed boolean;
BEGIN
    IF p_object IN ('crm.app_user'::regclass, 'crm.role'::regclass, 'crm.user_group'::regclass) THEN
        RAISE EXCEPTION 'access to users, roles and groups cannot be changed';
    END IF;
    SELECT record_visibility INTO v_on FROM crm.object_type WHERE rel = p_object FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'table % is not a registered object', p_object;
    END IF;
    IF v_on = p_on THEN
        RETURN;
    END IF;
    IF p_on THEN
        IF crm.is_detail(p_object) THEN
            RAISE EXCEPTION 'access to detail records follows their master record';
        END IF;
        IF NOT crm.has_owner(p_object) THEN
            RAISE EXCEPTION 'record visibility needs an owner field: a closed record belongs to someone';
        END IF;
        IF EXISTS (SELECT 1 FROM crm.field WHERE object_rel = p_object AND column_name = 'visibility') THEN
            RAISE EXCEPTION 'this object already has a field named "visibility"';
        END IF;
        SELECT relname INTO STRICT v_table FROM pg_class WHERE oid = p_object;
        -- Мимо add_field: константа по умолчанию заполняет прежние записи, не считаясь их правкой.
        EXECUTE format('ALTER TABLE %s ADD COLUMN visibility text NOT NULL DEFAULT ''Related''
                            CONSTRAINT %I CHECK (visibility IN (''Related'', ''Managers'', ''Owner''))',
                       p_object, v_table || '_visibility_check');
        EXECUTE format('CREATE TRIGGER record_closed AFTER UPDATE ON %s FOR EACH ROW
                            WHEN (NEW.visibility = ''Owner'' AND OLD.visibility IS DISTINCT FROM ''Owner'')
                            EXECUTE FUNCTION crm.tg_record_closed()', p_object);
        PERFORM crm.refresh_object_view(p_object);
        INSERT INTO crm.field (object_rel, column_name, label, type, is_required, is_custom)
        VALUES (p_object, 'visibility', 'Visibility', 'picklist', true, true);
        PERFORM crm.set_picklist_values(p_object, 'visibility', ARRAY['Related', 'Managers', 'Owner'], 'Related');
        UPDATE crm.picklist_value v SET label = l.label
          FROM (VALUES ('Related', 'Everyone with access'), ('Managers', 'Owner and managers'), ('Owner', 'Owner only'))
               AS l (value, label)
         WHERE v.object_rel = p_object AND v.column_name = 'visibility' AND v.value = l.value;
        UPDATE crm.object_type SET record_visibility = true WHERE rel = p_object;
    ELSE
        EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', p_object);
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM %s WHERE visibility IS DISTINCT FROM ''Related'')', p_object) INTO v_closed;
        IF v_closed THEN
            RAISE EXCEPTION 'some records are visible only to their owners or managers: open them first'
                USING HINT = 'visibility_in_use';
        END IF;
        UPDATE crm.object_type SET record_visibility = false WHERE rel = p_object;
        EXECUTE format('DROP TRIGGER record_closed ON %s', p_object);
        PERFORM crm.drop_field(p_object, 'visibility');
    END IF;
END;
$$;

-- Дочерней записью распоряжается главная: своя область видимости молча перестала бы действовать.
CREATE FUNCTION crm.tg_relationship_visibility() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM crm.object_type
                WHERE rel = NEW.child_rel AND (record_visibility OR NOT manager_access)) THEN
        RAISE EXCEPTION 'access to these records is limited record by record, and a master record would override it: '
                        'turn record visibility off and manager access on first';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER relationship_visibility BEFORE INSERT ON crm.relationship
    FOR EACH ROW WHEN (NEW.type = 'masterdetail') EXECUTE FUNCTION crm.tg_relationship_visibility();

-- ---------------------------------------------------------------------------
-- Виды активностей: что показывает лента и откуда берёт даты. Новый вид — строка здесь.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.activity_kind (
    key             text PRIMARY KEY CONSTRAINT activity_kind_key_check CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
    label           text NOT NULL CONSTRAINT activity_kind_label_check
                        CHECK (btrim(label) <> '' AND char_length(label) <= 80),
    icon            text NOT NULL DEFAULT 'activity'
                        CONSTRAINT activity_kind_icon_check CHECK (icon ~ '^[a-z][a-z0-9_-]{0,39}$'),
    object_rel      regclass NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    -- Несколько видов одного объекта различает значение пиклиста; вид без значения — «остальные».
    subtype_field   text,
    subtype_value   text,
    -- Когда активность: план и, если есть, конец.
    date_field      text NOT NULL,
    end_field       text,
    -- Флажок «выполнена» и когда; без флажка активность проходит вместе со своей датой.
    done_field      text,
    done_date_field text,
    -- Значения полей новой записи и значения, которые её завершают.
    defaults        jsonb NOT NULL DEFAULT '{}'
                        CONSTRAINT activity_kind_defaults_check CHECK (jsonb_typeof(defaults) = 'object'),
    completion      jsonb CONSTRAINT activity_kind_completion_check CHECK (jsonb_typeof(completion) = 'object'),
    sort_order      integer NOT NULL DEFAULT 0,
    is_active       boolean NOT NULL DEFAULT true,
    CONSTRAINT activity_kind_subtype_check CHECK (subtype_value IS NULL OR subtype_field IS NOT NULL),
    CONSTRAINT activity_kind_done_date_check CHECK (done_date_field IS NULL OR done_field IS NOT NULL),
    CONSTRAINT activity_kind_completion_done_check CHECK (completion IS NULL OR done_field IS NOT NULL),
    CONSTRAINT activity_kind_subtype_key UNIQUE NULLS NOT DISTINCT (object_rel, subtype_value)
);

COMMENT ON TABLE crm.activity_kind IS 'Виды активностей: какие записи показывает лента и по каким полям (docs/activities.md).';

-- Поля объекта, которые называет вид.
CREATE FUNCTION crm.activity_kind_fields(k crm.activity_kind) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT array_remove(ARRAY[k.subtype_field, k.date_field, k.end_field, k.done_field, k.done_date_field], NULL)
        || ARRAY(SELECT jsonb_object_keys(k.defaults || coalesce(k.completion, '{}')))
$$;

-- Значения пиклистов, без которых вид не работает: своё, новой записи и завершающее. Каких из них
-- нет среди действующих значений поля.
CREATE FUNCTION crm.activity_kind_missing(k crm.activity_kind) RETURNS TABLE (setting text, field text, value text)
LANGUAGE sql STABLE AS $$
    SELECT u.setting, u.field, u.value
      FROM (SELECT 'subtype_value' AS setting, k.subtype_field AS field, k.subtype_value AS value
            UNION ALL SELECT 'defaults', d.key, d.value FROM jsonb_each_text(k.defaults) d
            UNION ALL SELECT 'completion', c.key, c.value FROM jsonb_each_text(k.completion) c) u
      JOIN crm.field f ON f.object_rel = k.object_rel AND f.column_name = u.field AND f.type = 'picklist'
     WHERE u.value IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM crm.picklist_value v
                        WHERE v.object_rel = k.object_rel AND v.column_name = u.field
                          AND v.value = u.value AND v.is_active)
$$;

-- Зовёт сервер, сохранив значения пиклиста: на части значений держатся видимость, выполнение задачи и виды.
CREATE FUNCTION crm.check_picklist_values(p_object regclass, p_column text) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r record;
BEGIN
    IF p_column = 'visibility'
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND record_visibility)
       AND ARRAY(SELECT value FROM crm.picklist_value WHERE object_rel = p_object AND column_name = p_column AND is_active
                  ORDER BY value COLLATE "C") <> ARRAY['Managers', 'Owner', 'Related'] THEN
        RAISE EXCEPTION 'the values of this field decide who sees a record: they can be renamed, but not added or removed'
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
    IF p_object = 'crm.task'::regclass AND p_column = 'status'
       AND NOT EXISTS (SELECT 1 FROM crm.picklist_value
                        WHERE object_rel = p_object AND column_name = p_column AND value = 'Completed' AND is_active) THEN
        RAISE EXCEPTION 'the value "Completed" closes a task: it can be renamed, but not removed'
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
    SELECT k.label, m.value INTO r
      FROM crm.activity_kind k CROSS JOIN crm.activity_kind_missing(k) m
     WHERE k.object_rel = p_object AND m.field = p_column
     ORDER BY k.sort_order, k.key LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'the activity type "%" uses the value "%": it can be renamed, but not removed', r.label, r.value
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
END;
$$;

CREATE FUNCTION crm.tg_activity_kind() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r record;
BEGIN
    IF NOT crm.has_owner(NEW.object_rel) THEN
        RAISE EXCEPTION 'an activity needs an owner field: add it to the object first' USING HINT = 'validation_failed';
    END IF;
    FOR r IN
        SELECT x.setting, x.field, x.types, f.type
          FROM (VALUES ('subtype_field',   NEW.subtype_field,   ARRAY['picklist']),
                       ('date_field',      NEW.date_field,      ARRAY['date', 'datetime']),
                       ('end_field',       NEW.end_field,       ARRAY['date', 'datetime']),
                       ('done_field',      NEW.done_field,      ARRAY['checkbox']),
                       ('done_date_field', NEW.done_date_field, ARRAY['date', 'datetime'])) AS x (setting, field, types)
          LEFT JOIN crm.field f ON f.object_rel = NEW.object_rel AND f.column_name = x.field
         WHERE x.field IS NOT NULL
    LOOP
        IF r.type IS NULL OR r.type <> ALL (r.types) THEN
            RAISE EXCEPTION '% must name a field of type %', r.setting, array_to_string(r.types, ' or ')
                USING HINT = 'validation_failed', COLUMN = r.setting;
        END IF;
    END LOOP;
    -- Опечатка в значении сделала бы вид пустым, а его записи отдала бы виду «остальные».
    SELECT * INTO r FROM crm.activity_kind_missing(NEW) LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION '"%" is not a value of the field "%"', r.value, r.field
            USING HINT = 'validation_failed', COLUMN = r.setting;
    END IF;
    SELECT u.key AS field INTO r
      FROM jsonb_object_keys(NEW.defaults || coalesce(NEW.completion, '{}')) AS u (key)
     WHERE NOT EXISTS (SELECT 1 FROM crm.field f
                        WHERE f.object_rel = NEW.object_rel AND f.column_name = u.key AND NOT f.is_read_only)
     LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'field "%" does not exist or cannot be set', r.field USING HINT = 'validation_failed';
    END IF;
    -- Иначе одна запись подошла бы двум видам сразу. Блокировка объекта выстраивает правки видов в очередь.
    PERFORM 1 FROM crm.object_type WHERE rel = NEW.object_rel FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM crm.activity_kind k
                WHERE k.object_rel = NEW.object_rel AND k.key <> NEW.key
                  AND k.subtype_field IS DISTINCT FROM NEW.subtype_field) THEN
        RAISE EXCEPTION 'activity types of one object must be told apart by the same field'
            USING HINT = 'validation_failed', COLUMN = 'subtype_field';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER check_kind BEFORE INSERT OR UPDATE ON crm.activity_kind
    FOR EACH ROW EXECUTE FUNCTION crm.tg_activity_kind();

-- Копия версии 0052 и виды активностей, видимость записи, доступ без руководителей.
CREATE OR REPLACE FUNCTION crm.field_blockers(p_object regclass, p_column text) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    f          crm.field;
    v_blockers text[] := '{}';
BEGIN
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;
    IF f.is_system THEN
        RETURN ARRAY['it is a system field'];
    ELSIF NOT f.is_custom THEN
        RETURN ARRAY['it is a standard field'];
    END IF;

    SELECT v_blockers || coalesce(array_agg(
               format('roll-up summary field "%s" of %s is calculated from it', rf.label, o.label)
               ORDER BY o.label, rf.label), '{}')
      INTO v_blockers
      FROM crm.rollup ru
      JOIN crm.field rf ON rf.object_rel = ru.object_rel AND rf.column_name = ru.column_name
      JOIN crm.object_type o ON o.rel = ru.object_rel
     WHERE ru.child_rel = p_object AND p_column IN (ru.summarized_column, ru.relationship_column);

    SELECT v_blockers || coalesce(array_agg(
               format('formula field "%s" of %s uses it', ff.label, o.label) ORDER BY o.label, ff.label), '{}')
      INTO v_blockers
      FROM (SELECT DISTINCT object_rel, column_name FROM crm.formula_reference
             WHERE used_rel = p_object AND used_column = p_column) fr
      JOIN crm.field ff ON ff.object_rel = fr.object_rel AND ff.column_name = fr.column_name
      JOIN crm.object_type o ON o.rel = fr.object_rel;

    SELECT v_blockers || coalesce(array_agg(format('picklist "%s" depends on it', d.label) ORDER BY d.label), '{}')
      INTO v_blockers
      FROM crm.field d
     WHERE d.object_rel = p_object AND d.controlling_field = p_column;

    -- Условие по самому полю, по полю за ним (если это ссылка) или по нему через
    -- ссылку другого объекта; либо сообщение показывается у этого поля.
    SELECT v_blockers || coalesce(array_agg(
               format('validation rule "%s" of %s uses it', r.label, o.label) ORDER BY o.label, lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.validation_rule r
      JOIN crm.object_type o ON o.rel = r.object_rel
     WHERE (r.object_rel = p_object AND r.error_field = p_column)
        OR EXISTS (SELECT 1
                     FROM crm.field_paths(p_object, p_column) p,
                          jsonb_array_elements(r.condition -> 'conditions') AS e (c)
                    WHERE p.view_rel = r.object_rel
                      AND crm.path_matches(e.c ->> 'field', p.exact, p.prefix));

    -- Правило цены называет поле в условии, таблице или формуле.
    SELECT v_blockers || coalesce(array_agg(format('price rule "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.price_rule r
     WHERE EXISTS (SELECT 1 FROM crm.price_rule_field u
                    WHERE u.rule_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('price procedure "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.price_procedure r
     WHERE EXISTS (SELECT 1 FROM crm.price_procedure_field u
                    WHERE u.procedure_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('configuration rule "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.config_rule r
     WHERE EXISTS (SELECT 1 FROM crm.config_rule_field u
                    WHERE u.rule_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('approval process "%s" of %s uses it', a.label, o.label)
                                            ORDER BY o.label, lower(a.label)), '{}')
      INTO v_blockers
      FROM crm.approval_process a JOIN crm.object_type o ON o.rel = a.object_rel
     WHERE EXISTS (SELECT 1 FROM crm.approval_process_field u
                    WHERE u.process_id = a.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('activity type "%s" uses it', k.label) ORDER BY lower(k.label)), '{}')
      INTO v_blockers
      FROM crm.activity_kind k
     WHERE k.object_rel = p_object AND p_column = ANY (crm.activity_kind_fields(k));

    IF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND sharing = 'private') THEN
        v_blockers := v_blockers || 'records of other users are private, and that needs an owner'::text;
    ELSIF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type
                    WHERE rel = p_object AND (sharing = 'related' OR record_visibility OR NOT manager_access)) THEN
        v_blockers := v_blockers || 'access to records of other users is limited, and that needs an owner'::text;
    END IF;
    IF p_column = 'visibility' AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND record_visibility) THEN
        v_blockers := v_blockers || 'it limits who sees each record: turn record visibility off first'::text;
    END IF;
    RETURN v_blockers;
END;
$$;

-- ---------------------------------------------------------------------------
-- Task: задача и записанный звонок
-- ---------------------------------------------------------------------------

CREATE TABLE crm.task () INHERITS (crm.sobject);
SELECT crm.register_object('crm.task', '00T', 'Task');
UPDATE crm.field SET label = 'Subject' WHERE object_rel = 'crm.task'::regclass AND column_name = 'name';

SELECT crm.add_owner_field('crm.task', 'Assigned To');
SELECT crm.add_field('crm.task', 'type',           'picklist', 'Type',     p_required => true);
SELECT crm.add_field('crm.task', 'status',         'picklist', 'Status',   p_required => true);
SELECT crm.add_field('crm.task', 'priority',       'picklist', 'Priority');
SELECT crm.add_field('crm.task', 'due_date',       'date',     'Due Date');
SELECT crm.add_field('crm.task', 'lead_id',        'lookup',   'Lead',        p_parent => 'crm.lead');
SELECT crm.add_field('crm.task', 'contact_id',     'lookup',   'Contact',     p_parent => 'crm.contact');
SELECT crm.add_field('crm.task', 'account_id',     'lookup',   'Account',     p_parent => 'crm.account');
SELECT crm.add_field('crm.task', 'opportunity_id', 'lookup',   'Opportunity', p_parent => 'crm.opportunity');
SELECT crm.add_field('crm.task', 'quote_id',       'lookup',   'Quote',       p_parent => 'crm.quote');
SELECT crm.add_field('crm.task', 'description',    'textarea', 'Description');
SELECT crm.add_field('crm.task', 'is_closed',      'checkbox', 'Completed');
SELECT crm.add_field('crm.task', 'completed_at',   'datetime', 'Completed On');
UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.task'::regclass AND column_name = 'is_closed';

ALTER TABLE crm.task
    ALTER COLUMN type SET DEFAULT 'Task',
    ALTER COLUMN status SET DEFAULT 'Not Started',
    ALTER COLUMN priority SET DEFAULT 'Normal';
SELECT crm.set_picklist_values('crm.task', 'type', ARRAY['Task', 'Call'], 'Task');
SELECT crm.set_picklist_values('crm.task', 'status',
                               ARRAY['Not Started', 'In Progress', 'Waiting', 'Deferred', 'Completed'], 'Not Started');
SELECT crm.set_picklist_values('crm.task', 'priority', ARRAY['High', 'Normal', 'Low'], 'Normal');

COMMENT ON TABLE crm.task IS 'Task — задача или записанный звонок (type = Call).';

-- Выполнена — значит, статус Completed. Время выполнения можно указать своё: вчерашний звонок, перенос истории.
CREATE FUNCTION crm.tg_task() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.is_closed := NEW.status = 'Completed';
    NEW.completed_at := CASE WHEN NEW.is_closed THEN coalesce(NEW.completed_at, now()) END;
    RETURN NEW;
END;
$$;

CREATE TRIGGER close_task BEFORE INSERT OR UPDATE ON crm.task
    FOR EACH ROW EXECUTE FUNCTION crm.tg_task();

-- ---------------------------------------------------------------------------
-- Event: встреча
-- ---------------------------------------------------------------------------

CREATE TABLE crm.event () INHERITS (crm.sobject);
SELECT crm.register_object('crm.event', '00U', 'Event');
UPDATE crm.field SET label = 'Subject' WHERE object_rel = 'crm.event'::regclass AND column_name = 'name';

SELECT crm.add_owner_field('crm.event', 'Assigned To');
SELECT crm.add_field('crm.event', 'start_at',       'datetime', 'Start', p_required => true);
SELECT crm.add_field('crm.event', 'end_at',         'datetime', 'End',   p_required => true);
SELECT crm.add_field('crm.event', 'location',       'text',     'Location');
SELECT crm.add_field('crm.event', 'lead_id',        'lookup',   'Lead',        p_parent => 'crm.lead');
SELECT crm.add_field('crm.event', 'contact_id',     'lookup',   'Contact',     p_parent => 'crm.contact');
SELECT crm.add_field('crm.event', 'account_id',     'lookup',   'Account',     p_parent => 'crm.account');
SELECT crm.add_field('crm.event', 'opportunity_id', 'lookup',   'Opportunity', p_parent => 'crm.opportunity');
SELECT crm.add_field('crm.event', 'quote_id',       'lookup',   'Quote',       p_parent => 'crm.quote');
SELECT crm.add_field('crm.event', 'description',    'textarea', 'Description');

COMMENT ON TABLE crm.event IS 'Event — встреча: начало, конец, место.';

CREATE FUNCTION crm.tg_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.end_at < NEW.start_at THEN
        RAISE EXCEPTION 'the end cannot be before the start' USING COLUMN = 'end_at', HINT = 'validation_failed';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER check_dates BEFORE INSERT OR UPDATE ON crm.event
    FOR EACH ROW EXECUTE FUNCTION crm.tg_event();

SELECT crm.set_record_visibility(rel, true), crm.set_sharing(rel, 'related')
  FROM (VALUES ('crm.task'::regclass), ('crm.event'::regclass)) AS o (rel);

INSERT INTO crm.activity_kind
       (key, label, icon, object_rel, subtype_field, subtype_value, date_field, end_field, done_field, done_date_field,
        defaults, completion, sort_order)
VALUES ('event', 'Event', 'event', 'crm.event', NULL, NULL, 'start_at', 'end_at', NULL, NULL, '{}', NULL, 1),
       ('call', 'Call', 'call', 'crm.task', 'type', 'Call', 'due_date', NULL, 'is_closed', 'completed_at',
        '{"type": "Call", "status": "Completed"}', '{"status": "Completed"}', 2),
       ('task', 'Task', 'task', 'crm.task', 'type', NULL, 'due_date', NULL, 'is_closed', 'completed_at',
        '{"type": "Task"}', '{"status": "Completed"}', 3);

-- ---------------------------------------------------------------------------
-- Конвертация лида: его активности видны и у клиента, контакта и сделки. Ссылка на лид остаётся.
-- ---------------------------------------------------------------------------

-- Поле, которым объект ссылается на другой: «<объект>_id», иначе единственная ссылка.
CREATE FUNCTION crm.link_column(p_child regclass, p_parent regclass) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN bool_or(standard) THEN max(column_name) FILTER (WHERE standard)
                WHEN count(*) = 1 THEN max(column_name) END
      FROM (SELECT r.column_name, r.column_name = c.relname || '_id' AS standard
              FROM crm.relationship r JOIN pg_class c ON c.oid = r.parent_rel
             WHERE r.child_rel = p_child AND r.parent_rel = p_parent AND r.type = 'lookup') l
$$;

-- Не правка активностей: их дата изменения остаётся прежней, триггеры и правила не вызываются.
CREATE FUNCTION crm.tg_lead_activities() RETURNS trigger
LANGUAGE plpgsql
SET crm.system_update = 'on'
AS $$
DECLARE
    k        record;
    v_lead   text;
    v_set    text;
    -- Закрытый лид: активность, видимую по связанным записям, открыли бы клиент и сделка, которых
    -- видят другие люди. Такая остаётся только при лиде; закрытой самой по себе ссылка не вредит.
    v_closed boolean := EXISTS (SELECT 1 FROM crm.object_type WHERE rel = 'crm.lead'::regclass AND record_visibility)
                        AND to_jsonb(NEW) ->> 'visibility' <> 'Related';
BEGIN
    FOR k IN SELECT DISTINCT a.object_rel, o.record_visibility
               FROM crm.activity_kind a JOIN crm.object_type o ON o.rel = a.object_rel
              ORDER BY a.object_rel
    LOOP
        CONTINUE WHEN v_closed AND NOT k.record_visibility;
        v_lead := crm.link_column(k.object_rel, 'crm.lead');
        SELECT string_agg(format('%1$I = coalesce(t.%1$I, %2$L)', l.col, l.id), ', ')
          INTO v_set
          FROM (VALUES (crm.link_column(k.object_rel, 'crm.account'),     NEW.converted_account_id),
                       (crm.link_column(k.object_rel, 'crm.contact'),     NEW.converted_contact_id),
                       (crm.link_column(k.object_rel, 'crm.opportunity'), NEW.converted_opportunity_id)) AS l (col, id)
         WHERE l.col IS NOT NULL AND l.id IS NOT NULL;
        IF v_lead IS NOT NULL AND v_set IS NOT NULL THEN
            EXECUTE format('WITH a AS (SELECT id FROM %1$s WHERE %2$I = $1%4$s ORDER BY id FOR NO KEY UPDATE)
                            UPDATE %1$s t SET %3$s FROM a WHERE t.id = a.id', k.object_rel, v_lead, v_set,
                           CASE WHEN v_closed THEN ' AND visibility <> ''Related''' ELSE '' END)
              USING NEW.id;
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE TRIGGER move_activities AFTER UPDATE ON crm.lead
    FOR EACH ROW WHEN (NEW.is_converted AND NOT OLD.is_converted) EXECUTE FUNCTION crm.tg_lead_activities();

-- ---------------------------------------------------------------------------
-- Права: с активностями роль делает то же, что с клиентами.
-- ---------------------------------------------------------------------------

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT p.role_id, o.rel, p.can_read, p.can_create, p.can_edit, p.can_delete, p.view_all, p.modify_all
  FROM crm.object_permission p CROSS JOIN (VALUES ('crm.task'::regclass), ('crm.event'::regclass)) AS o (rel)
 WHERE p.object_rel = 'crm.account'::regclass
ON CONFLICT DO NOTHING;

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f) AND f.object_rel IN ('crm.task'::regclass, 'crm.event'::regclass)
ON CONFLICT DO NOTHING;
