-- MC-70. Счёт уходит клиенту по почте, а счета и оплаты — в бухгалтерию (docs/invoice-email.md, docs/accounting-export.md).

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(n, ', ') INTO v_taken FROM unnest(ARRAY['invoice_email', 'accounting_export']) n WHERE to_regclass('crm.' || n) IS NOT NULL;
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'this version needs names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
    SELECT string_agg(format('"%s" of %s', f.column_name, o.label), ', ' ORDER BY o.label, f.column_name) INTO v_taken
      FROM crm.field f JOIN crm.object_type o ON o.rel = f.object_rel
     WHERE (f.object_rel, f.column_name) IN (('crm.account'::regclass, 'invoice_email'), ('crm.invoice'::regclass, 'emailed_date'),
                                             ('crm.invoice'::regclass, 'accounting_export'), ('crm.payment'::regclass, 'accounting_export'));
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'this version adds fields whose names are already taken by custom ones: %; start the previous version, move their values to fields with other names, delete these, then update again', v_taken;
    END IF;
    IF EXISTS (SELECT 1 FROM crm.validation_rule WHERE object_rel = 'crm.payment'::regclass AND lower(label) = 'a payment sent to accounting cannot be changed') THEN
        RAISE EXCEPTION 'this version adds a validation rule of Payment whose name is already taken: "A payment sent to accounting cannot be changed"; start the previous version, rename your rule, then update again';
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Поля
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.account', 'invoice_email',     'text',     'Invoice Email', p_length => 255);
SELECT crm.add_field('crm.invoice', 'emailed_date',      'datetime', 'Emailed On');
SELECT crm.add_field('crm.invoice', 'accounting_export', 'integer',  'Accounting Export');
SELECT crm.add_field('crm.payment', 'accounting_export', 'integer',  'Accounting Export');
COMMENT ON COLUMN crm.account.invoice_email IS 'Куда слать счета; несколько адресов — через запятую.';
COMMENT ON COLUMN crm.invoice.emailed_date IS 'Когда счёт в последний раз ушёл по почте; каждая отправка — в crm.invoice_email.';
COMMENT ON COLUMN crm.invoice.accounting_export IS 'Номер выгрузки для бухгалтерии; пусто — ещё не выгружен.';
COMMENT ON COLUMN crm.payment.accounting_export IS 'Номер выгрузки для бухгалтерии; пусто — ещё не выгружена.';

UPDATE crm.field SET is_read_only = true
 WHERE (object_rel, column_name) IN (('crm.invoice'::regclass, 'emailed_date'), ('crm.invoice'::regclass, 'accounting_export'),
                                     ('crm.payment'::regclass, 'accounting_export'));

-- Права — как у соседних полей.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT p.role_id, p.object_rel, n.column_name, p.can_edit AND n.is_own
  FROM (VALUES ('crm.account'::regclass, 'billing_country', 'invoice_email', true), ('crm.invoice'::regclass, 'issue_date', 'emailed_date', false),
               ('crm.invoice'::regclass, 'issue_date', 'accounting_export', false), ('crm.payment'::regclass, 'method', 'accounting_export', false))
       AS n (object_rel, like_column, column_name, is_own)
  JOIN crm.field_permission p ON p.object_rel = n.object_rel AND p.column_name = n.like_column
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Письма
-- ---------------------------------------------------------------------------

-- Пусто — письмо стандартное; только у счёта.
ALTER TABLE crm.quote_template
    ADD COLUMN email_subject text NOT NULL DEFAULT '' CONSTRAINT quote_template_email_subject_check CHECK (char_length(email_subject) <= 200),
    ADD COLUMN email_body    text NOT NULL DEFAULT '' CONSTRAINT quote_template_email_body_check CHECK (char_length(email_body) <= 10000);

