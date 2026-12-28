# mycrm: встроенный Flowman

Часть скилла `mycrm-feature-wiring` (обзор — `SKILL.md` рядом). Читать до правки флоу на записях, до смены закреплённого коммита Flowman и до
тестов с флоу. Контракты — `docs/flows.md`, `docs/embedded-flows.md`.

## Правка сразу в двух репозиториях

- Пока Flowman не закоммичен — временный раздел в `.cargo/config.toml`, путь до своей рабочей копии:
  `[patch."https://github.com/cleververve/flowman.git"]`, `flowman-client = { path = "…/rust/client" }`, `flowman-server = { path = "…/rust/server" }`.
  Он же стирает `source` у `flowman-*` в `server/Cargo.lock`.
- Перед коммитом, по порядку: закоммитить Flowman; `git checkout -- .cargo/config.toml server/Cargo.lock`; вписать новый полный SHA в `server/Cargo.toml` (два
  места); `cargo metadata >/dev/null`; в `git diff server/Cargo.lock` должны смениться только строки `source` у `flowman-*` и свои новые зависимости.
  `cargo update -p flowman-server` после подмены отвечает «did not match any packages»: сперва вернуть `Cargo.lock`.
- Коммита ещё нет на GitHub — cargo берёт его из соседнего репозитория: `CARGO_NET_GIT_FETCH_WITH_CLI=true GIT_CONFIG_COUNT=1
  GIT_CONFIG_KEY_0=url.<путь к flowman>.insteadOf GIT_CONFIG_VALUE_0=https://github.com/cleververve/flowman.git`. Так же запускать `server_tests.py` и `release.py`.
- Закреплённый коммит не переписывать (сливать без squash и rebase), а на GitHub отправлять сперва Flowman: иначе CI не соберёт CRM.
- Полный набор тестов — уже на закреплённом коммите, а не на подменённом пути: иначе его гонять дважды.

## Тесты с флоу (`server/tests/embedded_flows/of_records.rs`: `Within`, `step`, `agree`, `create`)

- Флоу до сохранения обязан кончиться решением: `{changes: […]}` или ничего. Последним стоит шаг `mycrm` — его выход и есть ответ, и он «непонятен»: добавлять `agree()`.
- Созданная шагом запись сама зовёт флоу своего объекта (кроме тех, что в цепочке): запусков больше, чем сохранений человека. Считать запуски по имени флоу или
  сузить подписку условием на `name`.
- Причина отказа внутри шага — в `flowman.executions.error`, а человеку сказано только «flow … failed».
- `wait` короче секунды идёт в памяти, от секунды — сон, и решение отменяется. Чтобы решение не кончилось, пока подфлоу спит, соседней ветке `fork` нужно дело
  дольше сна; ветка, которая считает без остановки, задерживает действия соседей до секунды (`engine/src/exec/gate.rs`).
- Выход подфлоу во внешнем флоу — под именем шага (`{"sub": …}`); `raise.error.type` — полный URL; шага `listen` нет, долгий сон — `{"wait": {"hours": 1}}`.
- После `kill -9` решение, которого никто не ждёт, стоит `queued` пять минут (`expired!` в `store/src/runs.rs`): это не зависание. В сценарии — сдвинуть `started_at`.
- Скорость под нагрузкой: 95% ≤ 50 мс и максимум ≤ 250 мс при десяти считающих флоу. Мерить на свободной машине: рядом со сборкой максимум был 259 мс, без неё — 85.
