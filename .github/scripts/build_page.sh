#!/usr/bin/env bash
# Собирает страницу; журнал Vite целиком не показывает: он цитирует и строки закрытых пакетов, а журнал CI виден всем.
# Из папки web/: ../.github/scripts/build_page.sh
set -euo pipefail
log=$(mktemp)
trap 'rm -f "$log"' EXIT
if npx vite build > "$log" 2>&1; then
  echo 'Страница собрана'
  exit
fi
# Сама ошибка — одна строка после заголовка, место — в строке `file:`; дальше идёт кусок кода.
sed -E 's/\x1b\[[0-9;]*m//g' "$log" | awk 'header { print; header = 0 } /^error during build:/ { header = 1 } /^file: / { print }'
echo '::error::Страница не собралась; подробно — npm run build в web/ на своём компьютере'
exit 1