CREATE TABLE crm.invoice_email (
    id          bigint        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    invoice_id  crm.record_id NOT NULL REFERENCES crm.invoice (id) ON DELETE CASCADE,
    sent_by_id  crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    -- sending — отправляется; unknown — связь оборвалась, и ушло ли письмо, неизвестно.
    status      text          NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed', 'unknown')),
    recipients  text[]        NOT NULL CHECK (cardinality(recipients) BETWEEN 1 AND 20),
    subject     text          NOT NULL,
    body        text          NOT NULL,
    error       text,
    created_date timestamptz  NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX invoice_email_invoice_idx ON crm.invoice_email (invoice_id, id);
CREATE INDEX invoice_email_sent_by_idx ON crm.invoice_email (sent_by_id);
COMMENT ON TABLE crm.invoice_email IS 'Письма со счетами: кто, когда, кому и что отправил. Запись появляется раньше письма.';

-- ---------------------------------------------------------------------------
-- Выгрузка для бухгалтерии
-- ---------------------------------------------------------------------------

-- Файлы хранятся как ушли: скачать их снова можно и после правки записей.
CREATE TABLE crm.accounting_export (
    number        integer       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    date_from     date          NOT NULL,
    date_to       date          NOT NULL,
    invoices      integer       NOT NULL DEFAULT 0,
    payments      integer       NOT NULL DEFAULT 0,
    invoices_csv  text          NOT NULL DEFAULT '',
    lines_csv     text          NOT NULL DEFAULT '',
    payments_csv  text          NOT NULL DEFAULT '',
    created_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    created_date  timestamptz   NOT NULL DEFAULT now(),
    CHECK (date_from <= date_to)
);
CREATE INDEX accounting_export_created_by_idx ON crm.accounting_export (created_by_id);
COMMENT ON TABLE crm.accounting_export IS 'Выгрузки счетов и оплат для бухгалтерии. Что в какую вошло — поле accounting_export записи.';

CREATE INDEX invoice_accounting_export_key ON crm.invoice (accounting_export);
CREATE INDEX payment_accounting_export_key ON crm.payment (accounting_export);
CREATE INDEX invoice_to_export_idx ON crm.invoice (issue_date) WHERE accounting_export IS NULL AND status <> 'Draft' AND NOT is_deleted;
CREATE INDEX payment_to_export_idx ON crm.payment (paid_on) WHERE accounting_export IS NULL AND NOT is_deleted;

-- Кто выгружает: администратор и тот, кому роли дают менять любые счета и любые оплаты.
CREATE FUNCTION crm.exports_accounting(p_user text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.app_user WHERE id = p_user AND is_admin)
        OR (SELECT count(DISTINCT p.object_rel) = 2 FROM crm.object_permission p JOIN crm.role r ON r.id = p.role_id AND NOT r.is_deleted
             WHERE p.role_id IN (SELECT crm.user_role_ids(p_user)) AND p.modify_all
               AND p.object_rel IN ('crm.invoice'::regclass, 'crm.payment'::regclass))
$$;

INSERT INTO crm.validation_rule (object_rel, label, is_active, condition, message, error_field, description) VALUES
    ('crm.payment', 'A payment sent to accounting cannot be changed', true,
     '{"expression": "1 AND (2 OR 3 OR 4 OR 5)", "conditions": [{"field": "accounting_export", "op": "not_empty"}, {"field": "amount", "op": "changed"}, {"field": "paid_on", "op": "changed"}, {"field": "method", "op": "changed"}, {"field": "$record", "op": "deleted"}]}',
     'This payment is already exported for accounting. Ask an administrator how to correct it, so that CRM and accounting stay the same.', NULL,
     'Keeps payments that have already gone to accounting in an export file. CRM exports every payment once, so accounting would never learn that its amount, date or method changed, or that it was deleted. If a payment must be corrected, make the rule inactive for that time and correct the entry in accounting by hand as well.');

-- Две оплаты зачёта — одно событие: дата у них общая. Иначе они ушли бы в разные выгрузки, и удаление невыгруженной уносило бы
-- в корзину выгруженную.
CREATE FUNCTION crm.tg_payment_offset_date() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE crm.payment SET paid_on = NEW.paid_on WHERE id = NEW.offset_payment_id AND NOT is_deleted AND paid_on IS DISTINCT FROM NEW.paid_on;
    RETURN NULL;
END;
$$;
CREATE TRIGGER payment_offset_date AFTER UPDATE ON crm.payment
    FOR EACH ROW WHEN (NEW.paid_on IS DISTINCT FROM OLD.paid_on AND NEW.offset_payment_id IS NOT NULL) EXECUTE FUNCTION crm.tg_payment_offset_date();

-- Вкладка — последней в приложении Revenue, если в нём остались оплаты.
UPDATE crm.app SET tabs = tabs || '[{"type": "page", "name": "accounting_export"}]'
 WHERE label = 'Revenue' AND jsonb_array_length(tabs) < 40 AND tabs @> '[{"type": "object", "name": "payment"}]';
