-- 0023_field_history.sql
-- История изменений полей (MC-5, docs/field-history.md): администратор отмечает
-- поля объекта, изменения которых сохраняются, а карточка записи показывает
-- блок History — кто, когда, было → стало.
--
-- Пишет историю триггер базы _field_history на таблице объекта, поэтому путь
-- записи не важен: форма, API, импорт, db.* из триггеров, конвертация лида,
-- каскад master-detail в корзину и из неё, очистка ссылок при окончательном
-- удалении связанной записи. Откат строки импорта, вызова db.* или всего
-- запроса откатывает и её историю. Триггер стоит только на таблицах объектов,
-- где отмечено хотя бы одно поле: у остальных запись не дороже, чем до MC-5.

ALTER TABLE crm.field ADD COLUMN track_history boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN crm.field.track_history IS
    'Изменения поля пишутся в crm.field_history; меняется только через crm.set_field_history.';

CREATE TABLE crm.field_history (
    id            bigint        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    object_rel    regclass      NOT NULL REFERENCES crm.object_type (rel) ON DELETE CASCADE,
    record_id     crm.record_id NOT NULL,
    event         text          NOT NULL
        CONSTRAINT field_history_event_check CHECK (event IN ('created', 'changed', 'deleted', 'restored')),
    -- Поле — только у события changed.
    column_name   text
        CONSTRAINT field_history_column_check CHECK ((event = 'changed') = (column_name IS NOT NULL)),
    -- Значения как в to_jsonb(запись): числа без потери точности, multipicklist —
    -- массив, ссылка — Id записи; NULL — значения не было.
    old_value     jsonb,
    new_value     jsonb,
    -- Пользователь ушёл насовсем — его правки остаются, без автора.
    created_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    created_date  timestamptz   NOT NULL,
    -- Удалённое поле уносит свою историю, удалённый объект — всю.
    CONSTRAINT field_history_field_fkey
        FOREIGN KEY (object_rel, column_name) REFERENCES crm.field (object_rel, column_name) ON DELETE CASCADE
);

COMMENT ON TABLE crm.field_history IS
    'История записей: создание, изменения отмеченных полей, корзина; хранится, пока жива запись.';

-- Карточка показывает историю записи, новые сверху.
CREATE INDEX field_history_record_idx ON crm.field_history (record_id, id DESC);

-- Внешние ключи растущей таблицы: без индексов удаление поля (каскад) или
-- пользователя (SET NULL) читало бы её целиком.
CREATE INDEX field_history_field_idx ON crm.field_history (object_rel, column_name)
    WHERE column_name IS NOT NULL;
CREATE INDEX field_history_user_idx ON crm.field_history (created_by_id)
    WHERE created_by_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Запись истории. Кто — crm.user_id транзакции, без него — системный
-- пользователь; когда — clock_timestamp(), чтобы события одной транзакции
-- различались временем.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.tg_field_history() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_user crm.record_id := coalesce(nullif(current_setting('crm.user_id', true), ''), crm.system_user_id());
    v_old  jsonb;
    v_new  jsonb;
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO crm.field_history (object_rel, record_id, event, created_by_id, created_date)
        VALUES (TG_RELID, NEW.id, 'created', v_user, clock_timestamp());
        RETURN NULL;
    END IF;

    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    -- В обратном порядке полей: карточка показывает новые сверху, и правки одного
    -- сохранения идут в ней в порядке полей.
    INSERT INTO crm.field_history
           (object_rel, record_id, event, column_name, old_value, new_value, created_by_id, created_date)
    SELECT TG_RELID, NEW.id, 'changed', f.column_name,
           nullif(v_old -> f.column_name, 'null'::jsonb), nullif(v_new -> f.column_name, 'null'::jsonb),
           v_user, clock_timestamp()
      FROM crm.field f
      LEFT JOIN pg_attribute a ON a.attrelid = f.object_rel AND a.attname = f.column_name AND NOT a.attisdropped
     WHERE f.object_rel = TG_RELID AND f.track_history
       AND v_old -> f.column_name IS DISTINCT FROM v_new -> f.column_name
     ORDER BY a.attnum DESC NULLS LAST, f.column_name DESC;

    IF OLD.is_deleted IS DISTINCT FROM NEW.is_deleted THEN
        INSERT INTO crm.field_history (object_rel, record_id, event, created_by_id, created_date)
        VALUES (TG_RELID, NEW.id, CASE WHEN NEW.is_deleted THEN 'deleted' ELSE 'restored' END,
                v_user, clock_timestamp());
    END IF;
    RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Флажок «Track history». Отмечать можно поле, значение которого вводят, а не
