-- MC-85. Счета и напоминания нескольким клиентам сразу: счёт, который по почте не отправляют, и сроки трёх ступеней
-- (docs/invoice-email.md, docs/reminders.md).

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM crm.field WHERE object_rel = 'crm.invoice'::regclass AND column_name = 'skip_email') THEN
        RAISE EXCEPTION 'this version adds fields whose names are already taken by custom ones: "skip_email" of Invoice; start the previous version, move its values to a field with another name, delete it, then update again';
    END IF;
END $$;

SELECT crm.add_field('crm.invoice', 'skip_email', 'checkbox', 'Do Not Email');
COMMENT ON COLUMN crm.invoice.skip_email IS 'Счёт по почте не отправляют: отдали на бумаге, выставлен до CRM. На странице Ready to send его нет.';

-- Права — как у срока оплаты: его тоже меняют у выставленного счёта.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT role_id, object_rel, 'skip_email', can_edit FROM crm.field_permission
 WHERE object_rel = 'crm.invoice'::regclass AND column_name = 'due_date'
ON CONFLICT DO NOTHING;

CREATE INDEX invoice_unsent_idx ON crm.invoice (issue_date, id)
 WHERE emailed_date IS NULL AND skip_email IS NOT TRUE AND status <> 'Draft' AND NOT is_deleted;

ALTER TABLE crm.billing_settings
    ADD COLUMN reminder_days integer[] NOT NULL DEFAULT '{3, 14, 30}'
        CONSTRAINT billing_settings_reminder_days_check
            CHECK (cardinality(reminder_days) = 3 AND array_position(reminder_days, NULL) IS NULL
                   AND 1 <= reminder_days[1] AND reminder_days[1] < reminder_days[2] AND reminder_days[2] < reminder_days[3] AND reminder_days[3] <= 365);
COMMENT ON COLUMN crm.billing_settings.reminder_days IS 'На какой день просрочки пора каждая из трёх ступеней напоминания.';

-- Вкладка — перед Overdue в приложении Revenue, если её оттуда не убрали.
UPDATE crm.app
   SET tabs = jsonb_insert(tabs, ARRAY[(SELECT (n - 1)::text FROM jsonb_array_elements(tabs) WITH ORDINALITY AS e (tab, n)
                                         WHERE tab = '{"type": "page", "name": "overdue"}')], '{"type": "page", "name": "unsent"}')
 WHERE label = 'Revenue' AND jsonb_array_length(tabs) < 40 AND tabs @> '[{"type": "page", "name": "overdue"}]';
