-- MC-91: что держит поле и что стирается вместе с записью — реестры, а не тела функций, которые каждая задача копировала целиком.
--
-- Новая задача пишет свою функцию и строку в реестре; crm.field_blockers и crm.tg_before_delete больше не переопределяет никто (это
-- проверяет server/tests/schema.rs). Две параллельные ветки поэтому не затирают друг друга, а миграция с меньшим номером, пришедшая
-- позже, ничего не теряет.

-- ---------------------------------------------------------------------------
-- Удаление поля: кто его называет.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.field_blocker_source (
    name     text PRIMARY KEY,
    position integer NOT NULL,
    source   regprocedure NOT NULL
);
COMMENT ON TABLE crm.field_blocker_source IS
    'Что мешает удалить поле (crm.field_blockers): функции (объект, колонка) → причины, в порядке position.';

-- Сводные поля.
CREATE FUNCTION crm.field_used_by_rollups(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(
               format('roll-up summary field "%s" of %s is calculated from it', rf.label, o.label)
               ORDER BY o.label, rf.label), '{}')
      FROM crm.rollup ru
      JOIN crm.field rf ON rf.object_rel = ru.object_rel AND rf.column_name = ru.column_name
      JOIN crm.object_type o ON o.rel = ru.object_rel
     WHERE ru.child_rel = p_object AND p_column IN (ru.summarized_column, ru.relationship_column);
$$;

-- Формулы.
CREATE FUNCTION crm.field_used_by_formulas(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(
               format('formula field "%s" of %s uses it', ff.label, o.label) ORDER BY o.label, ff.label), '{}')
      FROM (SELECT DISTINCT object_rel, column_name FROM crm.formula_reference
             WHERE used_rel = p_object AND used_column = p_column) fr
      JOIN crm.field ff ON ff.object_rel = fr.object_rel AND ff.column_name = fr.column_name
      JOIN crm.object_type o ON o.rel = fr.object_rel;
$$;

-- Зависимые пиклисты.
CREATE FUNCTION crm.field_used_by_picklists(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(format('picklist "%s" depends on it', d.label) ORDER BY d.label), '{}')
      FROM crm.field d
     WHERE d.object_rel = p_object AND d.controlling_field = p_column;
$$;

-- Правила проверки: условие по самому полю, по полю за ним (если это ссылка) или по нему через ссылку другого объекта; либо
-- сообщение показывается у этого поля.
CREATE FUNCTION crm.field_used_by_validation_rules(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(
               format('validation rule "%s" of %s uses it', r.label, o.label) ORDER BY o.label, lower(r.label)), '{}')
      FROM crm.validation_rule r
      JOIN crm.object_type o ON o.rel = r.object_rel
     WHERE (r.object_rel = p_object AND r.error_field = p_column)
        OR EXISTS (SELECT 1
                     FROM crm.field_paths(p_object, p_column) p,
                          jsonb_array_elements(r.condition -> 'conditions') AS e (c)
                    WHERE p.view_rel = r.object_rel
                      AND crm.path_matches(e.c ->> 'field', p.exact, p.prefix));
$$;