-- вычисляют: не is_read_only (Id, автонумерация, Created/Modified, is_deleted,
-- вычисляемое Name контакта, поля конвертации лида) и не сводное. Не больше 20
-- полей на объект. Первое отмеченное поле ставит триггер на таблицу и, если
-- форма объекта настроена, добавляет на неё блок History (в контейнер
-- последнего связанного списка, иначе в конец main); снятое последнее —
-- убирает триггер. Уже записанная история остаётся.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.set_field_history(p_object regclass, p_column text, p_on boolean) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    f       crm.field;
    v_count integer;
    v_has_trigger boolean;
    v_page  jsonb;
    v_path  text[];
    v_block jsonb := '{"type": "history", "label": null, "rows": 10, "visibility": null}';
BEGIN
    -- Два администратора, отмечающие поля одного объекта, не превысят предел вдвоём.
    PERFORM 1 FROM crm.object_type WHERE rel = p_object FOR NO KEY UPDATE;
    SELECT * INTO f FROM crm.field WHERE object_rel = p_object AND column_name = p_column FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'field %.% not found', p_object, p_column;
    END IF;
    v_has_trigger := EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = p_object AND tgname = '_field_history');
    IF f.track_history = p_on THEN
        -- Повторная отметка чинит пропавший триггер.
        IF p_on AND NOT v_has_trigger THEN
            EXECUTE format('CREATE TRIGGER _field_history AFTER INSERT OR UPDATE ON %s '
                           'FOR EACH ROW EXECUTE FUNCTION crm.tg_field_history()', p_object);
        END IF;
        RETURN;
    END IF;
    SELECT count(*) INTO v_count FROM crm.field WHERE object_rel = p_object AND track_history;

    IF p_on THEN
        IF EXISTS (SELECT 1 FROM crm.rollup WHERE object_rel = p_object AND column_name = p_column) THEN
            RAISE EXCEPTION 'field "%" cannot track history: it is a roll-up summary field', f.label
                USING HINT = 'not_trackable';
        ELSIF f.is_read_only THEN
            RAISE EXCEPTION 'field "%" cannot track history: its value is set by the system', f.label
                USING HINT = 'not_trackable';
        ELSIF v_count >= 20 THEN
            RAISE EXCEPTION 'at most 20 fields of an object can track history'
                USING HINT = 'history_limit';
        END IF;
    END IF;
    UPDATE crm.field SET track_history = p_on WHERE object_rel = p_object AND column_name = p_column;

    IF NOT p_on THEN
        IF v_count = 1 AND v_has_trigger THEN
            EXECUTE format('DROP TRIGGER _field_history ON %s', p_object);
        END IF;
        RETURN;
    END IF;
    -- Триггер ставится по его отсутствию, а не по счётчику: флажок чинит пропавший.
    IF NOT v_has_trigger THEN
        EXECUTE format('CREATE TRIGGER _field_history AFTER INSERT OR UPDATE ON %s '
                       'FOR EACH ROW EXECUTE FUNCTION crm.tg_field_history()', p_object);
    END IF;
    IF v_count > 0 THEN
        RETURN;
    END IF;

    SELECT page INTO v_page FROM crm.record_layout WHERE object_rel = p_object FOR UPDATE;
    IF NOT FOUND OR EXISTS (SELECT 1 FROM crm.page_blocks(v_page) b WHERE b.block ->> 'type' = 'history') THEN
        RETURN;
    END IF;
    SELECT b.container INTO v_path
      FROM crm.page_blocks(v_page) b
     WHERE b.block ->> 'type' = 'related_list'
     ORDER BY b.n DESC
     LIMIT 1;
    IF v_path IS NOT NULL THEN
        v_page := jsonb_set(v_page, v_path, (v_page #> v_path) || jsonb_build_array(v_block));
    ELSE
        v_page := v_page || jsonb_build_object('regions',
                      coalesce(v_page -> 'regions', '{}'::jsonb) || jsonb_build_object('main',
                          CASE WHEN jsonb_typeof(v_page #> '{regions,main}') = 'array'
                               THEN v_page #> '{regions,main}' ELSE '[]'::jsonb END
                          || jsonb_build_array(v_block)));
    END IF;
    UPDATE crm.record_layout SET page = v_page WHERE object_rel = p_object;
END;
$$;

-- Удалённое поле уносит свою историю (внешний ключ); если оно было последним
-- отмеченным, триггер с таблицы уходит, как при снятом флажке. При удалении
-- объекта поля удаляются, пока таблица ещё есть (crm.drop_object).
CREATE FUNCTION crm.tg_field_leave_history() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = OLD.object_rel) THEN
        RETURN NULL;
    END IF;
    -- Та же блокировка, что у crm.set_field_history: параллельная отметка другого
    -- поля либо завершится до проверки, либо подождёт. Проверка — отдельной
    -- командой, со свежим снимком.
    PERFORM 1 FROM crm.object_type WHERE rel = OLD.object_rel FOR NO KEY UPDATE;
    IF NOT EXISTS (SELECT 1 FROM crm.field WHERE object_rel = OLD.object_rel AND track_history)
       AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = OLD.object_rel AND tgname = '_field_history') THEN
        EXECUTE format('DROP TRIGGER _field_history ON %s', OLD.object_rel);
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER field_leave_history AFTER DELETE ON crm.field
    FOR EACH ROW WHEN (OLD.track_history)
    EXECUTE FUNCTION crm.tg_field_leave_history();

-- ---------------------------------------------------------------------------
-- Окончательное удаление: как в 0009, и история записи стирается. Detail-записи
-- master-detail удаляются здесь же, каждая своим триггером, — их история тоже.
-- Стирается последней: очистка ссылок может изменить и саму запись.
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
    RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- Блок History на странице формы: {"type": "history", "label", "rows",
-- "visibility"} — в области или на вкладке, не больше одного на страницу.
-- Его условия видимости учитываются, как условия секций и списков: в «где
-- упоминается поле» (crm.field_usage); при удалении поля их чистит
-- crm.block_without_field, как у любого блока, кроме секции.
-- ---------------------------------------------------------------------------

-- Как в 0019, и с условиями блока History.
CREATE OR REPLACE FUNCTION crm.page_condition_fields(p_page jsonb) RETURNS SETOF text
LANGUAGE sql IMMUTABLE AS $$
    WITH visibility AS (
        SELECT b.block -> 'visibility' AS v
          FROM crm.page_blocks(p_page) b
         WHERE b.block ->> 'type' IN ('section', 'related_list', 'history')
        UNION ALL
        SELECT f -> 'visibility'
          FROM crm.page_blocks(p_page) b
         CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN b.block ->> 'type' = 'section' AND jsonb_typeof(b.block -> 'fields') = 'array'
                        THEN b.block -> 'fields' ELSE '[]'::jsonb END) AS f
        UNION ALL
        SELECT t.tab -> 'visibility' FROM crm.page_tabs(p_page) t
    )
    SELECT c ->> 'field'
      FROM visibility
     CROSS JOIN LATERAL jsonb_array_elements(
               CASE WHEN jsonb_typeof(v -> 'conditions') = 'array' THEN v -> 'conditions' ELSE '[]'::jsonb END) AS c
$$;

COMMENT ON COLUMN crm.record_layout.page IS
    'Страница формы: {"template", "regions": {область: [блок]}}; блоки — секции, связанные списки, History, наборы вкладок.';
