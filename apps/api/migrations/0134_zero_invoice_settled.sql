-- XA2 (CMD-10, R204, ESP-05): an invoice with nothing to pay is settled from the start.
--
-- * A promo code can bring an order to 0. Its invoice was stored `unpaid` with 0 due. Every reader of an amount (reminders, late mark, receivables,
--   credit balance, COD payout, amount due) tests `due_millimes > 0` or adds the 0, so it was already right there; the stored status was the only wrong word, read by the
--   list and its filter, the invoice page, the PDF and the accountant's export.
-- * The rule is the one of `gestion.invoice_settle` (0067): nothing due = `paid`. It sits on the table, so it holds for both writers of an
--   invoice (`gestion.issue_invoice`, `gestion.issue_invoice_draft`) and for a later one.
-- * PROVISIONAL (lead): the cahier is silent on an invoice of 0 (docs/spec/regles.md R601 to R608).

create function gestion.invoices_nothing_due() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  new.status := 'paid';
  return new;
end $$;
revoke execute on function gestion.invoices_nothing_due() from public;
create trigger invoices_nothing_due before insert on gestion.invoices
  for each row when (new.due_millimes = 0) execute function gestion.invoices_nothing_due();

-- The invoices of 0 already issued. R602 holds: the settlement status is no part of the invoice (`gestion.invoices_guard` lets it move).
-- Run as the only role that may write it (0067).
set local role fastgo_invoice_writer;
update gestion.invoices set status = 'paid' where due_millimes = 0 and status <> 'paid';
reset role;
