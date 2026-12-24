-- 0075_sales_forecast.sql
-- Прогноз продаж (docs/sales-forecast.md): вероятность и категория прогноза у стадии сделки, ожидаемая сумма, планы продаж.

-- ---------------------------------------------------------------------------
-- Настройка стадии: тип, вероятность, категория прогноза. Лежит у значения пиклиста opportunity.stage.
-- ---------------------------------------------------------------------------

ALTER TABLE crm.picklist_value
    ADD COLUMN stage_type        text,
    ADD COLUMN probability       numeric(3, 0),
    ADD COLUMN forecast_category text,
    -- Либо ничего, либо всё — и только у стадии. У закрытой стадии вероятность и категория следуют из типа.
    ADD CONSTRAINT picklist_value_stage_check CHECK (
        num_nulls(stage_type, probability, forecast_category) = 3
        OR (num_nulls(stage_type, probability, forecast_category) = 0
            AND object_rel = 'crm.opportunity'::regclass AND column_name = 'stage'
            AND CASE stage_type
                    WHEN 'open' THEN probability BETWEEN 0 AND 100
                                     AND forecast_category IN ('Pipeline', 'Best Case', 'Commit', 'Omitted')
                    WHEN 'won'  THEN probability = 100 AND forecast_category = 'Closed'
                    WHEN 'lost' THEN probability = 0 AND forecast_category = 'Omitted'
                    ELSE false END));

COMMENT ON COLUMN crm.picklist_value.stage_type IS 'У стадии сделки: open — в работе, won — выиграна, lost — проиграна. NULL — не настроена: open.';
COMMENT ON COLUMN crm.picklist_value.probability IS 'У стадии сделки: вероятность, которую получает сделка, перейдя в неё, %.';
COMMENT ON COLUMN crm.picklist_value.forecast_category IS 'У стадии сделки: категория прогноза, которую получает сделка, перейдя в неё.';

UPDATE crm.picklist_value v
   SET stage_type = s.stage_type, probability = s.probability, forecast_category = s.category
  FROM (VALUES ('Prospecting',          'open', 10,  'Pipeline'),
               ('Qualification',        'open', 10,  'Pipeline'),
               ('Needs Analysis',       'open', 20,  'Pipeline'),
               ('Value Proposition',    'open', 50,  'Pipeline'),
               ('Id. Decision Makers',  'open', 60,  'Pipeline'),
               ('Perception Analysis',  'open', 70,  'Best Case'),
               ('Proposal/Price Quote', 'open', 75,  'Best Case'),
               ('Negotiation/Review',   'open', 90,  'Commit'),
               ('Closed Won',           'won',  100, 'Closed'),
               ('Closed Lost',          'lost', 0,   'Omitted')) AS s (value, stage_type, probability, category)
 WHERE v.object_rel = 'crm.opportunity'::regclass AND v.column_name = 'stage' AND v.value = s.value;

-- ---------------------------------------------------------------------------
-- Поля сделки
-- ---------------------------------------------------------------------------

SELECT crm.add_field('crm.opportunity', 'forecast_category', 'picklist', 'Forecast Category');
SELECT crm.add_field('crm.opportunity', 'expected_revenue',  'decimal',  'Expected Revenue');
SELECT crm.add_field('crm.opportunity', 'is_closed',         'checkbox', 'Closed');
SELECT crm.add_field('crm.opportunity', 'is_won',            'checkbox', 'Won');
SELECT crm.set_picklist_values('crm.opportunity', 'forecast_category', ARRAY['Pipeline', 'Best Case', 'Commit', 'Closed', 'Omitted']);
UPDATE crm.field SET is_read_only = true
 WHERE object_rel = 'crm.opportunity'::regclass AND column_name IN ('expected_revenue', 'is_closed', 'is_won');

COMMENT ON COLUMN crm.opportunity.expected_revenue IS 'Сумма × вероятность. Считает триггер stage_outcome.';

-- Всё, что следует из стадии. Триггер базы, а не путь сохранения: сумму сделки меняют и мимо него — сводное поле, основная
-- квота (crm.sync_deal_products).
CREATE FUNCTION crm.tg_stage_outcome() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_type        text;
    v_probability numeric;
    v_category    text;
    v_moved       boolean;
