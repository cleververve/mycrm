// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { OverdueList } from '../../web/src/api';

export default {
  "accounts": [
    {
      "days": 10,
      "debts": [
        {
          "amount": "100.00",
          "currency": "EUR"
        }
      ],
      "has_credit": true,
      "id": "001000000000001AAA",
      "invoices": 1,
      "is_due": false,
      "last": {
        "created_date": "2026-01-15T10:20:30+00:00",
        "id": 1,
        "status": "sent",
        "step": 1
      },
      "letter": [
        {
          "balance": "100.00",
          "id": "0IV000000000002AAA"
        }
      ],
      "name": "Acme",
      "next_step": 2,
      "paused": 0,
      "paused_until": null,
      "remind_on": "2026-01-26",
      "remindable": 1,
      "since": "2026-01-05",
      "to": "pay@acme.test"
    }
  ],
  "from": "Our Company <billing@us.test>",
  "is_partial": false,
  "may_remind": true,
  "total": 1
} satisfies OverdueList;
