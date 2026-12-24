---
name: mycrm-local-release
description: Слить готовую ветку mycrm в локальный main и обновить работающую CRM пользователя — копия базы, пробная миграция на копии, перемотка main, сборка, перезапуск сервера по pid с прежним окружением, сверка числа строк. Использовать при «сливай», «слей в main», «перезапусти CRM», «запусти CRM» и перед вопросом пользователю о слиянии, особенно если в ветке новая миграция.
---

# Выкатка в работающую CRM

Порядок проверен на MC-25…MC-27 и MC-41…MC-43 (2026-12-24). CRM пользователя работает из ОСНОВНОГО дерева
(`/home/serhii/Projects/mycrm`): сервер на 8080 (`server/target/debug/mycrm-server`), Vite на 5173, база — контейнер
`mycrm-db-1`, журналы — `~/.local/state/mycrm/{server,vite}.log`.

## Правила

- Слияние, перезапуск и отправка на GitHub — три разных разрешения. Вопрос называет действия и цель; «да» на «слить в
  локальный main» push не разрешает. Спрашивать об одном действии: «yes» на вопрос «всё или только часть?» выбора не
  делает — тогда выполнять только общее для обоих вариантов. Часть `main` отправляется так: `git push origin <sha>:main`.
- CRM и `main` общие для нескольких агентов: пользователь может ответить «да» сразу двоим. pid на 8080 и `git rev-parse main`
  сверять прямо перед копией, а не в начале (2026-12-24 второй агент перезапустил CRM за секунды до этого). Сервер уже новый — не
  перезапускать, только проверить. После выкатки написать остальным агентам: sha, версия базы, отправлено ли на GitHub.
- `set -e` прямо в команде Bash не действует: проверка не прошла, а команда идёт дальше. Проверки — `… || exit 1` либо весь порядок
  в файле скрипта (`bash файл.sh`), там `set -e` работает.
- Пока ветка не слита, основное дерево не переключать и не править в нём код: Vite сразу отдаёт это пользователю.
  Работать в отдельном worktree (`git worktree add ../mycrm-<задача> -b mc-<N>-<slug> main`).
- Перемотка `main` сразу перезагружает открытую страницу CRM (Vite), несохранённые правки в ней пропадут: сказать об
  этом в вопросе. До перезапуска новый клиент говорит со старым сервером, поэтому сборка и перезапуск — сразу следом.

## До вопроса: миграция на копии базы

В своём тестовом контейнере, не в `mycrm-db-1` (`<c>` — его имя):

```
docker exec <c> psql -qU mycrm -c 'CREATE DATABASE copy'
docker exec mycrm-db-1 pg_dump -U mycrm mycrm | docker exec -i <c> psql -qU mycrm -d copy -v ON_ERROR_STOP=1 >/dev/null
docker exec -i <c> psql -qU mycrm -d copy -1 -v ON_ERROR_STOP=1 -f - < migrations/<новая>.sql
docker exec <c> psql -qU mycrm -c 'DROP DATABASE copy'
```

Точнее — запустить на копии новую сборку сервера (`DATABASE_URL=…/copy CRM_BIND=127.0.0.1:8092`): она применит миграции сама. Номер
меньше уже стоящего в базе не мешает (0062 после 0070, 0061 после обеих).

`main` ушёл вперёд — перенести ветку (`git rebase main`) и повторить все проверки. В `todo.md` не склеивать обе стороны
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
5. `DATABASE_URL` взять из `/proc/<pid>/environ` прежнего сервера (не печатая), `CRM_COOKIE_SECURE=false`; `kill <pid>`,
   дождаться выхода, из `server/`: `setsid nohup ./target/debug/mycrm-server >> ~/.local/state/mycrm/server.log 2>&1 < /dev/null &`.
6. Проверить: `/api/me` отвечает 401 на 8080 и через 5173, `max(version)` в `_sqlx_migrations`, хвост журнала, число строк.
7. Записать в память (`mycrm-task-registry`): ветка слита, отправлена ли на GitHub, версия миграций, путь копии.

Vite перезапускать не нужно. Откат: прежняя сборка на базе с новой миграцией не стартует — возвращать и код, и базу из копии
(восстановление базы — только после отдельного «да»).
