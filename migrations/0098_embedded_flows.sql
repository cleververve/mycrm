-- 0098_embedded_flows.sql
-- Встроенный Flowman (MC-84, docs/embedded-flows.md): место для его таблиц. Сами таблицы заводит он — у них свои миграции и свой журнал
-- `flowman._sqlx_migrations`.
CREATE SCHEMA flowman;
COMMENT ON SCHEMA flowman IS 'Таблицы встроенного Flowman: флоу, запуски, учётные данные. CRM в них не пишет.';

-- Редактор флоу — в приложении Setup, если его не переделали под себя.
UPDATE crm.app SET tabs = tabs || '[{"type": "page", "name": "flows"}]'
 WHERE label = 'Setup' AND audience = 'admins' AND jsonb_array_length(tabs) < 40 AND tabs @> '[{"type": "page", "name": "billing_settings"}]';
