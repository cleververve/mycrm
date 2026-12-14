-- 0011_lead_conversion.sql
-- Конвертация Lead: из лида получаются Account, Contact и, если нужно, Opportunity.
--
--   SELECT * FROM crm.convert_lead('00Q...');                       -- всё создать
--   SELECT * FROM crm.convert_lead('00Q...', p_account_id => '001...');   -- в существующий Account
--   SELECT * FROM crm.convert_lead('00Q...', p_create_opportunity => false);
--
-- Что куда переносится:
--   Account      company -> name; phone, website, industry, annual_revenue,
--                number_of_employees; адрес -> billing_*
--   Contact      salutation, first_name, last_name, title, email, phone,
--                mobile_phone, description; адрес -> mailing_*
--   Opportunity  название (по умолчанию «<company>-»), lead_source; стадия — значение
--                пиклиста по умолчанию; close_date — конец текущего квартала
-- Владелец новых записей — владелец лида. Существующие Account и Contact
-- конвертация не изменяет.
--
-- Лид после конвертации остаётся в базе с is_converted = true и ссылками на
-- полученные записи, но изменить его больше нельзя — только отправить в корзину.

SELECT crm.add_field('crm.lead', 'is_converted',             'checkbox', 'Converted');
SELECT crm.add_field('crm.lead', 'converted_date',           'date',     'Converted Date');
SELECT crm.add_field('crm.lead', 'converted_account_id',     'lookup',   'Converted Account',     p_parent => 'crm.account');
SELECT crm.add_field('crm.lead', 'converted_contact_id',     'lookup',   'Converted Contact',     p_parent => 'crm.contact');
SELECT crm.add_field('crm.lead', 'converted_opportunity_id', 'lookup',   'Converted Opportunity', p_parent => 'crm.opportunity');

-- Поля конвертации заполняет только crm.convert_lead.
UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.lead'::regclass
   AND column_name IN ('is_converted', 'converted_date', 'converted_account_id',
                       'converted_contact_id', 'converted_opportunity_id');

-- Сторож лида: поля конвертации не ставятся вручную, а конвертированный лид не
-- меняется. Исключения — корзина (is_deleted) и системные обновления, например
-- очистка ссылки при окончательном удалении полученного Account.
CREATE FUNCTION crm.tg_lead_conversion_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    -- Колонки, которые меняются у конвертированного лида при уходе в корзину и обратно.
    c_free     CONSTANT text[] := ARRAY['is_deleted', 'last_modified_by_id', 'last_modified_date', 'system_modstamp'];
    c_fields   CONSTANT text[] := ARRAY['is_converted', 'converted_date', 'converted_account_id',
                                        'converted_contact_id', 'converted_opportunity_id'];
    v_converting boolean := coalesce(current_setting('crm.lead_conversion', true), '') = 'on';
    v_system     boolean := coalesce(current_setting('crm.system_update', true), '') = 'on';
    v_import     boolean := coalesce(current_setting('crm.set_audit_fields', true), '') = 'on';
    v_new        jsonb := to_jsonb(NEW);
    v_old        jsonb;
    f            text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        -- Уже конвертированные лиды попадают в базу только импортом.
        IF NOT v_import THEN
            FOREACH f IN ARRAY c_fields LOOP
                IF v_new -> f NOT IN ('null'::jsonb, 'false'::jsonb) THEN
                    RAISE EXCEPTION 'field "%" is set by lead conversion', f;
                END IF;
            END LOOP;
        END IF;
        RETURN NEW;
    END IF;
    IF v_system THEN
        RETURN NEW;
    END IF;
    v_old := to_jsonb(OLD);
    IF OLD.is_converted THEN
        IF (v_new - c_free) IS DISTINCT FROM (v_old - c_free) THEN
            RAISE EXCEPTION 'lead % is converted and cannot be changed', OLD.id;
        END IF;
    ELSIF NOT v_converting THEN
        FOREACH f IN ARRAY c_fields LOOP
            IF v_new -> f IS DISTINCT FROM v_old -> f THEN
                RAISE EXCEPTION 'field "%" is set by lead conversion', f;
            END IF;
        END LOOP;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER conversion_guard BEFORE INSERT OR UPDATE ON crm.lead
    FOR EACH ROW EXECUTE FUNCTION crm.tg_lead_conversion_guard();

CREATE INDEX lead_is_converted_idx ON crm.lead (is_converted);

