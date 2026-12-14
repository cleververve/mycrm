-- 0016_record_layouts.sql
-- Формы записей: какие поля показывает карточка, в каком порядке, по каким
-- секциям и при каких условиях.
--
-- Макет — настройка, а не запись CRM: таблица служебная, как crm.list_view, и
-- API записей её не видит. У объекта без строки здесь форма стандартная: её
-- строит клиент из описания объекта. Что поля существуют, а условия видимости
-- им подходят, проверяет сервер при сохранении (server/src/layouts.rs).
--
-- Видимость — удобство формы, а не защита: значения скрытых полей API отдаёт и
-- принимает как обычно.

CREATE TABLE crm.record_layout (
    object_rel regclass PRIMARY KEY REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    -- [{"label", "columns", "visibility", "fields": [{"field", "visibility"}]}].
    -- visibility — условия в формате фильтра списка; null — показывать всегда.
    sections   jsonb    NOT NULL
        CONSTRAINT record_layout_sections_check CHECK (
            CASE WHEN jsonb_typeof(sections) = 'array' THEN jsonb_array_length(sections) > 0 ELSE false END
        ),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm.record_layout IS 'Настроенные формы записей: секции, порядок полей, условия видимости.';

-- Новое поле встаёт в конец первой секции настроенной формы — туда же, где
-- оказалось бы в стандартной. Иначе администратор, добавив поле, не нашёл бы
-- его в карточке записи.
CREATE FUNCTION crm.tg_field_join_layout() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE crm.record_layout
       SET sections = jsonb_set(
               sections, '{0,fields}',
               coalesce(sections #> '{0,fields}', '[]'::jsonb)
                   || jsonb_build_array(jsonb_build_object('field', NEW.column_name, 'visibility', NULL)))
     WHERE object_rel = NEW.object_rel
       AND NOT jsonb_path_exists(
               sections, '$[*].fields[*] ? (@.field == $name)',
               jsonb_build_object('name', NEW.column_name));
    RETURN NULL;
END;
$$;

CREATE TRIGGER field_join_layout AFTER INSERT ON crm.field
    FOR EACH ROW WHEN (NOT NEW.is_system) EXECUTE FUNCTION crm.tg_field_join_layout();
