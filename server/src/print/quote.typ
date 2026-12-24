#import "/crm.typ": *

// The words of the document: change them to translate it.
#let label-quote = "Quote"
#let label-draft = "Draft"
#let label-to = "Prepared for"
#let label-by = "Prepared by"
#let label-date = "Date"
#let label-valid = "Valid until"
#let label-columns = ("Product", "Quantity", "Price", "Amount")
#let label-included = "included"
#let label-total = "Total"
#let label-terms = "Terms"

#let accent = rgb("#1f4e79")
#let quiet = luma(110)

#set document(title: label-quote + " " + str(quote.at("name", default: "")))
#set page(
  paper: "a4",
  margin: (x: 2cm, top: 2cm, bottom: 2.2cm),
  footer: context [
    #set text(8pt, fill: quiet)
    #quote.at("name", default: "") #h(1fr) #counter(page).display("1 / 1", both: true)
  ],
)
#set text(10pt)

#let account = quote.at("account", default: none)
#let currency = quote.at("currency", default: none)

#let place(who) = {
  let get(name) = who.at("billing_" + name, default: none)
  let city = (get("postal_code"), get("city"), get("state")).filter(x => not is-blank(x)).join(" ")
  (get("street"), city, get("country")).filter(x => not is-blank(x)).map(text-lines).join(linebreak())
}

#grid(
  columns: (1fr, auto),
  gutter: 1cm,
  [
    #logo(height: 1.6cm)
    #text-lines(data.template.seller)
  ],
  align(right)[
    #text(20pt, fill: accent, weight: "bold", label-quote) \
    #text(12pt, str(quote.at("name", default: "")))
    #if quote.at("status", default: none) == "Draft" [ \ #text(fill: rgb("#b00020"), weight: "bold", label-draft) ]
  ],
)
#v(0.6cm)
#grid(
  columns: (1fr, auto),
  gutter: 1cm,
  if account != none [
    #text(8pt, fill: quiet, upper(label-to)) \
    #strong(account.at("name", default: "")) \
    #place(account)
  ],
  {
    let rows = (
      (label-date, day(data.today)),
      (label-valid, day(quote.at("valid_until", default: none))),
      (label-by, data.user),
    ).filter(row => not is-blank(row.last()))
    grid(columns: 2, column-gutter: 0.6cm, row-gutter: 0.22cm, ..rows.map(((name, value)) => (text(fill: quiet, name), value)).flatten())
  },
)
#v(0.6cm)

// The time a line is sold for: dates, a number of periods or "every month".
#let term(line) = {
  let (model, period) = (line.at("selling_model", default: none), line.at("billing_period", default: none))
  let (start, end) = (day(line.at("start_date", default: none)), day(line.at("end_date", default: none)))
  if model == "Term" {
    if start != none and end != none { start + " – " + end } else {
      (if not is-blank(line.at("term", default: none)) { line.term + " × " + period }, if start != none { "from " + start }).filter(x => x != none).join(", ")
    }
  } else if model == "Evergreen" {
    (if period != none { "every " + lower(period) }, if start != none { "from " + start }).filter(x => x != none).join(", ")
  }
}

#let price(line) = {
  let (unit, period) = (line.at("unit_price", default: none), line.at("billing_period", default: none))
  if line.at("is_included", default: false) == true { label-included } else if not is-blank(unit) {
    unit-money(unit)
    if period != none { text(8pt, fill: quiet, " / " + lower(period)) }
  }
}

#let product(line) = {
  let what = line.at("product", default: none)
  let change = line.at("change_type", default: none)
  let details = (
    if change not in (none, "New") { change },
    term(line),
    ..line.attributes.map(a => a.label + ": " + a.value),
  ).filter(x => not is-blank(x))
  pad(left: line.depth * 0.5cm, {
    if what != none { text(weight: if line.depth == 0 { "semibold" } else { "regular" }, what.at("name", default: "")) }
    if details.len() > 0 { linebreak(); text(8pt, fill: quiet, details.join(" · ")) }
    let usage = usage-text(line)
    if usage != none { linebreak(); text(8pt, fill: quiet, usage) }
  })
}

#let row(line) = (
  product(line),
  number(line.at("quantity", default: none)),
  price(line),
  if line.at("is_included", default: false) != true { money(line.at("total_price", default: none)) },
)

#let section(group) = {
  let dates = (day(group.at("start_date", default: none)), day(group.at("end_date", default: none))).filter(x => x != none).join(" – ")
  let inside = lines.filter(line => line.group == group.id)
  if inside.len() == 0 { return () }
  (
    table.cell(colspan: 3, fill: luma(240), {
      strong(group.at("name", default: ""))
      if dates != none { text(8pt, fill: quiet, "  " + dates) }
    }),
    table.cell(fill: luma(240), strong(money(group.at("total", default: none)))),
    ..inside.map(row).flatten(),
  )
}

#table(
  columns: (1fr, auto, auto, auto),
  align: (left, right, right, right),
  stroke: (x, y) => (bottom: if y == 0 { 1pt + accent } else { 0.4pt + luma(210) }),
  inset: (x: 5pt, y: 6pt),
  table.header(..label-columns.map(name => text(fill: accent, strong(name)))),
  ..lines.filter(line => line.group == none).map(row).flatten(),
  ..groups.map(section).flatten(),
)

#if not is-blank(quote.at("total", default: none)) {
  align(right, block(breakable: false, inset: 5pt, text(13pt, strong[#label-total: #money(quote.total) #currency])))
}

#if not is-blank(data.template.terms) [
  #v(0.6cm)
  #text(fill: accent, strong(label-terms)) \
  #text(9pt, text-lines(data.template.terms))
]
