---
name: mycrm-cli
description: Работа с данными и настройками запущенного mycrm через CLI `mycrm` — массовое назначение и снятие ролей пользователям, в том числе по CSV, выгрузка назначений, история «кто дал роль», состав групп пользователей, правила цены и их таблицы из CSV, правила состава квоты, переводы CRM на другие языки, любой запрос API. Использовать при «назначь роль этим людям», «сними роль у…», «у кого есть роль X», «кто дал Дане эту роль», «выгрузи пользователей и роли», «создай группу», «добавь в группу», «кто в группе», «загрузи таблицу скидок», «добавь правило цены», «переведи CRM», «загрузи переводы», при любой просьбе сделать что-то в самой CRM, а не в её коде.
---

# mycrm CLI

Контракт — `docs/cli.md`, правила ролей — `docs/user-roles.md`, групп — `docs/user-groups.md`. Бинарник: `mycrm` в PATH либо
`cli/target/release/mycrm` (нет — `cd cli && cargo build --release`).

## Порядок

1. `mycrm whoami` — кто и куда вошёл. Сверить `url`: действие уйдёт на этот сервер. Роли и группы ведёт только
   администратор (`is_admin: true`).
2. Не вошли — попросить пользователя выполнить самому: `! mycrm login <логин> --url <адрес>`. Пароль у него не
   спрашивать и в команды не подставлять; `session.json` не читать и не печатать.
3. Перед изменением посмотреть, что есть: `mycrm role list --role "<роль>"`.
4. Снятие ролей и исключение из группы лишают людей доступа, а смена прав роли действует на всех, у кого она есть. Если список людей
   пользователь не назвал сам, а вы его вывели (отбором, из файла), — показать, кого и сколько, и дождаться «да».
5. Сделать, прочитать итог (`failed`, `errors`, `not_confirmed`), доложить с числами.

## Роли

```
mycrm role assign   --role "Sales Rep" --user dana --user lee
mycrm role assign   --file people.csv                 # колонки user,role
mycrm role assign   --file people.csv --role "Sales"  # только колонка user
mycrm role unassign --role "Sales Rep" --user dana
mycrm role list     --role "Sales Rep" --csv > sales.csv
mycrm role history  --user dana
```

- Пользователь — логин или Id, не имя: `u.name` не уникально. Логин по имени —
  `mycrm api GET '/api/records/app_user?q=Dana'`.
- `assign` даёт **дополнительную** роль. Основная — поле пользователя:
  `mycrm api PATCH /api/records/app_user/<id> --body '{"role_id":"00e…"}'`; прежняя основная при этом
  пропадает, в дополнительные не переходит. `unassign` основной роли — ошибка строки `invalid_value`.
- `ambiguous_reference` — ролей с таким названием несколько: взять Id из
  `mycrm api GET '/api/records/role?q=<название>'` и уточнить у пользователя, которая нужна.
- Код выхода 1 — не обязательно «ничего не сделано»: остальные строки прошли, смотреть итог. Повтор той же
  команды безопасен.
- Откат массового назначения — снять ровно добавленное, а не весь исходный файл: у `unchanged` роль была и
  раньше. Снимок до и сразу после, разница — добавленные строки:

  ```
  mycrm role list --csv > before.csv && mycrm role assign --file people.csv
  mycrm role list --csv > after.csv &&
    (head -1 after.csv; LC_ALL=C comm -13 <(LC_ALL=C sort before.csv) <(LC_ALL=C sort after.csv)) > added.csv
  echo $(($(wc -l < added.csv) - 1))   # обязано равняться assigned из итога
  mycrm role unassign --file added.csv # сам откат, только если равно
  ```

  Не равно — **не снимать**: снимок неполный, между снимками переименовали роль или человека либо роли меняли
  другие; по такому файлу роль потеряют те, у кого она была раньше. Разобраться по `role history`.
- `role history` показывает 200 последних событий; есть ещё — предупреждение в stderr, поднять `--limit`.

## Группы

Группе открывают записи вручную; прав на объекты она не даёт.

```
mycrm api POST /api/records/user_group --body '{"name":"Deal desk"}'
mycrm group add    --group "Deal desk" --user dana --role "Sales Rep" --member-group Legal
mycrm group add    --file members.csv        # group + ровно одна из user, role, member_group в строке
mycrm group remove --group "Deal desk" --user dana
mycrm group list   --group "Deal desk"       # прямые участники
mycrm group users  --group "Deal desk"       # кто на деле: сам, по роли, через вложенные группы
```

- Убрали человека — он может остаться в группе по роли или через вложенную: проверить `group users`.
- Роль или группа среди участников открывает доступ всем, кто в неё входит сейчас и войдёт потом, и их
  руководителям: перед добавлением назвать пользователю, сколько это людей.
- `group_cycle` — группа вошла бы в саму себя через другие; `group list --member-group "<она>"` покажет, куда
  группа уже входит. Звено из корзины там не видно — его называет сам отказ («in the recycle bin»).
