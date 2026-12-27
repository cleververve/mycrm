-- MC-73. Напоминания о долге: одно письмо клиенту обо всех просроченных счетах, три ступени, пауза у счёта (docs/reminders.md).

DO $$
DECLARE
    v_taken text;
BEGIN
    SELECT string_agg(n, ', ') INTO v_taken FROM unnest(ARRAY['payment_reminder', 'payment_reminder_invoice']) n WHERE to_regclass('crm.' || n) IS NOT NULL;
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'this version needs names that are already taken: %; delete or recreate them under other names, then update', v_taken;
    END IF;
    SELECT string_agg(format('"%s" of %s', f.column_name, o.label), ', ' ORDER BY f.column_name) INTO v_taken
      FROM crm.field f JOIN crm.object_type o ON o.rel = f.object_rel
     WHERE f.object_rel = 'crm.invoice'::regclass AND f.column_name IN ('remind_after', 'remind_note', 'reminded_date');
    IF v_taken IS NOT NULL THEN
        RAISE EXCEPTION 'this version adds fields whose names are already taken by custom ones: %; start the previous version, move their values to fields with other names, delete these, then update again', v_taken;
    END IF;
END $$;

SELECT crm.add_field('crm.invoice', 'remind_after',  'date',     'Do Not Remind Until');
SELECT crm.add_field('crm.invoice', 'remind_note',   'text',     'Reason Not to Remind', p_length => 255);
SELECT crm.add_field('crm.invoice', 'reminded_date', 'datetime', 'Reminded On');
COMMENT ON COLUMN crm.invoice.remind_after IS 'До этого дня о счёте не напоминают: клиент обещал заплатить или спорит.';
COMMENT ON COLUMN crm.invoice.remind_note IS 'Почему не напоминают.';
COMMENT ON COLUMN crm.invoice.reminded_date IS 'Когда о долге по счёту напомнили в последний раз; каждое письмо — в crm.payment_reminder.';
UPDATE crm.field SET is_read_only = true WHERE object_rel = 'crm.invoice'::regclass AND column_name = 'reminded_date';

-- Права — как у срока оплаты: его тоже меняют у выставленного счёта.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT p.role_id, p.object_rel, n.column_name, p.can_edit AND n.is_own
  FROM (VALUES ('remind_after', true), ('remind_note', true), ('reminded_date', false)) AS n (column_name, is_own)
  JOIN crm.field_permission p ON p.object_rel = 'crm.invoice'::regclass AND p.column_name = 'due_date'
ON CONFLICT DO NOTHING;

-- Свои тексты трёх ступеней; пусто — стандартный.
ALTER TABLE crm.quote_template
    ADD COLUMN reminders jsonb NOT NULL DEFAULT '[{"subject": "", "body": ""}, {"subject": "", "body": ""}, {"subject": "", "body": ""}]'
        CONSTRAINT quote_template_reminders_check CHECK (jsonb_typeof(reminders) = 'array' AND jsonb_array_length(reminders) = 3);

CREATE TABLE crm.payment_reminder (
    id          bigint        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id  crm.record_id NOT NULL REFERENCES crm.account (id) ON DELETE CASCADE,
    sent_by_id  crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    step        smallint      NOT NULL CHECK (step BETWEEN 1 AND 3),
    status      text          NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed', 'unknown')),
    recipients  text[]        NOT NULL CHECK (cardinality(recipients) BETWEEN 1 AND 20),
    subject     text          NOT NULL,
    body        text          NOT NULL,
    error       text,
    created_date timestamptz  NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX payment_reminder_account_idx ON crm.payment_reminder (account_id, id);
CREATE INDEX payment_reminder_sent_by_idx ON crm.payment_reminder (sent_by_id);
COMMENT ON TABLE crm.payment_reminder IS 'Напоминания о долге: кто, когда, кому и что отправил. Запись появляется раньше письма.';

CREATE TABLE crm.payment_reminder_invoice (
    reminder_id bigint        NOT NULL REFERENCES crm.payment_reminder (id) ON DELETE CASCADE,
    invoice_id  crm.record_id NOT NULL REFERENCES crm.invoice (id) ON DELETE CASCADE,
    -- Сколько по счёту были должны, когда напомнили.
    balance     numeric       NOT NULL,
    PRIMARY KEY (reminder_id, invoice_id)
);
CREATE INDEX payment_reminder_invoice_idx ON crm.payment_reminder_invoice (invoice_id);

CREATE INDEX invoice_unpaid_idx ON crm.invoice (due_date) WHERE balance > 0 AND NOT is_deleted;

-- Вкладка — последней в приложении Revenue, если в нём остались счета.
UPDATE crm.app SET tabs = tabs || '[{"type": "page", "name": "overdue"}]'
 WHERE label = 'Revenue' AND jsonb_array_length(tabs) < 40 AND tabs @> '[{"type": "object", "name": "invoice"}]';
