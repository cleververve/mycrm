---
name: mycrm-local-release
description: Слить готовую ветку mycrm в локальный main и обновить работающую CRM пользователя — копия базы, пробная миграция на копии, перемотка main, сборка, перезапуск сервера по pid с прежним окружением, сверка числа строк. Использовать при «сливай», «слей в main», «перезапусти CRM», «запусти CRM» и перед вопросом пользователю о слиянии, особенно если в ветке новая миграция.
---

# Выкатка в работающую CRM

Порядок проверен на MC-25, MC-26 и MC-27 (2026-12-23). CRM пользователя работает из ОСНОВНОГО дерева
(`/home/serhii/Projects/mycrm`): сервер на 8080 (`server/target/debug/mycrm-server`), Vite на 5173, база — контейнер
`mycrm-db-1`, журналы — `~/.local/state/mycrm/{server,vite}.log`.

## Правила

- Слияние, перезапуск и отправка на GitHub — три разных разрешения. Вопрос называет действия и цель; «да» на «слить в
  локальный main» push не разрешает.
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

## После «да»

1. `git status` чистый в обоих деревьях, `git merge-base --is-ancestor main <ветка>`; найти pid (`ss -ltnp`), сверить
   `/proc/<pid>/cwd`.
2. Копия: `umask 077; docker exec mycrm-db-1 pg_dump -U mycrm -Fc mycrm > ~/mycrm-backup-<дата>-v<миграция>.dump`;
   существующий файл не перезаписывать; проверить `pg_restore -l < файл` (через `docker exec -i`).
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
