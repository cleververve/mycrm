#!/bin/bash
# Сертификат HTTPS для локальной сети (docs/https.md). Запуск: make-cert.sh [папка] [ещё имена и адреса…]
# Первый раз заводит и свой центр сертификации; дальше только перевыпускает сертификат сервера: сменился адрес, подходит срок.
set -euo pipefail
umask 077
dir=${1:-$HOME/.config/mycrm/https}
[ $# -gt 0 ] && shift
mkdir -p "$dir"
cd "$dir"
host=$(hostname -s | tr '[:upper:]' '[:lower:]')
work=$(mktemp -d "$dir/.new.XXXXXX")
trap 'rm -rf "$work"' EXIT
quiet() { "$@" 2> "$work/log" || { cat "$work/log" >&2; exit 1; }; }

names=(DNS:"$host" DNS:"$host.local" DNS:localhost IP:127.0.0.1)
# Адрес, с которым этот компьютер виден в сети; у контейнеров адреса свои и сюда не попадают.
addresses=$( (ip -4 -o route get 1.1.1.1; ip -4 -o route show default) 2> /dev/null | grep -oP 'src \K[0-9.]+' | sort -u || true)
for address in $addresses; do names+=("IP:$address"); done
[ -n "$addresses" ] || echo "Внимание: адрес этого компьютера в сети не найден — назвать его: make-cert.sh $dir <адрес>" >&2
# Названные раньше остаются: их список — в файле names.
[ ! -e names ] || cp names "$work/names"
for name in "$@"; do
  if [[ $name =~ ^[0-9.]+$ ]]; then echo "IP:$name"; else echo "DNS:$name"; fi >> "$work/names"
done
[ ! -e "$work/names" ] || mapfile -t -O ${#names[@]} names < "$work/names"
san=$(printf '%s\n' "${names[@]}" | sort -u | paste -sd,)

if [ ! -s ca.key ] || [ ! -s mycrm-ca.crt ]; then
  if [ -e ca.key ] || [ -e mycrm-ca.crt ]; then echo "в $dir есть только половина центра сертификации: ca.key и mycrm-ca.crt" >&2; exit 1; fi
  # Центр годится только для этого компьютера и частных сетей: с его ключом чужой сайт не подделать.
  cat > "$work/ca.cnf" <<CNF
[req]
distinguished_name = dn
prompt = no
x509_extensions = ext
[dn]
CN = mycrm local CA ($host)
[ext]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, @permitted
[permitted]
permitted;DNS.0 = $host
permitted;DNS.1 = $host.local
permitted;DNS.2 = localhost
permitted;IP.0 = 127.0.0.0/255.0.0.0
permitted;IP.1 = 10.0.0.0/255.0.0.0
permitted;IP.2 = 172.16.0.0/255.240.0.0
permitted;IP.3 = 192.168.0.0/255.255.0.0
CNF
  quiet openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 3650 -config "$work/ca.cnf" -keyout "$work/ca.key" -out "$work/mycrm-ca.crt"
  mv "$work/ca.key" ca.key
  mv "$work/mycrm-ca.crt" mycrm-ca.crt
  echo "Заведён центр сертификации: $dir/mycrm-ca.crt — его и устанавливают на компьютерах"
fi

# Дольше 825 дней сертификату сервера не верят устройства Apple.
quiet openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -subj "/CN=$host" -keyout "$work/server.key" -out "$work/server.csr"
printf '%s\n' 'basicConstraints = critical, CA:FALSE' 'keyUsage = critical, digitalSignature' 'extendedKeyUsage = serverAuth' \
  'subjectKeyIdentifier = hash' 'authorityKeyIdentifier = keyid' "subjectAltName = $san" > "$work/server.ext"
quiet openssl x509 -req -in "$work/server.csr" -CA mycrm-ca.crt -CAkey ca.key -days 800 -extfile "$work/server.ext" -out "$work/server.crt"
openssl verify -CAfile mycrm-ca.crt -purpose sslserver "$work/server.crt" > /dev/null || { echo "такие имена центр не разрешает: $san" >&2; exit 1; }
mv "$work/server.key" server.key
mv "$work/server.crt" server.crt
[ ! -e "$work/names" ] || sort -u "$work/names" > names
chmod 644 mycrm-ca.crt
echo "Сертификат сервера: $san, до $(date -d "$(openssl x509 -in server.crt -noout -enddate | cut -d= -f2)" +%F)"
echo "Отпечаток центра (SHA-256): $(openssl x509 -in mycrm-ca.crt -noout -fingerprint -sha256 | cut -d= -f2)"
