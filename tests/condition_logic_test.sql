-- Проверки логики условий по номерам: удаление поля убирает его условия и их номера.
-- Запуск: psql -v ON_ERROR_STOP=1 -f tests/condition_logic_test.sql
-- Всё выполняется в одной транзакции и откатывается.

BEGIN;

DO $$
DECLARE
    r record;
    v_left text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('1 AND (2 OR 3)',                 ARRAY[1],       '(1 OR 2)'),
        ('1 AND (2 OR 3)',                 ARRAY[2],       '1 AND 2'),
        ('1 AND (2 OR 3)',                 ARRAY[2, 3],    '1'),
        ('1 AND (2 OR 3)',                 ARRAY[1, 2, 3], NULL),
        ('1 AND 2 AND 3',                  ARRAY[2],       '1 AND 2'),
        ('1 AND 2 AND 3',                  ARRAY[3],       '1 AND 2'),
        ('not (1 or 2) and 3',             ARRAY[1],       'NOT 1 AND 2'),
        ('NOT 1 OR 2',                     ARRAY[1],       '1'),
        ('NOT (1 AND NOT (2)) OR 3',       ARRAY[1, 2],    '1'),
        ('(1 AND 2) OR (1 AND 3)',         ARRAY[1],       '1 OR 2'),
        ('1 OR 2 OR 11 OR 3 OR 4 OR 5 OR 6 OR 7 OR 8 OR 9 OR 10', ARRAY[1, 10], '1 OR 9 OR 2 OR 3 OR 4 OR 5 OR 6 OR 7 OR 8')
    ) AS x (expression, removed, expected) LOOP
        v_left := crm.condition_logic_without(r.expression, r.removed);
        ASSERT v_left IS NOT DISTINCT FROM r.expected,
            format('%s without %s: %s, expected %s', r.expression, r.removed, v_left, r.expected);
    END LOOP;

    -- Условия без выражения и фильтр, которого правка не касается, — как были.
    ASSERT crm.filter_without('{"logic": "or", "conditions": [{"field": "a"}, {"field": "b"}]}', 'a', NULL)
           = '{"logic": "or", "conditions": [{"field": "b"}]}', 'or stays';
    ASSERT crm.filter_without('{"expression": "not 1", "conditions": [{"field": "a"}]}', 'b', NULL)
           = '{"expression": "not 1", "conditions": [{"field": "a"}]}', 'nothing to remove';
    ASSERT crm.filter_without('{"conditions": [{"field": "a"}]}', 'a', NULL) = '{"conditions": []}', 'nothing left';
    ASSERT crm.visibility_without('{"expression": "NOT 1", "conditions": [{"field": "a"}]}', 'a') = 'null', 'always shown';

    -- Негодное выражение (сервер такого не сохраняет) не зацикливает удаление поля.
    ASSERT crm.filter_without('{"expression": null, "conditions": [{"field": "a"}, {"field": "b"}]}', 'a', NULL)
           = '{"expression": null, "conditions": [{"field": "b"}]}', 'null expression';
    ASSERT crm.condition_logic_without('', ARRAY[1]) IS NULL, 'empty expression';

    -- Удаление поля объекта: на его форме условие и номер уходят вместе.
    PERFORM crm.create_object('t_logic', 'Logic');
    PERFORM crm.add_field('crm.t_logic', 'one', 'text', 'One', p_custom => true);
    PERFORM crm.add_field('crm.t_logic', 'two', 'text', 'Two', p_custom => true);
    INSERT INTO crm.record_layout (object_rel, page) VALUES ('crm.t_logic', jsonb_build_object(
        'template', 'one_column', 'regions', jsonb_build_object('main', jsonb_build_array(jsonb_build_object(
            'type', 'section', 'label', 'S', 'columns', 2, 'fields', '[]'::jsonb, 'visibility', jsonb_build_object(
                'expression', '1 AND (2 OR 3)', 'conditions',
                '[{"field": "one", "op": "empty"}, {"field": "two", "op": "empty"}, {"field": "name", "op": "eq", "value": "A"}]'::jsonb))))));
    PERFORM crm.drop_field('crm.t_logic', 'two');
    ASSERT (SELECT page #> '{regions,main,0,visibility}' FROM crm.record_layout WHERE object_rel = 'crm.t_logic'::regclass)
           = '{"expression": "1 AND 2", "conditions": [{"field": "one", "op": "empty"}, {"field": "name", "op": "eq", "value": "A"}]}',
           'the form keeps the other conditions';
END;
$$;

ROLLBACK;
