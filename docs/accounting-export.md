# Выгрузка для бухгалтерии (MC-70)

Страница **Accounting Export**: выставленные счета, их строки и оплаты за выбранные даты — файлами CSV. Выгруженное помечается и второй
раз не выгружается.

## Что попадает

- Счета и кредит-ноты с `issue_date` в этих датах и оплаты с `paid_on` в них. Черновики — нет.
- Только то, чего не было ни в одной выгрузке. Номер выгрузки — поле **Accounting Export** (`accounting_export`) у счёта и оплаты.
- Оплату внесли задним числом, а её месяц уже выгружен — в следующий период она не попадёт. Поэтому страница называет невыгруженное до
  начала периода и предлагает включить его.

Пометка не меняет «кто и когда изменил» и не запускает триггеры и правила; подписки флоу на счета и оплаты получат по событию на
запись.

Файлы хранятся такими, какими ушли: скачать их снова можно когда угодно.

**Take back** — выгрузку сделали зря: её файлы удаляются, а записи снова ждут. Если файлы уже загрузили в бухгалтерию, так
делать нельзя: то же самое придёт второй раз.

Правило проверки «A payment sent to accounting cannot be changed» не даёт менять сумму, дату и способ выгруженной оплаты и удалять её:
бухгалтерия об этом не узнала бы. Администратор может его выключить.

## Файлы

UTF-8 с BOM, разделитель — запятая, дробная часть — через точку, даты — `ГГГГ-ММ-ДД`. Заголовки и значения списков — английские, на
каком бы языке ни работал пользователь: программа, которая читает файл, ждёт одного и того же. Текст, похожий на формулу, — с апострофом
впереди, как в `docs/csv-import-export.md`.

| Файл | Колонки |
|---|---|
| `invoices.csv` | Invoice, Kind, Issue Date, Due Date, Account, Account Number, Bill To, Customer Reference, Currency, Total, Credit For, Written Off, Description, Invoice Id, Account Id |
| `invoice-lines.csv` | Invoice, Description, Product Code, Quantity, Price, Amount, Currency, From, To, Line Id, Invoice Id |
| `payments.csv` | Payment, Paid On, Invoice, Account, Account Number, Amount, Currency, Method, Reference, Offset By, Payment Id, Invoice Id |

Кредит-нота — счёт с итогом меньше нуля, `Credit For` — номер исправленного счёта. Возврат денег — оплата меньше нуля. Зачёт
кредит-ноты — две оплаты с методом `Credit note` и противоположными суммами, `Offset By` связывает их: денег за ними нет.

## Кто выгружает

Администратор и тот, кому роли дают «Modify All» и на счета, и на оплаты: в файлах счета всей компании. Ещё ему должны быть видны все поля из
файлов, иначе — отказ.

## API и CLI

- `GET /api/accounting-exports` → `{"exports": [{"number", "from", "to", "invoices", "payments", "created_date", "created_by"}]}` — последние 100.
- `GET /api/accounting-exports/preview?from=…&to=…` → `{"invoices", "payments", "earlier": {"invoices", "payments", "since"}}`.
- `POST /api/accounting-exports` `{"from", "to"}`; нечего выгружать — `nothing_to_export`.
- `GET /api/accounting-exports/{number}/invoices.csv`, `invoice-lines.csv`, `payments.csv`.
- `DELETE /api/accounting-exports/{number}` — Take back.
- `mycrm accounting export --from … --to … [--dir …] [--dry-run]`, `list`, `files <номер>`, `take-back <номер>` (`docs/cli.md`).

## Чего нет

- Налогов, проводок и готового формата конкретной бухгалтерской программы.
- Перемен в уже выгруженном счёте: срок оплаты и номер заказа клиента у него менять можно, а файл останется прежним.
