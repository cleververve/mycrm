-- Взаимодействия, этап 2 (MC-101, docs/softphone.md): каналы, по которым сотрудник говорит с клиентом прямо в CRM.

-- Настройка, а не объект CRM. Строки заводят только миграции: новый канал приходит вместе со своим адаптером.
CREATE TABLE crm.channel (
    -- С имени канала начинается ключ звонка (Call Key), поэтому оно не меняется.
    key       text    PRIMARY KEY CONSTRAINT channel_key_check CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
    kind      text    NOT NULL CONSTRAINT channel_kind_check CHECK (kind IN ('phone')),
    -- Пишется в поле Channel звонка: длиннее 80 знаков оно не вмещает.
    label     text    NOT NULL CONSTRAINT channel_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    -- practice — учебный софтфон, встроенный в страницу.
    adapter   text    NOT NULL CONSTRAINT channel_adapter_check CHECK (adapter IN ('practice')),
    settings  jsonb   NOT NULL DEFAULT '{}',
    is_active boolean NOT NULL DEFAULT false
);
COMMENT ON TABLE crm.channel IS 'Каналы взаимодействий: чем сотрудник говорит с клиентом, через какой адаптер и включён ли канал.';
COMMENT ON COLUMN crm.channel.settings IS 'Настройки адаптера; их получает страница каждого, кому доступен канал: секретов тут не держать.';

INSERT INTO crm.channel (key, kind, label, adapter, settings, is_active)
VALUES ('practice', 'phone', 'Practice phone', 'practice', '{}', false);
