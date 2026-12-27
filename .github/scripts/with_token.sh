#!/usr/bin/env bash
# Выполняет команду, в которой git читает закрытые репозитории токеном CRM_PACKAGES_TOKEN (docs/ci.md):
#   with_token.sh cargo fetch --locked
# Токен остаётся в переменной окружения: git спрашивает его у помощника, и ни в адрес, ни в .git/config, ни в папки cargo он не
# попадает. Прочие помощники отключены: они могли бы его запомнить.
set -euo pipefail
: "${CRM_PACKAGES_TOKEN:?не задан}"
export GIT_TERMINAL_PROMPT=0 CARGO_NET_GIT_FETCH_WITH_CLI=true GIT_CONFIG_COUNT=2
export GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=
export GIT_CONFIG_KEY_1=credential.https://github.com.helper
# shellcheck disable=SC2016  # переменную раскроет помощник
export GIT_CONFIG_VALUE_1='!f() { [ "$1" != get ] || printf "username=x-access-token\npassword=%s\n" "$CRM_PACKAGES_TOKEN"; }; f'
"$@" || {
  echo '::error::Закрытый репозиторий не прочитан: возможно, истёк CRM_PACKAGES_TOKEN или ему не открыт нужный репозиторий (docs/ci.md)'
  exit 1
}
