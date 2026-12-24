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
