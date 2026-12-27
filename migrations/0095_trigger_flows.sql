-- 0095_trigger_flows.sql
-- Флоу как триггеры записей (MC-74, docs/flows.md): флоу получает массив записей одной транзакции, вызванный одним номером.

-- ---------------------------------------------------------------------------
-- Вызов: доставки одной транзакции, подписки, события и пользователя, которые отправлены вместе. Состояние у каждой своё, но
-- меняется оно у всего вызова разом.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.flow_delivery
    ADD COLUMN call_id        uuid,
    ADD COLUMN payload_before jsonb,
    ADD COLUMN unchecked      jsonb;

-- Уже отправленные ушли под своим номером, и Flowman помнит его.
UPDATE crm.flow_delivery SET call_id = id WHERE attempts > 0 OR status = 'sending';

ALTER TABLE crm.flow_delivery
    ADD CONSTRAINT flow_delivery_call_check CHECK (status <> 'sending' OR call_id IS NOT NULL);

COMMENT ON COLUMN crm.flow_delivery.call_id IS 'Вызов флоу, в котором ушла доставка: id тела и ключ повтора; NULL — ещё не отправляли.';
COMMENT ON COLUMN crm.flow_delivery.payload_before IS 'Значения sent_fields до первой правки транзакции, которую подписка заметила.';

COMMENT ON COLUMN crm.flow_delivery.unchecked IS
    'Условие подписки ещё не проверено: {"record", "old", "zone"} — вся запись, её прежние значения и часовой пояс. Стирается при проверке, наружу не уходит.';

CREATE INDEX flow_delivery_call_idx ON crm.flow_delivery (call_id, number) WHERE call_id IS NOT NULL;
-- Кто уйдёт вместе с первой доставкой транзакции: сколько бы их ни было, читаются первые двести.
CREATE INDEX flow_delivery_together_idx ON crm.flow_delivery (subscription_id, xid, event, number) WHERE status = 'pending' AND call_id IS NULL;

ALTER TABLE crm.flow_subscription
    ADD COLUMN condition jsonb
        CONSTRAINT flow_subscription_condition_check CHECK (jsonb_typeof(condition -> 'conditions') IS NOT DISTINCT FROM 'array' OR condition IS NULL),
    ADD CONSTRAINT flow_subscription_button_condition_check CHECK (kind <> 'button' OR condition IS NULL);
COMMENT ON COLUMN crm.flow_subscription.condition IS 'Каким записям нужен флоу: условия правил проверки; NULL — всем.';

-- Как в 0092, и прежние значения. Условие подписки проверяет сервер (server/src/flow_worker.rs), а здесь для него остаётся вся
-- запись: сохранение без условий ничего лишнего не пишет.
--
-- enable_seqscan = off: план запоминается на всё соединение, а статистику собирают и тогда, когда очередь почти пуста. По ней выгоднее
-- прочесть всю таблицу, и в заливке, которая сама её наполняет, каждая следующая строка читала бы все прежние.
CREATE OR REPLACE FUNCTION crm.tg_flow_event() RETURNS trigger
LANGUAGE plpgsql SET enable_seqscan = off AS $$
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
    FOR s IN SELECT x.id, x.events, x.watched_fields, x.sent_fields, x.condition IS NOT NULL AS has_condition, d.id AS delivery_id, d.was, d.changed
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
                   payload = CASE WHEN NEW.is_deleted AND OLD.is_deleted THEN payload ELSE v_payload END,
                   unchecked = CASE WHEN NEW.is_deleted AND OLD.is_deleted THEN unchecked ELSE unchecked || jsonb_build_object('record', v_new) END
             WHERE id = s.delivery_id;
        ELSE
            -- Каким было до первой правки, которую подписка заметила; следующие правки этого не меняют.
            v_before := CASE WHEN v_old IS NOT NULL THEN (SELECT coalesce(jsonb_object_agg(f, v_old -> f), '{}') FROM unnest(s.sent_fields) f) END;
            -- Подписку, которую сейчас удаляют, дождаться: иначе внешний ключ отказал бы самому сохранению.
            INSERT INTO crm.flow_delivery (subscription_id, object_rel, record_id, event, was, changed, payload, payload_before, unchecked, user_id, status)
            SELECT x.id, TG_RELID, NEW.id, v_event, v_was, v_union, v_payload, v_before,
                   CASE WHEN s.has_condition THEN jsonb_build_object('record', v_new, 'old', v_old, 'zone', current_setting('crm.time_zone', true)) END, v_user,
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