-- ---------------------------------------------------------------------------
-- Конвертация.
--
--   p_account_id          существующий Account; без него создаётся новый по company
--   p_contact_id          существующий Contact (обязан относиться к этому Account;
--                         если Account не назван, берётся Account контакта);
--                         без него создаётся новый
--   p_create_opportunity  создавать ли Opportunity
--   p_opportunity_name    её название; по умолчанию «<company>-»
--   p_status              статус лида после конвертации
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.convert_lead(
    p_lead               crm.record_id,
    p_account_id         crm.record_id DEFAULT NULL,
    p_contact_id         crm.record_id DEFAULT NULL,
    p_create_opportunity boolean       DEFAULT true,
    p_opportunity_name   text          DEFAULT NULL,
    p_status             text          DEFAULT 'Closed - Converted',
    OUT out_account_id     crm.record_id,
    OUT out_contact_id     crm.record_id,
    OUT out_opportunity_id crm.record_id
)
LANGUAGE plpgsql
SET crm.lead_conversion = 'on'
AS $$
DECLARE
    v_lead    crm.lead;
    v_contact crm.contact;
    v_stage   text;
BEGIN
    IF nullif(btrim(p_status), '') IS NULL THEN
        RAISE EXCEPTION 'converted status is required';
    END IF;
    -- Блокировка лида: две одновременные конвертации не создадут записи дважды.
    SELECT * INTO v_lead FROM crm.lead WHERE id = p_lead AND NOT is_deleted FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'lead % not found', p_lead;
    END IF;
    IF v_lead.is_converted THEN
        RAISE EXCEPTION 'lead % is already converted', p_lead;
    END IF;

    out_account_id := p_account_id;
    IF p_contact_id IS NOT NULL THEN
        SELECT * INTO v_contact FROM crm.contact WHERE id = p_contact_id AND NOT is_deleted;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'contact % not found', p_contact_id;
        END IF;
        IF p_account_id IS NULL THEN
            IF v_contact.account_id IS NULL THEN
                RAISE EXCEPTION 'the chosen contact has no account and cannot be used (contact %)', p_contact_id;
            END IF;
            out_account_id := v_contact.account_id;
        ELSIF v_contact.account_id IS DISTINCT FROM p_account_id THEN
            RAISE EXCEPTION 'the chosen contact does not belong to the chosen account (contact %, account %)',
                p_contact_id, p_account_id;
        END IF;
        out_contact_id := p_contact_id;
    END IF;

    IF out_account_id IS NULL THEN
        INSERT INTO crm.account (name, owner_id, phone, website, industry, annual_revenue, number_of_employees,
                                 billing_street, billing_city, billing_state, billing_postal_code, billing_country)
        VALUES (v_lead.company, v_lead.owner_id, v_lead.phone, v_lead.website, v_lead.industry,
                v_lead.annual_revenue, v_lead.number_of_employees,
                v_lead.street, v_lead.city, v_lead.state, v_lead.postal_code, v_lead.country)
        RETURNING id INTO out_account_id;
    ELSIF NOT EXISTS (SELECT 1 FROM crm.account WHERE id = out_account_id AND NOT is_deleted) THEN
        RAISE EXCEPTION 'account % not found', out_account_id;
    END IF;

    IF out_contact_id IS NULL THEN
        INSERT INTO crm.contact (owner_id, account_id, salutation, first_name, last_name, title, email, phone,
                                 mobile_phone, description, mailing_street, mailing_city, mailing_state,
                                 mailing_postal_code, mailing_country)
        VALUES (v_lead.owner_id, out_account_id, v_lead.salutation, v_lead.first_name, v_lead.last_name,
                v_lead.title, v_lead.email, v_lead.phone, v_lead.mobile_phone, v_lead.description,
                v_lead.street, v_lead.city, v_lead.state, v_lead.postal_code, v_lead.country)
        RETURNING id INTO out_contact_id;
    END IF;

    IF p_create_opportunity THEN
        SELECT value INTO v_stage
          FROM crm.picklist_value
         WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'stage' AND is_active
         ORDER BY is_default DESC, sort_order, value
         LIMIT 1;
        INSERT INTO crm.opportunity (name, owner_id, account_id, close_date, stage, lead_source)
        VALUES (coalesce(nullif(btrim(p_opportunity_name), ''), v_lead.company || '-'),
                v_lead.owner_id, out_account_id,
                (date_trunc('quarter', current_date) + interval '3 months' - interval '1 day')::date,
                coalesce(v_stage, 'Prospecting'), v_lead.lead_source)
        RETURNING id INTO out_opportunity_id;
    END IF;

    UPDATE crm.lead
       SET is_converted = true,
           converted_date = current_date,
           converted_account_id = out_account_id,
           converted_contact_id = out_contact_id,
           converted_opportunity_id = out_opportunity_id,
           status = btrim(p_status)
     WHERE id = p_lead;
END;
$$;
