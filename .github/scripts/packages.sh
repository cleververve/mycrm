#!/usr/bin/env bash
# Закреплённые пакеты страницы (web/pinned-packages.json) — рядом с деревом mycrm, где их ищет web/package.json:
#   with_token.sh packages.sh fetch   забрать исходники
#   packages.sh build                 собрать; здесь работает чужой код из npm, и токена у него нет
#   packages.sh place                 после npm ci в web/: вместо ссылок — папки с package.json и dist, как у release.py
# Репозитории закрытые, а журнал CI виден всем: вывод сборки в него не идёт, а код из node_modules vitest, в отличие от
# подключённого ссылкой, при ошибке не цитирует. Для своего компьютера скрипт не нужен: там пакеты — рабочие папки соседей.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
jq -r 'to_entries[] | "\(.key | ltrimstr("@")) \(.value)"' "$root/web/pinned-packages.json" | while read -r repository sha; do
  name=${repository#*/}
  folder=$root/../$name
  case $1 in
    fetch)
      [ ! -e "$folder" ] || { echo "::error::$name уже есть рядом с деревом mycrm: рабочую папку скрипт не переключает"; exit 1; }
      git init -q "$folder"
      git -C "$folder" fetch -q --depth 1 "https://github.com/$repository.git" "$sha"
      git -C "$folder" checkout -q --detach FETCH_HEAD
      ;;
    build)
      [ -z "${CRM_PACKAGES_TOKEN:-}" ] || { echo 'при сборке токена быть не должно'; exit 1; }
      (cd "$folder" && npm ci --no-audit --no-fund && npm run build) > "$folder.log" 2>&1 < /dev/null || {
        echo "::error::Пакет $name ${sha:0:7} не собрался; причину покажет та же сборка на своём компьютере: npm ci && npm run build"
        exit 1
      }
      ;;
    place)
      link=$root/web/node_modules/@$repository
      rm -rf "$link"
      mkdir -p "$link"
      cp -r "$folder/package.json" "$folder/dist" "$link/"
      ;;
    *) echo "неизвестная команда: $1"; exit 2 ;;
  esac
  echo "$name ${sha:0:7}: $1 — готово"
done
