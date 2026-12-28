// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { ErrorAnswer } from '../../web/src/api';

export default {
  "error": {
    "code": "invalid_credentials",
    "field": null,
    "message": "wrong username or password"
  }
} satisfies ErrorAnswer;
