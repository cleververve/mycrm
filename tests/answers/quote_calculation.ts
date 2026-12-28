// Настоящий ответ сервера, руками не править: server/tests/api/answers.rs
import type { QuoteCalculation } from '../../web/src/api';

export default {
  "bundles": {
    "01t000000000005AAA": {
      "components": [
        {
          "group_id": null,
          "id": "0BC000000000018AAA",
          "is_default": false,
          "is_included": true,
          "is_quantity_editable": false,
          "is_required": true,
          "max_quantity": null,
          "min_quantity": null,
          "name": "Keyboard",
          "product_id": "01t000000000007AAA",
          "products": [],
          "quantity": 1.0,
          "quantity_rule": "Per bundle"
        },
        {
          "group_id": null,
          "id": "0BC000000000019AAA",
          "is_default": true,
          "is_included": false,
          "is_quantity_editable": true,
          "is_required": false,
          "max_quantity": 4.0,
          "min_quantity": 1.0,
          "name": "Support",
          "product_id": "01t000000000009AAA",
          "products": [
            {
              "entries": [
                {
                  "billing_period": "Year",
                  "derived_percent": null,
                  "id": "01u000000000010AAA",
                  "selling_model": "Term",
                  "unit_price": 100.0
                }
              ],
              "id": "01t000000000009AAA",
              "is_bundle": false,
              "name": "Support"
            }
          ],
          "quantity": 1.0,
          "quantity_rule": "Per bundle"
        },
        {
          "group_id": null,
          "id": "0BC000000000020AAA",
          "is_default": false,
          "is_included": false,
          "is_quantity_editable": false,
          "is_required": false,
          "max_quantity": null,
          "min_quantity": null,
          "name": "Dock",
          "product_id": "01t000000000011AAA",
          "products": [
            {
              "entries": [
                {
                  "billing_period": null,
                  "derived_percent": null,
                  "id": "01u000000000012AAA",
                  "selling_model": "One-time",
                  "unit_price": 80.0
                }
              ],
              "id": "01t000000000011AAA",
              "is_bundle": false,
              "name": "Dock"
            }
          ],
          "quantity": 1.0,
          "quantity_rule": "Per order"
        },
        {
          "group_id": "0BG000000000017AAA",
          "id": "0BC000000000021AAA",
          "is_default": false,
          "is_included": false,
          "is_quantity_editable": true,
          "is_required": false,
          "max_quantity": null,
          "min_quantity": null,
          "name": "Monitor",
          "product_id": null,
          "products": [
            {
              "entries": [
                {
                  "billing_period": null,
                  "derived_percent": null,
                  "id": "01u000000000014AAA",
                  "selling_model": "One-time",
                  "unit_price": 200.0
                }
              ],
              "id": "01t000000000013AAA",
              "is_bundle": false,
              "name": "M24"
            },
            {
              "entries": [
                {
                  "billing_period": null,
                  "derived_percent": null,
                  "id": "01u000000000016AAA",
                  "selling_model": "One-time",
                  "unit_price": 300.0
                }
              ],
              "id": "01t000000000015AAA",
              "is_bundle": false,
              "name": "M27"
            }
          ],
          "quantity": 2.0,
          "quantity_rule": "Per bundle"
        }
      ],
      "groups": [
        {
          "description": null,
          "id": "0BG000000000017AAA",
          "max_count": 2,
          "min_count": 1,
          "name": "Screens"
        }
      ],
      "name": "Station"
    }
  },
  "classes": {
    "01t000000000013AAA": [
      {
        "code": "color",
        "default": null,
        "label": "COLOR",
        "read_only": false,
        "required": true,
        "type": "List",
        "values": [
          "Red",
          "Blue",
          "Green"
        ]
      },
      {
        "code": "size",
        "default": null,
        "label": "SIZE",
        "read_only": false,
        "required": false,
        "type": "List",
        "values": [
          "24",
          "27"
        ]
      },
      {
        "code": "ports",
        "default": null,
        "label": "PORTS",
        "read_only": false,
        "required": false,
        "type": "Number",
        "values": null
      }
    ]
  },
  "group_ids": [
    "0QG000000000024AAA"
  ],
  "groups": [
    {
      "created_by_id": "005000000000001AAA",
      "created_date": "2026-01-15T10:20:30+00:00",
      "description": null,
      "discount_amount": null,
      "discount_error": null,
      "discount_given": 132.0,
      "discount_percent": 6.0,
      "discount_split": null,
      "end_date": "2040-12-31",
      "id": "0QG000000000024AAA",
      "is_deleted": false,
      "last_modified_by_id": "005000000000001AAA",
      "last_modified_date": "2026-01-15T10:20:30+00:00",
      "last_referenced_date": null,
      "last_viewed_date": null,
      "name": "Year 1",
      "quote_id": "0Q0000000000023AAA",
      "sort_order": 1,
      "start_date": "2040-01-01",
      "system_modstamp": "2026-01-15T10:20:30+00:00",
      "target_total": null,
      "total": 2047.32
    }
  ],
  "keys": {},
  "line_ids": [
    "0QL000000000028AAA"
  ],
  "lines": [
    {
      "attributes": {},
      "billing_period": "Year",
      "bundle_component_id": null,
      "bundle_error": "Screens: choose at least 1",
      "change_type": "New",
      "component_quantity": null,
      "configuration_error": null,
      "contracted_discount": null,
      "contracted_price": null,
      "cost_missing": 1,
      "cost_period": null,
      "created_by_id": "005000000000001AAA",
      "created_date": "2026-01-15T10:20:30+00:00",
      "derived_base": null,
      "derived_percent": null,
      "description": null,
      "discount_amount": null,
      "discount_percent": 10.0,
      "end_date": "2040-12-31",
      "floor_price": null,
      "id": "0QL000000000025AAA",
      "included_usage": null,
      "is_deleted": false,
      "is_included": false,
      "is_renewal": false,
      "last_modified_by_id": "005000000000001AAA",
      "last_modified_date": "2026-01-15T10:20:30+00:00",
      "last_referenced_date": null,
      "last_viewed_date": null,
      "list_amount": 2000.0,
      "list_price": 1000.0,
      "margin": null,
      "margin_percent": null,
      "name": "QL-000001",
      "net_amount": 1675.08,
      "net_discount": 16.25,
      "parent_line_id": null,
      "previous_line_id": null,
      "price_error": null,
      "pricebook_entry_id": "01u000000000006AAA",
      "prior_price": null,
      "prior_quantity": null,
      "prior_version": null,
      "problem_count": 1,
      "product_id": "01t000000000005AAA",
      "quantity": 2.0,
      "quantity_rule": null,
      "quote_group_id": "0QG000000000024AAA",
      "quote_id": "0Q0000000000023AAA",
      "root_line_id": null,
      "rule_error": null,
      "selling_model": "Term",
      "sort_order": 1,
      "start_date": "2040-01-01",
      "subscription_id": null,
      "system_modstamp": "2026-01-15T10:20:30+00:00",
      "term": null,
      "total_cost": null,
      "total_price": 1675.08,
      "unit_cost": null,
      "unit_price": 837.54,
      "usage_minimum": null,
      "usage_months": null,
      "usage_period": null,
      "usage_price": null,
      "usage_rollover": null,
      "usage_type_id": null
    },
    {
      "attributes": {},
      "billing_period": null,
      "bundle_component_id": "0BC000000000018AAA",
      "bundle_error": null,
      "change_type": "New",
      "component_quantity": 1.0,
      "configuration_error": null,
      "contracted_discount": null,
      "contracted_price": null,
      "cost_missing": 1,
      "cost_period": null,
      "created_by_id": "005000000000001AAA",
      "created_date": "2026-01-15T10:20:30+00:00",
      "derived_base": null,
      "derived_percent": null,
      "description": null,
      "discount_amount": null,
      "discount_percent": null,
      "end_date": null,
      "floor_price": null,
      "id": "0QL000000000029AAA",
      "included_usage": null,
      "is_deleted": false,
      "is_included": true,
      "is_renewal": false,
      "last_modified_by_id": "005000000000001AAA",
      "last_modified_date": "2026-01-15T10:20:30+00:00",
      "last_referenced_date": null,
      "last_viewed_date": null,
      "list_amount": 0.0,
      "list_price": 0.0,
      "margin": null,
      "margin_percent": null,
      "name": "QL-000005",
      "net_amount": 0.0,
      "net_discount": null,
      "parent_line_id": "0QL000000000025AAA",
      "previous_line_id": null,
      "price_error": null,
      "pricebook_entry_id": "01u000000000008AAA",
      "prior_price": null,
      "prior_quantity": null,
      "prior_version": null,
      "problem_count": 0,
      "product_id": "01t000000000007AAA",
      "quantity": 2.0,
      "quantity_rule": "Per bundle",
      "quote_group_id": "0QG000000000024AAA",
      "quote_id": "0Q0000000000023AAA",
      "root_line_id": "0QL000000000025AAA",
      "rule_error": null,
      "selling_model": "One-time",
      "sort_order": 5,
      "start_date": null,
      "subscription_id": null,
      "system_modstamp": "2026-01-15T10:20:30+00:00",
      "term": null,
      "total_cost": null,
      "total_price": 0.0,
      "unit_cost": null,
      "unit_price": 0.0,
      "usage_minimum": null,
      "usage_months": null,
      "usage_period": null,
      "usage_price": null,
      "usage_rollover": null,
      "usage_type_id": null
    },
    {
      "attributes": {},
      "billing_period": "Year",
      "bundle_component_id": "0BC000000000019AAA",
      "bundle_error": null,
      "change_type": "New",
      "component_quantity": 1.0,
      "configuration_error": null,
      "contracted_discount": null,
      "contracted_price": null,
      "cost_missing": 1,
      "cost_period": null,
      "created_by_id": "005000000000001AAA",
      "created_date": "2026-01-15T10:20:30+00:00",
      "derived_base": null,
      "derived_percent": null,
      "description": null,
      "discount_amount": null,
      "discount_percent": null,
      "end_date": "2040-12-31",
      "floor_price": null,
      "id": "0QL000000000030AAA",
      "included_usage": 1000.0,
      "is_deleted": false,
      "is_included": false,
      "is_renewal": false,
      "last_modified_by_id": "005000000000001AAA",
      "last_modified_date": "2026-01-15T10:20:30+00:00",
      "last_referenced_date": null,
      "last_viewed_date": null,
      "list_amount": 200.0,
      "list_price": 100.0,
      "margin": null,
      "margin_percent": null,
      "name": "QL-000006",
      "net_amount": 186.12,
      "net_discount": 6.94,
      "parent_line_id": "0QL000000000025AAA",
      "previous_line_id": null,
      "price_error": null,
      "pricebook_entry_id": "01u000000000010AAA",
      "prior_price": null,
      "prior_quantity": null,
      "prior_version": null,
      "problem_count": 0,
      "product_id": "01t000000000009AAA",
      "quantity": 2.0,
      "quantity_rule": "Per bundle",
      "quote_group_id": "0QG000000000024AAA",
      "quote_id": "0Q0000000000023AAA",
      "root_line_id": "0QL000000000025AAA",
      "rule_error": null,
      "selling_model": "Term",
      "sort_order": 6,
      "start_date": "2040-01-01",
      "subscription_id": null,
      "system_modstamp": "2026-01-15T10:20:30+00:00",
      "term": null,
      "total_cost": null,
      "total_price": 186.12,
      "unit_cost": null,
      "unit_price": 93.06,
      "usage_minimum": null,
      "usage_months": null,
      "usage_period": "Year",
      "usage_price": 0.1,
      "usage_rollover": null,
      "usage_type_id": "0UT000000000022AAA"
    },
    {
      "attributes": {},
      "billing_period": "Year",
      "bundle_component_id": null,
      "bundle_error": null,
      "change_type": "New",
      "component_quantity": null,
      "configuration_error": null,
      "contracted_discount": null,
      "contracted_price": null,
      "cost_missing": 1,
      "cost_period": null,
      "created_by_id": "005000000000001AAA",
      "created_date": "2026-01-15T10:20:30+00:00",
      "derived_base": null,
      "derived_percent": null,
      "description": null,
      "discount_amount": null,
      "discount_percent": null,
      "end_date": "2040-12-31",
      "floor_price": null,
      "id": "0QL000000000026AAA",
      "included_usage": 1000.0,
      "is_deleted": false,
      "is_included": false,
      "is_renewal": false,
      "last_modified_by_id": "005000000000001AAA",
      "last_modified_date": "2026-01-15T10:20:30+00:00",
      "last_referenced_date": null,
      "last_viewed_date": null,
      "list_amount": 200.0,
      "list_price": 100.0,
      "margin": null,
      "margin_percent": null,
      "name": "QL-000002",
      "net_amount": 186.12,
      "net_discount": 6.94,
      "parent_line_id": null,
      "previous_line_id": null,
      "price_error": null,
      "pricebook_entry_id": "01u000000000010AAA",
      "prior_price": null,
      "prior_quantity": null,
      "prior_version": null,
      "problem_count": 0,
      "product_id": "01t000000000009AAA",
      "quantity": 2.0,
      "quantity_rule": null,
      "quote_group_id": "0QG000000000024AAA",
      "quote_id": "0Q0000000000023AAA",
      "root_line_id": null,
      "rule_error": null,
      "selling_model": "Term",
      "sort_order": 2,
      "start_date": "2040-01-01",
      "subscription_id": null,
      "system_modstamp": "2026-01-15T10:20:30+00:00",
      "term": null,
      "total_cost": null,
      "total_price": 186.12,
      "unit_cost": null,
      "unit_price": 93.06,
      "usage_minimum": null,
      "usage_months": null,
      "usage_period": "Year",
      "usage_price": 0.1,
      "usage_rollover": null,
      "usage_type_id": "0UT000000000022AAA"
    },
    {
      "attributes": {
        "color": "Red"
      },
      "billing_period": null,
      "bundle_component_id": null,
      "bundle_error": null,
      "change_type": "New",
      "component_quantity": null,
      "configuration_error": null,
      "contracted_discount": null,
      "contracted_price": null,
      "cost_missing": 1,
      "cost_period": null,
      "created_by_id": "005000000000001AAA",
      "created_date": "2026-01-15T10:20:30+00:00",
      "derived_base": null,
      "derived_percent": null,
      "description": null,
      "discount_amount": null,
      "discount_percent": null,
      "end_date": null,
      "floor_price": null,
      "id": "0QL000000000027AAA",
      "included_usage": null,
      "is_deleted": false,
      "is_included": false,
      "is_renewal": false,
      "last_modified_by_id": "005000000000001AAA",
      "last_modified_date": "2026-01-15T10:20:30+00:00",
      "last_referenced_date": null,
      "last_viewed_date": null,
      "list_amount": 400.0,
      "list_price": 200.0,
      "margin": null,
      "margin_percent": null,
      "name": "QL-000003",
      "net_amount": 396.0,
      "net_discount": 1.0,
      "parent_line_id": null,
      "previous_line_id": null,
      "price_error": null,
      "pricebook_entry_id": "01u000000000014AAA",
      "prior_price": null,
      "prior_quantity": null,
      "prior_version": null,
      "problem_count": 0,
      "product_id": "01t000000000013AAA",
      "quantity": 2.0,
      "quantity_rule": null,
      "quote_group_id": null,
      "quote_id": "0Q0000000000023AAA",
      "root_line_id": null,
      "rule_error": null,
      "selling_model": "One-time",
      "sort_order": 3,
      "start_date": null,
      "subscription_id": null,
      "system_modstamp": "2026-01-15T10:20:30+00:00",
      "term": null,
      "total_cost": null,
      "total_price": 396.0,
      "unit_cost": null,
      "unit_price": 198.0,
      "usage_minimum": null,
      "usage_months": null,
      "usage_period": null,
      "usage_price": null,
      "usage_rollover": null,
      "usage_type_id": null
    },
    {
      "attributes": {},
      "billing_period": null,
      "bundle_component_id": null,
      "bundle_error": null,
      "change_type": "New",
      "component_quantity": null,
      "configuration_error": null,
      "contracted_discount": null,
      "contracted_price": null,
      "cost_missing": 1,
      "cost_period": null,
      "created_by_id": "005000000000001AAA",
      "created_date": "2026-01-15T10:20:30+00:00",
      "derived_base": null,
      "derived_percent": null,
      "description": null,
      "discount_amount": null,
      "discount_percent": null,
      "end_date": null,
      "floor_price": null,
      "id": "0QL000000000028AAA",
      "included_usage": null,
      "is_deleted": false,
      "is_included": false,
      "is_renewal": false,
      "last_modified_by_id": "005000000000001AAA",
      "last_modified_date": "2026-01-15T10:20:30+00:00",
      "last_referenced_date": null,
      "last_viewed_date": null,
      "list_amount": 150.0,
      "list_price": 50.0,
      "margin": null,
      "margin_percent": null,
      "name": "QL-000004",
      "net_amount": 148.5,
      "net_discount": 1.0,
      "parent_line_id": null,
      "previous_line_id": null,
      "price_error": null,
      "pricebook_entry_id": "01u000000000008AAA",
      "prior_price": null,
      "prior_quantity": null,
      "prior_version": null,
      "problem_count": 0,
      "product_id": "01t000000000007AAA",
      "quantity": 3.0,
      "quantity_rule": null,
      "quote_group_id": null,
      "quote_id": "0Q0000000000023AAA",
      "root_line_id": null,
      "rule_error": null,
      "selling_model": "One-time",
      "sort_order": 4,
      "start_date": null,
      "subscription_id": null,
      "system_modstamp": "2026-01-15T10:20:30+00:00",
      "term": null,
      "total_cost": null,
      "total_price": 148.5,
      "unit_cost": null,
      "unit_price": 49.5,
      "usage_minimum": null,
      "usage_months": null,
      "usage_period": null,
      "usage_price": null,
      "usage_rollover": null,
      "usage_type_id": null
    }
  ],
  "pricing": {
    "0QL000000000025AAA": [
      {
        "after": "1000",
        "before": null,
        "kind": "list",
        "label": "List price"
      },
      {
        "after": "900",
        "before": "1000",
        "kind": "manual_discount",
        "label": "Manual discount"
      },
      {
        "after": "846",
        "before": "900",
        "kind": "group_discount",
        "label": "Group discount"
      },
      {
        "after": "837.54",
        "before": "846",
        "kind": "quote_discount",
        "label": "Quote discount"
      }
    ],
    "0QL000000000026AAA": [
      {
        "after": "100",
        "before": null,
        "kind": "list",
        "label": "List price"
      },
      {
        "after": "94",
        "before": "100",
        "kind": "group_discount",
        "label": "Group discount"
      },
      {
        "after": "93.06",
        "before": "94",
        "kind": "quote_discount",
        "label": "Quote discount"
      }
    ],
    "0QL000000000027AAA": [
      {
        "after": "200",
        "before": null,
        "kind": "list",
        "label": "List price"
      },
      {
        "after": "198",
        "before": "200",
        "kind": "quote_discount",
        "label": "Quote discount"
      }
    ],
    "0QL000000000028AAA": [
      {
        "after": "50",
        "before": null,
        "kind": "list",
        "label": "List price"
      },
      {
        "after": "49.5",
        "before": "50",
        "kind": "quote_discount",
        "label": "Quote discount"
      }
    ],
    "0QL000000000029AAA": [
      {
        "after": "0",
        "before": null,
        "kind": "included",
        "label": "Included in the bundle price"
      }
    ],
    "0QL000000000030AAA": [
      {
        "after": "100",
        "before": null,
        "kind": "list",
        "label": "List price"
      },
      {
        "after": "94",
        "before": "100",
        "kind": "group_discount",
        "label": "Group discount"
      },
      {
        "after": "93.06",
        "before": "94",
        "kind": "quote_discount",
        "label": "Quote discount"
      }
    ]
  },
  "quote": {
    "accepted_date": null,
    "account_id": "001000000000004AAA",
    "approval_status": null,
    "average_discount": 12.14,
    "configuration_problems": 1,
    "created_by_id": "005000000000001AAA",
    "created_date": "2026-01-15T10:20:30+00:00",
    "currency": "EUR",
    "description": null,
    "discount_amount": null,
    "discount_error": null,
    "discount_given": 26.18,
    "discount_percent": 1.0,
    "discount_split": null,
    "effective_date": "2040-01-31",
    "id": "0Q0000000000023AAA",
    "invoice_frequency": null,
    "is_deleted": false,
    "is_primary": true,
    "language": null,
    "last_modified_by_id": "005000000000001AAA",
    "last_modified_date": "2026-01-15T10:20:30+00:00",
    "last_referenced_date": null,
    "last_viewed_date": null,
    "list_total": 2950.0,
    "margin": null,
    "margin_percent": null,
    "max_discount": 16.25,
    "name": "Q-000001",
    "net_total": 2591.82,
    "opportunity_id": "006000000000003AAA",
    "pricebook_id": "01s000000000002AAA",
    "rule_error": null,
    "status": "Draft",
    "system_modstamp": "2026-01-15T10:20:30+00:00",
    "target_total": null,
    "total": 2591.82,
    "total_cost": 0.0,
    "uncosted_lines": 6,
    "valid_until": null
  },
  "rules": {
    "added": {},
    "choices": {
      "0QL000000000027AAA": {
        "color": [
          "Red",
          "Blue"
        ]
      }
    },
    "hidden": {
      "0QL000000000027AAA": [
        "size"
      ]
    },
    "messages": [
      {
        "add": {
          "bundle_component_id": null,
          "end_date": null,
          "group": null,
          "parent": null,
          "pricebook_entry_id": "01u000000000012AAA",
          "product_id": "01t000000000011AAA",
          "quantity": "1",
          "start_date": null,
          "term": null
        },
        "level": "info",
        "line_id": "0QL000000000027AAA",
        "rule": "Dock for M24",
        "text": "consider adding \"Dock\""
      }
    ],
    "unavailable": {
      "classes": [],
      "products": []
    }
  },
  "usage": {
    "0QL000000000026AAA": {
      "name": "API calls",
      "offered": {
        "included": 1000.0,
        "period": "Year",
        "price": 0.1,
        "type": "0UT000000000022AAA"
      },
      "terms": {
        "included": 1000.0,
        "period": "Year",
        "price": 0.1,
        "type": "0UT000000000022AAA"
      },
      "unit": "calls"
    },
    "0QL000000000030AAA": {
      "name": "API calls",
      "offered": {
        "included": 1000.0,
        "period": "Year",
        "price": 0.1,
        "type": "0UT000000000022AAA"
      },
      "terms": {
        "included": 1000.0,
        "period": "Year",
        "price": 0.1,
        "type": "0UT000000000022AAA"
      },
      "unit": "calls"
    }
  },
  "withdrawn": [
    "0QL000000000029AAA",
    "0QL000000000028AAA"
  ]
} satisfies QuoteCalculation;
