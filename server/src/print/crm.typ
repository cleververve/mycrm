// Помощники шаблонов документов: `#import "/crm.typ": *`. Числа и даты приходят текстом.

#let data = sys.inputs.data
// Чего документ, то и заполнено: квота с группами или счёт.
#let quote = data.at("quote", default: (:))
#let invoice = data.at("invoice", default: (:))
#let lines = data.lines
#let groups = data.at("groups", default: ())

#let is-blank(x) = x == none or x == ""

// Язык документа: `#set text(lang: language.code, dir: direction)`.
#let language = data.at("language", default: (code: "en", direction: "ltr"))
#let direction = if language.direction == "rtl" { rtl } else { ltr }
// Слово или фраза на языке документа; `{name}` в ней заменяется: `say("from {date}", date: day(x))`. Нет перевода — как написано.
#let say(phrase, ..values) = {
  let said = data.at("texts", default: (:)).at(phrase, default: phrase)
  for (name, value) in values.named() { said = said.replace("{" + name + "}", str(value)) }
  said
}
// Надпись, которую администратор завёл на странице «Custom labels».
#let label-text(name) = data.at("labels", default: (:)).at(name, default: name)
// Название периода посреди фразы.
#let small(word) = if language.code == "en" { lower(word) } else { lower(say(word)) }

// Как пишут числа на языке документа: разделители берутся из перевода образца «1,234.5».
#let marks = {
  let found = say("1,234.5").match(regex("^1(.*)234(.+)5$"))
  if found == none { (",", ".") } else { found.captures }
}

// 1234.5 → 1,234.5; `digits` — сколько знаков после точки, без него — сколько есть; с `least` лишние нули убраны, но не дальше его.
#let number(x, digits: none, least: none) = if not is-blank(x) {
  let value = decimal(x)
  if digits != none { value = calc.round(value, digits: digits) }
  let parts = str(calc.abs(value)).split(".")
  let whole = parts.first().clusters().rev().chunks(3).map(c => c.rev().join()).rev().join(marks.at(0))
  let rest = if parts.len() > 1 { parts.at(1) } else { "" }
  if least != none { rest = rest.trim("0", at: end) }
  let shortest = if least != none { least } else if digits != none { digits } else { 0 }
  while rest.len() < shortest { rest += "0" }
  if value < 0 { "−" }
  whole
  if rest != "" { marks.at(1) + rest }
}

// Сколько знаков принято у валюты документа: у иены ни одного, у динара три; валюты в документе нет — два.
#let money-digits = {
  let currency = quote.at("currency", default: invoice.at("currency", default: none))
  if currency == none { 2 } else { json("/currency_digits.json").at(currency, default: 2) }
}

// Сумма: знаков — сколько принято у валюты, но сотые, если они есть, видны и у иены.
#let money(x) = number(x, digits: calc.max(money-digits, 2), least: money-digits)
// Цена за единицу бывает мельче копейки, а количество, умноженное на неё, даёт сумму: не округляется.
#let unit-money(x) = number(x, least: money-digits)

// 2027-01-31 → 31 Jan 2027.
#let day(x) = if not is-blank(x) {
  let (y, m, d) = x.slice(0, 10).split("-").map(int)
  let month = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec").at(m - 1)
  say("{day} {month} {year}", day: d, month: say(month), year: y)
}

// Текст из нескольких строк как он есть.
#let text-lines(x) = if not is-blank(x) { x.split("\n").join(linebreak()) }

// Логотип шаблона или ничего.
#let logo(..size) = if data.template.logo { image("/logo", ..size) }

// Условия использования строки словами: «API calls: 10,000 included per month, then 0.10; minimum 50.00». Слова — в `words`.
#let usage-words = (
  included: "included per", then: say("then"), above: say("above"), minimum: say("minimum"), carries: say("unused carries over for"),
  period: say("period"), periods: say("periods"), prepaid: say("prepaid"), valid: say("valid for"), month: say("month"), months: say("months"),
)
#let usage-text(line, words: usage-words) = {
  let terms = line.at("usage", default: none)
  let many(count, one, several) = count + " " + if count == "1" { one } else { several }
  if terms != none {
    let get(name) = terms.at(name, default: none)
    let unit = if is-blank(get("unit")) { "" } else { " " + get("unit") }
    let parts = if line.at("selling_model", default: none) == "One-time" {
      (
        if not is-blank(get("included")) { number(get("included")) + unit + " " + words.prepaid },
        if not is-blank(get("months")) { words.valid + " " + many(get("months"), words.month, words.months) },
      )
    } else {
      let tiers = get("tiers")
      let price = if tiers != none {
        tiers.map(t => (if t.above != "0" { words.above + " " + number(t.above) + " — " }) + unit-money(t.price)).join(", ")
      } else if not is-blank(get("price")) { unit-money(get("price")) }
      let included = if not is-blank(get("included")) and get("included") != "0" {
        number(get("included")) + unit + " " + say(words.included + " " + lower(get("period")))
      }
      (
        (included, if price != none { (if included != none { words.then + " " }) + price }).filter(x => x != none).join(", "),
        if not is-blank(get("minimum")) and get("minimum") != "0" { words.minimum + " " + money(get("minimum")) },
        if get("rollover") not in (none, "0") { words.carries + " " + many(get("rollover"), words.period, words.periods) },
      )
    }
    let said = parts.filter(x => not is-blank(x)).join("; ")
    if said != none { get("name") + ": " + said }
  }
}
