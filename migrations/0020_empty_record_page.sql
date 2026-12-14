-- Страница формы записи не должна оставаться без единого блока.
--
-- Когда удаление связи, поля или объекта вынимает со страницы последний блок
-- (страница была только из связанных списков), форма с пустой страницей
-- показывала бы пустую карточку. Вместо этого строка crm.record_layout
-- удаляется, и объект возвращается к стандартной форме.
--
-- Сделано триггером на самой таблице, а не правкой отдельных путей: страницу
-- меняют и crm.tg_relationship_leave_layout, и crm.drop_field, и другие вызовы
-- crm.page_map, и прямой UPDATE; один AFTER-триггер закрывает их все.
-- Сервер пустую страницу и так не принимает (PUT), так что это только для
-- каскадных правок со стороны схемы.

CREATE FUNCTION crm.tg_record_layout_not_empty() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM crm.page_blocks(NEW.page)) THEN
        DELETE FROM crm.record_layout WHERE object_rel = NEW.object_rel;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER record_layout_not_empty
    AFTER UPDATE OF page ON crm.record_layout
    FOR EACH ROW EXECUTE FUNCTION crm.tg_record_layout_not_empty();
