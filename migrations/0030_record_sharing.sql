-- 0030_record_sharing.sql
-- Ручное расшаривание записи (MC-15, docs/record-sharing.md): владелец, его
-- руководители, роль с Modify all и администратор открывают запись отдельным
-- пользователям — на чтение или на чтение и правку. Условие доступа с учётом
-- перечня строит сервер (server/src/access.rs).
--
-- Перечень записи стирается, когда у неё меняется владелец (триггер
-- _owner_change на таблице объекта, путь смены не важен), когда запись удаляют
-- окончательно (crm.tg_before_delete) и когда у объекта удаляют поле владельца.
-- Удалённый насовсем получатель и удалённый объект уносят свои строки каскадом.

CREATE TABLE crm.record_share (
    -- Запись любого объекта с владельцем; Id уникален между объектами.
    record_id     crm.record_id NOT NULL,
    object_rel    regclass      NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    -- Кому открыта запись. Получатель в корзине остаётся в перечне.
    user_id       crm.record_id NOT NULL REFERENCES crm.app_user (id) ON DELETE CASCADE,
    -- false — только чтение, true — чтение и правка.
    can_edit      boolean       NOT NULL DEFAULT false,
    -- Кто открыл; ушёл насовсем — строка остаётся, без него.
    created_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    created_date  timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (record_id, user_id)
);

COMMENT ON TABLE crm.record_share IS
    'Ручной доступ к записям: кому открыта запись и можно ли её менять; стирается при смене владельца.';

-- Что открыто пользователю (и его подчинённым) в объекте: условие доступа берёт
-- отсюда Id записей одним проходом по индексу.
CREATE INDEX record_share_user_idx ON crm.record_share (user_id, object_rel) INCLUDE (record_id, can_edit);
-- Внешние ключи растущей таблицы: без индексов удаление объекта (каскад) или
-- пользователя, открывшего доступ (SET NULL), читало бы её целиком.
CREATE INDEX record_share_object_idx ON crm.record_share (object_rel);
CREATE INDEX record_share_created_by_idx ON crm.record_share (created_by_id)
    WHERE created_by_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Смена владельца стирает перечень записи. Триггер стоит на таблице каждого
-- объекта с владельцем (crm.has_owner): на уже существующих его ставит эта
-- миграция, на новых — появление поля владельца в реестре полей, каким бы путём
-- оно ни появилось (crm.add_owner_field, своё поле owner_id в менеджере объектов).
-- Сервер блокирует строку записи (FOR NO KEY UPDATE) и при правке, и при работе
-- с перечнем, поэтому выдача доступа и передача записи идут по очереди.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_owner_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM crm.record_share WHERE record_id = NEW.id;
    RETURN NULL;
END;
$$;

-- Ставит триггер смены владельца на таблицу объекта, если его там нет.
-- Без `OF owner_id`: такой триггер не срабатывает, если владельца подменил BEFORE-
-- триггер базы, а колонки в SET оператора нет. WHEN сам отсекает правки без смены.
CREATE FUNCTION crm.add_owner_change_trigger(p_object regclass) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = p_object AND tgname = '_owner_change') THEN
        EXECUTE format('CREATE TRIGGER _owner_change AFTER UPDATE ON %s FOR EACH ROW '
                       'WHEN (OLD.owner_id IS DISTINCT FROM NEW.owner_id) '
                       'EXECUTE FUNCTION crm.tg_owner_change()', p_object);
    END IF;
END;
$$;

-- Поле владельца появилось в реестре — колонка уже есть (crm.add_field пишет
-- реестр последним).
CREATE FUNCTION crm.tg_field_owner_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM crm.add_owner_change_trigger(NEW.object_rel);
    RETURN NULL;
END;
$$;

CREATE TRIGGER field_owner_change AFTER INSERT ON crm.field
    FOR EACH ROW WHEN (NEW.column_name = 'owner_id' AND NEW.references_rel = 'crm.app_user'::regclass)
    EXECUTE FUNCTION crm.tg_field_owner_change();

SELECT crm.add_owner_change_trigger(rel) FROM crm.object_type WHERE crm.has_owner(rel);

-- ---------------------------------------------------------------------------
-- Окончательное удаление: как в 0023, и перечень записи стирается.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_before_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    r      record;
    v_prev text := coalesce(current_setting('crm.purging', true), '');
