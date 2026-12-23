-- RA10 (FIN-03, FIN-04, R602 R603 R604, T23; after the kept alerts list of 0113): the issued credit notes go to TTN through the outbox of 0066.
--
-- * One table for both documents: a row is an invoice OR a credit note (`document_id`). The credit note's row is inserted by a trigger in
--   the transaction that issues it (R604: none is lost); the ones issued before this migration are queued below.
-- * A credit note is never sent before TTN accepted its invoice. It follows its invoice: `notSent` when the invoice is notSent or was
--   refused by TTN, back to `queued` when the invoice is queued again. TTN_SEND_FROM is not applied to the credit note itself.
--   PROVISIONAL (RA10).
-- * A TTN `duplicate` that `find` cannot explain: the row is counted (`duplicates`), never submitted again, and the accountant gets ONE
--   `ttnDuplicate` alert at the second one. PROVISIONAL (RA10): the first may be TTN's own delay.
-- * The alerts of the kept list (0113): TTN's acceptance closes the document's open `ttnDuplicate` alert (handled by nobody, as the server
--   closes); `ttnCreditNoteRejected` closes only by a click. PROVISIONAL (RA10).
-- * The credit note's reason is staff text: it is not in the payload, so never in the file sent.
--
-- RV-21 as in 0066: the app reads under RLS and writes nothing; the writers are the definers and the insert triggers of fastgo_invoice_writer.

alter table gestion.ttn_submissions drop constraint ttn_submissions_pkey;
alter table gestion.ttn_submissions alter column invoice_id drop not null;
alter table gestion.ttn_submissions
  add column credit_note_id uuid references gestion.credit_notes (id),
  add column document_id uuid generated always as (coalesce(invoice_id, credit_note_id)) stored,
  add column duplicates integer not null default 0,
  add constraint ttn_submissions_pkey primary key (document_id),
  add constraint ttn_submissions_invoice unique (invoice_id),
  add constraint ttn_submissions_credit_note unique (credit_note_id),
  add constraint ttn_submissions_one_document check (num_nonnulls(invoice_id, credit_note_id) = 1),
  add constraint ttn_submissions_duplicates check (duplicates >= 0);

-- R602: as in 0066, plus the new columns. (`document_id` is not computed yet in a BEFORE trigger: never read it here.)
create or replace function gestion.ttn_submissions_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R602: a TTN submission is never deleted' using errcode = 'restrict_violation';
  end if;
  if old.status in ('accepted', 'rejected') then
    raise exception 'R602: an accepted or rejected TTN submission never changes' using errcode = 'restrict_violation';
  end if;
  if new.status <> old.status and not ((old.status, new.status) in
       (('queued', 'sending'), ('sending', 'queued'), ('sending', 'accepted'), ('sending', 'rejected'),
        ('queued', 'notSent'), ('notSent', 'queued'))) then
    raise exception 'R602: this TTN submission change is not allowed' using errcode = 'restrict_violation';
  end if;
  if new.invoice_id is distinct from old.invoice_id or new.credit_note_id is distinct from old.credit_note_id
     or new.created_at <> old.created_at or new.duplicates < old.duplicates
     or (old.teif is not null and new.teif is distinct from old.teif)
     or (old.ttn_reference is not null and new.ttn_reference is distinct from old.ttn_reference)
     or (old.qr_payload is not null and new.qr_payload is distinct from old.qr_payload) then
    raise exception 'R602: what TTN answered never changes' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;

-- R604: a credit note is queued in the transaction that issues it. Due at its issue time.
create function gestion.credit_notes_ttn_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
begin
  insert into gestion.ttn_submissions (credit_note_id, next_attempt_at) values (new.id, new.issued_at);
  return null;
end $$;
create trigger credit_notes_ttn_enqueue after update on gestion.credit_notes
  for each row when (new.status = 'issued' and old.status <> 'issued') execute function gestion.credit_notes_ttn_enqueue();

-- The credit notes issued already. gestion.credit_notes FORCES RLS, so the migrator itself would read none: run as the writer.
-- backfill:begin
select set_config('role', 'fastgo_invoice_writer', true);
insert into gestion.ttn_submissions (credit_note_id, next_attempt_at)
  select id, issued_at from gestion.credit_notes where status = 'issued'
  on conflict do nothing;
select set_config('role', 'none', true);
-- backfill:end

