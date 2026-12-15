-- 0026_layout_limits.sql
-- Пределы страницы формы в триггерах базы (MC-9, docs/record-page-tabs.md,
-- «Как база держит страницу в согласии со схемой»).
--
-- Новая связь и первый отмеченный «Track history» сами кладут блок на
-- сохранённую форму. Раньше они не смотрели на пределы, которые проверяет
-- сервер при сохранении (server/src/layouts.rs), и могли сделать форму
-- недопустимой: 51-й список или 21-я вкладка — и следующий PUT той же формы
-- получал отказ. Теперь на странице с 50 списками (связанные списки и History
-- вместе) блок не добавляется — администратор ставит его сам; вкладка Related
-- не заводится в набор, где уже 20 вкладок, — список уходит в конец main.
--
-- И новый список встаёт сразу за последним при обходе списком, а не в конец
-- его контейнера: блок History или секция, стоящие после списков, остаются ниже.

-- ---------------------------------------------------------------------------
-- Достигнут ли на странице предел списков: связанные списки и History считаются
-- вместе, как в server/src/layouts.rs (PageCheck::related_lists).
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.page_lists_full(p_page jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    -- MAX_RELATED_LISTS в server/src/layouts.rs; меняя одно, менять и другое.
    c_max_lists CONSTANT integer := 50;
BEGIN
    RETURN (SELECT count(*) FROM crm.page_blocks(p_page) b
             WHERE b.block ->> 'type' IN ('related_list', 'history')) >= c_max_lists;
END;
$$;

-- ---------------------------------------------------------------------------
-- Новая связь: её список встаёт сразу за последним при обходе списком, в тот же
-- контейнер (область или вкладку). Списков нет, но есть History — сразу перед
-- ним, в его контейнер. Нет и History — в первый набор вкладок, если в
-- нём меньше 20 вкладок, добавляется вкладка Related (id related, занят —
-- related-2, related-3…); наборов нет или в первом уже 20 вкладок — список в
-- конец main. На странице уже 50 списков — ничего не добавляется. Форме
-- пользователя списки сами не добавляются (условие триггера из 0018).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.tg_relationship_join_layout() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    -- MAX_TABS в server/src/layouts.rs; меняя одно, менять и другое.
    c_max_tabs CONSTANT integer := 20;
    v_child text;
    v_list  jsonb;
    v_page  jsonb;
    v_path  text[];
    v_ids   text[];
    v_id    text := 'related';
    v_n     integer := 1;
BEGIN
    SELECT relname INTO STRICT v_child FROM pg_class WHERE oid = NEW.child_rel;
    SELECT page INTO v_page FROM crm.record_layout WHERE object_rel = NEW.parent_rel FOR UPDATE;
    IF NOT FOUND OR EXISTS (SELECT 1 FROM crm.page_blocks(v_page) b
                             WHERE b.block ->> 'type' = 'related_list'
                               AND b.block ->> 'object' = v_child AND b.block ->> 'field' = NEW.column_name) THEN
        RETURN NULL;
    END IF;
    IF crm.page_lists_full(v_page) THEN
        RETURN NULL;
    END IF;
    v_list := jsonb_build_object(
        'type', 'related_list', 'object', v_child, 'field', NEW.column_name, 'label', NULL, 'columns', NULL,
        'sort', 'created_date', 'rows', 10, 'visibility', NULL);

    SELECT b.path INTO v_path
      FROM crm.page_blocks(v_page) b
     WHERE b.block ->> 'type' = 'related_list'
     ORDER BY b.n DESC
     LIMIT 1;
    IF v_path IS NOT NULL THEN
        v_page := jsonb_insert(v_page, v_path, v_list, true);
    ELSIF (SELECT b.path FROM crm.page_blocks(v_page) b WHERE b.block ->> 'type' = 'history'
            ORDER BY b.n LIMIT 1) IS NOT NULL THEN
        -- Связанных списков нет, но есть History: список встаёт сразу перед ним.
        SELECT b.path INTO v_path FROM crm.page_blocks(v_page) b
         WHERE b.block ->> 'type' = 'history' ORDER BY b.n LIMIT 1;
        v_page := jsonb_insert(v_page, v_path, v_list, false);
    ELSE
        SELECT b.path || 'tabs'::text INTO v_path
          FROM crm.page_blocks(v_page) b
         WHERE b.block ->> 'type' = 'tabs' AND jsonb_typeof(b.block -> 'tabs') = 'array'
         ORDER BY b.n
         LIMIT 1;
        IF v_path IS NOT NULL AND jsonb_array_length(v_page #> v_path) < c_max_tabs THEN
            SELECT array_agg(t.tab ->> 'id') INTO v_ids FROM crm.page_tabs(v_page) t;
            WHILE v_id = ANY (v_ids) LOOP
                v_n := v_n + 1;
                v_id := 'related-' || v_n;
            END LOOP;
            v_page := jsonb_set(v_page, v_path, (v_page #> v_path) || jsonb_build_array(jsonb_build_object(
                          'id', v_id, 'label', 'Related', 'visibility', NULL, 'blocks', jsonb_build_array(v_list))));
        ELSE
            v_page := v_page || jsonb_build_object('regions',
                          coalesce(v_page -> 'regions', '{}'::jsonb) || jsonb_build_object('main',
                              CASE WHEN jsonb_typeof(v_page #> '{regions,main}') = 'array'
                                   THEN v_page #> '{regions,main}' ELSE '[]'::jsonb END
                              || jsonb_build_array(v_list)));
        END IF;
    END IF;
    UPDATE crm.record_layout SET page = v_page WHERE object_rel = NEW.parent_rel;
    RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Флажок «Track history». Отмечать можно поле, значение которого вводят, а не
-- вычисляют: не is_read_only (Id, автонумерация, Created/Modified, is_deleted,
-- вычисляемое Name контакта, поля конвертации лида) и не сводное. Не больше 20
-- полей на объект. Первое отмеченное поле ставит триггер на таблицу и, если
-- форма объекта настроена и на ней меньше 50 списков, добавляет на неё блок
-- History (в конец контейнера последнего связанного списка, иначе в конец
-- main); снятое последнее — убирает триггер. Уже записанная история остаётся.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.set_field_history(p_object regclass, p_column text, p_on boolean) RETURNS void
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
    -- 50 списков на странице — History не встанет: администратор поставит его сам.
    IF crm.page_lists_full(v_page) THEN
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
