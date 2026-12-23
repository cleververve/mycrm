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
CREATE INDEX approval_request_process_idx ON crm.approval_request (process_id);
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

-- Ждущих решения немного: перебираются все.
CREATE INDEX approval_level_pending_idx ON crm.approval_level (request_id) WHERE status = 'pending';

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

-- Может ли пользователь решать о записях объекта: входит в CRM, и объект ему открыт.
CREATE FUNCTION crm.can_approve(p_user text, p_object regclass) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.app_user u
                    WHERE u.id = p_user AND u.is_active AND NOT u.is_deleted AND u.id <> crm.system_user_id()
                      AND (u.is_admin OR EXISTS (SELECT 1 FROM crm.user_role_ids(u.id) r WHERE crm.role_reads(r, p_object))))
$$;

-- Все, кто вправе решать на уровне сейчас. Отправитель себе не согласует.
CREATE FUNCTION crm.approver_ids(p_user text, p_role text, p_group text, p_submitter text, p_object regclass) RETURNS SETOF text
LANGUAGE sql STABLE AS $$
    SELECT x.id
      FROM (SELECT p_user AS id
            UNION
            SELECT u.id::text FROM crm.app_user u JOIN crm.role r ON r.id = p_role AND NOT r.is_deleted
             WHERE u.role_id = p_role OR u.id IN (SELECT ur.user_id FROM crm.user_role ur WHERE ur.role_id = p_role)
            UNION
            SELECT g::text FROM crm.group_user_ids(p_group) g WHERE p_group IS NOT NULL) x
     WHERE x.id IS DISTINCT FROM p_submitter AND crm.can_approve(x.id, p_object)
$$;

-- Ближайший вверх руководитель, который может решать.
CREATE FUNCTION crm.manager_of(p_user text, p_object regclass) RETURNS text
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE up (id, n) AS (
        SELECT manager_id, 1 FROM crm.app_user WHERE id = p_user
        UNION ALL
        SELECT u.manager_id, up.n + 1 FROM up JOIN crm.app_user u ON u.id = up.id)
    SELECT id::text FROM up WHERE id IS NOT NULL AND crm.can_approve(id, p_object) ORDER BY n LIMIT 1
$$;

-- Уровни, которые ждут пользователя: названы он сам, его роль или группа. Решивший на уровне «нужны все» сюда входит.
CREATE FUNCTION crm.approval_levels_of(p_user text) RETURNS TABLE (request_id uuid, number integer, object_rel regclass, record_id text)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_roles  text[];
    v_groups text[];
BEGIN
    -- Обычный случай: никто ничего не ждёт.
    IF NOT EXISTS (SELECT 1 FROM crm.approval_level l WHERE l.status = 'pending') THEN
        RETURN;
    END IF;
    v_roles  := ARRAY(SELECT r::text FROM crm.user_role_ids(p_user) r);
    v_groups := ARRAY(SELECT g::text FROM crm.groups_of(ARRAY[p_user], v_roles) g);
    RETURN QUERY
    SELECT q.id, l.number, q.object_rel, q.record_id::text
      FROM crm.approval_level l
      JOIN crm.approval_request q ON q.id = l.request_id AND q.status = 'pending' AND q.submitted_by_id IS DISTINCT FROM p_user
     WHERE l.status = 'pending'
       AND (l.user_id = p_user OR l.role_id = ANY (v_roles) OR l.group_id = ANY (v_groups))
       AND crm.can_approve(p_user, q.object_rel);
END;
$$;

-- Кого ждёт уровень: тех, кто ещё не решил. Если решили все нынешние, а уровень открыт (последний не решивший ушёл из
-- группы), — любого из них: повторное согласие его закроет.
CREATE FUNCTION crm.approval_waits_for(p_request uuid, p_number integer) RETURNS TABLE (id text, decided boolean)
LANGUAGE sql STABLE AS $$
    WITH people AS (
        SELECT a.id, EXISTS (SELECT 1 FROM crm.approval_decision d
                              WHERE d.request_id = p_request AND d.number = p_number AND d.user_id = a.id) AS decided
          FROM crm.approval_level l
          JOIN crm.approval_request q ON q.id = l.request_id
         CROSS JOIN LATERAL crm.approver_ids(l.user_id, l.role_id, l.group_id, q.submitted_by_id, q.object_rel) AS a (id)
         WHERE l.request_id = p_request AND l.number = p_number)
    SELECT p.id, p.decided FROM people p WHERE NOT p.decided OR NOT EXISTS (SELECT 1 FROM people o WHERE NOT o.decided)
$$;

-- ---------------------------------------------------------------------------
-- Чьё согласование задевает правка записи: её самой и всех главных над ней.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.is_approved_object(p_object regclass) RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM crm.field WHERE object_rel = p_object AND column_name = 'approval_status' AND NOT is_custom)
$$;

