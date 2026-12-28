-- MC-89. Каким шаблоном документа ушло письмо со счётом (docs/invoice-email.md).

ALTER TABLE crm.invoice_email ADD COLUMN template text;
COMMENT ON COLUMN crm.invoice_email.template IS 'Название шаблона документа, каким оно было при отправке; пусто — письмо старше MC-89.';
