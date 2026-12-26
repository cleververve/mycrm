-- 0088_flow_events.sql
-- События записей запускают флоу (MC-64, docs/flows.md): подписки объекта и доставки. Событие пишет триггер базы в той же
-- транзакции, что и изменение записи; отправляет доставки сервер (server/src/flow_worker.rs).

CREATE TABLE crm.flow_subscription (
    id                  uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    object_rel          regclass      NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    label               text          NOT NULL
        CONSTRAINT flow_subscription_label_check CHECK (btrim(label) <> '' AND char_length(label) <= 80),
    is_active           boolean       NOT NULL,
    events              text[]        NOT NULL
        CONSTRAINT flow_subscription_events_check
        CHECK (cardinality(events) > 0 AND events <@ '{created,changed,deleted,restored}'::text[]),
    watched_fields      text[]        NOT NULL,
    sent_fields         text[]        NOT NULL,
    ignored_user_id     crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    url                 text          NOT NULL,
    secret              text          NOT NULL,
    -- Flowman просил подождать (429, 425): предел у него на адрес, поэтому ждут все доставки подписки.
    paused_until        timestamptz,
    created_by_id       crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    created_date        timestamptz   NOT NULL DEFAULT now(),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz   NOT NULL DEFAULT now()
);

CREATE INDEX flow_subscription_object_idx ON crm.flow_subscription (object_rel);

COMMENT ON TABLE crm.flow_subscription IS
    'Какой флоу вызывать при событиях записей объекта; после правки — crm.set_flow_trigger. Адрес и секрет API не отдаёт.';
COMMENT ON COLUMN crm.flow_subscription.url IS 'Право на вызов флоу: не показывать и не писать в журнал.';
COMMENT ON COLUMN crm.flow_subscription.secret IS 'Секрет подписи: не показывать и не писать в журнал.';

CREATE TABLE crm.flow_delivery (
    id              uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Порядок событий одной записи: следующее её изменение ждёт конца прежней транзакции, поэтому и номер берёт позже.
    number          bigint        GENERATED ALWAYS AS IDENTITY,
    subscription_id uuid          NOT NULL REFERENCES crm.flow_subscription (id) ON DELETE CASCADE,
    object_rel      regclass      NOT NULL,
    record_id       crm.record_id NOT NULL,
    event           text
        CONSTRAINT flow_delivery_event_check CHECK (event IN ('created', 'changed', 'deleted', 'restored')),
    -- Какой запись была до своей транзакции: из этого и из её конца следует событие.
    was             text          NOT NULL
        CONSTRAINT flow_delivery_was_check CHECK (was IN ('absent', 'live', 'deleted')),
    changed         text[]        NOT NULL,
    payload         jsonb         NOT NULL,
    user_id         crm.record_id NOT NULL,
    xid             xid8          NOT NULL DEFAULT pg_current_xact_id(),
    -- skipped — отправлять нечего, строка нужна лишь следующим изменениям своей транзакции.
    status          text          NOT NULL
        CONSTRAINT flow_delivery_status_check CHECK (status IN ('pending', 'sending', 'done', 'failed', 'skipped')),
    -- Только растёт: по нему узнают, чья аренда.
    attempts        integer       NOT NULL DEFAULT 0,
    -- Первая попытка за всё время: от неё Flowman помнит ключ.
    first_try_at    timestamptz,
    -- Первая попытка этой серии: её начинает и Retry.
    series_from     timestamptz,
    next_try_at     timestamptz   NOT NULL DEFAULT now(),
    pause           interval      NOT NULL DEFAULT '5 seconds',
    leased_until    timestamptz,
    -- Почему не ушла; у done — предупреждение о настройке флоу.
    error           text,
    run_id          bigint,
    -- Записи больше нет: у неудачной доставки её данные не хранятся, и повторить её нельзя.
    record_gone     boolean       NOT NULL DEFAULT false,
    created_date    timestamptz   NOT NULL DEFAULT now(),
    finished_date   timestamptz,
    CONSTRAINT flow_delivery_skipped_check CHECK ((event IS NULL) = (status = 'skipped')),
    CONSTRAINT flow_delivery_lease_check CHECK ((leased_until IS NOT NULL) = (status = 'sending')),
    CONSTRAINT flow_delivery_finished_check CHECK ((finished_date IS NOT NULL) = (status IN ('done', 'failed')))
);

