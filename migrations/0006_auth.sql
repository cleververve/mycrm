-- Аутентификация: пароли пользователей и сессии входа.
--
-- Обе таблицы — служебные: они не объекты CRM (не наследуют crm.sobject, не
-- зарегистрированы в crm.object_type), поэтому API записей их не видит.

-- Пароль хранится только как хэш argon2id в формате PHC; его считает сервер.
CREATE TABLE crm.user_password (
    user_id         crm.record_id PRIMARY KEY REFERENCES crm.app_user (id) ON DELETE CASCADE,
    password_hash   text          NOT NULL,
    changed_at      timestamptz   NOT NULL DEFAULT now(),
    -- Неудачные попытки подряд; после каждой пятой вход закрыт до locked_until.
    failed_attempts integer       NOT NULL DEFAULT 0,
    locked_until    timestamptz
);

-- Сессия — случайный токен в cookie браузера. В базе лежит только SHA-256
-- токена: по содержимому таблицы войти нельзя.
CREATE TABLE crm.session (
    token_hash   bytea         PRIMARY KEY,
    user_id      crm.record_id NOT NULL REFERENCES crm.app_user (id) ON DELETE CASCADE,
    created_at   timestamptz   NOT NULL DEFAULT now(),
    last_seen_at timestamptz   NOT NULL DEFAULT now(),
    expires_at   timestamptz   NOT NULL
);

CREATE INDEX session_user_id_idx ON crm.session (user_id);
