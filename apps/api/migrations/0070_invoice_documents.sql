-- INV7 (ESP-05): the invoice, receipt and credit-note PDFs read under RLS. Policies only (they OR with those of 0065 and 0067).
--
-- * A receipt lists the payments of one invoice: the customer whose invoice it is reads them (ESP-05, EX09). Other staff than the
--   accountant still read none (the cahier gives the payments to the Comptable only, DR26); writing stays in the definers of 0067.
-- * A customer reads the ISSUED credit notes of their own invoices; a proposed or approved one is not a document yet. The finance staff
--   already read all of them (0065).
-- The `exists` reads gestion.invoices under the caller's own RLS (0063), so the scope is written in one place.

create policy payments_select_invoice on gestion.payments for select to fastgo_app
  using (core.actor_has('individual', 'merchant') and exists (select 1 from gestion.invoices i where i.id = invoice_id));

create policy credit_notes_select_invoice on gestion.credit_notes for select to fastgo_app
  using (core.actor_has('individual', 'merchant') and status = 'issued' and exists (select 1 from gestion.invoices i where i.id = invoice_id));