- Открыть запись группе — `mycrm api PUT /api/records/<объект>/<id записи>/shares/<id группы> --body
  '{"access":"read"}'`; что ей открыто — `mycrm api GET /api/groups/<id>/shares`.

## Правила цены

Контракт — `docs/price-rules.md`. Ведёт администратор или роль с правом «Manage Price Rules» (`manages_pricing` в `whoami`).

```
mycrm price-rule list
mycrm price-rule rows --rule "Volume" --csv > before.csv      # снимок для отката
mycrm price-rule load --rule "Volume" --file rows.csv         # заменяет ВСЕ строки
mycrm api POST /api/price-rules --body @rule.json             # новое правило, вместе с rows
mycrm api POST /api/price-rules/try --body @try.json          # {"id", "rule", "quotes": [Id]}: было → стало
```

- Правило действует на все квоты со следующей их правки: создавать с `"active": false`, примерить на названных
  пользователем или свежих квотах, показать изменение сумм и включать после «да».
- `load` — не дополнение, а замена: перед ним снять `rows --csv` и сравнить число строк.
- Изменить правило — `PUT /api/price-rules/<id>` целиком: взять его из `list`, лишние ключи (`id`, `position`, `locked`,
  `row_count`, `last_modified_*`) убрать. Без `rows` таблица прежняя.

## Курсы валют

Контракт — `docs/currencies.md`. Ведёт администратор.

```
mycrm rate company                                   # к какой валюте записаны курсы
mycrm rate list --csv > before.csv                   # снимок: он же — файл для rate set
mycrm rate set --currency UAH --date 2027-01-31 --rate 41.5 --inverse   # 1 USD = 41.5 UAH
mycrm rate set --file rates.csv                      # currency, date и rate либо inverse_rate
```

- Сторона курса — частая ошибка: `--rate` без `--inverse` значит «сколько валюты компании за одну единицу этой». После загрузки
  прочитать `rate list` и сверить порядок числа.
- Откат: `rate set --file before.csv` вернёт прежние числа, а добавленные после снимка дни надо убрать `rate delete`.
- Курс прошедшего дня меняет итоги прошлых периодов: показать пользователю, что изменится, и делать после «да».

## Переводы

Контракт — `docs/translations.md`. Ведёт администратор.

```
mycrm translation list --language uk --state missing --csv > uk.csv   # чего не хватает
mycrm translation load --language uk --file uk.csv                    # заполнена колонка translation
```

- Подстановки `{name}`, теги `<b>` и формы числа из `source` должны остаться в переводе: иначе отказ с номером строки.
- У `uk`, `ru`, `pl` формы числа — `one`, `few`, `many`, `other`; у `tr` после числа — единственное число.
- Имена продуктов переводятся теми же командами: `--kind record`.
- Устаревшие (`--state outdated`) — исходный текст с тех пор изменили: перевести заново.

## Правила состава

Контракт — `docs/config-rules.md`. Ведёт только администратор; таблица — ключ `rows` в теле правила, целиком.

```
mycrm api GET /api/config-rules                               # по порядку
mycrm api GET /api/config-rules/<id>/rows                     # таблица, снимок для отката
mycrm api POST /api/config-rules --body @rule.json            # {"label", "active", "scope", "condition", "counts", "action", "rows"}
```

- Примерки нет: сначала включить с условием на одну квоту (`quote_id.name`), проверить её `calculate` с `"preview": true`, показать
  и только после «да» снять условие.
- `PUT` — правило целиком, как у правил цены; лишними будут ещё `names` и `row_count`.

## Процедуры расчёта и подписки

Контракты — `docs/price-procedures.md` и `docs/subscriptions.md`.

```
mycrm api GET /api/price-procedures                           # Standard — последняя, её шаги — образец для копии
mycrm api POST /api/price-procedures --body @procedure.json   # {"label", "active": false, "condition", "steps"}
mycrm api POST /api/price-procedures/try --body @try.json     # {"id", "procedure", "quotes": [Id]}: было → стало
mycrm api POST /api/subscriptions/quote --body '{"subscriptions": ["<Id>"], "kind": "renew"}'   # или change, cancel; у бандла — Id верхней подписки
mycrm api GET '/api/products/<Id>/bundle?pricebook_id=<Id>'      # состав бандла: группы, позиции, что в них выбрать и цены
mycrm api GET /api/subscriptions/<id>/changes                 # история
```

## Использование

Контракт — `docs/usage.md`. Расход — записи `usage_record`; повтор с тем же `external_id` безопасен: сервер его отклонит, а импорт
по этому ключу обновит. Записи за выставленные периоды тоже принимаются: разница придёт в следующий счёт — предупредить пользователя.

```
mycrm api POST /api/records/usage_record --body '{"account_id": "<Id>", "usage_type_id": "<Id>", "used_on": "2026-12-01", "quantity": 120, "external_id": "m-1"}'
mycrm api GET /api/subscriptions/<id>/usage                   # расход по периодам
mycrm api GET /api/accounts/<id>/usage                        # нынешние периоды и остатки пакетов
```

## Классы и атрибуты продуктов

