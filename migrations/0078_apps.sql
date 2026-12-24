-- 0078_apps.sql
-- Приложения (MC-52, docs/apps.md): вкладки меню под одно дело — продажи, клиенты, расчёты — и своя домашняя страница.

CREATE TABLE crm.app (
    id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    label               text        NOT NULL
        CONSTRAINT app_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    -- Порядок в переключателе; первое доступное открывается тому, кто ещё ничего не выбирал.
    position            integer     NOT NULL,
    -- Кому видно: всем, ролям из crm.app_role или только администраторам (им видно всё). Ролей не осталось — это не «всем».
    audience            text        NOT NULL DEFAULT 'everyone' CONSTRAINT app_audience_check CHECK (audience IN ('everyone', 'roles', 'admins')),
    -- Вкладки по порядку: {"type": "object", "name": "lead"} или {"type": "page", "name": "reports"}; страницы — server/src/apps.rs.
    -- Удалённые объекты убираются при чтении.
    tabs                jsonb       NOT NULL CONSTRAINT app_tabs_check CHECK (jsonb_typeof(tabs) = 'array'),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX app_label_key ON crm.app (lower(label));
COMMENT ON TABLE crm.app IS 'Приложения: вкладки меню и кому они нужны.';

CREATE TABLE crm.app_role (
    app_id  uuid          NOT NULL REFERENCES crm.app (id) ON DELETE CASCADE,
    role_id crm.record_id NOT NULL REFERENCES crm.role (id) ON DELETE CASCADE,
    PRIMARY KEY (app_id, role_id)
);
CREATE INDEX app_role_role_idx ON crm.app_role (role_id);
COMMENT ON TABLE crm.app_role IS 'Каким ролям видно приложение, если оно — для ролей.';

-- Домашняя страница — у каждого приложения своя; без приложения — общая, она показывается там, где своей нет.
ALTER TABLE crm.home_page DROP COLUMN id;
ALTER TABLE crm.home_page ADD COLUMN app_id uuid REFERENCES crm.app (id) ON DELETE CASCADE;
CREATE UNIQUE INDEX home_page_app_key ON crm.home_page (app_id) NULLS NOT DISTINCT;
COMMENT ON TABLE crm.home_page IS 'Домашние страницы: общая и у приложений. Шаблон, секции с графиками, вкладки.';

INSERT INTO crm.app (label, position, audience, tabs)
SELECT a.label, a.position, a.audience,
       (SELECT jsonb_agg(jsonb_build_object('type', CASE WHEN t.name LIKE '/%' THEN 'page' ELSE 'object' END, 'name', ltrim(t.name, '/')) ORDER BY t.n)
          FROM unnest(a.tabs) WITH ORDINALITY AS t (name, n))
  FROM (VALUES
    ('Sales', 1, 'everyone', ARRAY['/home', 'lead', 'account', 'contact', 'opportunity', 'quote', 'task', 'event', '/forecast', '/dashboards', '/reports']),
    ('Account Management', 2, 'everyone', ARRAY['/home', 'account', 'contact', 'subscription', 'sales_order', 'invoice', 'task', 'event', '/dashboards', '/reports']),
    ('Revenue', 3, 'everyone', ARRAY['/home', 'quote', 'sales_order', 'subscription', 'invoice', 'payment', 'usage_record', 'contracted_price', '/dashboards', '/reports']),
    ('Product Catalog', 4, 'everyone', ARRAY['product', 'pricebook', 'pricebook_entry', 'product_class', 'attribute', 'usage_type',
                                        '/price_rules', '/price_procedures', '/config_rules']),
    ('Setup', 5, 'admins', ARRAY['app_user', 'role', 'user_group', '/object_manager', '/apps', '/sales_plans', '/quote_templates', '/billing_settings'])
  ) AS a (label, position, audience, tabs);

-- Свои объекты до приложений были в меню у всех: пусть там и останутся.
UPDATE crm.app a
   SET tabs = a.tabs || (SELECT coalesce(jsonb_agg(jsonb_build_object('type', 'object', 'name', c.relname) ORDER BY t.label), '[]')
                           FROM (SELECT * FROM crm.object_type WHERE is_custom ORDER BY label LIMIT 25) t JOIN pg_class c ON c.oid = t.rel)
 WHERE a.label = 'Sales';
