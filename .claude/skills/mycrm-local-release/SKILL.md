---
name: mycrm-local-release
description: Слить готовую ветку mycrm в локальный main и обновить работающую CRM пользователя — копия базы, пробная миграция на копии, перемотка main, сборка, перезапуск сервера по pid с прежним окружением, сверка числа строк. Использовать при «сливай», «слей в main», «перезапусти CRM», «запусти CRM» и перед вопросом пользователю о слиянии, особенно если в ветке новая миграция.
---

# Выкатка в работающую CRM

Порядок проверен на MC-25…MC-27 и MC-41…MC-43 (2026-12-24). CRM пользователя работает из ОСНОВНОГО дерева
(`~/Projects/mycrm`): сервер (`server/target/debug/mycrm-server`) отдаёт и страницу — на 8080 этому компьютеру, по HTTPS на
5173 всей сети (`docs/https.md`); настройки — `~/.config/mycrm/server.env`, база — контейнер `mycrm-db-1`, журнал —
`~/.local/state/mycrm/server.log`.

**Когда выкатывать → `python3 .claude/skills/mycrm-local-release/scripts/release.py check [ветка]`, после «да» — `deploy [ветка]`** (из
любого дерева; без ветки — перезапуск на нынешнем `main`). Он сам делает пробу на копии базы, копию, перемотку, сборку, перезапуск и
сверку строк; коды: 0 — готово, 1 — отказ, 2 — сбой после начала; последняя строка говорит, какая сборка работает. На GitHub не
отправляет, память не пишет. На загруженной машине `check` идёт до 10 минут: запускать в фоне.
`check` и `deploy` собирают и клиент ветки (`npm run build`, готовое — в `~/.local/state/mycrm/web/`): в её `web/` нужны `node_modules`.
Встроенные флоу (`docs/embedded-flows.md`): редактор — из `../flowman` на коммите из `server/Cargo.toml`; первая выкатка сама заводит `CRM_FLOWS_KEY` в `server.env` — сказать пользователю сохранить его отдельно.
`datagrid` и `charts` берутся не из соседних папок, а из коммитов `web/pinned-packages.json`; «Внимание: datagrid в соседней папке на …» — новая
версия пакета в CRM не попадёт, пока её SHA не вписан и не закоммичен (`docs/ci.md`).
Сервер читает страницу при запуске: изменился только клиент — CRM всё равно перезапускается.
**Копия и возврат базы → `release.py backup`, `release.py restore <файл>` (проба), `… --swap` (после отдельного «да»)**; таймер, второе
место и новый компьютер — `docs/backup.md`.
Новая таблица, из которой сервер убирает строки сам, — в `TRANSIENT` (`release.py`): иначе их убыль при выкатке назовут потерей.
Правка самого `release.py` — тесты `scripts/test_release.py` (подставная CRM, рабочую не трогают); подряд они идут минуты, а независимы:
`python3 -B test_release.py ReleaseTest.<имя>`, по пять сразу — около минуты. Ревьюеру давать отдельно путь после сбоя: `recover`, ссылка `current`,
повторный `deploy` — там нашлись почти все дефекты MC-53…MC-56.
Ветка меняет только `.claude/`, `docs/` или `todo.md` — выкатка не нужна, CRM не перезапускать: после «да» `git merge --ff-only <sha>` в чистом
основном дереве и `git push origin <sha>:main`, затем сверить `main` с `origin/main`.
Ручной порядок ниже — запасной, если скрипт не подошёл.

## Правила

- Слияние, перезапуск и отправка на GitHub — три разных разрешения. Вопрос называет действия и цель; «да» на «слить в
  локальный main» push не разрешает. Спрашивать об одном действии: «yes» на вопрос «всё или только часть?» выбора не
  делает — тогда выполнять только общее для обоих вариантов. Часть `main` отправляется так: `git push origin <sha>:main`.
  Между вопросом и «да» в `main` попадают чужие коммиты: перед отправкой `git log origin/main..<sha>` — ничего, чего не было в вопросе.
- CRM и `main` общие для нескольких агентов: пользователь может ответить «да» сразу двоим. pid на 8080 и `git rev-parse main`
  сверять прямо перед копией, а не в начале (2026-12-24 второй агент перезапустил CRM за секунды до этого). Сервер уже новый — не
  перезапускать, только проверить. После выкатки написать остальным агентам: sha, версия базы, отправлено ли на GitHub.
- `set -e` прямо в команде Bash не действует: проверка не прошла, а команда идёт дальше. Проверки — `… || exit 1` либо весь порядок
  в файле скрипта (`bash файл.sh`), там `set -e` работает.
- Пока ветка не слита, основное дерево не переключать и не править в нём код: из него собирается и запускается CRM.
  Работать в отдельном worktree (`git worktree add ../mycrm-<задача> -b mc-<N>-<slug> main`).
