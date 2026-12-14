#!/usr/bin/env bash
# Сводное поле при параллельных транзакциях: две сессии одновременно добавляют
# дочерние записи одному родителю, и итог обязан учесть обе.
#
# Запуск на ОТДЕЛЬНОЙ пустой базе с применёнными миграциями (скрипт создаёт в ней
# объекты и ничего не откатывает):
#
#   PSQL="psql -d scratch" tests/rollup_concurrency_test.sh
set -euo pipefail
PSQL=${PSQL:-psql}
run() { $PSQL -q -At -v ON_ERROR_STOP=1 "$@"; }

run >/dev/null <<'SQL'
SELECT crm.create_object('t_cc_order', 'CC order');
SELECT crm.create_object('t_cc_line', 'CC line');
SELECT crm.add_field('crm.t_cc_line', 'order_id', 'masterdetail', 'Order', p_parent => 'crm.t_cc_order');
SELECT crm.add_field('crm.t_cc_line', 'amount', 'integer', 'Amount');
SELECT crm.add_rollup('crm.t_cc_order', 'total', 'Total', 'crm.t_cc_line', 'sum', 'amount');
SELECT set_config('crm.user_id', crm.system_user_id(), false);
INSERT INTO crm.t_cc_order (name) VALUES ('O');
SQL

insert_line() {  # $1 — сумма, $2 — сколько секунд держать транзакцию открытой
    run <<SQL
BEGIN;
SELECT set_config('crm.user_id', crm.system_user_id(), true);
INSERT INTO crm.t_cc_line (name, order_id, amount) SELECT 'L$1', id, $1 FROM crm.t_cc_order;
SELECT pg_sleep($2);
COMMIT;
SQL
}

insert_line 1 2 >/dev/null &
sleep 0.7
insert_line 10 0 >/dev/null   # ждёт первую сессию и обязана увидеть её строку
wait

total=$(run -c "SELECT total FROM crm.t_cc_order")
if [ "$total" = 11 ]; then
    echo "rollup concurrency: ok (total = 11)"
else
    echo "rollup concurrency: FAILED, total = $total, expected 11" >&2
    exit 1
fi
