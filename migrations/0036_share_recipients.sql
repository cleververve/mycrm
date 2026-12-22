-- 0036_share_recipients.sql
-- Ручной доступ к записям: одна форма условия вместо двух (MC-21, docs/record-sharing.md).
--
-- Раньше сервер загружал сам перечень (crm.shared_records_of) и вписывал Id записей в
-- текст запроса, а сверх 5000 строк запрос читал перечень функцией crm.shared_records. На
-- крупных перечнях вторая форма не помещалась в хеш и перебирала перечень на каждую
-- запись (замер MC-21: 10 000 открытых записей из 200 000 — больше 5 секунд на список).
-- Теперь сервер читает только круг получателей, а перечень — всегда сам оператор.

DROP FUNCTION crm.shared_records(crm.record_id);
DROP FUNCTION crm.shared_records_of(text[], text[]);

-- ---------------------------------------------------------------------------
-- Чьи записи и чьи перечни открыты пользователю — единственное место, где это задано:
-- users — он сам и его подчинённые на всех уровнях (crm.subordinate_ids), roles — роли
-- каждого из них (crm.user_role_ids: основная и дополнительные, не из корзины).
-- Роли — вызовом в списке выбора: в FROM функция встраивается, и планировщик
-- перебирает все роли на каждого пользователя.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.share_recipients(p_user crm.record_id, OUT users text[], OUT roles text[])
LANGUAGE sql STABLE AS $$
    WITH p (id) AS (SELECT p_user UNION SELECT crm.subordinate_ids(p_user))
    SELECT ARRAY(SELECT p.id::text FROM p), ARRAY(SELECT DISTINCT crm.user_role_ids(p.id)::text FROM p)
$$;

-- Строки ролей в индексе получателей-пользователей не нужны: у ролей свой индекс.
DROP INDEX crm.record_share_user_idx;
CREATE INDEX record_share_user_idx ON crm.record_share (user_id, object_rel) INCLUDE (record_id, can_edit)
    WHERE user_id IS NOT NULL;
