-- 0012_list_views.sql
-- Сохранённые представления списков: фильтр, сортировка и колонки под именем.
--
-- Представление — настройка, а не запись CRM: таблица служебная, как crm.session,
-- и API записей её не видит. Что поля в filter, sort и columns существуют, а
-- операции им подходят, проверяет сервер при сохранении.

CREATE TABLE crm.list_view (
    id         uuid     PRIMARY KEY DEFAULT gen_random_uuid(),
    object_rel regclass NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    label      text     NOT NULL
        CONSTRAINT list_view_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    -- Чьё представление; пусто — общее, его видят все.
    owner_id   crm.record_id REFERENCES crm.app_user (id) ON DELETE CASCADE,
    -- С этого представления открывается список объекта; таким бывает только общее.
    is_default boolean  NOT NULL DEFAULT false
        CONSTRAINT list_view_default_is_shared_check CHECK (NOT is_default OR owner_id IS NULL),
    -- Тот же формат, что у параметра filter в API списка.
    filter     jsonb    NOT NULL DEFAULT '{"conditions": []}',
    -- Имя поля; с минусом впереди — по убыванию.
    sort       text     NOT NULL DEFAULT 'name',
    -- Поля в порядке показа; пусто — стандартный набор колонок.
    columns    text[]
        CONSTRAINT list_view_columns_check CHECK (cardinality(columns) > 0)
);

COMMENT ON TABLE crm.list_view IS 'Сохранённые представления списков: личные и общие.';

-- Имя не повторяется среди общих и среди своих; своё может совпасть с общим.
CREATE UNIQUE INDEX list_view_label_key ON crm.list_view (object_rel, coalesce(owner_id, ''), lower(label));
CREATE UNIQUE INDEX list_view_default_key ON crm.list_view (object_rel) WHERE is_default;
CREATE INDEX list_view_owner_id_idx ON crm.list_view (owner_id);

-- Конвертированные лиды — уже история: список лидов открывается без них.
INSERT INTO crm.list_view (object_rel, label, is_default, filter)
VALUES ('crm.lead', 'Open Leads', true,
        '{"conditions": [{"field": "is_converted", "op": "eq", "value": false}]}');