BEGIN
    SELECT coalesce(v.stage_type, 'open'), coalesce(v.probability, 0), coalesce(v.forecast_category, 'Pipeline')
      INTO v_type, v_probability, v_category
      FROM crm.picklist_value v
     WHERE v.object_rel = TG_RELID AND v.column_name = 'stage' AND v.value = NEW.stage;
    IF NOT FOUND THEN
        -- Значения уже нет в пиклисте: сделка, которая в нём закрыта, закрытой и остаётся.
        v_type := 'open';
        IF TG_OP = 'UPDATE' AND NEW.stage IS NOT DISTINCT FROM OLD.stage AND OLD.is_closed THEN
            v_type := CASE WHEN OLD.is_won THEN 'won' ELSE 'lost' END;
        END IF;
        v_probability := CASE v_type WHEN 'won' THEN 100 ELSE 0 END;
        v_category := CASE v_type WHEN 'won' THEN 'Closed' WHEN 'lost' THEN 'Omitted' ELSE 'Pipeline' END;
    END IF;

    NEW.is_closed := v_type <> 'open';
    NEW.is_won := v_type = 'won';
    IF TG_OP = 'UPDATE' THEN
        v_moved := NEW.stage IS DISTINCT FROM OLD.stage OR NEW.is_closed <> OLD.is_closed;
        -- Вместе со стадией поставили и своё значение — оно остаётся.
        IF v_moved AND NEW.probability IS NOT DISTINCT FROM OLD.probability THEN
            NEW.probability := NULL;
        END IF;
        IF v_moved AND NEW.forecast_category IS NOT DISTINCT FROM OLD.forecast_category THEN
            NEW.forecast_category := NULL;
        END IF;
    END IF;
    IF NEW.is_closed THEN
        NEW.probability := v_probability;
        NEW.forecast_category := v_category;
    ELSE
        NEW.probability := coalesce(NEW.probability, v_probability);
        NEW.forecast_category := coalesce(nullif(NEW.forecast_category, ''), v_category);
        IF NEW.forecast_category = 'Closed' THEN
            RAISE EXCEPTION 'only a won deal is in the category "Closed": change the stage'
                USING HINT = 'validation_failed', COLUMN = 'forecast_category';
        END IF;
    END IF;
    NEW.expected_revenue := round(NEW.amount * NEW.probability / 100, 2);
    RETURN NEW;
END;
$$;

CREATE TRIGGER stage_outcome BEFORE INSERT OR UPDATE ON crm.opportunity
    FOR EACH ROW EXECUTE FUNCTION crm.tg_stage_outcome();

-- Администратор сменил тип стадий: сделки, которые в них стоят, закрываются или открываются заново. Удалённую сделку
-- закроет или откроет возврат из корзины. Перед правкой пиклиста вызывающий берёт crm.lock_deals_for_stages().
-- p_first — стадии, которые настроили впервые: до этого взять вероятность их сделкам было неоткуда, и нетронутый ноль
-- заменяется настройкой стадии (у сделки в корзине он останется: её править нельзя).
CREATE FUNCTION crm.apply_stage_types(p_first text[] DEFAULT '{}') RETURNS void
LANGUAGE sql
SET crm.system_update = 'on'
AS $$
    UPDATE crm.opportunity SET probability = NULL, forecast_category = NULL
     WHERE stage = ANY (p_first) AND NOT is_closed AND NOT is_deleted AND probability = 0 AND forecast_category = 'Pipeline';
    UPDATE crm.opportunity o SET stage = o.stage
      FROM crm.picklist_value v
     WHERE v.object_rel = 'crm.opportunity'::regclass AND v.column_name = 'stage' AND v.value = o.stage
       AND NOT o.is_deleted
       AND (o.is_closed, o.is_won) IS DISTINCT FROM (coalesce(v.stage_type, 'open') <> 'open', coalesce(v.stage_type, 'open') = 'won');
$$;

-- Сделка, которая сохраняется прямо сейчас, прочла прежний тип стадии. EXCLUSIVE ждёт и тех, кто пока только занял
-- строку (FOR UPDATE), — иначе взаимоблокировка; читать сделки можно.
CREATE FUNCTION crm.lock_deals_for_stages() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    LOCK TABLE crm.opportunity IN EXCLUSIVE MODE;
END;
$$;

-- ---------------------------------------------------------------------------
-- Планы продаж
-- ---------------------------------------------------------------------------

CREATE TABLE crm.sales_plan (
    user_id            crm.record_id NOT NULL REFERENCES crm.app_user (id) ON DELETE CASCADE,
    month              date          NOT NULL CONSTRAINT sales_plan_month_check CHECK (extract(day FROM month) = 1),
    -- План руководителя — на всю его команду; не задан — складывается из планов подчинённых (server/src/forecast.rs).
    amount             numeric(18, 2) NOT NULL CONSTRAINT sales_plan_amount_check CHECK (amount >= 0),
    last_modified_by_id crm.record_id REFERENCES crm.app_user (id) ON DELETE SET NULL,
    last_modified_date  timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, month)
);
CREATE INDEX sales_plan_last_modified_by_id_idx ON crm.sales_plan (last_modified_by_id);
CREATE INDEX sales_plan_month_idx ON crm.sales_plan (month);
CREATE INDEX opportunity_close_date_idx ON crm.opportunity (close_date) WHERE NOT is_deleted;

COMMENT ON TABLE crm.sales_plan IS 'План продаж пользователя на месяц.';

