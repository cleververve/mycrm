// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { UnsentList } from '../../web/src/api';

export default {
  "from": "Our Company <billing@us.test>",
  "invoices": [
    {
      "account": {
        "id": "001000000000001AAA",
        "name": "Acme"
      },
      "credited_by": null,
      "credits": null,
      "currency": "EUR",
      "due_date": "2026-01-05",
      "id": "0IV000000000002AAA",
      "is_paid": false,
      "issue_date": "2026-01-15",
      "kind": "Invoice",
      "last": null,
      "may_send": true,
      "name": "INV-000001",
      "to": "pay@acme.test",
      "total": "100"
    },
    {
      "account": {
        "id": "001000000000001AAA",
        "name": "Acme"
      },
      "credited_by": null,
      "credits": null,
      "currency": "EUR",
      "due_date": "2026-02-04",
      "id": "0IV000000000003AAA",
      "is_paid": false,
      "issue_date": "2026-01-15",
      "kind": "Invoice",
      "last": null,
      "may_send": true,
      "name": "INV-000002",
      "to": "pay@acme.test",
      "total": "50"
    },
    {
      "account": {
        "id": "001000000000001AAA",
        "name": "Acme"
      },
      "credited_by": null,
      "credits": null,
      "currency": "EUR",
      "due_date": "2026-02-04",
      "id": "0IV000000000004AAA",
      "is_paid": false,
      "issue_date": "2026-01-15",
      "kind": "Credit note",
      "last": null,
      "may_send": true,
      "name": "CN-000001",
      "to": "pay@acme.test",
      "total": "-30"
    }
  ],
  "is_partial": false,
  "may_skip": true,
  "total": 3
} satisfies UnsentList;
