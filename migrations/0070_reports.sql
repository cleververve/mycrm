-- 0070_reports.sql
-- Сохранённые отчёты (docs/reports.md): что посчитать по записям объекта и каким графиком показать.
--
-- Отчёт — настройка, а не запись CRM, как представление списка. Что поля в definition существуют и подходят, проверяет
-- сервер: при сохранении и при каждом расчёте.

CREATE TABLE crm.report (
    id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    object_rel         regclass    NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    label              text        NOT NULL
        CONSTRAINT report_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    -- Чей отчёт; пусто — общий, его видят все, кто читает объект.
    owner_id           crm.record_id REFERENCES crm.app_user (id) ON DELETE CASCADE,
    definition         jsonb       NOT NULL,
    last_modified_date timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm.report IS 'Сохранённые отчёты: личные и общие.';

-- Имя не повторяется среди общих и среди своих; своё может совпасть с общим.
CREATE UNIQUE INDEX report_label_key ON crm.report (coalesce(owner_id, ''), lower(label));
CREATE INDEX report_object_rel_idx ON crm.report (object_rel);
CREATE INDEX report_owner_id_idx ON crm.report (owner_id);

-- Общие отчёты, которые называют поле: своё, путь через него или его же через ссылку другого объекта. Личные удалению
-- поля не мешают: администратор их не видит и поправить не может.
CREATE FUNCTION crm.reports_with_field(p_object regclass, p_column text) RETURNS text[]
LANGUAGE sql STABLE AS $$
    SELECT coalesce(array_agg(format('report "%s" uses it', r.label) ORDER BY lower(r.label)), '{}')
      FROM crm.report r
     WHERE r.owner_id IS NULL
       AND EXISTS (SELECT 1
                     FROM crm.field_paths(p_object, p_column) p,
                          jsonb_path_query(r.definition, '$.**.field') AS f
                    WHERE p.view_rel = r.object_rel
                      AND crm.path_matches(f #>> '{}', p.exact, p.prefix))
$$;