-- A row is readable when its invoice, or its credit note, is (their own policies apply).
drop policy ttn_submissions_select on gestion.ttn_submissions;
create policy ttn_submissions_select on gestion.ttn_submissions for select to fastgo_app
  using (exists (select 1 from gestion.invoices i where i.id = ttn_submissions.invoice_id)
      or exists (select 1 from gestion.credit_notes c where c.id = ttn_submissions.credit_note_id));

-- ---- the alert kinds ---------------------------------------------------------------------------------------------------------------
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected'));

-- What gestion.ttn_accepted needs to close a ttnDuplicate alert, and no more.
grant select (dedupe_key, handled_at), update (handled_at) on gestion.staff_alerts to fastgo_invoice_writer;
create policy invoice_writer_select on gestion.staff_alerts for select to fastgo_invoice_writer using (kind = 'ttnDuplicate');
create policy invoice_writer_update on gestion.staff_alerts for update to fastgo_invoice_writer
  using (kind = 'ttnDuplicate') with check (kind = 'ttnDuplicate');

-- ---- the steps of the worker, keyed on the document --------------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

drop function gestion.ttn_claim(timestamptz, timestamptz, integer, integer);
drop function gestion.ttn_prepared(uuid, integer, text);
drop function gestion.ttn_accepted(uuid, integer, text, text, timestamptz);
drop function gestion.ttn_failed(uuid, integer, text, text, timestamptz);

