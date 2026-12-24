// Помощники шаблонов документов: `#import "/crm.typ": *`. Числа и даты приходят текстом.

#let data = sys.inputs.data
// Чего документ, то и заполнено: квота с группами или счёт.
#let quote = data.at("quote", default: (:))
#let invoice = data.at("invoice", default: (:))
#let lines = data.lines
#let groups = data.at("groups", default: ())

#let is-blank(x) = x == none or x == ""

// 1234.5 → 1,234.5; `digits` — сколько знаков после точки, без него — сколько есть.
#let number(x, digits: none) = if not is-blank(x) {
  let value = decimal(x)
  if digits != none { value = calc.round(value, digits: digits) }
  let parts = str(calc.abs(value)).split(".")
  let whole = parts.first().clusters().rev().chunks(3).map(c => c.rev().join()).rev().join(",")
  let rest = if parts.len() > 1 { parts.at(1) } else { "" }
  if digits != none { while rest.len() < digits { rest += "0" } }
  if value < 0 { "−" }
  whole
  if rest != "" { "." + rest }
}

#let money(x) = number(x, digits: 2)

// Цена за единицу: копейки и всё, что мельче, — количество, умноженное на неё, даёт сумму.
#let unit-money(x) = if not is-blank(x) {
  if decimal(x) == calc.round(decimal(x), digits: 2) { money(x) } else { number(x) }
}

// 2027-01-31 → 31 Jan 2027.
#let day(x) = if not is-blank(x) {
  let (y, m, d) = x.slice(0, 10).split("-").map(int)
  datetime(year: y, month: m, day: d).display("[day padding:none] [month repr:short] [year]")
}

// Текст из нескольких строк как он есть.
#let text-lines(x) = if not is-blank(x) { x.split("\n").join(linebreak()) }

// Логотип шаблона или ничего.
#let logo(..size) = if data.template.logo { image("/logo", ..size) }

// Условия использования строки словами: «API calls: 10,000 included per month, then 0.10; minimum 50.00». Слова — в `words`.
#let usage-words = (
  included: "included per", then: "then", above: "above", minimum: "minimum", carries: "unused carries over for", period: "period", periods: "periods",
  prepaid: "prepaid", valid: "valid for", month: "month", months: "months",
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
        number(get("included")) + unit + " " + words.included + " " + lower(get("period"))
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
