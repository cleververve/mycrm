-- 0031_user_roles.sql
-- Несколько ролей у пользователя (MC-16, docs/user-roles.md): кроме основной
-- роли (поле role_id пользователя) — перечень дополнительных. Права всех ролей
-- пользователя складываются; их считает сервер (server/src/access.rs) по
-- crm.user_role_ids.
--
-- Одна роль не бывает у пользователя и основной, и дополнительной: роль, ставшая
-- основной, уходит из перечня сама (триггер _main_role на crm.app_user), каким
-- бы путём её ни поставили — форма, импорт, пакетный API, скрипт.
-- Удалённые насовсем пользователь и роль уносят свои строки каскадом.

CREATE TABLE crm.user_role (
    -- Пользователь в корзине сохраняет назначения и возвращается с ними.
    user_id       crm.record_id NOT NULL REFERENCES crm.app_user (id) ON DELETE CASCADE,
    -- Роль в корзине прав не даёт, но назначение остаётся.
    role_id       crm.record_id NOT NULL REFERENCES crm.role (id) ON DELETE CASCADE,
    -- Кто назначил; ушёл насовсем — строка остаётся, без него.
    created_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    created_date  timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, role_id)
);

COMMENT ON TABLE crm.user_role IS
    'Дополнительные роли пользователей; основная роль — crm.app_user.role_id.';

-- Пользователи роли (панель роли, проверка перед удалением роли) и внешние ключи:
-- без индексов удаление роли (каскад) или назначившего (SET NULL) читало бы
-- таблицу целиком.
CREATE INDEX user_role_role_idx ON crm.user_role (role_id);
CREATE INDEX user_role_created_by_idx ON crm.user_role (created_by_id)
    WHERE created_by_id IS NOT NULL;

-- Роли пользователя не из корзины: основная и дополнительные. Единственное место,
-- где задан этот набор: по нему сервер берёт права на объекты и поля и
-- `user.roles` скриптов триггеров. ROWS 3: ролей у пользователя единицы, а без
-- оценки планировщик ждёт 1000 строк и читает права ролей целиком (Seq Scan по
-- object_permission и field_permission на каждом запросе) вместо индекса.
CREATE FUNCTION crm.user_role_ids(p_user crm.record_id) RETURNS SETOF crm.record_id
LANGUAGE sql STABLE ROWS 3 AS $$
    SELECT r.id
      FROM crm.role r
     WHERE NOT r.is_deleted
       AND (r.id = (SELECT u.role_id FROM crm.app_user u WHERE u.id = p_user)
            OR r.id IN (SELECT ur.role_id FROM crm.user_role ur WHERE ur.user_id = p_user))
$$;

-- ---------------------------------------------------------------------------
-- Новая основная роль уходит из дополнительных. Только на UPDATE: у новой строки
-- пользователя назначений ещё быть не может (ссылка на пользователя проверяется
-- сразу). Без `OF role_id`: такой триггер не срабатывает, если роль подменил
-- BEFORE-триггер базы, а колонки в SET оператора нет; WHEN сам отсекает правки
-- без смены роли.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_main_role() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM crm.user_role WHERE user_id = NEW.id AND role_id = NEW.role_id;
    RETURN NULL;
END;
$$;

CREATE TRIGGER _main_role AFTER UPDATE ON crm.app_user
    FOR EACH ROW WHEN (NEW.role_id IS NOT NULL AND OLD.role_id IS DISTINCT FROM NEW.role_id)
    EXECUTE FUNCTION crm.tg_main_role();
