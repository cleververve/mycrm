-- MC-86. Действует ли подписка сегодня: Status пишет принятие квоты, и за датами он не следит (docs/subscriptions.md).

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM crm.field WHERE object_rel = 'crm.subscription'::regclass AND column_name = 'is_in_effect') THEN
        RAISE EXCEPTION 'this version adds fields whose names are already taken by custom ones: "is_in_effect" of Subscription; start the previous version, move its values to a field with another name, delete it, then update again';
    END IF;
END $$;

SELECT crm.add_formula('crm.subscription', 'is_in_effect', 'In Effect Today', 'checkbox', NULL);
SELECT crm.set_formula('crm.subscription', 'is_in_effect',
    'start_date <= TODAY() && (ISBLANK(end_date) || end_date >= TODAY()) && (ISBLANK(cancelled_on) || cancelled_on > TODAY())',
    $sql$((coalesce((CASE WHEN t."start_date" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."start_date" END) <= crm.local_date(now()), false) AND (((CASE WHEN t."end_date" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."end_date" END) IS NULL) OR coalesce((CASE WHEN t."end_date" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."end_date" END) >= crm.local_date(now()), false))) AND (((CASE WHEN t."cancelled_on" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."cancelled_on" END) IS NULL) OR coalesce((CASE WHEN t."cancelled_on" BETWEEN '0001-01-01' AND '9999-12-31' THEN t."cancelled_on" END) > crm.local_date(now()), false)))$sql$,
    ARRAY['crm.subscription', 'crm.subscription', 'crm.subscription']::regclass[], ARRAY['start_date', 'end_date', 'cancelled_on']);
UPDATE crm.field SET is_custom = false WHERE object_rel = 'crm.subscription'::regclass AND column_name = 'is_in_effect';
SELECT crm.refresh_object_view('crm.subscription');

-- Видит тот, кому видно всё, из чего оно складывается.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT role_id, object_rel, 'is_in_effect', false FROM crm.field_permission
 WHERE object_rel = 'crm.subscription'::regclass AND column_name IN ('start_date', 'end_date', 'cancelled_on')
 GROUP BY role_id, object_rel HAVING count(*) = 3
ON CONFLICT DO NOTHING;
