-- MC-38: PDF квоты (docs/quote-pdf.md). Шаблон документа — текст typst; печатает сервер (server/src/print.rs).

CREATE TABLE crm.quote_template (
    id          uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
    label       text    NOT NULL
        CONSTRAINT quote_template_label_check CHECK (btrim(label) = label AND char_length(label) BETWEEN 1 AND 80),
    -- Им печатают, когда шаблон не назван. Такой всегда один.
    is_default  boolean NOT NULL DEFAULT false,
    -- Кто продаёт: имя, адрес, реквизиты.
    seller      text    NOT NULL DEFAULT '' CONSTRAINT quote_template_seller_check CHECK (char_length(seller) <= 2000),
    -- Условия под таблицей.
    terms       text    NOT NULL DEFAULT '' CONSTRAINT quote_template_terms_check CHECK (char_length(terms) <= 20000),
    -- Пусто — стандартный вид: его текст в самом сервере и обновляется вместе с ним.
    body        text    CONSTRAINT quote_template_body_check CHECK (char_length(body) BETWEEN 1 AND 100000),
    -- PNG или JPEG.
    logo        bytea   CONSTRAINT quote_template_logo_check CHECK (octet_length(logo) BETWEEN 1 AND 1048576),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE crm.quote_template IS 'Шаблоны документа квоты; печатает сервер.';

CREATE UNIQUE INDEX quote_template_label_key ON crm.quote_template (lower(label));
CREATE UNIQUE INDEX quote_template_default_key ON crm.quote_template (is_default) WHERE is_default;

INSERT INTO crm.quote_template (label, is_default) VALUES ('Standard', true);

-- Компонент, о котором клиенту не пишут: его цена входит в цену бандла.
SELECT crm.add_field('crm.bundle_component', 'is_hidden_in_documents', 'checkbox', 'Hide in Documents');

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT p.role_id, p.object_rel, 'is_hidden_in_documents', p.can_edit
  FROM crm.field_permission p
 WHERE p.object_rel = 'crm.bundle_component'::regclass AND p.column_name = 'is_included'
ON CONFLICT DO NOTHING;
