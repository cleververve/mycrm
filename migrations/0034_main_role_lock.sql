-- 0034_main_role_lock.sql
-- Основная роль пользователя не берётся из корзины (MC-19, docs/user-roles.md).
--
-- Сервер проверяет ссылку до записи, и между проверкой и записью роль могли удалить
-- в корзину: удаление блокирует строку роли и считает, кому она назначена, а
-- незафиксированной смены role_id не видит. Поэтому новую основную роль база читает
-- под разделяемой блокировкой: либо удаление увидит это назначение, либо назначение —
-- роль в корзине. То же делает сервер у дополнительной роли (user_roles.rs, put).
-- Параллельные назначения одной роли друг друга не ждут.
--
-- Роль, которая у пользователя уже стоит, не проверяется: правка остальных его полей
-- и восстановление из корзины от неё не зависят.

CREATE FUNCTION crm.tg_main_role_exists() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.role_id IS NULL OR (TG_OP = 'UPDATE' AND OLD.role_id IS NOT DISTINCT FROM NEW.role_id) THEN
        RETURN NEW;
    END IF;
    PERFORM 1 FROM crm.role WHERE id = NEW.role_id AND NOT is_deleted FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'role "%" not found', NEW.role_id
            USING HINT = 'invalid_reference', COLUMN = 'role_id';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER main_role_exists BEFORE INSERT OR UPDATE ON crm.app_user
    FOR EACH ROW EXECUTE FUNCTION crm.tg_main_role_exists();
