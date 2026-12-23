-- Логика условий выражением по номерам (MC-27): рядом с "conditions" у правил проверки и у
-- условий видимости на форме бывает "expression": "1 AND (2 OR 3)". Номер — место условия
-- в списке. Разбирает и проверяет выражение сервер (`server/src/condition_logic.rs`).
--
-- Удаление поля убирает условия по нему — вместе с ними из выражения уходят их номера, а
-- остальные сдвигаются.

-- Выражение без условий с номерами p_removed; NULL — не осталось ни одного.
CREATE FUNCTION crm.condition_logic_without(p_expression text, p_removed int[]) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
    v_text   text;
    v_before text;
BEGIN
    -- Убранное условие — «_»; между всеми знаками ровно один пробел.
    SELECT string_agg(
               CASE WHEN t.token !~ '^\d' THEN t.token
                    WHEN t.token::int = ANY (p_removed) THEN '_'
                    ELSE (t.token::int - (SELECT count(*) FROM unnest(p_removed) AS r (n) WHERE r.n < t.token::int))::text
               END, ' ' ORDER BY t.n)
      INTO v_text
      FROM (SELECT m[1], n
              FROM regexp_matches(upper(p_expression), '\d+|AND|OR|NOT|\(|\)', 'g') WITH ORDINALITY AS x (m, n)) AS t (token, n);

    -- Каждый раз — первое подходящее упрощение: «NOT _ OR 2» обязано стать «_ OR 2», а не «NOT 2».
    LOOP
        v_before := v_text;
        v_text := regexp_replace(v_before, 'NOT _|\( _ \)', '_');
        CONTINUE WHEN v_text <> v_before;
        v_text := regexp_replace(v_before, '\( (\d+) \)', '\1');
        CONTINUE WHEN v_text <> v_before;
        v_text := regexp_replace(v_before, '_ (AND|OR) | (AND|OR) _', '');
        -- NULL (в выражении нет ни одного знака) тоже кончает цикл.
        EXIT WHEN v_text IS NOT DISTINCT FROM v_before;
    END LOOP;
    RETURN nullif(replace(replace(v_text, '( ', '('), ' )', ')'), '_');
END
$$;

COMMENT ON FUNCTION crm.condition_logic_without(text, int[]) IS
    'Выражение по номерам условий без условий p_removed, остальные номера сдвинуты; NULL — условий не осталось.';

CREATE OR REPLACE FUNCTION crm.filter_without(p_filter jsonb, p_exact text, p_prefix text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN jsonb_typeof(p_filter -> 'conditions') = 'array' THEN (
               SELECT jsonb_set(
                          CASE WHEN x.removed IS NULL OR p_filter ->> 'expression' IS NULL THEN p_filter
                               ELSE (p_filter - 'expression') || jsonb_strip_nulls(jsonb_build_object(
                                        'expression', crm.condition_logic_without(p_filter ->> 'expression', x.removed)))
                          END, '{conditions}', coalesce(x.kept, '[]'::jsonb))
                 FROM (SELECT jsonb_agg(c.item ORDER BY c.n) FILTER (WHERE NOT c.gone),
                              array_agg(c.n::int) FILTER (WHERE c.gone)
                         FROM (SELECT e.item, e.n, crm.path_matches(e.item ->> 'field', p_exact, p_prefix)
                                 FROM jsonb_array_elements(p_filter -> 'conditions') WITH ORDINALITY AS e (item, n)
                              ) AS c (item, n, gone)) AS x (kept, removed))
           ELSE p_filter END
$$;