-- Правила цены: условие, таблица или формула.
CREATE FUNCTION crm.field_used_by_price_rules(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(format('price rule "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      FROM crm.price_rule r
     WHERE EXISTS (SELECT 1 FROM crm.price_rule_field u
                    WHERE u.rule_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);
$$;

-- Процедуры цены.
CREATE FUNCTION crm.field_used_by_price_procedures(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(format('price procedure "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      FROM crm.price_procedure r
     WHERE EXISTS (SELECT 1 FROM crm.price_procedure_field u
                    WHERE u.procedure_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);
$$;

-- Правила состава.
CREATE FUNCTION crm.field_used_by_config_rules(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(format('configuration rule "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      FROM crm.config_rule r
     WHERE EXISTS (SELECT 1 FROM crm.config_rule_field u
                    WHERE u.rule_id = r.id AND u.used_rel = p_object AND u.used_column = p_column);
$$;

-- Процессы согласования.
CREATE FUNCTION crm.field_used_by_approvals(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(format('approval process "%s" of %s uses it', a.label, o.label)
                                            ORDER BY o.label, lower(a.label)), '{}')
      FROM crm.approval_process a JOIN crm.object_type o ON o.rel = a.object_rel
     WHERE EXISTS (SELECT 1 FROM crm.approval_process_field u
                    WHERE u.process_id = a.id AND u.used_rel = p_object AND u.used_column = p_column);
$$;

-- Виды активностей.
CREATE FUNCTION crm.field_used_by_activity_kinds(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(format('activity type "%s" uses it', k.label) ORDER BY lower(k.label)), '{}')
      FROM crm.activity_kind k
     WHERE k.object_rel = p_object AND p_column = ANY (crm.activity_kind_fields(k));
$$;

-- Подписки флоу: условие, следимые и отправляемые поля.
CREATE FUNCTION crm.field_used_by_flows(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(format('flow "%s" uses it', s.label) ORDER BY lower(s.label)), '{}')
      FROM crm.flow_subscription s
     WHERE (s.object_rel = p_object AND p_column = ANY (s.watched_fields || s.sent_fields))
        OR EXISTS (SELECT 1
                     FROM crm.field_paths(p_object, p_column) p,
                          jsonb_array_elements(s.condition -> 'conditions') AS e (c)
                    WHERE p.view_rel = s.object_rel
                      AND crm.path_matches(e.c ->> 'field', p.exact, p.prefix));
$$;

-- Кому видны записи: общий доступ закрыт владельцем, а записи — полем видимости.
CREATE FUNCTION crm.field_used_by_sharing(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT CASE
               WHEN p_column = 'visibility' AND o.record_visibility
                   THEN ARRAY['it limits who sees each record: turn record visibility off first'::text]
               WHEN p_column <> 'owner_id' OR f.references_rel IS DISTINCT FROM 'crm.app_user'::regclass
                   THEN '{}'
               WHEN o.sharing = 'private'
                   THEN ARRAY['records of other users are private, and that needs an owner'::text]
               WHEN o.sharing = 'related' OR o.record_visibility OR NOT o.manager_access
                   THEN ARRAY['access to records of other users is limited, and that needs an owner'::text]
               ELSE '{}'
           END
      FROM crm.field f JOIN crm.object_type o ON o.rel = f.object_rel
     WHERE f.object_rel = p_object AND f.column_name = p_column
$$;

INSERT INTO crm.field_blocker_source (name, position, source) VALUES
    ('rollups', 10, 'crm.field_used_by_rollups(regclass, text)'),
    ('formulas', 20, 'crm.field_used_by_formulas(regclass, text)'),
    ('picklists', 30, 'crm.field_used_by_picklists(regclass, text)'),
    ('validation_rules', 40, 'crm.field_used_by_validation_rules(regclass, text)'),
    ('price_rules', 50, 'crm.field_used_by_price_rules(regclass, text)'),
    ('price_procedures', 60, 'crm.field_used_by_price_procedures(regclass, text)'),
    ('config_rules', 70, 'crm.field_used_by_config_rules(regclass, text)'),
    ('approvals', 80, 'crm.field_used_by_approvals(regclass, text)'),
    ('activity_kinds', 90, 'crm.field_used_by_activity_kinds(regclass, text)'),
    ('flows', 100, 'crm.field_used_by_flows(regclass, text)'),
    ('sharing', 110, 'crm.field_used_by_sharing(regclass, text)'),
    -- Прежде их спрашивал только сервер, и crm.drop_field, вызванная прямо в базе, об отчётах не знала.
    ('reports', 120, 'crm.reports_with_field(regclass, text)');

CREATE OR REPLACE FUNCTION crm.field_blockers(p_object regclass, p_column text) RETURNS text[]
LANGUAGE plpgsql STABLE AS $$
DECLARE
    f          crm.field;
    r          record;
    v_blockers text[] := '{}';
    v_more     text[];
BEGIN
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;
    -- Такое поле не удалить никогда. Отчёты, где оно стоит, названы всё равно: так ответ о поле выглядел и прежде.
    IF f.is_system THEN
        RETURN 'it is a system field'::text || crm.reports_with_field(p_object, p_column);
    ELSIF NOT f.is_custom THEN
        RETURN 'it is a standard field'::text || crm.reports_with_field(p_object, p_column);
    END IF;
    FOR r IN SELECT s.source::oid::regproc AS call FROM crm.field_blocker_source s ORDER BY s.position, s.name LOOP
        EXECUTE format('SELECT %s($1, $2)', r.call) INTO v_more USING p_object, p_column;
        v_blockers := v_blockers || v_more;
    END LOOP;
    RETURN v_blockers;
END;
$$;

-- ---------------------------------------------------------------------------
-- Окончательное удаление записи: что стирается вместе с ней.
-- ---------------------------------------------------------------------------

CREATE TABLE crm.purge_step (
    name     text PRIMARY KEY,
    position integer NOT NULL,
    step     regprocedure NOT NULL
);
COMMENT ON TABLE crm.purge_step IS
    'Что стирается вместе с записью (crm.tg_before_delete): функции (Id записи), в порядке position.';

CREATE FUNCTION crm.purge_bin(p_id text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM crm.cascade_delete WHERE record_id = p_id;
    DELETE FROM crm.recently_viewed WHERE record_id = p_id;
END;
$$;

CREATE FUNCTION crm.purge_history(p_id text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM crm.field_history WHERE record_id = p_id;
END;
$$;

CREATE FUNCTION crm.purge_shares(p_id text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM crm.record_share WHERE record_id = p_id;
END;
$$;

CREATE FUNCTION crm.purge_approvals(p_id text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM crm.approval_request WHERE record_id = p_id;
END;
$$;

CREATE FUNCTION crm.purge_action_plans(p_id text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM crm.action_plan WHERE record_id = p_id;
END;
$$;

-- Ждущие доставки остаются: флоу ещё не знает о последних событиях записи. Отметка — первой и у всех: она дожидается тех, кто
-- сейчас пишет исход или возвращает доставку в очередь.
CREATE FUNCTION crm.purge_flow_deliveries(p_id text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    UPDATE crm.flow_delivery SET record_gone = true WHERE record_id = p_id;
    DELETE FROM crm.flow_delivery WHERE record_id = p_id AND status NOT IN ('pending', 'sending');
END;
$$;

INSERT INTO crm.purge_step (name, position, step) VALUES
    ('bin', 10, 'crm.purge_bin(text)'),
    ('history', 20, 'crm.purge_history(text)'),
    ('shares', 30, 'crm.purge_shares(text)'),
    ('approvals', 40, 'crm.purge_approvals(text)'),
    ('action_plans', 50, 'crm.purge_action_plans(text)'),
    ('flow_deliveries', 60, 'crm.purge_flow_deliveries(text)');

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
    FOR r IN SELECT s.step::oid::regproc AS call FROM crm.purge_step s ORDER BY s.position, s.name LOOP
        EXECUTE format('SELECT %s($1)', r.call) USING OLD.id::text;
    END LOOP;
    RETURN OLD;
END;
$$;