-- До какого срока пробовать: трое суток серии, но не дольше 6,5 суток от самой первой попытки. Flowman помнит ключ повтора
-- семь суток, и более поздняя попытка начала бы флоу второй раз.
CREATE FUNCTION crm.flow_give_up_at(d crm.flow_delivery) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
    SELECT least(d.series_from + interval '3 days', d.first_try_at + interval '6 days 12 hours')
$$;

COMMENT ON TABLE crm.flow_delivery IS 'События записей для подписок (crm.flow_subscription) и что стало с их отправкой.';
COMMENT ON COLUMN crm.flow_delivery.payload IS 'Значения sent_fields на конец транзакции, как в to_jsonb(запись); у deleted — до корзины.';

-- Склейка внутри транзакции и стирание вместе с записью; очередь событий одной записи.
CREATE INDEX flow_delivery_record_idx ON crm.flow_delivery (record_id, xid);
CREATE INDEX flow_delivery_turn_idx ON crm.flow_delivery (record_id, subscription_id, number) WHERE status IN ('pending', 'sending');
CREATE INDEX flow_delivery_list_idx ON crm.flow_delivery (subscription_id, number);
CREATE INDEX flow_delivery_pending_idx ON crm.flow_delivery (subscription_id, next_try_at, number) WHERE status = 'pending';
CREATE INDEX flow_delivery_sending_idx ON crm.flow_delivery (subscription_id, leased_until) WHERE status = 'sending';
CREATE INDEX flow_delivery_failed_idx ON crm.flow_delivery (subscription_id, number) WHERE status = 'failed';
CREATE INDEX flow_delivery_finished_idx ON crm.flow_delivery (subscription_id, finished_date) WHERE finished_date IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Запись события. Событие — разница между записью до транзакции и на её конец, поэтому каждая следующая правка строки в той
-- же транзакции пересчитывает прежнюю доставку, а не добавляет новую.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_flow_event() RETURNS trigger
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
              WHERE x.object_rel = TG_RELID AND x.is_active AND x.ignored_user_id IS DISTINCT FROM v_user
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

-- Ставит триггер объекту, у которого есть включённая подписка, и снимает у прочих. Снять его — дождаться всех, кто сейчас
-- пишет в таблицу, поэтому подписку сначала выключают и зовут эту функцию, и только потом удаляют.
-- Триггеры строки идут по имени, и этот — первый: _cascade_bin и сводные поля меняют ту же строку внутри себя, и событие
-- о самой правке пришло бы после событий о её последствиях.
-- Пока триггер ждёт таблицу, за ним ждут и все сохранения объекта, поэтому ждёт он не дольше пяти секунд.
CREATE FUNCTION crm.set_flow_trigger(p_object regclass) RETURNS void
LANGUAGE plpgsql SET lock_timeout = '5s' AS $$
DECLARE
    v_needed boolean;
    v_stands boolean;
BEGIN
    PERFORM 1 FROM crm.object_type WHERE rel = p_object FOR NO KEY UPDATE;
    v_needed := EXISTS (SELECT 1 FROM crm.flow_subscription WHERE object_rel = p_object AND is_active);
    v_stands := EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = p_object AND tgname = '_a_flow_event');
    IF v_needed AND NOT v_stands THEN
        EXECUTE format('CREATE TRIGGER _a_flow_event AFTER INSERT OR UPDATE ON %s '
                       'FOR EACH ROW EXECUTE FUNCTION crm.tg_flow_event()', p_object);
    ELSIF v_stands AND NOT v_needed THEN
        EXECUTE format('DROP TRIGGER _a_flow_event ON %s', p_object);
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Поле, названное подпиской, не удалить. Как в 0060, и с подписками.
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
     WHERE s.object_rel = p_object AND p_column = ANY (s.watched_fields || s.sent_fields);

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

-- ---------------------------------------------------------------------------
-- Окончательное удаление: как в 0072, и законченные доставки записи стираются — в них её данные.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_before_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r      record;
    v_id   text;
    v_prev text := coalesce(current_setting('crm.purging', true), '');
