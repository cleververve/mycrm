-- 0033_role_sharing.sql
-- Доступ к записи на роль (MC-18, docs/record-sharing.md): запись можно открыть
-- не только пользователю, но и роли. Доступ по строке роли получают все, у кого
-- эта роль есть (основная или дополнительная, роль не в корзине —
-- crm.user_role_ids), и их руководители — как у доступа, выданного пользователю.
--
-- Получатель — пользователь или роль, ровно один из них; одна строка на пару
-- (запись, получатель). Перечень по-прежнему стирают смена владельца, окончательное
-- удаление записи и удаление поля владельца (crm.tg_owner_change,
-- crm.tg_before_delete, crm.drop_field стирают по record_id / object_rel и строки
-- ролей забирают сами); удалённая насовсем роль уносит свои строки каскадом.

-- Первичный ключ держал user_id обязательным: снимается раньше NOT NULL.
ALTER TABLE crm.record_share DROP CONSTRAINT record_share_pkey;
ALTER TABLE crm.record_share ALTER COLUMN user_id DROP NOT NULL;
-- Роль-получатель. В корзине остаётся в перечне, но доступа не даёт.
ALTER TABLE crm.record_share ADD COLUMN role_id crm.record_id REFERENCES crm.role (id) ON DELETE CASCADE;
ALTER TABLE crm.record_share ADD CONSTRAINT record_share_recipient_check CHECK (num_nonnulls(user_id, role_id) = 1);

COMMENT ON TABLE crm.record_share IS
    'Ручной доступ к записям: кому (пользователю или роли) открыта запись и можно ли её менять; стирается при смене владельца.';

-- Одна строка на пару (запись, получатель): Id уникальны между объектами, так что
-- пользователь и роль с одним Id не совпадут. Индекс начинается с record_id — по нему
-- идут перечень записи и его стирание (смена владельца, окончательное удаление).
CREATE UNIQUE INDEX record_share_recipient_idx ON crm.record_share (record_id, (coalesce(user_id, role_id)));

-- Что открыто роли в объекте: условие доступа берёт отсюда Id записей одним проходом
-- по индексу (как record_share_user_idx для пользователя); он же — индекс внешнего
-- ключа на роль.
CREATE INDEX record_share_role_idx ON crm.record_share (role_id, object_rel) INCLUDE (record_id, can_edit)
    WHERE role_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Кому открыта запись: где задан ручной доступ пользователя (вместе с
-- crm.shared_records_of ниже — то же правило по готовым массивам получателей).
-- Строки перечней, где получатель — сам пользователь или его подчинённый на любом
-- уровне (crm.subordinate_ids), либо роль кого-то из них (crm.user_role_ids: основная
-- и дополнительные, не из корзины). Запись, открытая и пользователю, и его роли,
-- приходит дважды — вызывающий берёт любую подходящую строку. Один SELECT: функцию
-- встраивает планировщик, и условие по object_rel снаружи доходит до индексов
-- record_share_user_idx и record_share_role_idx. Получатели — массивом (`= ANY
-- (ARRAY(…))`, InitPlan): с подзапросом `IN` планировщик, не зная числа подчинённых,
-- соединяет хешем всю выборку объекта вместо прохода по индексу получателя.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.shared_records(p_user crm.record_id)
RETURNS TABLE (object_rel regclass, record_id crm.record_id, can_edit boolean)
LANGUAGE sql STABLE AS $$
    SELECT s.object_rel, s.record_id, s.can_edit
      FROM crm.record_share s
     WHERE s.user_id = ANY (ARRAY(SELECT p_user UNION ALL SELECT crm.subordinate_ids(p_user)))
    UNION ALL
    SELECT s.object_rel, s.record_id, s.can_edit
      FROM crm.record_share s
     WHERE s.role_id = ANY (ARRAY(SELECT crm.user_role_ids(p.id)
                                    FROM (SELECT p_user UNION ALL SELECT crm.subordinate_ids(p_user)) p (id)))
$$;

-- ---------------------------------------------------------------------------
-- То же правило по готовым массивам: p_users — пользователь и его подчинённые,
-- p_roles — роли каждого из них (crm.user_role_ids). Перечень на запрос сервер
-- читает этой функцией (Access::load_shared), передавая массивы константами: у
-- crm.shared_records размер массивов из InitPlan планировщику неизвестен, и при
-- «мало получателей — много строк» он может читать record_share целиком (замер MC-18:
-- 500 тыс. строк, 480 тыс. из них — десяти ролям, — 24–33 мс на каждый запрос, даже
-- без перечня), а по константам идёт индексами record_share_user_idx и
-- record_share_role_idx (0,2 мс).
-- crm.shared_records остаётся: её встраивает планировщик в запасной форме условия
-- доступа, а с подзапросами в аргументах встраивания crm.shared_records_of не
-- было бы. Правило задано двумя функциями рядом; что они дают одни и те же строки,
-- закреплено в tests/record_share_test.sql.
-- ---------------------------------------------------------------------------

CREATE FUNCTION crm.shared_records_of(p_users text[], p_roles text[])
RETURNS TABLE (object_rel regclass, record_id crm.record_id, can_edit boolean)
LANGUAGE sql STABLE AS $$
    SELECT s.object_rel, s.record_id, s.can_edit
      FROM crm.record_share s
     WHERE s.user_id = ANY (p_users)
    UNION ALL
    SELECT s.object_rel, s.record_id, s.can_edit
      FROM crm.record_share s
     WHERE s.role_id = ANY (p_roles)
$$;
