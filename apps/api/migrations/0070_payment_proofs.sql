-- INV5 (FIN-05 "justificatif", R608, DR26; numbered 0070: 0069 is the INV4 lane's, the lead renumbers at merge): the proof of a payment.
--
-- PROVISIONAL (INV5): ONE proof per payment, never replaced, so the trace of R608 stays (a wrong proof means cancel the payment and enter it
-- again). The table is append-only: a guard refuses UPDATE, DELETE and TRUNCATE, for the owner and a superuser too. The file itself is in the
-- object store under `payment-proofs/`; the row keeps its key, its type (read from the bytes) and its size.
--
-- RV-21: the app reads under RLS and writes nothing. The writer is a definer owned by the NOLOGIN role fastgo_invoice_writer (as 0067); no new role.
-- Errors: 42501 forbidden, 22023 rule refusals (the hint says which: cashSessionPayment), 40001 `proofExists`. NULL: no such payment (404).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.payment_proofs (
  payment_id uuid primary key references gestion.payments (id),
  file_key text not null,
  content_type text not null,
  size_bytes integer not null,
  uploaded_at timestamptz not null,
  uploaded_by uuid not null references core.accounts (id),
  created_at timestamptz not null default now(),
  constraint payment_proofs_type check (content_type in ('application/pdf', 'image/jpeg', 'image/png')),
  constraint payment_proofs_size check (size_bytes between 1 and 5242880),
  constraint payment_proofs_key check (file_key like 'payment-proofs/%')
);

create function gestion.payment_proofs_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R608: the proof of a payment is never changed or deleted (cancel the payment and enter it again)' using errcode = 'restrict_violation';
end $$;
create trigger payment_proofs_guard before update or delete on gestion.payment_proofs
  for each row execute function gestion.payment_proofs_guard();
create trigger payment_proofs_no_truncate before truncate on gestion.payment_proofs
  for each statement execute function gestion.payment_proofs_guard();

-- ---- RV-21: the app reads under RLS, writes nothing -----------------------------------------------------------------------------------
select core.protect('gestion.payment_proofs', 'select', false);
create policy payment_proofs_select on gestion.payment_proofs for select to fastgo_app using (core.actor_has('accountant'));

grant select, insert on gestion.payment_proofs to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.payment_proofs for all to fastgo_invoice_writer using (true) with check (true);

-- ---- the Payment of the contract, now with `proof` ------------------------------------------------------------------------------------
-- 0067's gestion.payment_json line for line, plus `proof`: null, or the type, the size, the time and who attached it. Dropped and made again (the
-- schema owner may drop it, only its owner may replace it); the callers are plpgsql and look it up by name at run time. Same rights as 0067.
drop function gestion.payment_json(uuid);
create function gestion.payment_json(p_payment uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_build_object(
    'id', p.id,
    'invoice_id', p.invoice_id,
    'invoice_number', i.number,
    'customer_id', i.customer_id,
    'buyer_name', i.buyer_name,
    'amount_millimes', p.amount_millimes,
    'method', p.method,
    'reference', p.reference,
    'paid_on', p.paid_on,
    'source', p.source,
    'cash_session_id', e.session_id,
    'collected_by', case when e.driver_id is null then null
                         else jsonb_build_object('id', e.driver_id, 'name', (select a.full_name from core.accounts a where a.id = e.driver_id)) end,
    'entered_by', case when p.entered_by is null then null
                       else jsonb_build_object('id', p.entered_by, 'name', (select a.full_name from core.accounts a where a.id = p.entered_by)) end,
    'entered_at', gestion.payment_ts(p.entered_at),
    'status', case when p.canceled_at is null then 'valid' else 'canceled' end,
    'canceled_at', gestion.payment_ts(p.canceled_at),
    'canceled_by', case when p.canceled_by is null then null
                        else jsonb_build_object('id', p.canceled_by, 'name', (select a.full_name from core.accounts a where a.id = p.canceled_by)) end,
    'cancel_reason', p.cancel_reason,
    'invoice_due_millimes', i.due_millimes,
    'invoice_status', i.status,
    'proof', case when f.payment_id is null then null
                  else jsonb_build_object('content_type', f.content_type, 'size_bytes', f.size_bytes,
                                          'uploaded_at', gestion.payment_ts(f.uploaded_at),
                                          'uploaded_by', jsonb_build_object('id', f.uploaded_by,
                                                                            'name', (select a.full_name from core.accounts a where a.id = f.uploaded_by))) end)
  from gestion.payments p
  join gestion.invoices i on i.id = p.invoice_id
  left join gestion.cash_entries e on e.id = p.cash_entry_id
  left join gestion.payment_proofs f on f.payment_id = p.id
  where p.id = p_payment
$$;

-- ---- attach_payment_proof (FIN-05, DR26) -----------------------------------------------------------------------------------------------
-- Accountant only (42501, the STORED role). NULL: no such payment (404). 22023 `cashSessionPayment`: the platform wrote it, there is no paper.
-- 40001 `proofExists`: it already has one (also when two calls race: the payment row is locked first, the primary key is the net).
-- `p_key` NULL is the dry run (the API checks the refusals before it scans and stores): nothing is written, the payment is answered.
-- A canceled payment still takes a proof.
create function gestion.attach_payment_proof(p_payment uuid, p_key text, p_type text, p_size integer, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.payment_actor();
  v_source text;
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select p.source into v_source from gestion.payments p where p.id = p_payment for update;
  if not found then return null; end if;
  if v_source = 'cashSession' then
    raise exception 'a cash session payment has no paper' using errcode = 'invalid_parameter_value', hint = 'cashSessionPayment';
  end if;
  if exists (select 1 from gestion.payment_proofs f where f.payment_id = p_payment) then
    raise exception 'the payment already has a proof' using errcode = 'serialization_failure', hint = 'proofExists';
  end if;
  if p_key is not null then
    if p_at is null or p_type is null or p_size is null then raise exception 'incomplete proof' using errcode = 'null_value_not_allowed'; end if;
    insert into gestion.payment_proofs (payment_id, file_key, content_type, size_bytes, uploaded_at, uploaded_by)
      values (p_payment, p_key, p_type, p_size, p_at, v_actor);
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, v_role, 'paymentProofAttached', 'payment', p_payment::text,
              jsonb_build_object('content_type', p_type, 'size_bytes', p_size));
  end if;
  return gestion.payment_json(p_payment);
end $$;

-- ---- payment_proof_file (DR26) -------------------------------------------------------------------------------------------------------
-- Accountant only. No row: an unknown payment or a payment with no proof (404). The object key never leaves the API.
create function gestion.payment_proof_file(p_payment uuid) returns table (o_key text, o_type text)
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if gestion.payment_actor() is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  return query select f.file_key, f.content_type from gestion.payment_proofs f where f.payment_id = p_payment;
end $$;

-- ---- rights --------------------------------------------------------------------------------------------------------------------------
revoke execute on function gestion.payment_json(uuid) from public;
revoke execute on function gestion.payment_proofs_guard() from public;
revoke execute on function gestion.attach_payment_proof(uuid, text, text, integer, timestamptz) from public;
revoke execute on function gestion.payment_proof_file(uuid) from public;
grant execute on function gestion.attach_payment_proof(uuid, text, text, integer, timestamptz) to fastgo_app;
grant execute on function gestion.payment_proof_file(uuid) to fastgo_app;

grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.payment_json(uuid) owner to fastgo_invoice_writer;
alter function gestion.attach_payment_proof(uuid, text, text, integer, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.payment_proof_file(uuid) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
