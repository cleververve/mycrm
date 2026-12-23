-- 0047_approvals.sql
-- Согласование записей (MC-33, docs/approvals.md): процессы и уровни объекта, запросы и решения. Условия проверяет и
-- решения принимает сервер (server/src/approvals.rs). Здесь же — скидка квоты, на которую процессы смотрят.

CREATE TABLE crm.approval_process (
    id          uuid     PRIMARY KEY DEFAULT gen_random_uuid(),
    object_rel  regclass NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    label       text     NOT NULL
        CONSTRAINT approval_process_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    -- Действует первый по порядку, чьё условие подходит.
    position    integer  NOT NULL,
    is_active   boolean  NOT NULL DEFAULT false,
    condition   jsonb    NOT NULL DEFAULT '{"conditions": []}'
        CONSTRAINT approval_process_condition_check CHECK (jsonb_typeof(condition -> 'conditions') = 'array'),
    -- [{"id", "label", "condition", "watch", "approver", "everyone"}, …] по порядку.
    levels      jsonb    NOT NULL
        CONSTRAINT approval_process_levels_check CHECK (jsonb_typeof(levels) = 'array' AND jsonb_array_length(levels) > 0),
    -- {"submit" | "approve" | "reject" | "withdraw": {поле: значение}}
    updates     jsonb    NOT NULL DEFAULT '{}'
        CONSTRAINT approval_process_updates_check CHECK (jsonb_typeof(updates) = 'object'),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm.approval_process IS 'Процессы согласования объекта; ведёт администратор, исполняет сервер.';

CREATE UNIQUE INDEX approval_process_label_key ON crm.approval_process (object_rel, lower(label));

-- Поля, которые процесс называет: их не удалить.
CREATE TABLE crm.approval_process_field (
    process_id  uuid     NOT NULL REFERENCES crm.approval_process (id) ON DELETE CASCADE,
    used_rel    regclass NOT NULL,
    used_column text     NOT NULL,
    PRIMARY KEY (process_id, used_rel, used_column),
    CONSTRAINT approval_process_field_fkey
        FOREIGN KEY (used_rel, used_column) REFERENCES crm.field (object_rel, column_name)
);

CREATE INDEX approval_process_field_used_idx ON crm.approval_process_field (used_rel, used_column);

-- Одна отправка записи. Уровни и поля — снимок процесса: правка настройки начатого не меняет.
CREATE TABLE crm.approval_request (
    id              uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    object_rel      regclass      NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    record_id       crm.record_id NOT NULL,
    process_id      uuid          REFERENCES crm.approval_process (id) ON DELETE SET NULL,
    label           text          NOT NULL,
    updates         jsonb         NOT NULL,
    -- withdrawn — запись согласовали, но потом изменили.
    status          text          NOT NULL
        CONSTRAINT approval_request_status_check CHECK (status IN ('pending', 'approved', 'rejected', 'recalled', 'withdrawn')),
    -- {путь поля: значение} — всё, на что смотрит процесс, при отправке.
    watched         jsonb         NOT NULL,
    submitted_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    submitted_date  timestamptz   NOT NULL DEFAULT clock_timestamp(),
    comment         text,
    finished_by_id  crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    finished_date   timestamptz,
    finish_comment  text
);

COMMENT ON TABLE crm.approval_request IS 'Запросы согласования записей.';

-- Действующий запрос у записи один: на рассмотрении или согласованный.
CREATE UNIQUE INDEX approval_request_current_key ON crm.approval_request (record_id) WHERE status IN ('pending', 'approved');
CREATE INDEX approval_request_record_idx ON crm.approval_request (record_id, submitted_date);

CREATE TABLE crm.approval_level (
    request_id uuid    NOT NULL REFERENCES crm.approval_request (id) ON DELETE CASCADE,
    number     integer NOT NULL,
    -- Id уровня в процессе: по нему его узнают при повторной отправке.
    level_key  text    NOT NULL,
    label      text    NOT NULL,
    everyone   boolean NOT NULL DEFAULT false,
    -- skipped — согласован в прошлый раз, и его поля с тех пор те же.
    status     text    NOT NULL
        CONSTRAINT approval_level_status_check CHECK (status IN ('waiting', 'pending', 'approved', 'rejected', 'skipped')),
    watched    jsonb   NOT NULL,
    -- Кто решает. Удалили окончательно — не решает никто, пока уровень не передадут.
    user_id    crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    role_id    crm.record_id REFERENCES crm.role (id) ON DELETE SET NULL,
    group_id   crm.record_id REFERENCES crm.user_group (id) ON DELETE SET NULL,
    PRIMARY KEY (request_id, number),
    CONSTRAINT approval_level_approver_check CHECK (num_nonnulls(user_id, role_id, group_id) <= 1)
);

COMMENT ON TABLE crm.approval_level IS 'Уровни запроса согласования: кто и на что смотрит.';

CREATE INDEX approval_level_user_idx  ON crm.approval_level (user_id)  WHERE status = 'pending' AND user_id IS NOT NULL;
CREATE INDEX approval_level_role_idx  ON crm.approval_level (role_id)  WHERE status = 'pending' AND role_id IS NOT NULL;
CREATE INDEX approval_level_group_idx ON crm.approval_level (group_id) WHERE status = 'pending' AND group_id IS NOT NULL;

CREATE TABLE crm.approval_decision (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id   uuid    NOT NULL,
    number       integer NOT NULL,
    user_id      crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    approved     boolean NOT NULL,
    comment      text,
    decided_date timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (request_id, number) REFERENCES crm.approval_level (request_id, number) ON DELETE CASCADE
);

CREATE UNIQUE INDEX approval_decision_key ON crm.approval_decision (request_id, number, user_id);

COMMENT ON TABLE crm.approval_decision IS 'Решения согласующих.';

-- ---------------------------------------------------------------------------
-- Кто решает.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.can_sign_in(p_user text) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.app_user
                    WHERE id = p_user AND is_active AND NOT is_deleted AND id <> crm.system_user_id())