BEGIN
    IF NOT OLD.is_deleted THEN
        RAISE EXCEPTION 'record % is not in the recycle bin', OLD.id
            USING HINT = 'Use crm.delete_record(id) to move it to the recycle bin, then crm.purge_record(id)';
    END IF;
    PERFORM set_config('crm.purging', concat_ws(',', nullif(v_prev, ''), OLD.id), true);
    FOR r IN SELECT child_rel, column_name
               FROM crm.relationship
              WHERE parent_rel = TG_RELID AND type = 'masterdetail'
    LOOP
        -- Дочерние записи уже в корзине вместе с главной. Первая команда —
        -- страховка для записи, созданной параллельно с удалением главной.
        EXECUTE format('UPDATE %s SET is_deleted = true WHERE %I = $1 AND NOT is_deleted',
                       r.child_rel, r.column_name) USING OLD.id;
        EXECUTE format('DELETE FROM %s WHERE %I = $1', r.child_rel, r.column_name) USING OLD.id;
    END LOOP;
    PERFORM crm.clear_lookups(TG_RELID, OLD.id);
    PERFORM set_config('crm.purging', v_prev, true);
    DELETE FROM crm.cascade_delete WHERE record_id = OLD.id;
    DELETE FROM crm.recently_viewed WHERE record_id = OLD.id;
    DELETE FROM crm.field_history WHERE record_id = OLD.id;
    DELETE FROM crm.record_share WHERE record_id = OLD.id;
    RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- Удаление поля: как в 0019; у поля владельца ещё и триггер смены владельца и
-- перечни записей объекта.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.drop_field(p_object regclass, p_column text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    v_blockers text[];
    v_schema   text;
    v_table    text;
    v_type     text;
    r          record;
BEGIN
    -- Сразу та блокировка, которую всё равно возьмёт DROP COLUMN: два удаления
    -- подряд не встанут друг другу поперёк.
    EXECUTE format('LOCK TABLE %s IN ACCESS EXCLUSIVE MODE', p_object);
    v_blockers := crm.field_blockers(p_object, p_column);
    IF cardinality(v_blockers) > 0 THEN
        RAISE EXCEPTION 'field "%" cannot be deleted: %',
            (SELECT label FROM crm.field WHERE object_rel = p_object AND column_name = p_column),
            array_to_string(v_blockers, '; ');
    END IF;
    SELECT n.nspname, c.relname INTO STRICT v_schema, v_table
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.oid = p_object;

    -- Представления списков и форма перестают упоминать поле. По одному имени за
    -- раз: у объекта, ссылающегося на себя, их несколько.
    FOR r IN SELECT * FROM crm.field_paths(p_object, p_column) LOOP
        UPDATE crm.list_view v
           SET filter  = crm.filter_without(v.filter, r.exact, r.prefix),
               sort    = CASE WHEN crm.path_matches(ltrim(v.sort, '-'), r.exact, r.prefix) THEN 'name' ELSE v.sort END,
               -- Не осталось ни одной колонки — стандартный набор.
               columns = (SELECT array_agg(x.col ORDER BY x.n)
                            FROM unnest(v.columns) WITH ORDINALITY AS x (col, n)
                           WHERE NOT crm.path_matches(x.col, r.exact, r.prefix))
         WHERE v.object_rel = r.view_rel;
    END LOOP;
    UPDATE crm.record_layout
       SET page = crm.page_map(page, 'crm.block_without_field', p_column)
     WHERE object_rel = p_object;

    SELECT type INTO v_type FROM crm.relationship WHERE child_rel = p_object AND column_name = p_column;
    IF v_type = 'masterdetail' THEN
        EXECUTE format('DROP TRIGGER IF EXISTS %I ON %s', 'master_' || p_column, p_object);
        -- Записи, ушедшие в корзину вслед за этой главной, больше с ней не связаны.
        -- У объекта-связки они теперь ждут другую главную запись, если та тоже в
        -- корзине; остальные остаются в корзине сами по себе.
        FOR r IN SELECT column_name, parent_rel
                   FROM crm.relationship
                  WHERE child_rel = p_object AND type = 'masterdetail' AND column_name <> p_column
        LOOP
            EXECUTE format(
                'UPDATE crm.cascade_delete x SET master_id = c.%2$I
                   FROM %1$s c JOIN %3$s p ON p.id = c.%2$I
                  WHERE x.record_id = c.id AND x.master_id = c.%4$I AND p.is_deleted',
                p_object, r.column_name, r.parent_rel, p_column);
        END LOOP;
        EXECUTE format('DELETE FROM crm.cascade_delete x USING %s c
                         WHERE x.record_id = c.id AND x.master_id = c.%I', p_object, p_column);
    END IF;
    DELETE FROM crm.relationship WHERE child_rel = p_object AND column_name = p_column;

    -- Без владельца ручного доступа нет: перечни объекта стираются, как при смене
    -- владельца, а триггер смены владельца держит колонку — уходит раньше неё.
    IF p_column = 'owner_id' AND crm.has_owner(p_object) THEN
        EXECUTE format('DROP TRIGGER IF EXISTS _owner_change ON %s', p_object);
        DELETE FROM crm.record_share WHERE object_rel = p_object;
    END IF;

    -- Представление объекта держит колонку; ограничения и индексы уходят с ней.
    EXECUTE format('DROP VIEW IF EXISTS %I.%I', v_schema, 'v_' || v_table);
    EXECUTE format('ALTER TABLE %s DROP COLUMN %I', p_object, p_column);
    PERFORM crm.refresh_object_view(p_object);

    -- Значения пиклиста и описание сводного поля удаляются следом.
    DELETE FROM crm.field WHERE object_rel = p_object AND column_name = p_column;
END;
$$;