-- Согласуют ли записи объекта или главные над ними.
CREATE FUNCTION crm.has_approvals(p_object regclass) RETURNS boolean
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE up (rel) AS (
        SELECT p_object
        UNION
        SELECT r.parent_rel FROM up JOIN crm.relationship r ON r.child_rel = up.rel AND r.type = 'masterdetail')
    SELECT EXISTS (SELECT 1 FROM up WHERE crm.is_approved_object(up.rel))
$$;

-- Сколько главных над объектом. Записи блокируются снизу вверх, от больших чисел к меньшим.
CREATE FUNCTION crm.master_depth(p_object regclass) RETURNS integer
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE up (rel, n) AS (
        SELECT p_object, 0
        UNION
        SELECT r.parent_rel, up.n + 1 FROM up JOIN crm.relationship r ON r.child_rel = up.rel AND r.type = 'masterdetail')
    SELECT max(n) FROM up
$$;

-- id — запись из p_ids, object_rel и record_id — она сама или главная над ней, вплоть до самой
-- верхней, которую согласуют.
CREATE FUNCTION crm.approval_scope(p_object regclass, p_ids text[]) RETURNS TABLE (id text, object_rel regclass, record_id text)
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r          record;
    v_children text[];
    v_masters  text[];
BEGIN
    -- И тех, кого не согласуют, но кто стоит между записью и согласуемой: блокировать надо всех по дороге, иначе правка
    -- посередине и правка внизу ждали бы друг друга.
    IF crm.has_approvals(p_object) THEN
        RETURN QUERY SELECT DISTINCT x, p_object, x FROM unnest(p_ids) x;
    END IF;
    FOR r IN SELECT parent_rel, column_name FROM crm.relationship
              WHERE child_rel = p_object AND type = 'masterdetail' AND crm.has_approvals(parent_rel)
    LOOP
        EXECUTE format('SELECT array_agg(t.id::text ORDER BY t.id), array_agg(t.%1$I::text ORDER BY t.id)
                          FROM %2$s t WHERE t.id = ANY ($1) AND t.%1$I IS NOT NULL', r.column_name, p_object)
           INTO v_children, v_masters USING p_ids;
        IF v_children IS NOT NULL THEN
            RETURN QUERY
            SELECT c.child, s.object_rel, s.record_id
              FROM unnest(v_children, v_masters) AS c (child, master)
              JOIN crm.approval_scope(r.parent_rel, ARRAY(SELECT DISTINCT m FROM unnest(v_masters) m)) s ON s.id = c.master;
        END IF;
    END LOOP;
END;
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

-- 0035 + процессы согласования.
CREATE OR REPLACE FUNCTION crm.drop_object(p_object regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    o          crm.object_type;
    v_blockers text[];
    v_schema   text;
    v_table    text;
BEGIN
    EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', p_object);
    PERFORM 1 FROM crm.object_type WHERE rel = p_object FOR UPDATE;
    v_blockers := crm.object_blockers(p_object);
    SELECT * INTO STRICT o FROM crm.object_type WHERE rel = p_object;
    IF cardinality(v_blockers) > 0 THEN
        RAISE EXCEPTION 'object "%" cannot be deleted: %', o.label, array_to_string(v_blockers, '; ');
    END IF;
    SELECT n.nspname, c.relname INTO STRICT v_schema, v_table
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_object;

    -- Следы записей в служебных таблицах: Id объекта узнаётся по префиксу.
    DELETE FROM crm.recently_viewed WHERE left(record_id, 3) = o.key_prefix;
    DELETE FROM crm.cascade_delete WHERE left(record_id, 3) = o.key_prefix OR left(master_id, 3) = o.key_prefix;

    -- Реестры — пока таблица жива: regclass удалённой таблицы уже ни с чем не сравнить.
    -- Чужих ссылок и сводных полей нет (см. object_blockers), остались свои.
    DELETE FROM crm.rollup WHERE object_rel = p_object OR child_rel = p_object;
    DELETE FROM crm.relationship WHERE child_rel = p_object;
    -- Процессы согласования держат поля, которые называют.
    DELETE FROM crm.approval_process WHERE object_rel = p_object;
    DELETE FROM crm.field WHERE object_rel = p_object;
    -- Представления списков, форма, триггеры и права ролей уходят каскадом.
    DELETE FROM crm.object_type WHERE rel = p_object;

    EXECUTE format('DROP VIEW IF EXISTS %I.%I', v_schema, 'v_' || v_table);
    EXECUTE format('DROP TABLE %s', p_object);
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

-- Пересчёт, а не правка: даты и авторы строк остаются прежними, и принятые квоты тоже считаются.
SET LOCAL crm.system_update = 'on';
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
SET LOCAL crm.system_update = 'off';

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
