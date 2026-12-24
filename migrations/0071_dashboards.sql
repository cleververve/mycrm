-- 0071_dashboards.sql
-- Дашборды (docs/dashboards.md): страница из сохранённых отчётов.

CREATE TABLE crm.dashboard (
    id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    label              text        NOT NULL
        CONSTRAINT dashboard_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    -- Чей дашборд; пусто — общий.
    owner_id           crm.record_id REFERENCES crm.app_user (id) ON DELETE CASCADE,
    last_modified_date timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm.dashboard IS 'Дашборды: личные и общие.';

CREATE UNIQUE INDEX dashboard_label_key ON crm.dashboard (coalesce(owner_id, ''), lower(label));
CREATE INDEX dashboard_owner_id_idx ON crm.dashboard (owner_id);

CREATE TABLE crm.dashboard_item (
    dashboard_id uuid     NOT NULL REFERENCES crm.dashboard (id) ON DELETE CASCADE,
    position     smallint NOT NULL,
    -- Удалённый отчёт уходит со всех дашбордов.
    report_id    uuid     NOT NULL REFERENCES crm.report (id) ON DELETE CASCADE,
    -- Третей ширины страницы.
    width        smallint NOT NULL CONSTRAINT dashboard_item_width_check CHECK (width BETWEEN 1 AND 3),
    -- Цель показателя: у отчёта из одного числа.
    goal         numeric  CONSTRAINT dashboard_item_goal_check CHECK (goal > 0),
    PRIMARY KEY (dashboard_id, position)
);

COMMENT ON TABLE crm.dashboard_item IS 'Плитки дашборда по порядку.';

CREATE INDEX dashboard_item_report_id_idx ON crm.dashboard_item (report_id);
