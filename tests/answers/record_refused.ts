// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { ErrorAnswer } from '../../web/src/api';

export default {
  "error": {
    "code": "validation_failed",
    "errors": [
      {
        "field": "price",
        "message": "Too dear"
      },
      {
        "field": "qty",
        "message": "Five at most"
      }
    ],
    "field": "price",
    "message": "Too dear; Five at most"
  }
} satisfies ErrorAnswer;