- Обычные записи: `attribute` (`code`, `type`, `options` — по значению в строке), `product_class`, `class_attribute`; продукту —
  `product_class_id`. Много — импортом CSV. `code` и `type` потом не поменять: сверить с пользователем до создания.
- Исключения продукта — `PATCH /api/records/product/<id>` с `attribute_overrides`: поле заменяется целиком, поэтому сначала
  прочитать `GET /api/products/<id>/attributes`. Атрибуты строки квоты, наоборот, дополняются; `null` убирает значение.
- Контракт — `docs/attributes.md`.

## Согласование

Контракт — `docs/approvals.md`. Процесс отправляют целиком; из ответа убрать `approver.name`, `id` процесса и `last_modified_*`,
а `id` уровней оставить: по ним узнают уже согласованное.

```
mycrm api GET /api/objects/quote/approval-processes              # заготовка «Quote discount» выключена
mycrm api PUT /api/objects/quote/approval-processes/<id> --body @process.json
mycrm api GET /api/approvals                                     # что ждёт вошедшего
mycrm api GET /api/records/quote/<Id>/approval                   # состояние, кого ждёт, история
mycrm api POST /api/approvals/<запрос>/reassign --body '{"level": 1, "user_id": "<Id>"}'   # согласующий ушёл
```

- Standard не правят: своя логика заказчика — копия с условием на квоту. Включать, как и правила, после примерки и «да».
- Подписку вручную не создать и не поправить: только основной квотой в «принятом» статусе. Принять квоту
  (`status`) — необратимо, спросить пользователя.

## Выгрузка для бухгалтерии

`mycrm accounting export --from … --to … --dir …` (`docs/accounting-export.md`). Сначала `--dry-run`: `earlier` — забытое до периода, спросить,
включать ли его. Второй раз то же не выгрузится. `take-back` — только когда пользователь подтвердил, что файлы в бухгалтерию не загружали.

## Что ещё не отправлено клиентам

`mycrm api GET /api/unsent-invoices` (`docs/invoice-email.md`). Счета, выставленные до CRM или отданные на бумаге, — отметить `skip_email` пакетом:
`mycrm api POST /api/records/invoice/batch`. Письма пачкой отправляет человек на странице **Revenue → Ready to send**, не скрипт.

## Кто просрочил оплату

`mycrm api GET /api/overdue` (`is_due` — пора по срокам из `reminder_days`), письмо клиенту до отправки — `GET /api/accounts/<Id>/reminder` (`docs/reminders.md`). `POST` туда же отправляет письмо
клиенту: только когда пользователь одобрил текст и адресатов. Молчать о счёте до срока — `remind_after` и `remind_note` счёта.

## Звонки и номера телефонов

`docs/phone-calls.md`. Кто с таким номером: `mycrm api GET '/api/phone-matches?number=%2B380441234567'` (`+` в адресе — `%2B`).

- Искать и по своему полю — отметить его номером: `mycrm api PATCH /api/objects/<объект>/fields/<поле> --body '{"text_format": "phone"}'`;
  снять — `null`. Отметка строит индекс: на большой таблице — не в рабочие часы.
- Звонки из другой системы — по ключу, чтобы повтор не задвоил: `PUT /api/records/voice_call/by/call_key/<ключ>` либо импорт CSV с колонкой
  Call Key. Привязку к контакту звонок находит сам только при создании и только среди записей, видимых загружающему.
- Программе, которая ведёт звонки сотрудников (`owner_id` — сотрудник), — своя роль: Phone Call — Read, Create, Edit, Delete, View All,
  Modify All; Contact, Lead, Account — Read, View All. Без Modify All второй `PUT` по ключу — `403`, без View All звонок никого не найдёт.
- Звонок не привязался, хотя контакт с таким номером есть, — причины по порядку: номеров с этими цифрами несколько
  (`/api/phone-matches` покажет), общих цифр меньше восьми, направление не `Inbound`/`Outbound`.
- Софтфон в CRM (`docs/softphone.md`) включают каналом: `mycrm api PUT /api/channels/practice --body '{"is_active": true}'` (там же `label` —
  название); все каналы, и выключенные, — `mycrm api GET '/api/channels?all=true'`. Панель Phone — у тех, кто вправе создавать Phone Call;
  страница узнаёт о канале, когда открывается.
- В панели «Not saved: "call_key" is not an external ID…» — роли не открыто на запись поле Call Key звонка (новая роль не видит полей,
  пока их не откроют на её карточке). Звонок записался без номера и никого не нашёл — от роли скрыты From Number и To Number.

## Остальное — `mycrm api`

`mycrm api <МЕТОД> /api/… [--body '…' | @файл | -]`. Маршруты — `server/src/lib.rs`, контракты — `docs/`.

- Записи: `GET /api/records/<объект>?limit=50&q=…`, пакетом до 200 — `POST /api/records/<объект>/batch`
  (`docs/bulk-save.md`). Описание объекта — `GET /api/objects/<объект>`.
- Откуда у человека право: `GET /api/users/<id>/access` и `/access/<объект>`.
- Триггеры и правила проверки объекта срабатывают и на эти запросы, как у формы.
