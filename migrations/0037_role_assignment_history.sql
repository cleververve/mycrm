-- 0037_role_assignment_history.sql
-- История назначений ролей (MC-22, docs/user-roles.md): кто и когда дал и снял роль —
-- дополнительную (crm.user_role) и основную (crm.app_user.role_id).
--
-- Пишут её триггеры базы, поэтому путь назначения не важен: карточка, массовый
-- запрос, форма пользователя, импорт, скрипт, уход роли из дополнительных, когда она
-- стала основной. Корзина назначений не меняет и событий не даёт. История хранится,
-- пока живы пользователь и роль, как и история полей (0023).

CREATE TABLE crm.role_assignment_history (
    id            bigint        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id       crm.record_id NOT NULL REFERENCES crm.app_user (id) ON DELETE CASCADE,
    role_id       crm.record_id NOT NULL REFERENCES crm.role (id) ON DELETE CASCADE,
    event         text          NOT NULL
        CONSTRAINT role_assignment_history_event_check CHECK (event IN ('assigned', 'unassigned')),
    -- Основная роль или дополнительная.
    is_main       boolean       NOT NULL,
    -- Назначивший ушёл насовсем — событие остаётся, без автора.
    created_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    created_date  timestamptz   NOT NULL
);

COMMENT ON TABLE crm.role_assignment_history IS
    'История назначения и снятия ролей, основных и дополнительных; пишут триггеры _role_history.';

-- История пользователя и роли, новые сверху; они же — индексы внешних ключей.
CREATE INDEX role_assignment_history_user_idx ON crm.role_assignment_history (user_id, id DESC);
CREATE INDEX role_assignment_history_role_idx ON crm.role_assignment_history (role_id, id DESC);
CREATE INDEX role_assignment_history_created_by_idx ON crm.role_assignment_history (created_by_id)
    WHERE created_by_id IS NOT NULL;

-- Уже действующие дополнительные назначения: автор и дата известны. Когда назначены
-- нынешние основные роли, база не знает.
INSERT INTO crm.role_assignment_history (user_id, role_id, event, is_main, created_by_id, created_date)
SELECT user_id, role_id, 'assigned', false, created_by_id, created_date
  FROM crm.user_role
 ORDER BY created_date, user_id, role_id;

-- Одно событие. Пользователя или роль удаляют насовсем — их строки назначений уходят
-- каскадом, когда самой записи уже нет: такое событие не пишется, писать его не к чему.
CREATE FUNCTION crm.log_role_assignment(p_user crm.record_id, p_role crm.record_id, p_event text, p_main boolean)
RETURNS void LANGUAGE sql AS $$
    INSERT INTO crm.role_assignment_history (user_id, role_id, event, is_main, created_by_id, created_date)
    SELECT p_user, p_role, p_event, p_main,
           coalesce(nullif(current_setting('crm.user_id', true), ''), crm.system_user_id()), clock_timestamp()
     WHERE EXISTS (SELECT 1 FROM crm.app_user WHERE id = p_user)
       AND EXISTS (SELECT 1 FROM crm.role WHERE id = p_role)
$$;

CREATE FUNCTION crm.tg_user_role_history() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        PERFORM crm.log_role_assignment(NEW.user_id, NEW.role_id, 'assigned', false);
    ELSE
        PERFORM crm.log_role_assignment(OLD.user_id, OLD.role_id, 'unassigned', false);
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER _role_history AFTER INSERT OR DELETE ON crm.user_role
    FOR EACH ROW EXECUTE FUNCTION crm.tg_user_role_history();

CREATE FUNCTION crm.tg_main_role_history() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.role_id IS NOT NULL THEN
        PERFORM crm.log_role_assignment(NEW.id, OLD.role_id, 'unassigned', true);
    END IF;
    IF NEW.role_id IS NOT NULL THEN
        PERFORM crm.log_role_assignment(NEW.id, NEW.role_id, 'assigned', true);
    END IF;
    RETURN NULL;
END;
$$;

-- Без `OF role_id`: роль может подменить BEFORE-триггер, когда колонки в SET нет (как у _main_role, 0031).
CREATE TRIGGER _role_history_insert AFTER INSERT ON crm.app_user
    FOR EACH ROW WHEN (NEW.role_id IS NOT NULL) EXECUTE FUNCTION crm.tg_main_role_history();
CREATE TRIGGER _role_history_update AFTER UPDATE ON crm.app_user
    FOR EACH ROW WHEN (OLD.role_id IS DISTINCT FROM NEW.role_id) EXECUTE FUNCTION crm.tg_main_role_history();