-- ---------------------------------------------------------------------------
-- Поля и атрибуты, которые называет условие, не удалить: field_blockers — как в 0088, attribute_users — как в 0052.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.field_blockers(p_object regclass, p_column text) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    f          crm.field;
    v_blockers text[] := '{}';
BEGIN
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;
    IF f.is_system THEN
        RETURN ARRAY['it is a system field'];
    ELSIF NOT f.is_custom THEN
        RETURN ARRAY['it is a standard field'];
    END IF;

    SELECT v_blockers || coalesce(array_agg(
               format('roll-up summary field "%s" of %s is calculated from it', rf.label, o.label)
               ORDER BY o.label, rf.label), '{}')
      INTO v_blockers
      FROM crm.rollup ru
      JOIN crm.field rf ON rf.object_rel = ru.object_rel AND rf.column_name = ru.column_name
      JOIN crm.object_type o ON o.rel = ru.object_rel
     WHERE ru.child_rel = p_object AND p_column IN (ru.summarized_column, ru.relationship_column);

    SELECT v_blockers || coalesce(array_agg(
               format('formula field "%s" of %s uses it', ff.label, o.label) ORDER BY o.label, ff.label), '{}')
      INTO v_blockers
      FROM (SELECT DISTINCT object_rel, column_name FROM crm.formula_reference
             WHERE used_rel = p_object AND used_column = p_column) fr
      JOIN crm.field ff ON ff.object_rel = fr.object_rel AND ff.column_name = fr.column_name
      JOIN crm.object_type o ON o.rel = fr.object_rel;

    SELECT v_blockers || coalesce(array_agg(format('picklist "%s" depends on it', d.label) ORDER BY d.label), '{}')
      INTO v_blockers
      FROM crm.field d
     WHERE d.object_rel = p_object AND d.controlling_field = p_column;

    -- Условие по самому полю, по полю за ним (если это ссылка) или по нему через
    -- ссылку другого объекта; либо сообщение показывается у этого поля.
    SELECT v_blockers || coalesce(array_agg(
               format('validation rule "%s" of %s uses it', r.label, o.label) ORDER BY o.label, lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.validation_rule r
      JOIN crm.object_type o ON o.rel = r.object_rel
     WHERE (r.object_rel = p_object AND r.error_field = p_column)
        OR EXISTS (SELECT 1
                     FROM crm.field_paths(p_object, p_column) p,
                          jsonb_array_elements(r.condition -> 'conditions') AS e (c)
                    WHERE p.view_rel = r.object_rel
                      AND crm.path_matches(e.c ->> 'field', p.exact, p.prefix));

    -- Правило цены называет поле в условии, таблице или формуле.
    SELECT v_blockers || coalesce(array_agg(format('price rule "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.price_rule r
     WHERE EXISTS (SELECT 1 FROM crm.price_rule_field u
                    WHERE u.rule_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('price procedure "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.price_procedure r
     WHERE EXISTS (SELECT 1 FROM crm.price_procedure_field u
                    WHERE u.procedure_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('configuration rule "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      INTO v_blockers
      FROM crm.config_rule r
     WHERE EXISTS (SELECT 1 FROM crm.config_rule_field u
                    WHERE u.rule_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('approval process "%s" of %s uses it', a.label, o.label)
                                            ORDER BY o.label, lower(a.label)), '{}')
      INTO v_blockers
      FROM crm.approval_process a JOIN crm.object_type o ON o.rel = a.object_rel
     WHERE EXISTS (SELECT 1 FROM crm.approval_process_field u
                    WHERE u.process_id = a.id AND u.used_rel = p_object AND u.used_column = p_column);

    SELECT v_blockers || coalesce(array_agg(format('activity type "%s" uses it', k.label) ORDER BY lower(k.label)), '{}')
      INTO v_blockers
      FROM crm.activity_kind k
     WHERE k.object_rel = p_object AND p_column = ANY (crm.activity_kind_fields(k));

    SELECT v_blockers || coalesce(array_agg(format('flow "%s" uses it', s.label) ORDER BY lower(s.label)), '{}')
      INTO v_blockers
      FROM crm.flow_subscription s
     WHERE (s.object_rel = p_object AND p_column = ANY (s.watched_fields || s.sent_fields))
        OR EXISTS (SELECT 1
                     FROM crm.field_paths(p_object, p_column) p,
                          jsonb_array_elements(s.condition -> 'conditions') AS e (c)
                    WHERE p.view_rel = s.object_rel
                      AND crm.path_matches(e.c ->> 'field', p.exact, p.prefix));

    IF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND sharing = 'private') THEN
        v_blockers := v_blockers || 'records of other users are private, and that needs an owner'::text;
    ELSIF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type
                    WHERE rel = p_object AND (sharing = 'related' OR record_visibility OR NOT manager_access)) THEN
        v_blockers := v_blockers || 'access to records of other users is limited, and that needs an owner'::text;
    END IF;
    IF p_column = 'visibility' AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND record_visibility) THEN
        v_blockers := v_blockers || 'it limits who sees each record: turn record visibility off first'::text;
    END IF;
    RETURN v_blockers;
END;
$$;

CREATE OR REPLACE FUNCTION crm.attribute_users(p_code text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(u.name ORDER BY u.name), '{}')
      FROM (SELECT format('price rule "%s"', label) AS name, crm.json_words(jsonb_build_array(condition, value, counts)) AS body FROM crm.price_rule
            UNION ALL SELECT format('configuration rule "%s"', label), crm.json_words(jsonb_build_array(condition, counts, action)) FROM crm.config_rule
            UNION ALL SELECT format('price procedure "%s"', label), crm.json_words(jsonb_build_array(condition, steps)) FROM crm.price_procedure
            UNION ALL SELECT format('validation rule "%s"', label), crm.json_words(condition) FROM crm.validation_rule
            UNION ALL SELECT format('flow "%s"', label), crm.json_words(condition) FROM crm.flow_subscription
            UNION ALL SELECT format('approval process "%s"', label), crm.json_words(jsonb_build_array(condition, levels)) FROM crm.approval_process
            UNION ALL SELECT format('formula field "%s"', f.label), x.expression
                        FROM crm.formula x JOIN crm.field f ON f.object_rel = x.object_rel AND f.column_name = x.column_name
            UNION ALL SELECT CASE WHEN v.owner_id IS NULL THEN format('list view "%s"', v.label) ELSE 'a personal list view' END,
                             crm.json_words(to_jsonb(v) - 'label') FROM crm.list_view v) u
     WHERE u.body ~ ('\mattr\.' || p_code || '\M')
$$;

CREATE TRIGGER names_attributes BEFORE INSERT OR UPDATE OF condition ON crm.flow_subscription
    FOR EACH ROW WHEN (NEW.condition IS NOT NULL) EXECUTE FUNCTION crm.tg_names_attributes();

-- ---------------------------------------------------------------------------
-- Страница «Flowman» — в приложении Setup, если его не переделали под себя.
-- ---------------------------------------------------------------------------

UPDATE crm.app SET tabs = tabs || '[{"type": "page", "name": "flowman"}]'
 WHERE label = 'Setup' AND audience = 'admins' AND jsonb_array_length(tabs) < 40 AND tabs @> '[{"type": "page", "name": "billing_settings"}]';
