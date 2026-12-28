// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { CurrentUser } from '../../web/src/api';

export default {
  "company_currency": "USD",
  "currency": null,
  "exports_accounting": true,
  "flows": null,
  "id": "005000000000002AAA",
  "is_admin": true,
  "manages_pricing": true,
  "name": "root",
  "system_user_id": "005000000000001AAA",
  "username": "root"
} satisfies CurrentUser;
