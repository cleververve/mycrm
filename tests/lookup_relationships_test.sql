-- Проверки lookup-связей.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/lookup_relationships_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

CREATE TABLE crm.t_project (budget numeric) INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_project', 'zz1', 'Test project');

CREATE TABLE crm.t_task (legacy_ref text) INHERITS (crm.sobject);
SELECT crm.register_object('crm.t_task', 'zz2', 'Test task');

CREATE TABLE crm.t_plain (x int);

-- Ожидает, что p_sql упадёт с ошибкой, текст которой содержит p_like.
CREATE FUNCTION pg_temp.expect_error(p_sql text, p_like text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    BEGIN
        EXECUTE p_sql;
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM NOT LIKE '%' || p_like || '%' THEN
            RAISE EXCEPTION 'expected error like "%", got "%"', p_like, SQLERRM;
        END IF;
        RETURN;
    END;
    RAISE EXCEPTION 'expected error like "%", but statement succeeded: %', p_like, p_sql;
END;
$$;

-- Связи создаются на уже существующих объектах; колонок project_id и parent_task_id ещё нет.
SELECT crm.add_lookup('crm.t_task', 'project_id', 'crm.t_project');
SELECT crm.add_lookup('crm.t_task', 'parent_task_id', 'crm.t_task');

DO $$
DECLARE
    v_sys     text := crm.system_user_id();
    v_alice   text;
    v_bob     text;
    v_proj    text;
    v_other   text;
    v_task    text;
    v_binned  text;
    v_sub     text;
    r         record;
BEGIN
    -- Реестр и колонки.
    ASSERT (SELECT count(*) FROM crm.relationship
             WHERE child_rel = 'crm.t_task'::regclass AND type = 'lookup') = 2, 'relationships registered';
    ASSERT (SELECT parent_rel FROM crm.relationship
             WHERE child_rel = 'crm.t_task'::regclass AND column_name = 'project_id')
           = 'crm.t_project'::regclass, 'parent registered';
    -- Account и Contact переведены на lookup миграцией.
    ASSERT (SELECT count(*) FROM crm.relationship
             WHERE (child_rel, column_name) IN (('crm.account'::regclass, 'parent_id'),
                                                ('crm.contact'::regclass, 'account_id'),
                                                ('crm.contact'::regclass, 'reports_to_id'))) = 3,
           'standard lookups registered';

    -- Ошибки создания связи.
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_lookup('crm.t_task', 'project_id', 'crm.t_project')$q$, 'already exists');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_lookup('crm.t_task', 'Bad Name', 'crm.t_project')$q$, 'invalid column name');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_lookup('crm.t_task', 'legacy_ref', 'crm.t_project')$q$, 'must have type crm.record_id');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_lookup('crm.t_plain', 'project_id', 'crm.t_project')$q$, 'not a registered object');
    PERFORM pg_temp.expect_error(
        $q$SELECT crm.add_lookup('crm.t_task', 'plain_id', 'crm.t_plain')$q$, 'not a registered object');

    PERFORM set_config('crm.user_id', v_sys, true);
    INSERT INTO crm.app_user (name, username) VALUES ('Alice', 't_alice') RETURNING id INTO v_alice;
    INSERT INTO crm.app_user (name, username) VALUES ('Bob', 't_bob') RETURNING id INTO v_bob;
    PERFORM set_config('crm.user_id', v_alice, true);

    INSERT INTO crm.t_project (name) VALUES ('Apollo') RETURNING id INTO v_proj;
    INSERT INTO crm.t_project (name) VALUES ('Gemini') RETURNING id INTO v_other;

    -- Новая колонка доступна и в таблице, и в представлении; связь необязательная.
    INSERT INTO crm.v_t_task (name, project_id) VALUES ('Design', v_proj) RETURNING id INTO v_task;
    INSERT INTO crm.v_t_task (name, project_id) VALUES ('Old task', v_proj) RETURNING id INTO v_binned;
    INSERT INTO crm.v_t_task (name, project_id, parent_task_id) VALUES ('Sketch', v_other, v_task)
    RETURNING id INTO v_sub;
    INSERT INTO crm.v_t_task (name) VALUES ('Loose task');
    ASSERT (SELECT project_id FROM crm.v_t_task WHERE id = v_task) = v_proj, 'lookup column in view';

    -- Ссылка только на запись родительского объекта.
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_task SET project_id = %L WHERE id = %L$q$, v_alice, v_task), 't_task_project_id_fkey');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_task SET project_id = 'zz100zzzzzzzzz9AAA' WHERE id = %L$q$, v_task), 't_task_project_id_fkey');
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_task SET parent_task_id = id WHERE id = %L$q$, v_task), 't_task_parent_task_id_not_self_check');

    -- Родитель в корзине: ссылка сохраняется, восстановление ничего не теряет.
    PERFORM crm.delete_record(v_binned);          -- дочерняя запись сама лежит в корзине
    PERFORM set_config('crm.user_id', v_bob, true);
    PERFORM crm.delete_record(v_proj);
    ASSERT (SELECT project_id FROM crm.t_task WHERE id = v_task) = v_proj, 'lookup kept while parent is in the bin';
    PERFORM crm.undelete_record(v_proj);
    ASSERT (SELECT count(*) FROM crm.v_t_task t JOIN crm.v_t_project p ON p.id = t.project_id
             WHERE p.id = v_proj) = 1, 'restored parent keeps its children';

    -- Родитель удалён окончательно: ссылки очищены, в том числе у записи в корзине,
    -- чужие ссылки не тронуты, last_modified_* дочерних записей не изменились.
    PERFORM crm.delete_record(v_proj);
    PERFORM crm.purge_record(v_proj);
    ASSERT NOT EXISTS (SELECT 1 FROM crm.t_project WHERE id = v_proj), 'parent purged';
    SELECT * INTO r FROM crm.t_task WHERE id = v_task;
    ASSERT r.project_id IS NULL, 'lookup cleared on purge';
    ASSERT r.last_modified_by_id = v_alice, 'clearing a lookup is a system update';
    SELECT * INTO r FROM crm.t_task WHERE id = v_binned;
    ASSERT r.project_id IS NULL AND r.is_deleted, 'lookup cleared for a record in the bin';
    ASSERT (SELECT project_id FROM crm.t_task WHERE id = v_sub) = v_other, 'other lookups untouched';
    ASSERT coalesce(current_setting('crm.system_update', true), '') <> 'on', 'system mode does not leak';

    -- Связь объекта с самим собой.
    PERFORM crm.delete_record(v_task);
    PERFORM crm.purge_record(v_task);
    ASSERT (SELECT parent_task_id FROM crm.t_task WHERE id = v_sub) IS NULL, 'self lookup cleared on purge';

    -- Запись в корзине по-прежнему нельзя менять обычным обновлением.
    PERFORM pg_temp.expect_error(
        format($q$UPDATE crm.t_task SET name = 'x' WHERE id = %L$q$, v_binned), 'recycle bin');

    RAISE NOTICE 'lookup relationships: all checks passed';
END;
$$;

ROLLBACK;