$$;

-- Все, кто вправе решать на уровне сейчас. Отправитель себе не согласует.
CREATE FUNCTION crm.approver_ids(p_user text, p_role text, p_group text, p_submitter text) RETURNS SETOF text
LANGUAGE sql STABLE AS $$
    SELECT DISTINCT x.id::text
      FROM (SELECT p_user AS id
            UNION ALL
            SELECT u.id FROM crm.app_user u JOIN crm.role r ON r.id = p_role AND NOT r.is_deleted
             WHERE u.role_id = p_role OR u.id IN (SELECT ur.user_id FROM crm.user_role ur WHERE ur.role_id = p_role)
            UNION ALL
            SELECT g FROM crm.group_user_ids(p_group) g WHERE p_group IS NOT NULL) x
     WHERE x.id IS DISTINCT FROM p_submitter AND crm.can_sign_in(x.id)
$$;

-- Ближайший вверх руководитель, который может войти.
CREATE FUNCTION crm.manager_of(p_user text) RETURNS text
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE up (id, n) AS (
        SELECT manager_id, 1 FROM crm.app_user WHERE id = p_user
        UNION ALL
        SELECT u.manager_id, up.n + 1 FROM up JOIN crm.app_user u ON u.id = up.id)
    SELECT id::text FROM up WHERE id IS NOT NULL AND crm.can_sign_in(id) ORDER BY n LIMIT 1
$$;

-- Уровни, которые ждут пользователя: названы он сам, его роль или группа. Решивший на уровне «нужны все» сюда входит.
CREATE FUNCTION crm.approval_levels_of(p_user text) RETURNS TABLE (request_id uuid, number integer)
LANGUAGE sql STABLE AS $$
    WITH me (roles) AS (SELECT ARRAY(SELECT r::text FROM crm.user_role_ids(p_user) r)),
         mine (roles, groups) AS (SELECT me.roles, ARRAY(SELECT g::text FROM crm.groups_of(ARRAY[p_user], me.roles) g) FROM me)
    SELECT l.request_id, l.number
      FROM (SELECT * FROM crm.approval_level WHERE status = 'pending' AND user_id = p_user
            UNION ALL
            SELECT * FROM crm.approval_level WHERE status = 'pending' AND role_id = ANY (ARRAY(SELECT unnest(roles) FROM mine))
            UNION ALL
            SELECT * FROM crm.approval_level WHERE status = 'pending' AND group_id = ANY (ARRAY(SELECT unnest(groups) FROM mine))) l
      JOIN crm.approval_request q ON q.id = l.request_id AND q.status = 'pending' AND q.submitted_by_id IS DISTINCT FROM p_user