BEGIN
    IF NOT OLD.is_deleted THEN
        RAISE EXCEPTION 'record % is not in the recycle bin', OLD.id
            USING HINT = 'Use crm.delete_record(id) to move it to the recycle bin, then crm.purge_record(id)';
    END IF;
    PERFORM set_config('crm.purging', concat_ws(',', nullif(v_prev, ''), OLD.id), true);
    FOR r IN SELECT child_rel, column_name
               FROM crm.relationship
              WHERE parent_rel = TG_RELID AND type = 'masterdetail'
    LOOP
        -- Дочерние записи уже в корзине вместе с главной. Первая команда —
        -- страховка для записи, созданной параллельно с удалением главной.
        EXECUTE format('UPDATE %s SET is_deleted = true WHERE %I = $1 AND NOT is_deleted',
                       r.child_rel, r.column_name) USING OLD.id;
        FOR v_id IN EXECUTE format('SELECT id::text FROM %s WHERE %I = $1 ORDER BY id', r.child_rel, r.column_name) USING OLD.id LOOP
            EXECUTE format('DELETE FROM %s WHERE id = $1', r.child_rel) USING v_id;
        END LOOP;
    END LOOP;
    PERFORM crm.clear_lookups(TG_RELID, OLD.id);
    PERFORM set_config('crm.purging', v_prev, true);
    DELETE FROM crm.cascade_delete WHERE record_id = OLD.id;
    DELETE FROM crm.recently_viewed WHERE record_id = OLD.id;
    DELETE FROM crm.field_history WHERE record_id = OLD.id;
    DELETE FROM crm.record_share WHERE record_id = OLD.id;
    DELETE FROM crm.approval_request WHERE record_id = OLD.id;
    DELETE FROM crm.action_plan WHERE record_id = OLD.id;
    -- Ждущие остаются: флоу ещё не знает о последних событиях записи. Отметка — первой и у всех: она дожидается тех, кто
    -- сейчас пишет исход или возвращает доставку в очередь.
    UPDATE crm.flow_delivery SET record_gone = true WHERE record_id = OLD.id;
    DELETE FROM crm.flow_delivery WHERE record_id = OLD.id AND status NOT IN ('pending', 'sending');
    RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- Что уйдёт вместе с объектом: как в 0017, и flows — подписки.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.object_usage(p_object regclass) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_blockers text[] := crm.object_blockers(p_object);
    v_name     text;
    v_records  bigint;
    v_deleted  bigint;
BEGIN
    SELECT relname INTO STRICT v_name FROM pg_class WHERE oid = p_object;
    EXECUTE format('SELECT count(*) FILTER (WHERE NOT is_deleted), count(*) FILTER (WHERE is_deleted) FROM %s',
                   p_object)
       INTO v_records, v_deleted;
    RETURN jsonb_build_object(
        'records', v_records,
        'deleted_records', v_deleted,
        'blockers', to_jsonb(v_blockers),
        'fields', (SELECT count(*) FROM crm.field WHERE object_rel = p_object AND NOT is_system),
        'views', (SELECT count(*) FROM crm.list_view WHERE object_rel = p_object),
        'triggers', (SELECT count(*) FROM crm.record_trigger WHERE object_rel = p_object),
        'flows', (SELECT count(*) FROM crm.flow_subscription WHERE object_rel = p_object),
        'roles', (SELECT count(*) FROM crm.object_permission WHERE object_rel = p_object),
        'layout', EXISTS (SELECT 1 FROM crm.record_layout WHERE object_rel = p_object),
        'mentions', (
            SELECT coalesce(jsonb_agg(jsonb_build_object(
                                'id', t.id, 'object', c.relname, 'object_label', o.label, 'label', t.label)
                                ORDER BY o.label, lower(t.label)), '[]'::jsonb)
              FROM crm.record_trigger t
              JOIN crm.object_type o ON o.rel = t.object_rel
              JOIN pg_class c ON c.oid = o.rel
             WHERE t.object_rel <> p_object AND t.source ~ ('\m' || v_name || '\M')));
END;
$$;
