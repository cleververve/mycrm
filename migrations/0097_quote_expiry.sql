-- 0097_quote_expiry.sql
-- Срок «Valid Until» (MC-83, docs/quotes.md): готовое правило «просроченную квоту нельзя принять». Выключено: у многих компаний клиент
-- отвечает и после срока, а вопрос перед принятием о нём и так говорит. Приём ставит `accepted_date`, и правило видит именно его —
-- как бы ни назывался статус и кто бы его ни поставил.
INSERT INTO crm.validation_rule (object_rel, label, is_active, condition, message, error_field, description) VALUES
    ('crm.quote', 'An expired quote cannot be accepted', false,
     '{"logic": "and", "conditions": [{"field": "accepted_date", "op": "changed"}, {"field": "valid_until", "op": "lt", "value": "today"}]}',
     'This quote has expired. Before you accept it, check its prices and set a later Valid Until date, or make a new quote.', 'valid_until',
     'Valid Until is the last day of an offer, and the customer sees it in the quote document. With this rule active, a quote cannot be accepted once that day has passed, so nobody sells at old prices by mistake: someone checks the prices first and sets a later date, or makes a new quote. A quote without this date does not expire. The day is counted in the time zone of the person who accepts the quote. The rule is inactive by default: without it, an expired quote can still be accepted, and CRM only says that it has expired before you confirm.')
ON CONFLICT DO NOTHING;
