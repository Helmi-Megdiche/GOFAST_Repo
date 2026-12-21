-- INV8 (FIN-03, R604 R602, T23; numbered 0066: main's highest is 0065, the lead renumbers at merge): the El Fatoora outbox, the invoices sent to TTN.
--
-- * R604: no invoice is lost. The `queued` row is inserted by a trigger in the transaction that issues the invoice, and it stays until TTN
--   accepted it. When TTN is down the row waits (backoff) and the accountant gets ONE `ttnDown` alert per day; it never gives up.
-- * R602: what TTN answered is kept as received and never changes: an accepted or rejected row never changes, no row is ever deleted.
-- * FIN-03: sending starts when the TTN membership opens: a queued invoice issued before `p_send_from` becomes `notSent`.
-- * Exactly once (T23): a row is leased to one worker (`sending`, `lease_until`). A worker that dies leaves the lease to expire; the next claim
--   has `attempts > 1`, and the worker then asks TTN whether it has the invoice (`find`) before it sends again.
--
-- RV-21: the app reads under RLS and writes nothing. The writers are the three definers below and the insert trigger, owned by the NOLOGIN role
-- fastgo_invoice_writer (same pattern as 0063); the worker login (fastgo_worker) may only EXECUTE the three definers. The clock is passed in
-- (RV-08). PROVISIONAL choices are marked `PROVISIONAL (INV8)`.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.ttn_submissions (
  invoice_id uuid primary key references gestion.invoices (id),
  status text not null default 'queued',
  attempts integer not null default 0,
  next_attempt_at timestamptz not null,
  lease_until timestamptz,
  -- The file as sent (kept when accepted or rejected).
  teif text,
  ttn_reference text,
  qr_payload text,
  accepted_at timestamptz,
  reject_code text,
  -- An error CODE only (an error name, a TTN code), never a message: it could hold personal data.
  last_error text,
  created_at timestamptz not null default now(),
  constraint ttn_submissions_status check (status in ('queued', 'sending', 'accepted', 'rejected', 'notSent')),
  constraint ttn_submissions_attempts check (attempts >= 0),
  -- NULL passes a CHECK, so the optional columns are tested with IS NULL on purpose (RV-23).
  constraint ttn_submissions_accepted check ((status = 'accepted') = (ttn_reference is not null)
    and (ttn_reference is null) = (qr_payload is null) and (ttn_reference is null) = (accepted_at is null)),
  constraint ttn_submissions_rejected check ((status = 'rejected') = (reject_code is not null))
);
create index ttn_submissions_due on gestion.ttn_submissions (next_attempt_at) where status = 'queued';
create index ttn_submissions_leased on gestion.ttn_submissions (lease_until) where status = 'sending';

-- R602: the guard. An accepted or rejected row never changes; the file, the reference and the QR never change once set; no DELETE, no TRUNCATE.
create function gestion.ttn_submissions_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R602: a TTN submission is never deleted' using errcode = 'restrict_violation';
  end if;
  if old.status in ('accepted', 'rejected') then
    raise exception 'R602: an accepted or rejected TTN submission never changes' using errcode = 'restrict_violation';
  end if;
  if new.invoice_id <> old.invoice_id or new.created_at <> old.created_at
     or (old.teif is not null and new.teif is distinct from old.teif)
     or (old.ttn_reference is not null and new.ttn_reference is distinct from old.ttn_reference)
     or (old.qr_payload is not null and new.qr_payload is distinct from old.qr_payload) then
    raise exception 'R602: what TTN answered never changes' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger ttn_submissions_guard before update or delete on gestion.ttn_submissions
  for each row execute function gestion.ttn_submissions_guard();
create function gestion.ttn_submissions_no_truncate() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R602: a TTN submission is never deleted' using errcode = 'restrict_violation';
end $$;
create trigger ttn_submissions_no_truncate before truncate on gestion.ttn_submissions
  for each statement execute function gestion.ttn_submissions_no_truncate();

-- R604: every invoice is queued in the transaction that issues it. Due at its issue time.
create function gestion.invoices_ttn_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
begin
  insert into gestion.ttn_submissions (invoice_id, next_attempt_at) values (new.id, new.issued_at);
  return null;
end $$;
create trigger invoices_ttn_enqueue after insert on gestion.invoices
  for each row execute function gestion.invoices_ttn_enqueue();

-- The invoices that exist already (run as the migrator, before RLS is forced on the new table).
insert into gestion.ttn_submissions (invoice_id, next_attempt_at) select id, issued_at from gestion.invoices;

-- ---- the alert kinds ---------------------------------------------------------------------------------------------------------------
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected'));

-- ---- RV-21: the app reads under RLS, writes nothing ----------------------------------------------------------------------------------
select core.protect('gestion.ttn_submissions', 'select', false);
-- A row is readable when its invoice is (the invoice's own policy applies).
create policy ttn_submissions_select on gestion.ttn_submissions for select to fastgo_app
  using (exists (select 1 from gestion.invoices i where i.id = invoice_id));

grant select, insert, update on gestion.ttn_submissions to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.ttn_submissions for all to fastgo_invoice_writer using (true) with check (true);
grant insert (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at) on gestion.staff_alerts to fastgo_invoice_writer;
create policy invoice_writer_insert on gestion.staff_alerts for insert to fastgo_invoice_writer with check (true);

-- ---- the three steps of the worker -------------------------------------------------------------------------------------------------
-- Step 1. Takes up to `p_limit` rows and leases them. A queued row of an invoice issued before `p_send_from` becomes notSent first
-- (PROVISIONAL (INV8): such an invoice is never sent). `attempts` is the count AFTER this claim: more than 1 means a send may have happened.
create function gestion.ttn_claim(p_at timestamptz, p_send_from timestamptz, p_limit integer, p_lease_seconds integer)
  returns table (invoice_id uuid, attempts integer, payload jsonb)
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
#variable_conflict use_column
begin
  update gestion.ttn_submissions s set status = 'notSent'
    from gestion.invoices i
   where i.id = s.invoice_id and s.status = 'queued' and i.issued_at < p_send_from;
  return query
  with picked as (
    select s.invoice_id from gestion.ttn_submissions s join gestion.invoices i on i.id = s.invoice_id
     where (s.status = 'queued' and s.next_attempt_at <= p_at) or (s.status = 'sending' and s.lease_until < p_at)
     order by i.number limit greatest(p_limit, 0) for update of s skip locked
  ), upd as (
    update gestion.ttn_submissions s
       set status = 'sending', attempts = s.attempts + 1, lease_until = p_at + make_interval(secs => p_lease_seconds)
      from picked where s.invoice_id = picked.invoice_id
    returning s.invoice_id, s.attempts
  )
  select upd.invoice_id, upd.attempts,
         jsonb_build_object(
           'number', i.number,
           'issued_at', to_char(i.issued_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           'net_millimes', i.net_millimes, 'vat_millimes', i.vat_millimes, 'stamp_millimes', i.stamp_millimes,
           'total_millimes', i.total_millimes,
           'buyer', jsonb_build_object('name', i.buyer_name, 'address', i.buyer_address, 'tax_number', i.buyer_tax_number),
           'lines', coalesce((select jsonb_agg(jsonb_build_object('tracking_number', l.tracking_number, 'kind', l.kind,
                      'parcel_index', l.parcel_index, 'service', l.service, 'net_millimes', l.net_millimes, 'vat_rate', l.vat_rate)
                      order by (l.kind = 'returnFee'), l.parcel_index nulls first, l.id)
                      from gestion.invoice_lines l where l.invoice_id = i.id), '[]'::jsonb)
         )
    from upd join gestion.invoices i on i.id = upd.invoice_id
   order by i.number;
end $$;

-- Step 2. TTN accepted: only a leased row. False when the row is not `sending` (nothing is changed).
create function gestion.ttn_accepted(p_invoice uuid, p_teif text, p_reference text, p_qr text, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  update gestion.ttn_submissions
     set status = 'accepted', teif = p_teif, ttn_reference = p_reference, qr_payload = p_qr, accepted_at = p_at,
         lease_until = null, last_error = null
   where invoice_id = p_invoice and status = 'sending';
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;

-- Step 3. A failed try: only a leased row. 'unavailable' goes back to the queue with a backoff and ONE alert per Tunis day; 'rejected' is final
-- and raises one alert for the invoice. PROVISIONAL (INV8): backoff 60 s doubling to 1 h (never gives up); at most one ttnDown alert per day.
create function gestion.ttn_failed(p_invoice uuid, p_kind text, p_code text, p_teif text, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  s record;
  v_number text;
  v_order uuid;
begin
  if p_kind not in ('unavailable', 'rejected') then
    raise exception 'invalid kind' using errcode = '22023';
  end if;
  select * into s from gestion.ttn_submissions where invoice_id = p_invoice and status = 'sending' for update;
  if not found then return false; end if;
  select number, source_order_id into v_number, v_order from gestion.invoices where id = p_invoice;
  if p_kind = 'unavailable' then
    update gestion.ttn_submissions
       set status = 'queued', lease_until = null, last_error = p_code,
           next_attempt_at = p_at + make_interval(secs => least(60 * power(2, least(s.attempts - 1, 10)), 3600))
     where invoice_id = p_invoice;
    insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
      values ('ttnDown', 'R604', 'accountant', 'ttn', null, jsonb_build_object('code', p_code),
              'ttnDown:' || to_char(p_at at time zone 'Africa/Tunis', 'YYYY-MM-DD'), p_at)
      on conflict do nothing;
  else
    update gestion.ttn_submissions
       set status = 'rejected', lease_until = null, reject_code = p_code, last_error = p_code, teif = p_teif
     where invoice_id = p_invoice;
    insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
      values ('ttnRejected', 'R604', 'accountant', case when v_order is not null then 'order' else 'invoice' end,
              coalesce(v_order, p_invoice)::text,
              jsonb_build_object('invoice_id', p_invoice, 'number', v_number, 'code', p_code),
              'ttnRejected:' || p_invoice::text, p_at)
      on conflict do nothing;
  end if;
  return true;
end $$;

revoke execute on function gestion.ttn_claim(timestamptz, timestamptz, integer, integer) from public;
revoke execute on function gestion.ttn_accepted(uuid, text, text, text, timestamptz) from public;
revoke execute on function gestion.ttn_failed(uuid, text, text, text, timestamptz) from public;
revoke execute on function gestion.invoices_ttn_enqueue() from public;
grant execute on function gestion.ttn_claim(timestamptz, timestamptz, integer, integer) to fastgo_worker;
grant execute on function gestion.ttn_accepted(uuid, text, text, text, timestamptz) to fastgo_worker;
grant execute on function gestion.ttn_failed(uuid, text, text, text, timestamptz) to fastgo_worker;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.invoices_ttn_enqueue() owner to fastgo_invoice_writer;
alter function gestion.ttn_claim(timestamptz, timestamptz, integer, integer) owner to fastgo_invoice_writer;
alter function gestion.ttn_accepted(uuid, text, text, text, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.ttn_failed(uuid, text, text, text, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