- Открытая страница CRM остаётся прежней сборки, пока её не обновят: сама она не перезагружается. После выкатки сказать пользователю
  обновить её, сохранив начатое.

## До вопроса: миграция на копии базы

В своём тестовом контейнере, не в `mycrm-db-1` (`<c>` — его имя):

```
docker exec <c> psql -qU mycrm -c 'CREATE DATABASE copy'
docker exec mycrm-db-1 pg_dump -U mycrm mycrm | docker exec -i <c> psql -qU mycrm -d copy -v ON_ERROR_STOP=1 >/dev/null
docker exec -i <c> psql -qU mycrm -d copy -1 -v ON_ERROR_STOP=1 -f - < migrations/<новая>.sql
docker exec <c> psql -qU mycrm -c 'DROP DATABASE copy'
```

«Names are already taken» на копии — миграция уже применена другим агентом: `max(version)` этого не показывает, номера ставятся не
по порядку (MC-44: в базе был максимум 70, а 0061 уже стояла).

Точнее — запустить на копии новую сборку сервера (`DATABASE_URL=…/copy CRM_BIND=127.0.0.1:8092 CRM_MIGRATE=true CRM_REHEARSAL=true`): она применит миграции сама. Без
`CRM_REHEARSAL` сервер разошлёт очередь копии наружу второй раз. Номер
меньше уже стоящего в базе не мешает (0062 после 0070, 0061 после обеих).

`main` ушёл вперёд — перенести ветку (`git rebase main`) и повторить все проверки. Правки ещё не закоммичены: проба без изменения дерева —
`git merge-tree --write-tree --name-only --merge-base=<прежний main> main $(git stash create)` (новых файлов она не видит; одна строка в ответе — конфликтов нет),
затем `git stash -u`, `git merge --ff-only main`, `git stash apply`; stash удалить после коммита. Отказ `release.lock` — выпускает сосед: дождаться и перенести. В `todo.md` не склеивать обе стороны
конфликта: итог задачи попадал в чужой раздел (MC-42); смотреть `git diff main -- todo.md`. Изменился `web/package.json` —
`npm install` в своём worktree.

## После «да»

1. `git status` чистый в обоих деревьях, `git merge-base --is-ancestor main <ветка>`; найти pid (`ss -ltnp`), сверить
   `/proc/<pid>/cwd`.
2. Копия: `umask 077; set -C; docker exec mycrm-db-1 pg_dump -U mycrm -Fc mycrm > ~/mycrm-backup-<дата>-<ЧЧММСС>-v<миграция>.dump || exit 1`.
   Время в имени и `set -C` (запрет перезаписи) обязательны: 2026-12-24 агент затёр копию другого агента с тем же именем
   копией, снятой уже после миграции. Проверить `pg_restore -l < файл` (через `docker exec -i`).
3. `git merge --ff-only <ветка>`; `cd server && CARGO_BUILD_JOBS=4 nice -n 19 cargo build`. Новая зависимость клиента —
   ещё `npm install` в `web/`.
4. Число строк всех таблиц — до остановки (сравнить после запуска; разойтись вправе только `_sqlx_migrations` и таблицы,
   которые заполняет сама миграция):
   `SELECT table_schema||'.'||table_name||' '||(xpath('/row/c/text()', query_to_xml(format('select count(*) c from %I.%I',
   table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_type = 'BASE TABLE'
   AND table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`.
5. Страница (так — с пакетами из соседних папок, а не с закреплёнными): `npm run build -- --outDir ~/.local/state/mycrm/web/<имя>` в `web/` и `ln -sfn <имя> ~/.local/state/mycrm/web/current`.
   `DATABASE_URL` взять из `/proc/<pid>/environ` прежнего сервера (не печатая), `CRM_COOKIE_SECURE=false`, `CRM_MIGRATE=true` (без неё сборка с новой миграцией откажется); `kill <pid>`,
   дождаться выхода, добавить переменные `CRM_*` из `server.env`, из `server/`: `setsid nohup ./target/debug/mycrm-server >> ~/.local/state/mycrm/server.log 2>&1 < /dev/null &`.
6. Проверить: `/api/me` отвечает 401 на 8080 и по `https://127.0.0.1:5173` (`curl -k`), новая версия в списке `select version from _sqlx_migrations where version >= 60 order by 1` (не `max(version)`), хвост журнала, число строк.
7. Записать в память (`mycrm-task-registry`): ветка слита, отправлена ли на GitHub, версия миграций, путь копии.

После включения компьютера базу и сервер поднимают службы `mycrm-db`, `mycrm-server` (`docs/autostart.md`); упавшую
CRM — `systemctl --user start mycrm-server`. Выкатка с ними не спорит.

Откат: прежняя сборка на базе с новой миграцией не стартует — возвращать и код, и базу из копии
(восстановление базы — только после отдельного «да»; `release.py restore`, `docs/backup.md`).
