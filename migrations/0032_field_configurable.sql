-- 0032_field_configurable.sql
-- Снятие обязательности возвращает поле ролям как было (MC-17, docs/field-permissions.md).
--
-- Уровень none хранится как отсутствие строки crm.field_permission, поэтому по
-- строкам не отличить роль, от которой поле было закрыто до включения
-- обязательности, от роли, которой поле никогда не настраивали. Различает их
-- память поля: was_configurable — поле хотя бы раз было настраиваемым для ролей.
-- Такое поле при снятии обязательности возвращается ровно с сохранёнными
-- строками: роль без строки — без поля, в том числе роль, созданная, пока поле
-- было обязательным. Право edit всем ролям без строки (0029) получает только
-- поле, созданное обязательным, когда оно перестаёт им быть впервые: до этого
-- его настраивать было нельзя, и закрывать его никто не решал.

ALTER TABLE crm.field ADD COLUMN was_configurable boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN crm.field.was_configurable IS
    'Поле хотя бы раз было настраиваемым для ролей (не всегда открытым): снятие обязательности не выдаёт ему прав.';

-- Поля, какие есть: настраиваемое сейчас — было настраиваемым; строки прав бывают
-- только у полей, бывших настраиваемыми (сейчас открытое поле хранит их на время
-- обязательности).
UPDATE crm.field f SET was_configurable = true
 WHERE NOT crm.field_is_open(f)
    OR EXISTS (SELECT 1 FROM crm.field_permission p
                WHERE p.object_rel = f.object_rel AND p.column_name = f.column_name);

-- ---------------------------------------------------------------------------
-- Отметка: поле, которое стало (или создано) настраиваемым, помнит это навсегда.
-- Поле владельца открыто по имени, и то, что add_owner_field создаёт его
-- необязательным и делает обязательным следующим UPDATE, отметки не ставит.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_field_was_configurable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT crm.field_is_open(NEW) OR (TG_OP = 'UPDATE' AND OLD.was_configurable) THEN
        NEW.was_configurable := true;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER field_was_configurable
    BEFORE INSERT OR UPDATE ON crm.field
    FOR EACH ROW EXECUTE FUNCTION crm.tg_field_was_configurable();

-- ---------------------------------------------------------------------------
-- Поле перестало быть обязательным — оно стало настраиваемым. Поле, которое уже
-- было настраиваемым, возвращается с сохранёнными строками как есть. Поле,
-- созданное обязательным и ставшее настраиваемым впервые, роли без настройки
-- (включая роли в корзине) получают с правом его менять: так от снятия флажка
-- ничего не пропадает.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_field_not_required() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT crm.field_is_open(NEW) AND NOT OLD.was_configurable THEN
        INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
        SELECT r.id, NEW.object_rel, NEW.column_name, true FROM crm.role r
        ON CONFLICT DO NOTHING;
    END IF;
    RETURN NULL;
END;
$$;
