-- 0073_home_page.sql
-- Домашняя страница (docs/home-page.md): одна на всех, настраивает администратор.

CREATE TABLE crm.home_page (
    -- Строка одна; нет её — приложение открывается списком первого объекта.
    id                 boolean PRIMARY KEY DEFAULT true CONSTRAINT home_page_id_check CHECK (id),
    -- {"template", "regions": {"header", "main", "side"}} — как у crm.record_layout, но в секциях не поля, а графики:
    -- {"type": "section", "label", "columns", "charts": [{"report_id", "goal"}]}. Проверяет сервер (server/src/home.rs).
    -- Удалённые отчёты убираются при чтении.
    page               jsonb NOT NULL CONSTRAINT home_page_page_check CHECK (jsonb_typeof(page) = 'object'),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm.home_page IS 'Домашняя страница: шаблон, секции с графиками, вкладки.';
