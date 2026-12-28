// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { InvoiceEmailDraft } from '../../web/src/api';

export default {
  "body": "Hello,\n\nPlease find attached invoice INV-000003 for 20.00 EUR, due on 1 Feb 2040.\n\nKind regards,",
  "contacts": [
    {
      "email": "ann@acme.test",
      "name": "Ann"
    }
  ],
  "credited_by": null,
  "credits": null,
  "emails": [
    {
      "body": "Text",
      "created_date": "2026-01-15T10:20:30+00:00",
      "error": null,
      "id": 1,
      "recipients": [
        "pay@acme.test"
      ],
      "sent_by": "root",
      "sent_by_id": "005000000000001AAA",
      "status": "sent",
      "subject": "Invoice",
      "template": "Standard"
    }
  ],
  "file": "INV-000003.pdf",
  "from": "Our Company <billing@us.test>",
  "is_paid": false,
  "is_partial": false,
  "skip_email": false,
  "subject": "Invoice INV-000003",
  "template": "00000000-0000-0000-0000-000000000001",
  "template_version": "17b0761f87b081d5",
  "templates": [
    {
      "id": "00000000-0000-0000-0000-000000000001",
      "is_default": true,
      "label": "Standard"
    }
  ],
  "to": "pay@acme.test"
} satisfies InvoiceEmailDraft;