$$;

-- ---------------------------------------------------------------------------
-- Поле состояния: у объекта появляется с первым процессом.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.add_approval_status(p_object regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    f crm.field;
BEGIN
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = 'approval_status';
    IF f.is_custom THEN
        RAISE EXCEPTION 'this object already has a field named approval_status: delete it first' USING HINT = 'field_exists';
    ELSIF f.object_rel IS NOT NULL THEN
        RETURN;
    END IF;
    PERFORM crm.add_field(p_object, 'approval_status', 'picklist', 'Approval Status');
    PERFORM crm.set_picklist_values(p_object, 'approval_status', ARRAY['Pending', 'Approved', 'Rejected']);
    UPDATE crm.field SET is_read_only = true WHERE object_rel = p_object AND column_name = 'approval_status';
    INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
    SELECT r.id, p_object, 'approval_status', false FROM crm.role r
        ON CONFLICT (role_id, object_rel, column_name) DO UPDATE SET can_edit = false;
END;
$$;

-- ---------------------------------------------------------------------------
-- Переопределения.
-- ---------------------------------------------------------------------------

-- 0043 + процессы согласования.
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

    SELECT v_blockers || coalesce(array_agg(format('approval process "%s" of %s uses it', a.label, o.label)
                                            ORDER BY o.label, lower(a.label)), '{}')
      INTO v_blockers
      FROM crm.approval_process a JOIN crm.object_type o ON o.rel = a.object_rel
     WHERE EXISTS (SELECT 1 FROM crm.approval_process_field u
                    WHERE u.process_id = a.id AND u.used_rel = p_object AND u.used_column = p_column);

    IF p_column = 'owner_id' AND f.references_rel = 'crm.app_user'::regclass
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND sharing = 'private') THEN
        v_blockers := v_blockers || 'records of other users are private, and that needs an owner'::text;
    END IF;
    RETURN v_blockers;
END;
$$;

-- 0030 + запросы согласования.
CREATE OR REPLACE FUNCTION crm.tg_before_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r      record;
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
        EXECUTE format('DELETE FROM %s WHERE %I = $1', r.child_rel, r.column_name) USING OLD.id;
    END LOOP;
    PERFORM crm.clear_lookups(TG_RELID, OLD.id);
    PERFORM set_config('crm.purging', v_prev, true);
    DELETE FROM crm.cascade_delete WHERE record_id = OLD.id;
    DELETE FROM crm.recently_viewed WHERE record_id = OLD.id;
    DELETE FROM crm.field_history WHERE record_id = OLD.id;
    DELETE FROM crm.record_share WHERE record_id = OLD.id;
    DELETE FROM crm.approval_request WHERE record_id = OLD.id;
    RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- Квота: насколько цены ниже прайса.
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.quote_line', 'net_discount', 'decimal', 'Discount From List (%)', p_precision => 12, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'list_amount',  'decimal', 'List Amount', p_precision => 24, p_scale => 2);
SELECT crm.add_field('crm.quote_line', 'net_amount',   'decimal', 'Net Amount',  p_precision => 24, p_scale => 2);

CREATE FUNCTION crm.tg_quote_line_net() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    -- У изменения подписки — новое количество за весь её срок; без изменений новой уступки нет.
    v_units numeric := CASE WHEN NEW.change_type = 'No change' THEN 0
                            ELSE NEW.quantity * crm.line_whole_periods(NEW.selling_model, NEW.billing_period, NEW.term,
                                     NEW.start_date, NEW.end_date, NEW.subscription_id, NEW.is_renewal) END;