-- ---------------------------------------------------------------------------
-- Права. Закрыта ли сделка, видит каждый, кто видит стадию. Категория — как вероятность; ожидаемая сумма — тому, кто видит
-- и сумму, и вероятность: иначе одна выдала бы другую.
-- ---------------------------------------------------------------------------

INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT r.id, 'crm.opportunity'::regclass, x.name, false
  FROM crm.role r CROSS JOIN (VALUES ('is_closed'), ('is_won')) AS x (name)
ON CONFLICT DO NOTHING;
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT p.role_id, p.object_rel, 'forecast_category', p.can_edit
  FROM crm.field_permission p
 WHERE p.object_rel = 'crm.opportunity'::regclass AND p.column_name = 'probability'
ON CONFLICT DO NOTHING;
INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
SELECT p.role_id, p.object_rel, 'expected_revenue', false
  FROM crm.field_permission p
 WHERE p.object_rel = 'crm.opportunity'::regclass AND p.column_name = 'probability'
   AND EXISTS (SELECT 1 FROM crm.field_permission a
                WHERE a.role_id = p.role_id AND a.object_rel = p.object_rel AND a.column_name = 'amount')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Категории прогноза можно переименовать, но не менять их набор: 0074 + forecast_category.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION crm.check_picklist_values(p_object regclass, p_column text) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
    r record;
BEGIN
    IF p_column = 'visibility'
       AND EXISTS (SELECT 1 FROM crm.object_type WHERE rel = p_object AND record_visibility)
       AND ARRAY(SELECT value FROM crm.picklist_value WHERE object_rel = p_object AND column_name = p_column AND is_active
                  ORDER BY value COLLATE "C") <> ARRAY['Managers', 'Owner', 'Related'] THEN
        RAISE EXCEPTION 'the values of this field decide who sees a record: they can be renamed, but not added or removed'
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
    IF p_object = 'crm.task'::regclass AND p_column = 'status'
       AND NOT EXISTS (SELECT 1 FROM crm.picklist_value
                        WHERE object_rel = p_object AND column_name = p_column AND value = 'Completed' AND is_active) THEN
        RAISE EXCEPTION 'the value "Completed" closes a task: it can be renamed, but not removed'
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
    -- Состояние заказа и работу строки ставит система; у состояния строки могут быть и свои значения: это «в работе».
    SELECT x.value INTO r
      FROM (SELECT unnest(CASE WHEN p_object = 'crm.order_line'::regclass AND p_column = 'action' THEN ARRAY['Add', 'Remove', 'Change', 'None']
                               WHEN p_object IN ('crm.sales_order'::regclass, 'crm.order_line'::regclass) AND p_column = 'status'
                               THEN ARRAY['Not started', 'In progress', 'Completed', 'Cancelled'] END)) AS x (value)
     WHERE NOT EXISTS (SELECT 1 FROM crm.picklist_value
                        WHERE object_rel = p_object AND column_name = p_column AND value = x.value AND is_active) LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'orders use the value "%": it can be renamed, but not removed', r.value
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
    IF p_object = 'crm.opportunity'::regclass AND p_column = 'forecast_category' THEN
        SELECT x.value INTO r FROM unnest(ARRAY['Pipeline', 'Best Case', 'Commit', 'Closed', 'Omitted']) AS x (value)
         WHERE NOT EXISTS (SELECT 1 FROM crm.picklist_value
                            WHERE object_rel = p_object AND column_name = p_column AND value = x.value AND is_active) LIMIT 1;
        IF NOT FOUND THEN
            SELECT v.value INTO r FROM crm.picklist_value v
             WHERE v.object_rel = p_object AND v.column_name = p_column
               AND v.value <> ALL (ARRAY['Pipeline', 'Best Case', 'Commit', 'Closed', 'Omitted']) LIMIT 1;
        END IF;
        IF FOUND THEN
            RAISE EXCEPTION 'the forecast is counted by these categories: "%" can be renamed, but not added or removed', r.value
                USING HINT = 'validation_failed', COLUMN = p_column;
        END IF;
    END IF;
    SELECT k.label, m.value INTO r
      FROM crm.activity_kind k CROSS JOIN crm.activity_kind_missing(k) m
     WHERE k.object_rel = p_object AND m.field = p_column
     ORDER BY k.sort_order, k.key LIMIT 1;
    IF FOUND THEN
        RAISE EXCEPTION 'the activity type "%" uses the value "%": it can be renamed, but not removed', r.label, r.value
            USING HINT = 'validation_failed', COLUMN = p_column;
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Сделки, которые уже есть
-- ---------------------------------------------------------------------------

SET LOCAL crm.system_update = 'on';
UPDATE crm.opportunity SET stage = stage WHERE NOT is_deleted;
SET LOCAL crm.system_update = 'off';
