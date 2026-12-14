-- 0002_account_contact.sql
-- Стандартные объекты Account ('001') и Contact ('003').
--
-- Связи заданы обычными внешними ключами. Поведение при удалении родителя
-- (каскад в корзину, очистка ссылки) появится вместе с типами связей
-- lookup / master-detail; до тех пор окончательно удалить Account, на который
-- ссылаются контакты или дочерние Account, нельзя.
--
-- type, industry, salutation — будущие пиклисты; пока это свободный текст.

-- ---------------------------------------------------------------------------
-- Account
-- ---------------------------------------------------------------------------

CREATE TABLE crm.account (
    owner_id             crm.record_id NOT NULL DEFAULT crm.current_user_id()
        CONSTRAINT account_owner_id_fkey REFERENCES crm.app_user (id),
    parent_id            crm.record_id,
    account_number       text,
    type                 text,
    industry             text,
    phone                text,
    fax                  text,
    website              text,
    annual_revenue       numeric(18, 2),
    number_of_employees  integer,
    billing_street       text,
    billing_city         text,
    billing_state        text,
    billing_postal_code  text,
    billing_country      text,
    shipping_street      text,
    shipping_city        text,
    shipping_state       text,
    shipping_postal_code text,
    shipping_country     text,
    description          text,
    CONSTRAINT account_parent_not_self_check CHECK (parent_id <> id)
) INHERITS (crm.sobject);

SELECT crm.register_object('crm.account', '001', 'Account');

ALTER TABLE crm.account
    ADD CONSTRAINT account_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES crm.account (id);

CREATE INDEX account_owner_id_idx  ON crm.account (owner_id);
CREATE INDEX account_parent_id_idx ON crm.account (parent_id);

COMMENT ON TABLE  crm.account IS 'Account — организация или клиент.';
COMMENT ON COLUMN crm.account.owner_id IS 'Владелец записи; по умолчанию текущий пользователь.';
COMMENT ON COLUMN crm.account.parent_id IS 'Родительский Account в иерархии.';

-- ---------------------------------------------------------------------------
-- Contact
-- ---------------------------------------------------------------------------

-- Name у объектов-персон не вводится, а собирается из first_name и last_name.
-- Срабатывает после _system_fields (порядок по имени триггера).
CREATE FUNCTION crm.tg_person_name() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.name := concat_ws(' ', nullif(btrim(NEW.first_name), ''), btrim(NEW.last_name));
    RETURN NEW;
END;
$$;

CREATE TABLE crm.contact (
    owner_id            crm.record_id NOT NULL DEFAULT crm.current_user_id()
        CONSTRAINT contact_owner_id_fkey REFERENCES crm.app_user (id),
    account_id          crm.record_id
        CONSTRAINT contact_account_id_fkey REFERENCES crm.account (id),
    reports_to_id       crm.record_id,
    salutation          text,
    first_name          text
        CONSTRAINT contact_first_name_check CHECK (char_length(first_name) <= 40),
    last_name           text NOT NULL
        CONSTRAINT contact_last_name_check CHECK (btrim(last_name) <> '' AND char_length(last_name) <= 80),
    title               text,
    department          text,
    email               text,
    phone               text,
    mobile_phone        text,
    birthdate           date,
    mailing_street      text,
    mailing_city        text,
    mailing_state       text,
    mailing_postal_code text,
    mailing_country     text,
    description         text,
    CONSTRAINT contact_reports_to_not_self_check CHECK (reports_to_id <> id)
) INHERITS (crm.sobject);

SELECT crm.register_object('crm.contact', '003', 'Contact');

ALTER TABLE crm.contact
    ADD CONSTRAINT contact_reports_to_id_fkey FOREIGN KEY (reports_to_id) REFERENCES crm.contact (id);

CREATE TRIGGER person_name BEFORE INSERT OR UPDATE ON crm.contact
    FOR EACH ROW EXECUTE FUNCTION crm.tg_person_name();

CREATE INDEX contact_owner_id_idx      ON crm.contact (owner_id);
CREATE INDEX contact_account_id_idx    ON crm.contact (account_id);
CREATE INDEX contact_reports_to_id_idx ON crm.contact (reports_to_id);
CREATE INDEX contact_email_idx         ON crm.contact (lower(email));

COMMENT ON TABLE  crm.contact IS 'Contact — человек, обычно связанный с Account.';
COMMENT ON COLUMN crm.contact.name IS 'Собирается из first_name и last_name, вручную не редактируется.';
COMMENT ON COLUMN crm.contact.owner_id IS 'Владелец записи; по умолчанию текущий пользователь.';
COMMENT ON COLUMN crm.contact.account_id IS 'Account, к которому относится контакт.';
COMMENT ON COLUMN crm.contact.reports_to_id IS 'Контакт-руководитель.';
