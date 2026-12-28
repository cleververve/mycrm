#!/usr/bin/env python3
"""Собирает сообщения сервера для перевода (docs/translations.md): locale/messages.json.

    python3 locale/messages.py          записать каталог
    python3 locale/messages.py --check  проверить, что он свежий (так делает тест сервера)

Берёт строки из server/src и отказы базы из migrations (последнее определение функции): и сами отказы, и куски, которые в них вставляют.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "locale/messages.json"

# Модули, чьи тексты людям не показывают; роли списком назначают только через CLI, а он говорит по-английски.
INTERNAL = set("backups embedded_flows health main migrate role_assignments script_host web".split())
# Куски фраз, которые база вставляет в сообщения: в исходниках они не похожи на фразу.
PIECES = [
    "{count} record", "{count} records", "{count} character", "{count} characters", "{count} digit", "{count} digits",
    "{count} decimal place", "{count} decimal places", "add {1}", "all at once", "private", "related",
]
# Виды значений в ошибках формул: стоят на месте подстановок `{type…}` и нигде больше не переводятся.
KINDS = ["a number", "text", "true or false", "a date", "a date and time", "a list of values", "blank"]
# Модули без SQL: слова AND, OR, NOT, CASE и вызовы вида db.get() там — часть фразы.
NO_SQL = {"condition_logic", "formula", "script"}
# Не сообщения: подсказки того, кто пишет SQL, значения полей и слова документов.
NOT_SAID = re.compile(r"^(Use |Restore the master|Records in the recycle|sum works on|Everyone with access|Owner and managers|Order line |Usage of |\\m|Credit note$|Full term$|Not started$|Owner only$|Per bundle$|Per order$|decimal place$|handled before$)")

SQL = re.compile(r"\b(SELECT|INSERT|UPDATE|ALTER|CREATE|DELETE|DROP|WHERE|FROM|FUNCTION|TRIGGER|NULL|SET|AND)\b|crm\.\w")
LITERAL = re.compile(r'"((?:[^"\\]|\\.)*)"', re.S)
QUERY = re.compile(r"\b(SELECT|INSERT|UPDATE|DELETE|WHERE|JOIN|FROM|VALUES|EXISTS|NULL|NULLS|BETWEEN|IS|IN|NOT|AND|OR|ANY|CASE|WHEN|THEN|ELSE|END|LEFT|DESC|OVER|AS|ON|jsonb_\w+|coalesce|nullif|position)\b|::|crm\.\w|\$\{?\w|=>|\w\(\w*\{|^\(|\{\} = |\bt\.\w")
NOISE = re.compile(r"[<>!]=|<>|\w\} = \{|\{\w*\} = |\w\.\w+\(|^SAVEPOINT|SAVEPOINT |HttpOnly|default-src|checked by|\br\.id|^unknown key|^SET LOCAL|^first_try_at|^attachment;|^r\.value|^(zero|one|two|few|many|other) \{|^any secret$|^handled before$|^the body$|^\{+\"id\"|random generator|password hashing|^insert or update$|report task|\.visibility = |^trim_scale\(|^base62: |^text/csv|^did not answer in time$|^(Credit note|Kind regards,)$|INHERITS|^forecast: |^a list view path|^(Best Case|Closed - Converted|In Progress|No Answer|(Inbound|Outbound|Internal) call)$|^(capacity overflow|allocation error|out of memory)$|\{[^{}]*\} < ")
LOGGED = re.compile(r"(?:expect|woken|internal|panic!|println!|eprintln!|(?:tracing::)?(?:error|warn|info|debug)!)\([^;\"]*$")
# Заголовок колонки файла для бухгалтерии: он один на всех языках.
COLUMN = re.compile(r', \((?:[A-Z_]+|"\w+"), "\w+"\), "')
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


def noise(module: str, text: str) -> bool:
    if module in NO_SQL:
        return bool(re.search(r"crm\.|::|\bSELECT\b|\bextract\(|^\(function|\$\d|\w\(\{|\bTHEN\b|\bIS (NOT )?NULL\b|\bARRAY\b|\bEXTRACT\b|checked by|=>|\{\w*\} = ", text))
    return bool(NOISE.search(text) or QUERY.search(text))


def from_prelude() -> dict[str, str]:
    """Ошибки, которые говорит окружение триггера: `mistake(…)` и причины, вставляемые в них."""
    source = (ROOT / "server/src/prelude.js").read_text()
    source = re.sub(r"/\*.*?\*/|(?<!:)//[^\n]*", "", source, flags=re.S)
    found = {}
    for match in re.finditer(r"`([^`]*)`|'([^'\n]*)'|\"([^\"\n]*)\"", source):
        text = match.group(1) or match.group(2) or match.group(3) or ""
        count = iter(range(1, 20))
        text = re.sub(r"\$\{([^{}]*)\}", lambda m: "{" + (m.group(1) if re.fullmatch(r"[a-z]\w*", m.group(1)) else str(next(count))) + "}", text)
        if WORDS.search(text) and text != "use strict":
            found.setdefault(text, "prelude")
    return found


def from_rust() -> dict[str, str]:
    found = {}
    for path in sorted((ROOT / "server/src").rglob("*.rs")):
        if path.stem in INTERNAL:
            continue
        source = path.read_text()
        source = source.split("#[cfg(test)]\nmod tests")[0]
        source = re.sub(r"(?m)^\s*//.*$", "", source)
        # Символ-кавычка сбил бы счёт кавычек.
        source = re.sub(r"""b?'\\?"'""", "' '", source)
        for match in LITERAL.finditer(source):
            text = re.sub(r"\\\n\s*", "", match.group(1)).replace('\\"', '"').replace("\\n", "\n").replace("\\\\", "\\")
            before = source[max(0, match.start() - 80) : match.start()]
            if WORDS.search(re.sub(r"\{[^{}]*\}", "", text)) and not noise(path.stem, text) and not LOGGED.search(before) and not COLUMN.match(source, match.end()) and not re.search("[а-яё]", text):
                found.setdefault(named(text).strip(), path.stem)
    return found


def from_sql() -> dict[str, str]:
    bodies = {}
    for path in sorted((ROOT / "migrations").glob("*.sql")):
        source = path.read_text()
        created = {}
        for match in re.finditer(r"CREATE (?:OR REPLACE )?(?:FUNCTION|PROCEDURE) (crm\.\w+)\(.*?AS (\$\w*\$)(.*?)\2", source, re.S | re.I):
            # Соседние литералы SQL — одна строка.
            bodies[match.group(1)] = re.sub(r"(?<=[^',(=\s])( ?)'[ \t]*\n\s*'(?!')", r"\1", match.group(3))
            created[match.group(1)] = match.start()
        for match in re.finditer(r"DROP FUNCTION (?:IF EXISTS )?(crm\.\w+)", source):
            # Удалили и создали заново — функция есть.
            if match.start() > created.get(match.group(1), -1):
                bodies.pop(match.group(1), None)
    found = {}
    for function, body in bodies.items():
        for match in re.finditer(r"(?:RAISE\s+EXCEPTION|MESSAGE\s*=)\s*(?:format\()?'((?:[^']|'')*)'", body):
            text = match.group(1).replace("''", "'")
            count = iter(range(1, 20))
            text = re.sub(r"%[sLI]?", lambda _: "{" + str(next(count)) + "}", text)
            if WORDS.search(text):
                found.setdefault(text, function)
        # Причины и куски, которые функция возвращает или вставляет в отказ: `format('roll-up … "%s"', …)`, `p_label || ' must be a date'`.
        rest = re.sub(r"--.*", "", body)
        rest = re.sub(r"(RAISE\s+EXCEPTION|MESSAGE\s*=)\s*(format\()?'(?:[^']|'')*'|HINT = '(?:[^']|'')*'", "", rest)
        for match in re.finditer(r"(\|\|\s*)?'((?:[^']|'')*)'(\s*\|\|)?", rest):
            text = match.group(2).replace("''", "'")
            if not re.search(r"[a-z]{2,} [a-z]{2,}|^[a-z]{2,} \w+ \"%s\"$|%s cannot", text) or SQL.search(text) or NOT_SAID.search(text):
                continue
            count = iter(range(1, 20))
            text = re.sub(r"%[sLI]?", lambda _: "{" + str(next(count)) + "}", text)
            if match.group(1) and text.startswith(" "):
                text = "{" + str(next(count)) + "}" + text
            if match.group(3) and text.endswith(" "):
                text += "{" + str(next(count)) + "}"
            found.setdefault(text.strip(), function)
    return found


def main() -> int:
    # Слова документов и писем переводятся своим словарём; «— minimum charge» база пишет и в строку счёта.
    documents = set(json.loads((ROOT / "locale/documents.json").read_text()))
    found = {text: place for text, place in {**dict.fromkeys([*PIECES, *(f"type|{kind}" for kind in KINDS)], "pieces"), **from_sql(), **from_rust(), **from_prelude()}.items() if text not in KINDS and (text not in documents or text.startswith("— "))}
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
