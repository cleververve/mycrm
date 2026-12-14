-- 0021_list_view_filter_mode.sql
-- Способ фильтрации списка, сохраняемый в представлении (docs/filter-row.md):
-- строка фильтров под заголовками колонок или панель фильтров.

ALTER TABLE crm.list_view
    ADD COLUMN filter_mode text NOT NULL DEFAULT 'row'
        CONSTRAINT list_view_filter_mode_check CHECK (filter_mode IN ('row', 'panel'));

COMMENT ON COLUMN crm.list_view.filter_mode IS
    'Как фильтруют список: row — строка под заголовками колонок, panel — панель фильтров.';

-- Связку ИЛИ строка показать не может: такие представления остаются с панелью.
UPDATE crm.list_view
   SET filter_mode = 'panel'
 WHERE filter ->> 'logic' = 'or'
   AND jsonb_array_length(filter -> 'conditions') > 1;
