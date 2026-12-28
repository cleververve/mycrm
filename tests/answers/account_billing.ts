// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { AccountBilling } from '../../web/src/api';

export default {
  "awaiting": [
    {
      "amount": "150.00",
      "currency": "EUR"
    }
  ],
  "balances": [
    {
      "credit": "30.00",
      "currency": "EUR",
      "due": "170.00",
      "overdue": "100.00"
    }
  ],
  "may_remind": true,
  "on_hold": false,
  "upcoming": [
    {
      "amount": "1000.00",
      "currency": "EUR",
      "date": "2026-02-14"
    }
  ]
} satisfies AccountBilling;
