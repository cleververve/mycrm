#!/usr/bin/env python3
"""Собирает сообщения сервера для перевода (docs/translations.md): locale/messages.json.

    python3 locale/messages.py          записать каталог
    python3 locale/messages.py --check  проверить, что он свежий (так делает тест сервера)

Берёт строки из server/src и отказы базы из migrations (последнее определение функции). Файлы и функции настройки — их видит только
администратор — пока не переводятся: SETUP ниже.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "locale/messages.json"

# Модули, чьи сообщения видит только администратор, и то, что людям не показывают.
SETUP = set(
    "attempts backups batch web usage_api script_host condition_logic board_setup action_plan_templates approval_processes apps config_rules counts field_removal fields flow_worker flows formula groups home language layouts main meta migrate "
    "object_removal permissions picklists price_procedures price_rules print quote_templates role_access role_assignments roles rules rule_trial "
    "script setup source translations triggers user_overview user_roles custom_objects describe formats history_setup".split()
)
# Функции базы, которые меняют устройство CRM, а не записи.
SETUP_SQL = re.compile(
    r"^crm\.(add_|alter_|drop_|create_|set_|rename_|save_|register_|validate_|update_field|check_(field|object|formula|layout|column|rollup|picklist)|"
    r"field_|object_|formula_|rebuild_|convert_field|tg_(field|object|picklist|layout|home|app_|rule|price_rule|price_procedure|role|trigger|template|language|currency)|"
    r"rollup_|picklist_|layout_|to_|parse_|swap_|protect_|purge_|valid_|widen_)"
)

LITERAL = re.compile(r'"((?:[^"\\]|\\.)*)"', re.S)
QUERY = re.compile(r"\b(SELECT|INSERT|UPDATE|DELETE|WHERE|JOIN|FROM|VALUES|EXISTS|NULL|NULLS|BETWEEN|IS|IN|NOT|AND|OR|ANY|CASE|WHEN|THEN|ELSE|END|LEFT|DESC|OVER|AS|ON|jsonb_\w+|coalesce|nullif|position)\b|::|crm\.\w|\$\{?\w|=>|\w\(\w*\{|^\(|\{\} = |\bt\.\w")
NOISE = re.compile(r"[<>!]=|<>|\w\} = \{|\{\w*\} = |\w\.\w+\(|^SAVEPOINT|SAVEPOINT |HttpOnly|default-src|checked by|\br\.id|request body|unexpected|^unknown key|random generator|password hashing|insert or update|report task|\{[^{}]*\} < ")
LOGGED = re.compile(r"(?:expect|woken|panic!|println!|eprintln!|(?:tracing::)?(?:error|warn|info|debug)!)\([^;\"]*$")
WORDS = re.compile(r"[A-Za-z]{2,}.* .*[a-z]{2}|[a-z]{2}.* ", re.S)


def named(text: str) -> str:
    """Подстановки `format!` — с именами: `{}` → `{1}`, `{:?}` тоже."""
    count = 0

    def name(match: re.Match) -> str:
        nonlocal count
        inside = match.group(1).split(":")[0]
        if re.fullmatch(r"[A-Za-z_]\w*", inside):
            return "{" + inside + "}"
        count += 1
        return "{" + str(count) + "}"

    marked = text.replace("{{", "\0").replace("}}", "\1")
    return re.sub(r"\{([^{}]*)\}", name, marked).replace("\0", "{").replace("\1", "}")


def from_rust() -> dict[str, str]:
    found = {}
    for path in sorted((ROOT / "server/src").rglob("*.rs")):
        if path.stem in SETUP:
            continue
        source = path.read_text()
        source = source.split("#[cfg(test)]\nmod tests")[0]
        source = re.sub(r"(?m)^\s*//.*$", "", source)
        for match in LITERAL.finditer(source):
            text = re.sub(r"\\\n\s*", "", match.group(1)).replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\")
            before = source[max(0, match.start() - 80) : match.start()]
            if WORDS.search(re.sub(r"\{[^{}]*\}", "", text)) and not NOISE.search(text) and not QUERY.search(text) and not LOGGED.search(before) and not re.search("[а-яё]", text):
                found.setdefault(named(text).strip(), path.stem)
    return found


def from_sql() -> dict[str, str]:
    bodies = {}
    for path in sorted((ROOT / "migrations").glob("*.sql")):
        source = path.read_text()
        for match in re.finditer(r"CREATE (?:OR REPLACE )?(?:FUNCTION|PROCEDURE) (crm\.\w+)\(.*?AS (\$\w*\$)(.*?)\2", source, re.S | re.I):
            bodies[match.group(1)] = match.group(3)
        for match in re.finditer(r"DROP FUNCTION (?:IF EXISTS )?(crm\.\w+)", source):
            if match.start() > source.find(f"FUNCTION {match.group(1)}(", 0) >= 0:
                continue
            bodies.pop(match.group(1), None)
    found = {}
    for function, body in bodies.items():
        if SETUP_SQL.match(function):
            continue
        for match in re.finditer(r"(?:RAISE\s+EXCEPTION|MESSAGE\s*=)\s*(?:format\()?'((?:[^']|'')*)'", body):
            text = match.group(1).replace("''", "'")
            count = iter(range(1, 20))
            text = re.sub(r"%[sLI]?", lambda _: "{" + str(next(count)) + "}", text)
            if WORDS.search(text):
                found.setdefault(text, function)
    return found


def main() -> int:
    # Слова документов переводятся своим словарём.
    documents = set(json.loads((ROOT / "locale/documents.json").read_text()))
    found = {text: place for text, place in {**from_sql(), **from_rust()}.items() if "{" not in text or text not in documents}
    if "--where" in sys.argv:
        for text, place in found.items():
            print(place, "|", text)
        return 0
    catalog = json.dumps(sorted(found), ensure_ascii=False, indent=0) + "\n"
    if "--check" in sys.argv:
        if CATALOG.read_text() != catalog:
            print("locale/messages.json is out of date: run python3 locale/messages.py")
            return 1
        return 0
    CATALOG.write_text(catalog)
    print(len(found), "messages")
    return 0


if __name__ == "__main__":
    sys.exit(main())
