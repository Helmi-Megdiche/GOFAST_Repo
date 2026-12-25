-- ZA1 (R606, R608, DR26, A20): what was paid back on one invoice and what still can be, for the accountant (GET /v1/invoices/:id/refunds).
--
-- One definer, so the screen can propose a refund without computing money itself. `refundable` lists every issued credit note, oldest first, with what
-- `gestion.create_refund` would accept now (the same formula: min(note total - its refunds, valid payments - refunds - (invoice total - issued
-- credit notes))), never below 0. Credit notes share the overpaid amount, so the figures do not add up. `items` is every refund, newest first.
-- NULL for an unknown invoice; 42501 for any stored role but the accountant. Stable: the whole answer is read in one snapshot.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create function gestion.invoice_refunds(p_invoice uuid) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := gestion.payment_actor();
  v_total bigint;
  v_overpaid bigint;
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select i.total_millimes into v_total from gestion.invoices i where i.id = p_invoice;
  if not found then return null; end if;
  v_overpaid := (select coalesce(sum(p.amount_millimes), 0) from gestion.payments p where p.invoice_id = p_invoice and p.canceled_at is null)
              - (select coalesce(sum(r.amount_millimes), 0) from gestion.refunds r where r.invoice_id = p_invoice)
              - (v_total - (select coalesce(sum(c.total_millimes), 0) from gestion.credit_notes c
                             where c.invoice_id = p_invoice and c.status = 'issued'));
  return jsonb_build_object(
    'refundable', coalesce((
      select jsonb_agg(jsonb_build_object(
               'credit_note_id', c.id,
               'credit_note_number', c.number,
               'refundable_millimes', greatest(0, least(
                  c.total_millimes - (select coalesce(sum(r.amount_millimes), 0) from gestion.refunds r where r.credit_note_id = c.id),
                  v_overpaid))::bigint)
             order by c.issued_at, c.number)
        from gestion.credit_notes c where c.invoice_id = p_invoice and c.status = 'issued'), '[]'::jsonb),
    'items', coalesce((
      select jsonb_agg(gestion.refund_json(r.id) order by r.entered_at desc, r.id desc)
        from gestion.refunds r where r.invoice_id = p_invoice), '[]'::jsonb));
end $$;

revoke execute on function gestion.invoice_refunds(uuid) from public;
grant execute on function gestion.invoice_refunds(uuid) to fastgo_app;

grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.invoice_refunds(uuid) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