-- Step 1, as in 0066 for the invoices. Then the credit notes follow their invoice. A credit note is picked only once its invoice is
-- accepted, after the invoices of the same pass.
create function gestion.ttn_claim(p_at timestamptz, p_send_from timestamptz, p_limit integer, p_lease_seconds integer)
  returns table (document_id uuid, attempts integer, duplicates integer, teif text, payload jsonb)
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
#variable_conflict use_column
begin
  update gestion.ttn_submissions s set status = 'notSent'
    from gestion.invoices i
   where i.id = s.invoice_id and s.status = 'queued' and i.issued_at < p_send_from;
  update gestion.ttn_submissions s set status = 'queued'
    from gestion.invoices i
   where i.id = s.invoice_id and s.status = 'notSent' and i.issued_at >= p_send_from;
  update gestion.ttn_submissions s set status = 'notSent'
    from gestion.credit_notes c, gestion.ttn_submissions p
   where c.id = s.credit_note_id and p.invoice_id = c.invoice_id and s.status = 'queued' and p.status in ('notSent', 'rejected');
  update gestion.ttn_submissions s set status = 'queued'
    from gestion.credit_notes c, gestion.ttn_submissions p
   where c.id = s.credit_note_id and p.invoice_id = c.invoice_id and s.status = 'notSent'
     and p.status in ('queued', 'sending', 'accepted');
  return query
  with picked as (
    select s.document_id from gestion.ttn_submissions s
      left join gestion.invoices i on i.id = s.invoice_id
      left join gestion.credit_notes c on c.id = s.credit_note_id
     where ((s.status = 'queued' and s.next_attempt_at <= p_at) or (s.status = 'sending' and s.lease_until < p_at))
       and (s.credit_note_id is null
            or exists (select 1 from gestion.ttn_submissions p where p.invoice_id = c.invoice_id and p.status = 'accepted'))
     order by (s.credit_note_id is not null), coalesce(i.number, c.number)
     limit greatest(p_limit, 0) for update of s skip locked
  ), upd as (
    update gestion.ttn_submissions s
       set status = 'sending', attempts = s.attempts + 1, lease_until = p_at + make_interval(secs => p_lease_seconds)
      from picked where s.document_id = picked.document_id
    returning s.document_id, s.invoice_id, s.credit_note_id, s.attempts, s.duplicates, s.teif
  )
  select upd.document_id, upd.attempts, upd.duplicates, upd.teif,
         case when upd.credit_note_id is null then
           jsonb_build_object(
             'document', 'invoice',
             'number', i.number,
             'issued_at', to_char(i.issued_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
             'net_millimes', i.net_millimes, 'vat_millimes', i.vat_millimes, 'stamp_millimes', i.stamp_millimes,
             'total_millimes', i.total_millimes,
             'buyer', jsonb_build_object('name', i.buyer_name, 'address', i.buyer_address, 'tax_number', i.buyer_tax_number),
             'lines', coalesce((select jsonb_agg(jsonb_build_object('tracking_number', l.tracking_number, 'kind', l.kind,
                        'parcel_index', l.parcel_index, 'service', l.service, 'net_millimes', l.net_millimes, 'vat_rate', l.vat_rate)
                        order by (l.kind = 'returnFee'), l.parcel_index nulls first, l.id)
                        from gestion.invoice_lines l where l.invoice_id = i.id), '[]'::jsonb))
         else
           -- Never the reason: it is staff text.
           jsonb_build_object(
             'document', 'creditNote',
             'number', c.number,
             'issued_at', to_char(c.issued_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
             'total_millimes', c.total_millimes,
             'invoice_number', i.number,
             'buyer', jsonb_build_object('name', i.buyer_name, 'address', i.buyer_address, 'tax_number', i.buyer_tax_number))
         end
    from upd
    left join gestion.credit_notes c on c.id = upd.credit_note_id
    join gestion.invoices i on i.id = coalesce(upd.invoice_id, c.invoice_id)
   order by (upd.credit_note_id is not null), coalesce(c.number, i.number);
end $$;

create function gestion.ttn_prepared(p_document uuid, p_attempt integer, p_teif text) returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  update gestion.ttn_submissions set teif = p_teif
   where document_id = p_document and status = 'sending' and attempts = p_attempt and teif is null;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;

create function gestion.ttn_accepted(p_document uuid, p_attempt integer, p_reference text, p_qr text, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  update gestion.ttn_submissions
     set status = 'accepted', ttn_reference = p_reference, qr_payload = p_qr, accepted_at = p_at,
         lease_until = null, last_error = null
   where document_id = p_document and status = 'sending' and attempts = p_attempt and teif is not null;
  get diagnostics v_rows = row_count;
  if v_rows > 0 then
    update gestion.staff_alerts set handled_at = p_at
     where dedupe_key = 'ttnDuplicate:' || p_document::text and handled_at is null;
  end if;
  return v_rows > 0;
end $$;

-- As in 0066, plus 'duplicate' (TTN says it has the document and cannot give it back): back to the queue, counted, ONE ttnDuplicate alert
-- from the second one. PROVISIONAL (RA10).
create function gestion.ttn_failed(p_document uuid, p_attempt integer, p_kind text, p_code text, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  s record;
  v_number text;
  v_invoice uuid;
  v_order uuid;
  v_entity text;
  v_entity_id text;
  v_details jsonb;
begin
  if p_kind not in ('unavailable', 'local', 'rejected', 'duplicate') then
    raise exception 'invalid kind' using errcode = '22023';
  end if;
  select * into s from gestion.ttn_submissions
   where document_id = p_document and status = 'sending' and attempts = p_attempt for update;
  if not found then return false; end if;
  if s.credit_note_id is null then
    select i.id, i.number, i.source_order_id into v_invoice, v_number, v_order from gestion.invoices i where i.id = s.invoice_id;
  else
    select i.id, c.number, i.source_order_id into v_invoice, v_number, v_order
      from gestion.credit_notes c join gestion.invoices i on i.id = c.invoice_id where c.id = s.credit_note_id;
  end if;
  v_entity := case when v_order is not null then 'order' else 'invoice' end;
  v_entity_id := coalesce(v_order, v_invoice)::text;
  v_details := jsonb_build_object('invoice_id', v_invoice, 'number', v_number, 'code', p_code)
    || case when s.credit_note_id is null then '{}'::jsonb else jsonb_build_object('credit_note_id', s.credit_note_id) end;
  if p_kind = 'rejected' then
    update gestion.ttn_submissions
       set status = 'rejected', lease_until = null, reject_code = p_code, last_error = p_code
     where document_id = p_document;
    insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
      values (case when s.credit_note_id is null then 'ttnRejected' else 'ttnCreditNoteRejected' end, 'R604', 'accountant',
              v_entity, v_entity_id, v_details,
              case when s.credit_note_id is null then 'ttnRejected:' else 'ttnCreditNoteRejected:' end || p_document::text, p_at)
      on conflict do nothing;
    return true;
  end if;
  update gestion.ttn_submissions
     set status = 'queued', lease_until = null, last_error = p_code,
         duplicates = duplicates + case when p_kind = 'duplicate' then 1 else 0 end,
         next_attempt_at = p_at + make_interval(secs => least(60 * power(2, least(s.attempts - 1, 10)), 3600))
   where document_id = p_document;
  if p_kind = 'unavailable' then
    insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
      values ('ttnDown', 'R604', 'accountant', 'ttn', null, jsonb_build_object('code', p_code),
              'ttnDown:' || to_char(p_at at time zone 'Africa/Tunis', 'YYYY-MM-DD'), p_at)
      on conflict do nothing;
  elsif p_kind = 'duplicate' and s.duplicates + 1 >= 2 then
    insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
      values ('ttnDuplicate', 'R604', 'accountant', v_entity, v_entity_id, v_details, 'ttnDuplicate:' || p_document::text, p_at)
      on conflict do nothing;
  end if;
  return true;
end $$;

revoke execute on function gestion.ttn_claim(timestamptz, timestamptz, integer, integer) from public;
revoke execute on function gestion.ttn_prepared(uuid, integer, text) from public;
revoke execute on function gestion.ttn_accepted(uuid, integer, text, text, timestamptz) from public;
revoke execute on function gestion.ttn_failed(uuid, integer, text, text, timestamptz) from public;
grant execute on function gestion.ttn_claim(timestamptz, timestamptz, integer, integer) to fastgo_worker;
grant execute on function gestion.ttn_prepared(uuid, integer, text) to fastgo_worker;
grant execute on function gestion.ttn_accepted(uuid, integer, text, text, timestamptz) to fastgo_worker;
grant execute on function gestion.ttn_failed(uuid, integer, text, text, timestamptz) to fastgo_worker;

select set_config('role', 'none', true);
revoke execute on function gestion.credit_notes_ttn_enqueue() from public;
alter function gestion.credit_notes_ttn_enqueue() owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;

-- ---- the document an alert is about -----------------------------------------------------------------------------------------------
-- A monthly invoice has no order: `alert.created` (0064) and `GET /v1/alerts` (0113) name the invoice or credit note of a TTN alert, from
-- its details. The two functions are otherwise unchanged (same owner, grants and search_path).
grant select (details) on gestion.staff_alerts to fastgo_order_writer;
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create or replace function core.live_alert_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  -- The id is cast only when it reads as a uuid: the event must never make the alert's own insert fail.
  if new.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    if new.entity = 'order' then
      v_order := new.entity_id::uuid;
    elsif new.entity = 'parcel' then
      select p.order_id into v_order from core.parcels p where p.id = new.entity_id::uuid;
    end if;
  end if;
  insert into core.outbox (topic, payload)
    values ('live', jsonb_build_object(
      'name', 'alert.created',
      'data', jsonb_build_object('alert_id', new.id, 'kind', new.kind, 'rule', new.rule, 'recipient_role', new.recipient_role,
        'driver_id', new.driver_id, 'order_id', v_order,
        'tracking_number', (select o.tracking_number from core.orders o where o.id = v_order),
        'document_number', case when new.kind in ('ttnRejected', 'ttnCreditNoteRejected', 'ttnDuplicate') then new.details ->> 'number' end,
        'created_at', to_char(new.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
      'audience', jsonb_build_object('roles', jsonb_build_array(new.recipient_role))));
  return null;
end $$;

create or replace function core.staff_alert_items(p_ids uuid[]) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', a.id, 'kind', a.kind, 'rule', a.rule, 'recipient_role', a.recipient_role,
           'driver', case when d.id is not null then jsonb_build_object('id', d.id, 'name', coalesce(d.full_name, '')) end,
           'order_id', o.id, 'tracking_number', o.tracking_number,
           'document_number', case when a.kind in ('ttnRejected', 'ttnCreditNoteRejected', 'ttnDuplicate') then s.details ->> 'number' end,
           'created_at', to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'state', case when a.handled_at is null then 'open' else 'handled' end,
           'handled_at', to_char(a.handled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'handled_by', case when h.id is not null then jsonb_build_object('id', h.id, 'name', coalesce(h.full_name, '')) end)
           order by a.created_at desc, a.id desc), '[]')
    from (select m.*, case when m.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then m.entity_id::uuid end as ref
            from core.own_staff_alerts() m where m.id = any (p_ids)) a
    left join gestion.staff_alerts s on s.id = a.id
    left join core.parcels p on a.entity = 'parcel' and p.id = a.ref
    left join core.orders o on o.id = case a.entity when 'order' then a.ref when 'parcel' then p.order_id end
    left join core.accounts d on d.id = a.driver_id
    left join core.accounts h on h.id = a.handled_by
$$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
