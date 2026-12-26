#import "/crm.typ": *

// The words of the document. say() gives them in the language of the customer: change the English text to say something else.
#let label-invoice = say("Invoice")
#let label-credit = say("Credit note")
#let label-draft = say("Draft")
#let label-to = say("Bill to")
#let label-date = say("Date")
#let label-due = say("Due date")
#let label-reference = say("Your reference")
#let label-for = say("Credit for")
#let label-columns = ("Description", "Quantity", "Price", "Amount").map(say)
#let label-total = say("Total")
#let label-paid = say("Paid")
#let label-balance = say("Balance due")
#let label-used = say("Refunded or applied")
#let label-left = say("Left")
#let label-terms = say("Terms")

#let accent = rgb("#1f4e79")
#let quiet = luma(110)
#let get(name) = invoice.at(name, default: none)
#let is-credit = get("kind") == "Credit note"
#let is-draft = get("status") == "Draft"
#let currency = get("currency")
#let title = if is-credit { label-credit } else { label-invoice }

#set document(title: title + " " + str(invoice.at("name", default: "")))
#set page(
  paper: "a4",
  margin: (x: 2cm, top: 2cm, bottom: 2.2cm),
  footer: context [
    #set text(8pt, fill: quiet)
    #get("name") #h(1fr) #counter(page).display("1 / 1", both: true)
  ],
)
#set text(10pt, lang: language.code.split("-").first(), dir: direction)

// Until the invoice is issued, the address is the one the account has now.
#let bill-to = if not is-blank(get("bill_to")) { get("bill_to") } else if get("account") != none {
  let who = get("account")
  let part(name) = who.at("billing_" + name, default: none)
  let city = (part("postal_code"), part("city"), part("state")).filter(x => not is-blank(x)).join(" ")
  (who.at("name", default: none), part("street"), city, part("country")).filter(x => not is-blank(x)).join("\n")
}

#grid(
  columns: (1fr, auto),
  gutter: 1cm,
  [
    #logo(height: 1.6cm)
    #text-lines(data.template.seller)
  ],
  align(end)[
    #text(20pt, fill: accent, weight: "bold", title) \
    #text(12pt, str(invoice.at("name", default: "")))
    #if is-draft [ \ #text(fill: rgb("#b00020"), weight: "bold", label-draft) ]
  ],
)
#v(0.6cm)
#grid(
  columns: (1fr, auto),
  gutter: 1cm,
  if not is-blank(bill-to) [
    #text(8pt, fill: quiet, upper(label-to)) \
    #text-lines(bill-to)
  ],
  {
    let credited = get("credited")
    let rows = (
      (label-date, day(get("issue_date"))),
      (label-due, if not is-credit { day(get("due_date")) }),
      (label-reference, get("reference")),
      (label-for, if credited != none { credited.at("name", default: none) }),
    ).filter(row => not is-blank(row.last()))
    grid(columns: 2, column-gutter: 0.6cm, row-gutter: 0.22cm, ..rows.map(((name, value)) => (text(fill: quiet, name), value)).flatten())
  },
)
#v(0.6cm)

#let row(line) = {
  let of(name) = line.at(name, default: none)
  let dates = (day(of("period_start")), day(of("period_end"))).filter(x => x != none).join(" – ")
  (
    {
      let what = of("description")
      if what != none { text(weight: "semibold", str(what)) }
      if dates != none { linebreak(); text(8pt, fill: quiet, dates) }
    },
    number(of("quantity")),
    unit-money(of("unit_price")),
    money(of("amount")),
  )
}

#table(
  columns: (1fr, auto, auto, auto),
  align: (start, end, end, end),
  stroke: (x, y) => (bottom: if y == 0 { 1pt + accent } else { 0.4pt + luma(210) }),
  inset: (x: 5pt, y: 6pt),
  table.header(..label-columns.map(name => text(fill: accent, strong(name)))),
  ..lines.map(row).flatten(),
)

#let paid = get("paid")
#if not is-blank(get("total")) {
  align(end, block(breakable: false, inset: 5pt, {
    text(13pt, strong[#label-total: #money(get("total")) #currency])
    if not is-draft and not is-blank(paid) and decimal(paid) != decimal(0) {
      linebreak()
      [#(if is-credit { label-used } else { label-paid }): #money(paid) #currency]
      linebreak()
      strong[#(if is-credit { label-left } else { label-balance }): #money(get("balance")) #currency]
    }
  }))
}

#if not is-blank(get("description")) [
  #v(0.4cm)
  #text-lines(get("description"))
]

#if not is-blank(data.template.terms) [
  #v(0.6cm)
  #text(fill: accent, strong(label-terms)) \
  #text(9pt, text-lines(data.template.terms))
]