BEGIN
    NEW.list_amount  := round(v_units * NEW.list_price, 2);
    NEW.net_amount   := round(v_units * NEW.unit_price, 2);
    -- Выше прайса в 100 раз и больше — значит, «скидки нет»: точное число не влезло бы в колонку.
    NEW.net_discount := CASE WHEN v_units <> 0 AND NEW.list_price > 0
                             THEN greatest(round(100 - 100 * NEW.unit_price / NEW.list_price, 2), -9999) END;
    RETURN NEW;
END;
$$;

-- По имени — после quote_line_links: тот ставит даты и модель продажи.
CREATE TRIGGER quote_line_net BEFORE INSERT OR UPDATE ON crm.quote_line
    FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_line_net();

UPDATE crm.quote_line SET sort_order = sort_order;

SELECT crm.add_rollup('crm.quote', 'list_total',   'List Total',           'crm.quote_line', 'sum', 'list_amount');
SELECT crm.add_rollup('crm.quote', 'net_total',    'Net Total',            'crm.quote_line', 'sum', 'net_amount');
SELECT crm.add_rollup('crm.quote', 'max_discount', 'Largest Discount (%)', 'crm.quote_line', 'max', 'net_discount');
SELECT crm.add_field('crm.quote', 'average_discount', 'decimal', 'Average Discount (%)', p_precision => 12, p_scale => 2);

CREATE FUNCTION crm.tg_quote_discount() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.average_discount := CASE WHEN NEW.list_total > 0
                                 THEN greatest(round(100 - 100 * NEW.net_total / NEW.list_total, 2), -9999) END;
    RETURN NEW;
END;
$$;

CREATE TRIGGER quote_discount BEFORE INSERT OR UPDATE ON crm.quote
    FOR EACH ROW EXECUTE FUNCTION crm.tg_quote_discount();

UPDATE crm.quote SET is_primary = is_primary;

UPDATE crm.field SET is_read_only = true
 WHERE (object_rel = 'crm.quote_line'::regclass AND column_name IN ('net_discount', 'list_amount', 'net_amount'))
    OR (object_rel = 'crm.quote'::regclass AND column_name = 'average_discount');

-- Их видит тот, кто видит чистую цену строки.
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT p.role_id, f.object_rel, f.column_name, false
  FROM crm.field_permission p CROSS JOIN crm.field f
 WHERE p.object_rel = 'crm.quote_line'::regclass AND p.column_name = 'unit_price'
   AND ((f.object_rel = 'crm.quote_line'::regclass AND f.column_name IN ('net_discount', 'list_amount', 'net_amount'))
        OR (f.object_rel = 'crm.quote'::regclass
            AND f.column_name IN ('list_total', 'net_total', 'max_discount', 'average_discount')))
ON CONFLICT DO NOTHING;

SELECT crm.add_approval_status('crm.quote');

-- Заготовка: администратор меняет уровни и включает.
INSERT INTO crm.approval_process (object_rel, label, position, levels) VALUES
    ('crm.quote', 'Quote discount', 1,
     '[{"id": "manager", "label": "Manager", "approver": {"kind": "manager"}, "everyone": false, "watch": ["max_discount"],
        "condition": {"conditions": [{"field": "average_discount", "op": "gt", "value": "10"}]}}]');
INSERT INTO crm.approval_process_field (process_id, used_rel, used_column)
SELECT p.id, 'crm.quote'::regclass, c FROM crm.approval_process p, unnest(ARRAY['average_discount', 'max_discount']) c;

-- Без включённых процессов правило молчит.
INSERT INTO crm.validation_rule (object_rel, label, is_active, condition, message, error_field) VALUES
    ('crm.quote', 'A quote that needs approval cannot be sent', true,
     '{"logic": "and", "conditions": [
         {"field": "status", "op": "changed"},
         {"field": "status", "op": "not_in", "value": ["Draft", "Rejected"]},
         {"field": "$record", "op": "needs_approval"}]}',
     'This quote needs approval: submit it before you send it.', 'status');
