-- 0035_drop_object_lock.sql
-- Удаление объекта не сходится во взаимоблокировке с сохранением прав роли (MC-20).
--
-- Сохранение прав блокирует от удаления сначала строку объекта в crm.object_type, затем
-- строки его полей. drop_object удалял в обратном порядке: сначала поля, потом объект.
-- Теперь он первым делом блокирует строку объекта: сохранение ждёт на ней и узнаёт, что
-- объекта больше нет. Остальное — как в 0017.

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
    DELETE FROM crm.field WHERE object_rel = p_object;
    -- Представления списков, форма, триггеры и права ролей уходят каскадом.
    DELETE FROM crm.object_type WHERE rel = p_object;

    EXECUTE format('DROP VIEW IF EXISTS %I.%I', v_schema, 'v_' || v_table);
    EXECUTE format('DROP TABLE %s', p_object);
END;
$$;
