-- 0028_batch_triggers.sql
-- Пакетные триггеры (MC-13, docs/bulk-save.md). Любое сохранение записей идёт
-- пачкой (форма и API — пачкой из одной записи); построчный триггер вызывается для
-- каждой записи пачки, пакетный — один раз на всю пачку со списком `records`.
-- Выполняет их сервер (server/src/triggers.rs), здесь только признак.

ALTER TABLE crm.record_trigger ADD COLUMN scope text NOT NULL DEFAULT 'record'
    CONSTRAINT record_trigger_scope_check CHECK (scope IN ('record', 'batch'));

COMMENT ON COLUMN crm.record_trigger.scope IS
    'record — вызывается для каждой записи пачки; batch — один раз на всю пачку.';
