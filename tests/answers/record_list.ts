// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { RecordList } from '../../web/src/api';

export default {
  "limit": 1,
  "next": "{\"id\":\"a00000000000003AAA\",\"key\":\"First\",\"many\":false,\"sort\":\"name\"}",
  "offset": 0,
  "records": [
    {
      "_access": {
        "delete": true,
        "edit": true,
        "read": true,
        "share": false
      },
      "account_id": "001000000000002AAA",
      "active": false,
      "code": "x1",
      "cost": 21.0,
      "created_by_id": "005000000000001AAA",
      "created_date": "2026-01-15T10:20:30+00:00",
      "id": "a00000000000003AAA",
      "is_deleted": false,
      "kind": null,
      "last_modified_by_id": "005000000000001AAA",
      "last_modified_date": "2026-01-15T10:20:30+00:00",
      "last_referenced_date": null,
      "last_viewed_date": null,
      "made": "2020-02-03",
      "name": "First",
      "parts": 0,
      "price": 10.5,
      "qty": 2,
      "seen": "2026-01-15T10:20:30+00:00",
      "system_modstamp": "2026-01-15T10:20:30+00:00",
      "tags": [
        "a",
        "b"
      ]
    }
  ],
  "total": 2
} satisfies RecordList;
