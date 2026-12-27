-- 0095_trigger_flows.sql
-- Флоу как триггеры записей (MC-74, docs/flows.md): флоу получает массив записей одной транзакции, вызванный одним номером.

-- ---------------------------------------------------------------------------
-- Вызов: доставки одной транзакции, подписки, события и пользователя, которые отправлены вместе. Состояние у каждой своё, но
-- меняется оно у всего вызова разом.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.flow_delivery
    ADD COLUMN call_id        uuid,
    ADD COLUMN payload_before jsonb;

-- Уже отправленные ушли под своим номером, и Flowman помнит его.
UPDATE crm.flow_delivery SET call_id = id WHERE attempts > 0;

ALTER TABLE crm.flow_delivery
    ADD CONSTRAINT flow_delivery_call_check CHECK (status <> 'sending' OR call_id IS NOT NULL);

COMMENT ON COLUMN crm.flow_delivery.call_id IS 'Вызов флоу, в котором ушла доставка: id тела и ключ повтора; NULL — ещё не отправляли.';
COMMENT ON COLUMN crm.flow_delivery.payload_before IS 'Значения sent_fields до первой правки транзакции, которую подписка заметила.';

CREATE INDEX flow_delivery_call_idx ON crm.flow_delivery (call_id, number) WHERE call_id IS NOT NULL;
-- Кто уйдёт вместе с первой доставкой транзакции: сколько бы их ни было, читаются первые двести.
CREATE INDEX flow_delivery_together_idx ON crm.flow_delivery (subscription_id, xid, event, number) WHERE status = 'pending' AND call_id IS NULL;

-- Как в 0092, и прежние значения.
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
    v_before  jsonb;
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
            -- Каким было до первой правки, которую подписка заметила; следующие правки этого не меняют.
            v_before := CASE WHEN v_old IS NOT NULL THEN (SELECT coalesce(jsonb_object_agg(f, v_old -> f), '{}') FROM unnest(s.sent_fields) f) END;
            -- Подписку, которую сейчас удаляют, дождаться: иначе внешний ключ отказал бы самому сохранению.
            INSERT INTO crm.flow_delivery (subscription_id, object_rel, record_id, event, was, changed, payload, payload_before, user_id, status)
            SELECT x.id, TG_RELID, NEW.id, v_event, v_was, v_union, v_payload, v_before, v_user,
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

-- ---------------------------------------------------------------------------
-- Подключение Flowman: одно на CRM. Флоу выбирают из его списка, и тогда адреса и секрета у подписки нет.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.flowman_connection (
    id                  boolean       PRIMARY KEY DEFAULT true CONSTRAINT flowman_connection_one_check CHECK (id),
    url                 text          NOT NULL,
    token               text          NOT NULL,
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz   NOT NULL DEFAULT now()
);
COMMENT ON TABLE crm.flowman_connection IS 'Адрес Flowman и токен доступа к нему. Токен API не отдаёт.';
COMMENT ON COLUMN crm.flowman_connection.token IS 'Право вызвать любой флоу для записей: не показывать и не писать в журнал.';

ALTER TABLE crm.flow_subscription
    ADD COLUMN flow_id bigint,
    ADD COLUMN flow_name text,
    -- Есть выбранные флоу — подключение не удалить.
    ADD COLUMN is_connected boolean GENERATED ALWAYS AS (CASE WHEN flow_id IS NOT NULL THEN true END) STORED
        CONSTRAINT flow_subscription_connection_fk REFERENCES crm.flowman_connection (id),
    ALTER COLUMN url DROP NOT NULL,
    ALTER COLUMN secret DROP NOT NULL,
    ADD CONSTRAINT flow_subscription_address_check
        CHECK (CASE WHEN flow_id IS NULL THEN flow_name IS NULL AND url IS NOT NULL AND secret IS NOT NULL
                    ELSE flow_name IS NOT NULL AND url IS NULL AND secret IS NULL END);

COMMENT ON COLUMN crm.flow_subscription.flow_id IS 'Флоу из списка Flowman; NULL — вписан адрес webhook.';
COMMENT ON COLUMN crm.flow_subscription.flow_name IS 'Как он назывался, когда его выбрали.';

-- ---------------------------------------------------------------------------
-- Флоу до сохранения: их зовёт сервер (server/src/before_flows.rs), доставок у них нет.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.flow_subscription
    DROP CONSTRAINT flow_subscription_kind_check,
    DROP CONSTRAINT flow_subscription_events_check,
    DROP CONSTRAINT flow_subscription_button_check,
    ADD COLUMN on_failure text
        CONSTRAINT flow_subscription_on_failure_check CHECK (on_failure IN ('refuse', 'skip')),
    ADD CONSTRAINT flow_subscription_kind_check CHECK (kind IN ('events', 'before', 'button')),
    ADD CONSTRAINT flow_subscription_events_check
        CHECK (events <@ '{created,changed,deleted,restored}'::text[] AND (cardinality(events) > 0) = (kind <> 'button')),
    ADD CONSTRAINT flow_subscription_button_check
        CHECK (kind <> 'button' OR (watched_fields = '{}' AND ignored_user_id IS NULL)),
    ADD CONSTRAINT flow_subscription_before_check
        CHECK (CASE WHEN kind = 'before' THEN flow_id IS NOT NULL AND on_failure IS NOT NULL AND 'restored' <> ALL (events) ELSE on_failure IS NULL END);

COMMENT ON COLUMN crm.flow_subscription.kind IS
    'events — флоу запускают события записей, before — его ответа ждёт само сохранение, button — кнопка на карточке.';
COMMENT ON COLUMN crm.flow_subscription.on_failure IS 'Флоу до сохранения не ответил или ответил не то: refuse — не сохранять, skip — сохранить без него.';
