-- Взаимодействия, этап 1 (MC-100, docs/phone-calls.md; проект — docs/interactions-design.md): звонок телефонии — запись
-- в ленте, а по номеру собеседника находятся контакт, лид и клиент.

-- ---------------------------------------------------------------------------
-- Вид текста: поле с номером телефона. По таким полям звонок находит запись.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.field
    ADD COLUMN text_format text CONSTRAINT field_text_format_check CHECK (text_format IN ('phone'));
COMMENT ON COLUMN crm.field.text_format IS
    'Что за текст в поле: phone — номер телефона; меняется только через crm.set_field_text_format.';

-- Знаки, которые бывают внутри номера и ничего не значат: пробелы, скобки, плюс, точка, косая черта, дефисы и тире, а ещё
-- невидимые знаки, с которыми номер приходит из адресной книги телефона. Все названы кодами: от набора букв и правил
-- сравнения базы результат не зависит, а по нему строится индекс. Дефис — последним: так он в скобках регулярного выражения
-- значит сам себя.
--
-- Тело функций номера — выражение (RETURN), а не строка: оно разобрано здесь и сейчас, и настройки сеанса, который
-- потом вызовет функцию (standard_conforming_strings), его уже не изменят.
CREATE FUNCTION crm.phone_inside() RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN ' \t\u00A0\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u202F\u205F\u3000'
    || '()+./'
    || '\u200B\u200C\u200D\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2060\u2066\u2067\u2068\u2069\uFEFF'
    || '\u00AD\u2010\u2011\u2012\u2013\u2014\u2015\u2212\uFF0D-';

