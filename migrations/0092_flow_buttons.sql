-- 0092_flow_buttons.sql
-- Флоу с карточки записи (MC-71, docs/flows.md): кнопка — вид подписки, нажатие — доставка с событием requested. Чем
-- кончился запуск, сообщает Flowman (server/src/record_flows.rs), и это видно у всех доставок.

ALTER TABLE crm.flow_subscription
    ADD COLUMN kind text NOT NULL DEFAULT 'events'
        CONSTRAINT flow_subscription_kind_check CHECK (kind IN ('events', 'button')),
    DROP CONSTRAINT flow_subscription_events_check,
    ADD CONSTRAINT flow_subscription_events_check
        CHECK (events <@ '{created,changed,deleted,restored}'::text[] AND (cardinality(events) > 0) = (kind = 'events')),
    ADD CONSTRAINT flow_subscription_button_check
        CHECK (kind = 'events' OR (watched_fields = '{}' AND ignored_user_id IS NULL));
ALTER TABLE crm.flow_subscription ALTER COLUMN kind DROP DEFAULT;

COMMENT ON COLUMN crm.flow_subscription.kind IS 'events — флоу запускают события записей, button — кнопка на карточке.';

CREATE TABLE crm.flow_subscription_role (
    subscription_id uuid          NOT NULL REFERENCES crm.flow_subscription (id) ON DELETE CASCADE,
    role_id         crm.record_id NOT NULL REFERENCES crm.role (id) ON DELETE CASCADE,
    PRIMARY KEY (subscription_id, role_id)
);
CREATE INDEX flow_subscription_role_role_idx ON crm.flow_subscription_role (role_id);
COMMENT ON TABLE crm.flow_subscription_role IS 'Каким ролям видна кнопка. Ролей не осталось — только администратору.';

ALTER TABLE crm.flow_delivery
    DROP CONSTRAINT flow_delivery_event_check,
    ADD CONSTRAINT flow_delivery_event_check CHECK (event IN ('created', 'changed', 'deleted', 'restored', 'requested')),
    -- Чем кончился запуск, по словам Flowman; NULL — ещё не сообщал или флоу без onEnd. Приходит и раньше ответа на доставку.
    ADD COLUMN run_status text
        CONSTRAINT flow_delivery_run_status_check CHECK (run_status IN ('completed', 'failed', 'cancelled')),
    ADD COLUMN run_error text,
    ADD COLUMN run_ended_at timestamptz,
    ADD CONSTRAINT flow_delivery_run_check
        CHECK ((run_status IS NULL) = (run_ended_at IS NULL) AND (run_error IS NULL OR run_status IS NOT NULL));

-- Последние запуски записи: у администратора — все, у прочих — нажатия. Первый — тоже с условием: без него `tg_flow_event` на
-- пустой таблице выбирал его вместо `flow_delivery_record_idx` и читал бы все доставки записи, а не только этой транзакции.
CREATE INDEX flow_delivery_runs_idx ON crm.flow_delivery (record_id, number) WHERE status <> 'skipped';
CREATE INDEX flow_delivery_presses_idx ON crm.flow_delivery (record_id, number) WHERE event = 'requested';

COMMENT ON COLUMN crm.flow_delivery.run_error IS 'Почему упал запуск: слова Flowman, только администратору.';

-- ---------------------------------------------------------------------------
-- Кнопок события не касаются: как в 0088, но только подписки вида events.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_flow_event() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_user    crm.record_id := coalesce(nullif(current_setting('crm.user_id', true), ''), crm.system_user_id());
    v_new     jsonb := to_jsonb(NEW);
    v_old     jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
    -- Уход в корзину и возврат — свои события, а метки времени меняются всегда.
    v_changed text[] := ARRAY(
        SELECT n.key FROM jsonb_each(v_new) n
         WHERE v_old IS NOT NULL AND n.value IS DISTINCT FROM v_old -> n.key
           AND n.key NOT IN ('is_deleted', 'last_modified_by_id', 'last_modified_date', 'system_modstamp'));
    v_was     text;
    v_event   text;
    v_union   text[];
    v_payload jsonb;
    v_told    boolean := false;
    s         record;
