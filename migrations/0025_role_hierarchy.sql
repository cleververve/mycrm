-- 0025_role_hierarchy.sql
-- Иерархия руководителей (MC-8, docs/role-hierarchy.md): у пользователя поле
-- Manager; руководитель видит и меняет записи своих подчинённых на любой
-- глубине так же, как их владельцы. Условие доступа строит сервер
-- (server/src/access.rs) через crm.subordinate_ids.

-- Стандартное поле: удалить нельзя, подпись менять можно. Ссылка на свой же
-- объект: add_lookup ставит и CHECK (manager_id <> id), и индекс по колонке —
-- по нему идёт спуск к подчинённым.
SELECT crm.add_field('crm.app_user', 'manager_id', 'lookup', 'Manager', p_parent => 'crm.app_user');

COMMENT ON COLUMN crm.app_user.manager_id IS
    'Руководитель: видит и меняет записи пользователя и его подчинённых, как владелец.';

-- ---------------------------------------------------------------------------
-- Подчинённые пользователя: все, у кого он руководитель прямо или через
-- цепочку, без него самого. Пользователи в корзине — тоже звенья цепочки.
-- UNION, а не UNION ALL: даже если цикл как-то попал в данные, спуск кончится.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.subordinate_ids(p_user crm.record_id) RETURNS SETOF crm.record_id
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE down (id) AS (
        SELECT u.id FROM crm.app_user u WHERE u.manager_id = p_user
        UNION
        SELECT u.id FROM crm.app_user u JOIN down d ON u.manager_id = d.id
    )
    SELECT id FROM down WHERE id <> p_user
$$;

-- ---------------------------------------------------------------------------
-- Цикл запрещён: пользователь не руководит сам собой ни прямо, ни через
-- цепочку. Проверка — подъём от нового руководителя: встретился сам
-- пользователь — отказ. Смены руководителей сериализует транзакционная
-- рекомендательная блокировка: две встречные правки (A → B и B → A) иначе
-- прошли бы обе, не видя друг друга. После блокировки следующий запрос функции
-- берёт новый снимок (READ COMMITTED) и видит то, что закоммитил предыдущий.
-- HINT — код ошибки API, COLUMN — поле (server/src/error.rs).
-- ---------------------------------------------------------------------------

-- Одна блокировка на все смены руководителей. Её зовут триггер и импорт
-- пользователей: импорт берёт её до первой строки, чтобы два импорта не
-- сошлись крест-накрест (строка уже заблокирована, блокировка — нет) и не
-- получили взаимоблокировку.
CREATE FUNCTION crm.lock_manager_hierarchy() RETURNS void
LANGUAGE sql AS $$
    SELECT pg_advisory_xact_lock(hashtext('crm.app_user.manager_id'))
$$;

CREATE FUNCTION crm.tg_manager_cycle() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.manager_id IS NULL
       OR (TG_OP = 'UPDATE' AND NEW.manager_id IS NOT DISTINCT FROM OLD.manager_id) THEN
        RETURN NEW;
    END IF;
    PERFORM crm.lock_manager_hierarchy();
    IF EXISTS (WITH RECURSIVE up (id) AS (
                   SELECT NEW.manager_id
                   UNION
                   SELECT u.manager_id FROM crm.app_user u JOIN up ON u.id = up.id
                    WHERE u.manager_id IS NOT NULL)
               SELECT 1 FROM up WHERE up.id = NEW.id) THEN
        RAISE EXCEPTION 'a user cannot report to themselves or to one of their subordinates'
            USING HINT = 'manager_cycle', COLUMN = 'manager_id';
    END IF;
    RETURN NEW;
END;
$$;

-- Имя на строчную букву: срабатывает после _system_fields, когда NEW.id уже есть.
CREATE TRIGGER manager_cycle BEFORE INSERT OR UPDATE OF manager_id ON crm.app_user
    FOR EACH ROW EXECUTE FUNCTION crm.tg_manager_cycle();
