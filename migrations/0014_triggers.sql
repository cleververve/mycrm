-- 0014_triggers.sql
-- Пользовательские триггеры: код на JavaScript/TypeScript, который выполняется при
-- создании, изменении, удалении и восстановлении записей.
--
-- Здесь только хранение. Выполняет триггеры сервер (server/src/triggers.rs) в той
-- же транзакции, что и саму операцию, поэтому срабатывают они на операции,
-- сделанные через сервер, а не на SQL-команды, отправленные в базу напрямую.

CREATE TABLE crm.record_trigger (
    id         uuid     PRIMARY KEY DEFAULT gen_random_uuid(),
    object_rel regclass NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    label      text     NOT NULL
        CONSTRAINT record_trigger_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    is_active  boolean  NOT NULL DEFAULT true,
    -- before — до записи в базу: может менять поля; after — после.
    timing     text     NOT NULL
        CONSTRAINT record_trigger_timing_check CHECK (timing IN ('before', 'after')),
    events     text[]   NOT NULL
        CONSTRAINT record_trigger_events_check CHECK (
            cardinality(events) > 0
            AND events <@ ARRAY['insert', 'update', 'delete', 'undelete']
            AND NOT (timing = 'before' AND 'undelete' = ANY (events))
        ),
    -- Триггеры одного объекта выполняются по возрастанию, при равенстве — по имени.
    sort_order integer  NOT NULL DEFAULT 0,
    source     text     NOT NULL
        CONSTRAINT record_trigger_source_check CHECK (char_length(source) <= 100000),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm.record_trigger IS 'Пользовательские триггеры объектов; выполняет сервер.';

CREATE UNIQUE INDEX record_trigger_label_key ON crm.record_trigger (object_rel, lower(label));

-- ---------------------------------------------------------------------------
-- Конвертация лида переходит на сервер (server/src/leads.rs): записи создаются
-- обычными операциями, и их триггеры срабатывают. Здесь остаётся описание того,
-- что куда переносится (подробно — в 0011), и сторож лида.
-- ---------------------------------------------------------------------------

DROP FUNCTION crm.convert_lead(crm.record_id, crm.record_id, crm.record_id, boolean, text, text);

-- Значения будущих записей: {"account": {…}, "contact": {…}, "opportunity": {…}}.
-- Ссылку на Account в contact и opportunity добавляет сервер.
CREATE FUNCTION crm.lead_conversion_values(p_lead crm.record_id) RETURNS jsonb
LANGUAGE sql STABLE AS $$
    SELECT jsonb_build_object(
        'account', jsonb_build_object(
            'name', l.company, 'owner_id', l.owner_id, 'phone', l.phone, 'website', l.website,
            'industry', l.industry, 'annual_revenue', l.annual_revenue,
            'number_of_employees', l.number_of_employees,
            'billing_street', l.street, 'billing_city', l.city, 'billing_state', l.state,
            'billing_postal_code', l.postal_code, 'billing_country', l.country),
        'contact', jsonb_build_object(
            'owner_id', l.owner_id, 'salutation', l.salutation, 'first_name', l.first_name,
            'last_name', l.last_name, 'title', l.title, 'email', l.email, 'phone', l.phone,
            'mobile_phone', l.mobile_phone, 'description', l.description,
            'mailing_street', l.street, 'mailing_city', l.city, 'mailing_state', l.state,
            'mailing_postal_code', l.postal_code, 'mailing_country', l.country),
        'opportunity', jsonb_build_object(
            'name', l.company || '-', 'owner_id', l.owner_id, 'lead_source', l.lead_source,
            'close_date', (date_trunc('quarter', current_date) + interval '3 months' - interval '1 day')::date,
            'stage', coalesce((
                SELECT value FROM crm.picklist_value
                 WHERE object_rel = 'crm.opportunity'::regclass AND column_name = 'stage' AND is_active
                 ORDER BY is_default DESC, sort_order, value
                 LIMIT 1), 'Prospecting')))
      FROM crm.lead l
     WHERE l.id = p_lead
$$;
