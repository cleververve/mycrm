-- 0072_action_plans.sql
-- Планы действий (MC-45, docs/action-plans.md): шаблоны задач, начатые планы и их шаги. Какие задачи пора создать и на
-- какой день, решают функции этого файла; создаёт их сервер (server/src/action_plans.rs) обычным путём сохранения.

CREATE TABLE crm.action_plan_template (
    id            uuid     PRIMARY KEY DEFAULT gen_random_uuid(),
    object_rel    regclass NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    label         text     NOT NULL
        CONSTRAINT action_plan_template_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    description   text     CONSTRAINT action_plan_template_description_check CHECK (char_length(description) <= 1000),
    is_active     boolean  NOT NULL DEFAULT false,
    skip_weekends boolean  NOT NULL DEFAULT false,
    -- [{"id", "subject", "description", "priority", "after", "days", "days_from", "assignee", "required", "repeat", "series"}, …];
    -- series ставит сервер: задача, вместе с которой эта повторяется (у повторяющейся — она сама).
    tasks         jsonb    NOT NULL
        CONSTRAINT action_plan_template_tasks_check CHECK (jsonb_typeof(tasks) = 'array' AND jsonb_array_length(tasks) > 0),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm.action_plan_template IS 'Шаблоны планов действий объекта; ведёт администратор.';

CREATE UNIQUE INDEX action_plan_template_label_key ON crm.action_plan_template (object_rel, lower(label));
CREATE INDEX action_plan_template_modified_by_idx ON crm.action_plan_template (last_modified_by_id);

-- Начатый план хранит снимок шаблона: дальнейшие правки шаблона его не меняют.
CREATE TABLE crm.action_plan (
    id            uuid     PRIMARY KEY DEFAULT gen_random_uuid(),
    object_rel    regclass NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    record_id     crm.record_id NOT NULL,
    template_id   uuid     REFERENCES crm.action_plan_template (id) ON DELETE SET NULL,
    label         text     NOT NULL,
    skip_weekends boolean  NOT NULL,
    tasks         jsonb    NOT NULL,
    status        text     NOT NULL DEFAULT 'active'
        CONSTRAINT action_plan_status_check CHECK (status IN ('active', 'completed', 'stopped')),
    start_date    date     NOT NULL,
    -- Кто начал: ему достаются задачи, которым не нашлось исполнителя.
    owner_id      crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    -- В каком поясе у плана наступает новый день.
    time_zone     text     NOT NULL,
    -- День, в который пора создать следующее повторение; по нему сервер находит планы, до которых дошла очередь.
    next_check    date,
    -- Проверка не удалась или запись в корзине: раньше этого сервер к плану не возвращается.
    retry_after   timestamptz,
    created_date  timestamptz NOT NULL DEFAULT now(),
    finished_date timestamptz,
    CONSTRAINT action_plan_finished_check CHECK ((status = 'active') = (finished_date IS NULL))
);

COMMENT ON TABLE crm.action_plan IS 'Планы действий, начатые у записей.';

CREATE INDEX action_plan_record_idx ON crm.action_plan (record_id);
CREATE INDEX action_plan_object_idx ON crm.action_plan (object_rel);
CREATE INDEX action_plan_template_idx ON crm.action_plan (template_id);
CREATE INDEX action_plan_owner_idx ON crm.action_plan (owner_id);
CREATE INDEX action_plan_check_idx ON crm.action_plan (next_check) WHERE status = 'active';

CREATE TABLE crm.action_plan_step (
    plan_id   uuid    NOT NULL REFERENCES crm.action_plan (id) ON DELETE CASCADE,
    task      text    NOT NULL,
    -- Номер повторения с единицы; у задачи вне повторений — ноль.
    number    integer NOT NULL,
    -- Созданная запись. Без FK: окончательно удалённая задача — пропущенный шаг, а не исчезнувший.
    record_id crm.record_id UNIQUE,
    -- День по правилу повторения; срок мог сдвинуться с него с выходного.
    occurs_on date    NOT NULL,
    due_date  date    NOT NULL,
    state     text    NOT NULL
        CONSTRAINT action_plan_step_state_check CHECK (state IN ('open', 'done', 'skipped', 'failed')),
    done_on   date,
    -- Почему задачу не создать: для всех, кто видит план, и подробно — для администратора.
    error     text,
    detail    text,
    PRIMARY KEY (plan_id, task, number),
    CONSTRAINT action_plan_step_done_check CHECK ((state IN ('done', 'skipped')) = (done_on IS NOT NULL)),
    CONSTRAINT action_plan_step_record_check CHECK (CASE state WHEN 'failed' THEN record_id IS NULL WHEN 'skipped' THEN true ELSE record_id IS NOT NULL END),
    CONSTRAINT action_plan_step_error_check CHECK ((state = 'failed') = (error IS NOT NULL) AND (detail IS NULL OR state = 'failed'))
);

COMMENT ON TABLE crm.action_plan_step IS 'Задачи, которые план уже создал или не смог создать.';

CREATE INDEX action_plan_step_open_idx ON crm.action_plan_step (record_id) WHERE state = 'open';

-- ---------------------------------------------------------------------------
-- Даты
-- ---------------------------------------------------------------------------

-- День через p_days от p_from. С p_skip считаются только рабочие дни, а выходной переходит на понедельник.
CREATE FUNCTION crm.plan_day(p_from date, p_days integer, p_skip boolean) RETURNS date
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE
        WHEN NOT p_skip THEN p_from + p_days
        WHEN p_days = 0 THEN p_from + greatest(8 - extract(isodow FROM p_from)::integer, 0) * (extract(isodow FROM p_from) > 5)::integer
        ELSE (SELECT p_from + d
                FROM generate_series(1, p_days / 5 * 7 + 9) d
               WHERE extract(isodow FROM p_from + d) < 6
               ORDER BY d OFFSET p_days - 1 LIMIT 1)
    END
$$;

-- День правила в этом месяце: число, последний день или N-й день недели.
CREATE FUNCTION crm.repeat_in_month(p_repeat jsonb, p_month date) RETURNS date
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE
        WHEN p_repeat ? 'nth' AND p_repeat ->> 'nth' = 'last' THEN
            m.last_day - (extract(isodow FROM m.last_day)::integer - (p_repeat ->> 'weekday')::integer + 7) % 7
        WHEN p_repeat ? 'nth' THEN
            m.first_day + ((p_repeat ->> 'weekday')::integer - extract(isodow FROM m.first_day)::integer + 7) % 7
                        + 7 * ((p_repeat ->> 'nth')::integer - 1)
        WHEN p_repeat ->> 'day' = 'last' THEN m.last_day
        ELSE least(m.first_day + (p_repeat ->> 'day')::integer - 1, m.last_day)
    END
      FROM (SELECT date_trunc('month', p_month)::date AS first_day,
                   (date_trunc('month', p_month) + interval '1 month - 1 day')::date AS last_day) m
$$;

-- Ближайший день правила позже p_after. p_anchor — первый раз: от него считаются «каждые N».
CREATE FUNCTION crm.repeat_next(p_repeat jsonb, p_anchor date, p_after date) RETURNS date
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
    v_every integer := (p_repeat ->> 'every')::integer;
    v_from  date    := greatest(p_after + 1, p_anchor);
    v_month date;
    v_day   date;
BEGIN
    CASE p_repeat ->> 'unit'
    WHEN 'day' THEN
        RETURN p_anchor + ((v_from - p_anchor + v_every - 1) / v_every) * v_every;
    WHEN 'week' THEN
        RETURN (SELECT d::date
                  FROM generate_series(v_from, v_from + 7 * v_every + 6, interval '1 day') d
                 WHERE p_repeat -> 'weekdays' @> to_jsonb(extract(isodow FROM d)::integer)
                   AND (date_trunc('week', d)::date - date_trunc('week', p_anchor)::date) / 7 % v_every = 0
                 ORDER BY d LIMIT 1);
    WHEN 'month' THEN
        v_month := date_trunc('month', p_anchor);
        -- Сразу к месяцу, с которого ищем: у давнего плана их много.
        v_month := v_month + make_interval(months => ((extract(year FROM v_from) - extract(year FROM v_month)) * 12
                                                    + extract(month FROM v_from) - extract(month FROM v_month))::integer / v_every * v_every);
        LOOP
            v_day := crm.repeat_in_month(p_repeat, v_month);
            IF v_day >= v_from THEN
                RETURN v_day;
            END IF;
            v_month := v_month + make_interval(months => v_every);
        END LOOP;
    ELSE
        RAISE EXCEPTION 'unknown repeat unit %', p_repeat ->> 'unit';
    END CASE;
END;
$$;

-- Первый раз: ближайший подходящий день не раньше p_from. «Каждые N» считаются уже от него.
CREATE FUNCTION crm.repeat_first(p_repeat jsonb, p_from date) RETURNS date
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE WHEN p_repeat ->> 'unit' IN ('day', 'completion') THEN p_from
                ELSE crm.repeat_next(p_repeat || '{"every": 1}', p_from, p_from - 1) END
$$;

-- Первые даты задачи, если её отсчёт начинается p_base: для предпросмотра.
CREATE FUNCTION crm.plan_dates(p_repeat jsonb, p_base date, p_days integer, p_skip boolean, p_today date) RETURNS date[]
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    v_first date;
    v_day   date;
    v_dates date[];
BEGIN
    v_day := crm.plan_day(p_base, p_days, p_skip);
    IF p_repeat IS NULL OR p_repeat = 'null' THEN
        RETURN ARRAY[v_day];
    END IF;
    v_first := crm.repeat_first(p_repeat, v_day);
    IF p_repeat ->> 'unit' = 'completion' THEN
        RETURN ARRAY[crm.plan_day(greatest(v_first, p_today), 0, p_skip)];
    END IF;
    v_day := crm.repeat_next(p_repeat, v_first, greatest(v_first, p_today) - 1);
    v_dates := ARRAY[crm.plan_day(v_day, 0, p_skip)];
    WHILE cardinality(v_dates) < least(3, coalesce((p_repeat ->> 'count')::integer, 3)) LOOP
        v_day := crm.repeat_next(p_repeat, v_first, v_day);
        IF crm.plan_day(v_day, 0, p_skip) > v_dates[cardinality(v_dates)] THEN
            v_dates := v_dates || crm.plan_day(v_day, 0, p_skip);
        END IF;
    END LOOP;
    RETURN v_dates;
END;
$$;

-- ---------------------------------------------------------------------------
-- Ход плана
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.plan_tasks(p_tasks jsonb)
RETURNS TABLE (id text, place integer, after text[], days integer, days_from text, repeat jsonb, series text, required boolean, body jsonb)
LANGUAGE sql IMMUTABLE AS $$
    SELECT t ->> 'id', n::integer, ARRAY(SELECT jsonb_array_elements_text(t -> 'after')), (t ->> 'days')::integer, t ->> 'days_from',
           nullif(t -> 'repeat', 'null'), t ->> 'series', (t ->> 'required')::boolean, t
      FROM jsonb_array_elements(p_tasks) WITH ORDINALITY AS x (t, n)
$$;

CREATE FUNCTION crm.plan_today(p crm.action_plan) RETURNS date
LANGUAGE sql STABLE AS $$
    SELECT (now() AT TIME ZONE p.time_zone)::date
$$;

-- Приводит шаги к нынешнему состоянию их задач. Удалённая задача — пропущенный шаг.
CREATE FUNCTION crm.sync_plan(p crm.action_plan) RETURNS void
LANGUAGE sql AS $$
    UPDATE crm.action_plan_step s
       SET state = x.state,
           done_on = CASE WHEN x.state = 'open' THEN NULL
                          WHEN x.state = s.state THEN s.done_on
                          WHEN x.state = 'done' THEN coalesce((x.completed_at AT TIME ZONE p.time_zone)::date, crm.plan_today(p))
                          ELSE crm.plan_today(p) END
      FROM (SELECT o.task, o.number, t.completed_at,
                   CASE WHEN t.id IS NULL OR t.is_deleted THEN 'skipped' WHEN t.is_closed THEN 'done' ELSE 'open' END AS state
              FROM crm.action_plan_step o LEFT JOIN crm.task t ON t.id = o.record_id
             WHERE o.plan_id = p.id AND o.state <> 'failed') x
     WHERE s.plan_id = p.id AND s.task = x.task AND s.number = x.number AND s.state <> x.state
$$;

-- Какие задачи пора создать. Уже созданное и неудавшееся — в crm.action_plan_step.
CREATE FUNCTION crm.plan_ready(p crm.action_plan) RETURNS TABLE (task text, number integer, occurs_on date, due_date date)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_today date := crm.plan_today(p);
    t       record;
    r       record;
    v_last  crm.action_plan_step;
    v_first date;
    v_day   date;
    v_done  date;
    v_series jsonb := (SELECT jsonb_object_agg(x.id, x.series) FROM crm.plan_tasks(p.tasks) x);
    v_alone text[];
    v_along text[];
BEGIN
    FOR t IN SELECT * FROM crm.plan_tasks(p.tasks) x ORDER BY x.place LOOP
        IF t.repeat IS NOT NULL THEN
            SELECT s.* INTO v_last FROM crm.action_plan_step s
             WHERE s.plan_id = p.id AND s.task = t.id ORDER BY s.number DESC LIMIT 1;
            IF v_last.plan_id IS NOT NULL THEN
                CONTINUE WHEN v_last.number >= (t.repeat ->> 'count')::integer;
                IF t.repeat ->> 'unit' = 'completion' THEN
                    CONTINUE WHEN v_last.done_on IS NULL;
                    v_day := greatest(v_last.done_on + (t.repeat ->> 'every')::integer, v_today);
                ELSE
                    -- Невыполненная и неудавшаяся держат серию только до своего срока.
                    CONTINUE WHEN v_last.done_on IS NULL AND v_last.due_date >= v_today;
                    SELECT s.occurs_on INTO STRICT v_first FROM crm.action_plan_step s
                     WHERE s.plan_id = p.id AND s.task = t.id AND s.number = 1;
                    v_day := crm.repeat_next(t.repeat, v_first, greatest(v_last.occurs_on, v_today - 1));
                    -- Суббота и воскресенье, перенесённые на понедельник, — один раз, а не три.
                    WHILE crm.plan_day(v_day, 0, p.skip_weekends) <= v_last.due_date LOOP
                        v_day := crm.repeat_next(t.repeat, v_first, v_day);
                    END LOOP;
                END IF;
                RETURN QUERY SELECT t.id, v_last.number + 1, v_day, crm.plan_day(v_day, 0, p.skip_weekends);
                CONTINUE;
            END IF;
        END IF;
        -- Предшественники завершены: из того же повторения — в нём, остальные — единожды.
        v_alone := ARRAY(SELECT a FROM unnest(t.after) a WHERE v_series ->> a IS NULL);
        v_along := ARRAY(SELECT a FROM unnest(t.after) a WHERE v_series ->> a IS NOT NULL);
        CONTINUE WHEN EXISTS (
            SELECT 1 FROM unnest(v_alone) a WHERE NOT EXISTS (
                SELECT 1 FROM crm.action_plan_step b WHERE b.plan_id = p.id AND b.task = a AND b.number = 0 AND b.done_on IS NOT NULL));
        -- Повторения, в которых задача ещё не создана; у задачи вне повторения и у самой повторяющейся — одно, нулевое.
        FOR r IN
            SELECT s.number, s.due_date FROM crm.action_plan_step s
             WHERE t.series <> t.id AND s.plan_id = p.id AND s.task = t.series
               AND NOT EXISTS (SELECT 1 FROM crm.action_plan_step o WHERE o.plan_id = p.id AND o.task = t.id AND o.number = s.number)
               AND NOT EXISTS (
                    SELECT 1 FROM unnest(v_along) a WHERE NOT EXISTS (
                        SELECT 1 FROM crm.action_plan_step b
                         WHERE b.plan_id = p.id AND b.task = a AND b.number = s.number AND b.done_on IS NOT NULL))
            UNION ALL
            SELECT 0, p.start_date
             WHERE (t.series IS NULL OR t.series = t.id)
               AND NOT EXISTS (SELECT 1 FROM crm.action_plan_step o WHERE o.plan_id = p.id AND o.task = t.id)
             ORDER BY 1
        LOOP
            SELECT max(s.done_on) INTO v_done FROM crm.action_plan_step s
             WHERE s.plan_id = p.id AND (s.task = ANY (v_alone) AND s.number = 0 OR s.task = ANY (v_along) AND s.number = r.number);
            v_day := crm.plan_day(CASE WHEN t.days_from = 'previous' THEN coalesce(v_done, r.due_date) ELSE r.due_date END,
                                  t.days, p.skip_weekends);
            IF t.repeat IS NOT NULL THEN
                v_day := crm.repeat_first(t.repeat, v_day);
                IF t.repeat ->> 'unit' = 'completion' THEN
                    v_day := greatest(v_day, v_today);
                ELSE
                    v_day := crm.repeat_next(t.repeat, v_day, greatest(v_day, v_today) - 1);
                END IF;
                RETURN QUERY SELECT t.id, 1, v_day, crm.plan_day(v_day, 0, p.skip_weekends);
            ELSE
                IF cardinality(t.after) > 0 THEN
                    v_day := greatest(v_day, crm.plan_day(v_today, 0, p.skip_weekends));
                END IF;
                RETURN QUERY SELECT t.id, r.number, v_day, v_day;
            END IF;
        END LOOP;
    END LOOP;
END;
$$;

-- Все задачи завершены, а повторения исчерпаны. Бесконечное повторение не кончается: план останавливает человек.
CREATE FUNCTION crm.plan_is_done(p crm.action_plan) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT NOT EXISTS (
        SELECT 1 FROM crm.plan_tasks(p.tasks) t LEFT JOIN crm.plan_tasks(p.tasks) root ON root.id = t.series
         WHERE (SELECT count(s.done_on) FROM crm.action_plan_step s WHERE s.plan_id = p.id AND s.task = t.id)
               IS DISTINCT FROM CASE WHEN t.series IS NULL THEN 1 ELSE (root.repeat ->> 'count')::bigint END)
$$;

-- Состояние плана и день, когда его пора проверить. Остановленный остаётся остановленным.
CREATE FUNCTION crm.settle_plan(p_plan uuid) RETURNS void
LANGUAGE sql AS $$
    UPDATE crm.action_plan p
       SET status = CASE WHEN x.done THEN 'completed' ELSE 'active' END,
           retry_after = NULL,
           finished_date = CASE WHEN x.done THEN coalesce(p.finished_date, now()) END,
           next_check = (SELECT min(s.due_date) + 1 FROM crm.action_plan_step s JOIN crm.plan_tasks(p.tasks) t ON t.id = s.task
                          WHERE s.plan_id = p.id AND s.state IN ('open', 'failed') AND t.repeat ->> 'unit' <> 'completion'
                            AND s.number < coalesce((t.repeat ->> 'count')::integer, s.number + 1)
                            AND NOT EXISTS (SELECT 1 FROM crm.action_plan_step l
                                             WHERE l.plan_id = p.id AND l.task = s.task AND l.number > s.number))
      FROM (SELECT o.id, crm.plan_is_done(o) AS done FROM crm.action_plan o WHERE o.id = p_plan) x
     WHERE p.id = x.id AND p.status <> 'stopped'
$$;

-- Обязательную задачу идущего плана выполняют, а не удаляют.
CREATE FUNCTION crm.tg_task_in_plan() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_label text;
BEGIN
    SELECT p.label INTO v_label
      FROM crm.action_plan_step s
      JOIN crm.action_plan p ON p.id = s.plan_id AND p.status = 'active'
      JOIN crm.plan_tasks(p.tasks) t ON t.id = s.task AND t.required
     WHERE s.record_id = NEW.id AND s.state = 'open';
    IF FOUND THEN
        RAISE EXCEPTION 'the action plan "%" requires this task: complete it or stop the plan', v_label
            USING HINT = 'required_by_plan';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER task_in_plan BEFORE UPDATE ON crm.task
    FOR EACH ROW WHEN (NEW.is_deleted AND NOT OLD.is_deleted) EXECUTE FUNCTION crm.tg_task_in_plan();

-- 0051 и планы записи.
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
    RETURN OLD;
END;
$$;
