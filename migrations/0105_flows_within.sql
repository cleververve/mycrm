-- Флоу встроенного Flowman на записях (MC-84, docs/flows.md): их зовут без подключения и сети, а флоу, который сам привёл к правке,
-- ею снова не запускается.

-- Номера у встроенного Flowman и у подключённого — свои: какой из них флоу подписки, говорит is_own.
ALTER TABLE crm.flow_subscription
    DROP COLUMN is_connected,
    ADD COLUMN is_own boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT flow_subscription_own_check CHECK (NOT is_own OR flow_id IS NOT NULL);
ALTER TABLE crm.flow_subscription
    ADD COLUMN is_connected boolean GENERATED ALWAYS AS (CASE WHEN flow_id IS NOT NULL AND NOT is_own THEN true END) STORED
        CONSTRAINT flow_subscription_connection_fk REFERENCES crm.flowman_connection (id);

COMMENT ON COLUMN crm.flow_subscription.is_own IS 'Флоу встроенного Flowman, а не подключённого: подключение ему не нужно.';
COMMENT ON COLUMN crm.flow_subscription.flow_id IS 'Флоу из списка Flowman, встроенного (is_own) или подключённого; NULL — вписан адрес webhook.';

ALTER TABLE crm.flow_delivery
    ADD COLUMN flow_chain bigint[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN crm.flow_delivery.flow_chain IS
    'Флоу встроенного Flowman, которые привели к этой правке, по возрастанию: снова их она не запускает. Пусто — правил человек или программа.';

-- Как в 0095, но с цепочкой флоу из настройки crm.flow_chain. Цепочка из десяти флоу дальше не идёт: вместо события остаётся
-- неудачная доставка — человек увидит её и сможет повторить.
CREATE OR REPLACE FUNCTION crm.tg_flow_event() RETURNS trigger
LANGUAGE plpgsql SET enable_seqscan = off AS $$
DECLARE
    v_user    crm.record_id := coalesce(nullif(current_setting('crm.user_id', true), ''), crm.system_user_id());
    v_chain   bigint[] := coalesce(nullif(current_setting('crm.flow_chain', true), ''), '{}')::bigint[];
    v_new     jsonb := to_jsonb(NEW);
    v_old     jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
    -- Уход в корзину и возврат — свои события, а метки времени меняются всегда.
    v_changed text[] := ARRAY(
        SELECT n.key FROM jsonb_each(v_new) n
         WHERE v_old IS NOT NULL AND n.value IS DISTINCT FROM v_old -> n.key
           AND n.key NOT IN ('is_deleted', 'last_modified_by_id', 'last_modified_date', 'system_modstamp'));
    v_was     text;
    v_event   text;
    v_status  text;
    v_union   text[];
    v_payload jsonb;
    v_before  jsonb;
    v_told    boolean := false;
    s         record;
BEGIN
    -- Прежние доставки этой транзакции — отдельным подзапросом (OFFSET 0): вместе с подпиской на пустой таблице выбирался бы
    -- индекс списка, и заливка тысяч записей шла бы минутами. Время — потому, что в базе из копии номера транзакций идут заново.
    -- Начатую доставку дополняет и флоу из цепочки: событие было и без него.
    FOR s IN SELECT x.id, x.events, x.watched_fields, x.sent_fields, x.condition IS NOT NULL AS has_condition, d.id AS delivery_id, d.was, d.changed,
                    coalesce(d.flow_chain, v_chain) AS flow_chain
               FROM crm.flow_subscription x
               LEFT JOIN (SELECT id, subscription_id, was, changed, flow_chain FROM crm.flow_delivery
                           WHERE record_id = NEW.id AND xid = pg_current_xact_id() AND created_date = now() OFFSET 0) d
                 ON d.subscription_id = x.id
              WHERE x.object_rel = TG_RELID AND x.kind = 'events' AND x.is_active AND x.ignored_user_id IS DISTINCT FROM v_user
                AND (d.id IS NOT NULL OR NOT (x.is_own AND x.flow_id = ANY (v_chain)))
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

        v_status := CASE WHEN v_event IS NULL THEN 'skipped' WHEN cardinality(s.flow_chain) >= 10 THEN 'failed' ELSE 'pending' END;
        v_payload := (SELECT coalesce(jsonb_object_agg(f, v_new -> f), '{}') FROM unnest(s.sent_fields) f);
        IF s.delivery_id IS NOT NULL THEN
            -- В корзине запись ещё меняют: каскад убирает продукты сделки, и сумма обнуляется. Флоу нужны прежние значения.
            UPDATE crm.flow_delivery
               SET event = v_event, status = v_status,
                   error = CASE WHEN v_status = 'failed' THEN 'not started: flows started each other ten times in a row' END,
                   finished_date = CASE WHEN v_status = 'failed' THEN now() END,
                   changed = v_union, user_id = v_user,
                   payload = CASE WHEN NEW.is_deleted AND OLD.is_deleted THEN payload ELSE v_payload END,
                   unchecked = CASE WHEN NEW.is_deleted AND OLD.is_deleted THEN unchecked ELSE unchecked || jsonb_build_object('record', v_new) END
             WHERE id = s.delivery_id;
        ELSE
            -- Каким было до первой правки, которую подписка заметила; следующие правки этого не меняют.
            v_before := CASE WHEN v_old IS NOT NULL THEN (SELECT coalesce(jsonb_object_agg(f, v_old -> f), '{}') FROM unnest(s.sent_fields) f) END;
            -- Подписку, которую сейчас удаляют, дождаться: иначе внешний ключ отказал бы самому сохранению.
            INSERT INTO crm.flow_delivery (subscription_id, object_rel, record_id, event, was, changed, payload, payload_before, unchecked, user_id, status,
                                           flow_chain, error, finished_date)
            SELECT x.id, TG_RELID, NEW.id, v_event, v_was, v_union, v_payload, v_before,
                   CASE WHEN s.has_condition THEN jsonb_build_object('record', v_new, 'old', v_old, 'zone', current_setting('crm.time_zone', true)) END, v_user,
                   v_status, v_chain, CASE WHEN v_status = 'failed' THEN 'not started: flows started each other ten times in a row' END,
                   CASE WHEN v_status = 'failed' THEN now() END
              FROM crm.flow_subscription x WHERE x.id = s.id FOR KEY SHARE;
        END IF;
        v_told := v_told OR v_status = 'pending';
    END LOOP;
    IF v_told THEN
        PERFORM pg_notify('crm_flows', '');
    END IF;
    RETURN NULL;
END;
$$;