-- Цифры номера без добавочного и без нулей впереди: «+380 (44) 123-45-67», «044 123 45 67» и «00380 44 …» кончаются
-- одинаково. По шагам, изнутри наружу:
--   1. «+38 (0)44 …» — здесь ноль в скобках входит в код страны 380 и остаётся;
--   2. прочие «(0)» — ноль, который набирают только внутри страны: «+33 (0)1 23 45 67 89»;
--   3. второй номер после косой черты: «044 123 45 67 / 044 123 45 68». Восьми цифр до черты, считая с первой ненулевой,
--      нет — это код города: «030/1234567», «0049 2152 / 12345»;
--   4. добавочный — всё после первого знака, которого в номере не бывает: «доб. 12», «ext 12», «x12», «#12», «, 12»;
--   5. остаются цифры, нули впереди отбрасываются.
CREATE FUNCTION crm.phone_key(p_number text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN nullif(ltrim(regexp_replace(
           regexp_replace(
               regexp_replace(
                   regexp_replace(
                       regexp_replace(p_number, '^([^0-9]*(?:00)?38[^0-9(]*)\( *0 *\)', '\10'),
                       '\( *0 *\)', '', 'g'),
                   '^([^1-9/]*[1-9](?:[^0-9/]*[0-9]){7}[^/]*)/.*$', '\1'),
               '([0-9])[' || crm.phone_inside() || ']*[^0-9' || crm.phone_inside() || '].*$', '\1'),
           '[^0-9]', '', 'g'), '0'), '');
COMMENT ON FUNCTION crm.phone_key(text) IS 'Цифры номера телефона для сравнения: без добавочного и без нулей впереди.';
COMMENT ON FUNCTION crm.phone_inside() IS 'Знаки внутри номера телефона — для скобок регулярного выражения.';

-- Те же цифры с конца: номера сравниваются хвостами, а хвост в перевёрнутом виде — начало строки, и его находит индекс.
CREATE FUNCTION crm.phone_tail(p_number text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN reverse(crm.phone_key(p_number));

-- Индекс номера: <таблица>_<номер колонки>_phone — по тем же соображениям, что у индекса поиска (0024).
CREATE FUNCTION crm.phone_index_name(p_rel regclass, p_column text) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT c.relname || '_' || a.attnum || '_phone'
      FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = p_column AND NOT a.attisdropped
     WHERE c.oid = p_rel
$$;

-- Отмечает поле номером телефона (p_format = 'phone') или снимает отметку (NULL). Индекс ставится и снимается по факту
-- наличия: повтор ничего не делает, а пропавший индекс повторная отметка возвращает.
CREATE FUNCTION crm.set_field_text_format(p_object regclass, p_column text, p_format text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    f        crm.field;
    v_schema text;
    v_index  text;
    v_exists boolean;
BEGIN
    -- Правка поля и его удаление идут по очереди.
    PERFORM 1 FROM crm.object_type WHERE rel = p_object FOR NO KEY UPDATE;
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;
    IF p_format IS NOT NULL
       AND (f.type <> 'text' OR f.is_system OR p_column = 'name' OR crm.is_formula(p_object, p_column)) THEN
        RAISE EXCEPTION 'field "%" cannot hold a phone number: only a text field that is not a formula can', f.label
            USING HINT = 'not_a_phone', COLUMN = 'text_format';
    END IF;
    IF f.text_format IS DISTINCT FROM p_format THEN
        UPDATE crm.field SET text_format = p_format WHERE object_rel = p_object AND column_name = p_column;
    END IF;

    v_index := crm.phone_index_name(p_object, p_column);
    SELECT n.nspname INTO STRICT v_schema
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_object;
    SELECT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                    WHERE i.indrelid = p_object AND ic.relname = v_index)
      INTO v_exists;
    IF p_format = 'phone' AND NOT v_exists THEN
        EXECUTE format('CREATE INDEX %I ON %s (crm.phone_tail(%I) text_pattern_ops)', v_index, p_object, p_column);
    ELSIF p_format IS NULL AND v_exists THEN
        EXECUTE format('DROP INDEX %I.%I', v_schema, v_index);
    END IF;
END;
$$;

SELECT crm.set_field_text_format(d.rel::regclass, d.column_name, 'phone')
  FROM (VALUES ('crm.account', 'phone'),
               ('crm.contact', 'phone'),
               ('crm.contact', 'mobile_phone'),
               ('crm.lead',    'phone'),
               ('crm.lead',    'mobile_phone')) AS d (rel, column_name);

-- ---------------------------------------------------------------------------
-- Phone Call: звонок телефонии
-- ---------------------------------------------------------------------------

CREATE TABLE crm.voice_call () INHERITS (crm.sobject);
SELECT crm.register_object('crm.voice_call', '0VC', 'Phone Call');
UPDATE crm.field SET label = 'Subject' WHERE object_rel = 'crm.voice_call'::regclass AND column_name = 'name';

SELECT crm.add_owner_field('crm.voice_call', 'Assigned To');
SELECT crm.add_field('crm.voice_call', 'direction',      'picklist', 'Direction', p_required => true);
SELECT crm.add_field('crm.voice_call', 'status',         'picklist', 'Status',    p_required => true);
SELECT crm.add_field('crm.voice_call', 'from_number',    'text',     'From Number', p_length => 40);
SELECT crm.add_field('crm.voice_call', 'to_number',      'text',     'To Number',   p_length => 40);
SELECT crm.add_field('crm.voice_call', 'started_at',     'datetime', 'Start', p_required => true);
SELECT crm.add_field('crm.voice_call', 'answered_at',    'datetime', 'Answered');
SELECT crm.add_field('crm.voice_call', 'ended_at',       'datetime', 'End');
SELECT crm.add_field('crm.voice_call', 'duration',       'integer',  'Duration (sec)');
SELECT crm.add_field('crm.voice_call', 'outcome',        'picklist', 'Outcome');
SELECT crm.add_field('crm.voice_call', 'lead_id',        'lookup',   'Lead',        p_parent => 'crm.lead');
SELECT crm.add_field('crm.voice_call', 'contact_id',     'lookup',   'Contact',     p_parent => 'crm.contact');
SELECT crm.add_field('crm.voice_call', 'account_id',     'lookup',   'Account',     p_parent => 'crm.account');
SELECT crm.add_field('crm.voice_call', 'opportunity_id', 'lookup',   'Opportunity', p_parent => 'crm.opportunity');
SELECT crm.add_field('crm.voice_call', 'quote_id',       'lookup',   'Quote',       p_parent => 'crm.quote');
SELECT crm.add_field('crm.voice_call', 'description',    'textarea', 'Notes');
SELECT crm.add_field('crm.voice_call', 'recording_url',  'textarea', 'Recording', p_length => 2000);
SELECT crm.add_field('crm.voice_call', 'channel',        'text',     'Channel',  p_length => 80);
SELECT crm.add_field('crm.voice_call', 'call_key',       'text',     'Call Key', p_length => 200);
UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.voice_call'::regclass AND column_name = 'duration';

-- Звонок, записанный без подробностей, — уже состоявшийся входящий: так его заносят руками и переносят из другой системы.
ALTER TABLE crm.voice_call
    ALTER COLUMN direction SET DEFAULT 'Inbound',
    ALTER COLUMN status SET DEFAULT 'Completed',
    ALTER COLUMN started_at SET DEFAULT now();
SELECT crm.set_picklist_values('crm.voice_call', 'direction', ARRAY['Inbound', 'Outbound', 'Internal'], 'Inbound');
SELECT crm.set_picklist_values('crm.voice_call', 'status',
                               ARRAY['Ringing', 'In Progress', 'Completed', 'Missed', 'No Answer', 'Failed'], 'Completed');
SELECT crm.set_picklist_values('crm.voice_call', 'outcome',
                               ARRAY['Interested', 'Not Interested', 'Call Back', 'Wrong Number']);

-- Один звонок — одна запись, кто бы о нём ни сообщил: страница сотрудника, флоу или сервер телефонии.
SELECT crm.set_field_external_id('crm.voice_call', 'call_key', true);
SELECT crm.set_field_text_format('crm.voice_call', c, 'phone') FROM unnest(ARRAY['from_number', 'to_number']) AS c;

COMMENT ON TABLE crm.voice_call IS 'Phone Call — звонок телефонии: кто, кому, когда, сколько говорили и чем кончилось.';

-- Длительность — время разговора: от ответа до конца. Без ответа разговора не было.
--
-- Начало не бывает позже ответа и конца. Но начало ставят часы CRM, а ответ и конец — часы телефонии, и отстань они на
-- секунду, отказ оставил бы короткий звонок «идущим» навсегда. Поэтому там, где виноваты часы, сдвигается начало:
--   * запись создают без начала — его только что поставило умолчание (так переносят старые звонки, у которых известен конец);
--   * запись правят, начала не трогают, и расхождение — не больше пяти минут.
-- Остальное — ошибка ввода (опечатка в годе, заглушка «1970-01-01»): молча увезти звонок в прошлое нельзя, отказ.
CREATE FUNCTION crm.tg_voice_call() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    c_clock_gap CONSTANT interval := interval '5 minutes';
    v_first timestamptz := least(NEW.answered_at, NEW.ended_at);
BEGIN
    IF v_first < NEW.started_at THEN
        IF (TG_OP = 'INSERT' AND NEW.started_at = now())
           OR (TG_OP = 'UPDATE' AND NEW.started_at = OLD.started_at AND NEW.started_at - v_first <= c_clock_gap) THEN
            NEW.started_at := v_first;
        ELSIF NEW.ended_at < NEW.started_at THEN
            RAISE EXCEPTION 'the end cannot be before the start' USING COLUMN = 'ended_at', HINT = 'validation_failed';
        ELSE
            RAISE EXCEPTION 'the answer cannot be before the start' USING COLUMN = 'answered_at', HINT = 'validation_failed';
        END IF;
    END IF;
    NEW.duration := CASE WHEN NEW.answered_at IS NOT NULL AND NEW.ended_at IS NOT NULL
                         THEN greatest(0, ceil(extract(epoch FROM NEW.ended_at - NEW.answered_at)))::bigint END;
    RETURN NEW;
END;
$$;

CREATE TRIGGER count_duration BEFORE INSERT OR UPDATE ON crm.voice_call
    FOR EACH ROW EXECUTE FUNCTION crm.tg_voice_call();

SELECT crm.set_record_visibility('crm.voice_call', true), crm.set_sharing('crm.voice_call', 'related');

-- ---------------------------------------------------------------------------
-- Вид активности. Кнопки в ленте у него нет: звонок заводит телефония, а руками его записывают через Log a Call.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.activity_kind ADD COLUMN quick_create boolean NOT NULL DEFAULT true;
COMMENT ON COLUMN crm.activity_kind.quick_create IS 'Есть ли у вида кнопка в ленте, которой запись заводят руками.';

INSERT INTO crm.activity_kind (key, label, icon, object_rel, date_field, end_field, sort_order, quick_create)
VALUES ('voice_call', 'Phone Call', 'call', 'crm.voice_call', 'started_at', 'ended_at', 4, false);

-- ---------------------------------------------------------------------------
-- Права: со звонками роль делает то же, что с задачами.
-- ---------------------------------------------------------------------------

INSERT INTO crm.object_permission (role_id, object_rel, can_read, can_create, can_edit, can_delete, view_all, modify_all)
SELECT p.role_id, 'crm.voice_call'::regclass, p.can_read, p.can_create, p.can_edit, p.can_delete, p.view_all, p.modify_all
  FROM crm.object_permission p
 WHERE p.object_rel = 'crm.task'::regclass
ON CONFLICT DO NOTHING;

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, f.object_rel, f.column_name, NOT f.is_read_only
  FROM crm.role r CROSS JOIN crm.field f
 WHERE NOT crm.field_is_open(f) AND f.object_rel = 'crm.voice_call'::regclass
   AND f.column_name NOT IN ('from_number', 'to_number')
ON CONFLICT DO NOTHING;

-- Номера звонка — роли, от которой не скрыт ни один телефон контактов, лидов и клиентов: иначе звонок выдал бы номер,
-- скрытый у самого человека. Видит — значит и правит: номер звонка — не номер контакта, а без него звонок руками не записать.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, 'crm.voice_call'::regclass, x.name, true
  FROM crm.role r CROSS JOIN (VALUES ('from_number'), ('to_number')) AS x (name)
 WHERE NOT EXISTS (SELECT 1 FROM crm.field f
                    WHERE f.text_format = 'phone' AND f.object_rel <> 'crm.voice_call'::regclass AND NOT crm.field_is_open(f)
                      AND NOT EXISTS (SELECT 1 FROM crm.field_permission p
                                       WHERE p.role_id = r.id AND p.object_rel = f.object_rel AND p.column_name = f.column_name))
ON CONFLICT DO NOTHING;

-- Вкладка — после Events, если их оттуда не убрали.
UPDATE crm.app
   SET tabs = jsonb_insert(tabs, ARRAY[(SELECT (min(n) - 1)::text FROM jsonb_array_elements(tabs) WITH ORDINALITY AS e (tab, n)
                                         WHERE tab = '{"type": "object", "name": "event"}')],
                           '{"type": "object", "name": "voice_call"}', true)
 WHERE label IN ('Sales', 'Account Management') AND jsonb_array_length(tabs) < 40
   AND tabs @> '[{"type": "object", "name": "event"}]' AND NOT tabs @> '[{"type": "object", "name": "voice_call"}]';