BEGIN
    -- Прежние доставки этой транзакции — отдельным подзапросом (OFFSET 0): вместе с подпиской на пустой таблице выбирался бы
    -- индекс списка, и заливка тысяч записей шла бы минутами. Время — потому, что в базе из копии номера транзакций идут заново.
    FOR s IN SELECT x.id, x.events, x.watched_fields, x.sent_fields, d.id AS delivery_id, d.was, d.changed
               FROM crm.flow_subscription x
               LEFT JOIN (SELECT id, subscription_id, was, changed FROM crm.flow_delivery
                           WHERE record_id = NEW.id AND xid = pg_current_xact_id() AND created_date = now() OFFSET 0) d
                 ON d.subscription_id = x.id
              WHERE x.object_rel = TG_RELID AND x.kind = 'events' AND x.is_active AND x.ignored_user_id IS DISTINCT FROM v_user
    LOOP
        v_was := CASE WHEN s.delivery_id IS NOT NULL THEN s.was
                      -- Создана этой же транзакцией, а подписка создания не слушает.
                      WHEN v_old IS NULL OR NEW.created_date = now() THEN 'absent'
                      WHEN (v_old -> 'is_deleted')::boolean THEN 'deleted'
                      ELSE 'live' END;
        v_union := ARRAY(SELECT unnest(s.changed) UNION
                         SELECT c FROM unnest(v_changed) c WHERE s.watched_fields = '{}' OR c = ANY (s.watched_fields)
                         ORDER BY 1);
        v_event := CASE WHEN NEW.is_deleted THEN CASE v_was WHEN 'live' THEN 'deleted' END
                        WHEN v_was = 'absent' THEN 'created'
                        WHEN v_was = 'deleted' THEN 'restored'
                        WHEN v_union <> '{}' THEN 'changed' END;
        IF v_event <> ALL (s.events) THEN
            v_event := NULL;
        END IF;
        -- Без события строка нужна, только если дальше уже не узнать, лежала ли запись в корзине.
        CONTINUE WHEN s.delivery_id IS NULL AND v_event IS NULL
                      AND (v_was = 'absent' OR v_new -> 'is_deleted' = v_old -> 'is_deleted');

        v_payload := (SELECT coalesce(jsonb_object_agg(f, v_new -> f), '{}') FROM unnest(s.sent_fields) f);
        IF s.delivery_id IS NOT NULL THEN
            -- В корзине запись ещё меняют: каскад убирает продукты сделки, и сумма обнуляется. Флоу нужны прежние значения.
            UPDATE crm.flow_delivery
               SET event = v_event, status = CASE WHEN v_event IS NULL THEN 'skipped' ELSE 'pending' END,
                   changed = v_union, user_id = v_user,
                   payload = CASE WHEN NEW.is_deleted AND OLD.is_deleted THEN payload ELSE v_payload END
             WHERE id = s.delivery_id;
        ELSE
            -- Подписку, которую сейчас удаляют, дождаться: иначе внешний ключ отказал бы самому сохранению.
            INSERT INTO crm.flow_delivery (subscription_id, object_rel, record_id, event, was, changed, payload, user_id, status)
            SELECT x.id, TG_RELID, NEW.id, v_event, v_was, v_union, v_payload, v_user,
                   CASE WHEN v_event IS NULL THEN 'skipped' ELSE 'pending' END
              FROM crm.flow_subscription x WHERE x.id = s.id FOR KEY SHARE;
        END IF;
        v_told := v_told OR v_event IS NOT NULL;
    END LOOP;
    IF v_told THEN
        PERFORM pg_notify('crm_flows', '');
    END IF;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION crm.set_flow_trigger(p_object regclass) RETURNS void
LANGUAGE plpgsql SET lock_timeout = '5s' AS $$
DECLARE
    v_needed boolean;
    v_stands boolean;
BEGIN
    PERFORM 1 FROM crm.object_type WHERE rel = p_object FOR NO KEY UPDATE;
    v_needed := EXISTS (SELECT 1 FROM crm.flow_subscription WHERE object_rel = p_object AND kind = 'events' AND is_active);
    v_stands := EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = p_object AND tgname = '_a_flow_event');
    IF v_needed AND NOT v_stands THEN
        EXECUTE format('CREATE TRIGGER _a_flow_event AFTER INSERT OR UPDATE ON %s '
                       'FOR EACH ROW EXECUTE FUNCTION crm.tg_flow_event()', p_object);
    ELSIF v_stands AND NOT v_needed THEN
        EXECUTE format('DROP TRIGGER _a_flow_event ON %s', p_object);
    END IF;
END;
$$;
