// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { ReportResult } from '../../web/src/api';

export default {
  "company_currency": "USD",
  "company_rate": "1",
  "converted": true,
  "currency": "USD",
  "group_count": 1,
  "groups": [
    {
      "cells": {
        "1": {
          "count": 2,
          "value": "1000.00"
        },
        "2": {
          "count": 1,
          "value": "1050.00"
        }
      },
      "count": 3,
      "key": "Prospecting",
      "label": "Prospecting",
      "value": "2050.00"
    }
  ],
  "left_out": [
    {
      "count": 1,
      "currency": "EUR",
      "first_rate": "2040-06-01"
    }
  ],
  "own_currency": null,
  "rest": null,
  "series": [
    {
      "id": "1",
      "key": "2040-01-01",
      "label": null,
      "other": false
    },
    {
      "id": "2",
      "key": "2041-01-01",
      "label": null,
      "other": false
    }
  ],
  "total": {
    "count": 3,
    "value": "2050.00"
  }
} satisfies ReportResult;
