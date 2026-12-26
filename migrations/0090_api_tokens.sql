-- 0090_api_tokens.sql
-- Вход для программ (MC-69, docs/program-access.md): токен действует от имени своего пользователя, с его правами. Как и у
-- сессии, в базе только SHA-256 токена: по содержимому таблицы войти нельзя. Отзыв — удаление строки.

CREATE TABLE crm.api_token (
    id            uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       crm.record_id NOT NULL REFERENCES crm.app_user (id) ON DELETE CASCADE,
    name          text          NOT NULL
        CONSTRAINT api_token_name_check CHECK (btrim(name) <> '' AND char_length(name) <= 80),
    token_hash    bytea         NOT NULL UNIQUE
        CONSTRAINT api_token_hash_check CHECK (octet_length(token_hash) = 32),
    -- Последние знаки токена: по ним его узнают в списке.
    hint          text          NOT NULL
        CONSTRAINT api_token_hint_check CHECK (char_length(hint) = 4),
    -- NULL — бессрочный.
    expires_at    timestamptz,
    last_used_at  timestamptz,
    created_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    created_at    timestamptz   NOT NULL DEFAULT now()
);

CREATE INDEX api_token_user_idx ON crm.api_token (user_id);

COMMENT ON TABLE crm.api_token IS 'Токены программ: вход от имени user_id. Сам токен показывают один раз, при создании.';
