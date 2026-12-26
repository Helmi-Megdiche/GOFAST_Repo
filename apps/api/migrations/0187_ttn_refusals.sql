-- ZA5 (FIN-03, R602 R604, DR25; after 0114): a refused look-up raises an alert, and the accountant sends a refused credit note again.
--
-- * R604: a TTN that refuses to say whether it has a document leaves it waiting: never given up, never submitted while the look-up is
--   refused. The refusals are counted (`lookup_refusals`, in all and not
--   in a row; a resend starts again at 0); the accountant gets ONE `ttnLookupRefused` alert at the second one. The server
--   closes it when TTN accepts or rejects the document. PROVISIONAL (ZA5): the first may be TTN's own delay, as for ttnDuplicate.
-- * A rejected credit note can be queued again by the accountant (`gestion.resend_credit_note`). Same number, same amount. `attempts` is
--   kept, so the worker asks TTN for the number before any submit. The file is cleared and built again (a refused file would be refused
--   again). PROVISIONAL (ZA5): no limit on the number of resends.
-- * R602: what TTN answered is kept: each refusal is copied to gestion.ttn_resends (append only) before the row is queued again. `resends`
--   counts them, and is added to the dedupe keys of the alerts so that a new refusal raises a new alert.
--
-- RV-21 as in 0066: the writers are definers of fastgo_invoice_writer.

alter table gestion.ttn_submissions
  add column lookup_refusals integer not null default 0,
  add column resends integer not null default 0,
  add constraint ttn_submissions_lookup_refusals check (lookup_refusals >= 0),
  add constraint ttn_submissions_resends check (resends >= 0);

create table gestion.ttn_resends (
  id uuid primary key default gen_random_uuid(),
  credit_note_id uuid not null references gestion.credit_notes (id),
  -- The resends of the credit note, this one counted.
  number integer not null,
  reject_code text not null,
  -- The refused file, as sent.
  teif text,
  requested_by uuid not null references core.accounts (id),
  requested_at timestamptz not null,
  constraint ttn_resends_once unique (credit_note_id, number),
  constraint ttn_resends_number check (number > 0)
);
alter table gestion.ttn_resends enable row level security;
alter table gestion.ttn_resends force row level security;
revoke all on gestion.ttn_resends from public;
grant select, insert on gestion.ttn_resends to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.ttn_resends for all to fastgo_invoice_writer using (true) with check (true);
create function gestion.ttn_resends_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R602: a kept TTN refusal never changes' using errcode = 'restrict_violation';
end $$;
create trigger ttn_resends_guard before update or delete on gestion.ttn_resends
  for each row execute function gestion.ttn_resends_guard();
create trigger ttn_resends_no_truncate before truncate on gestion.ttn_resends
  for each statement execute function gestion.ttn_resends_guard();
revoke execute on function gestion.ttn_resends_guard() from public;

-- R602: as in 0114, plus the resend of a rejected credit note and the two new counters.
create or replace function gestion.ttn_submissions_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
declare
  -- What a resend moves. `document_id` is generated: not computed yet in a BEFORE trigger.
  moved constant text[] := array['document_id', 'status', 'next_attempt_at', 'resends', 'teif', 'reject_code', 'last_error', 'lookup_refusals'];
begin
  if tg_op = 'DELETE' then
    raise exception 'R602: a TTN submission is never deleted' using errcode = 'restrict_violation';
  end if;
  if old.status = 'rejected' and old.credit_note_id is not null and new.status = 'queued' and new.resends = old.resends + 1
     and new.teif is null and new.reject_code is null and new.last_error is null and new.lookup_refusals = 0
     and to_jsonb(new) - moved = to_jsonb(old) - moved then
    return new;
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
     or new.resends <> old.resends or new.lookup_refusals < old.lookup_refusals
     or (old.teif is not null and new.teif is distinct from old.teif)
     or (old.ttn_reference is not null and new.ttn_reference is distinct from old.ttn_reference)
     or (old.qr_payload is not null and new.qr_payload is distinct from old.qr_payload) then
    raise exception 'R602: what TTN answered never changes' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;

-- ---- the alert kinds ---------------------------------------------------------------------------------------------------------------
alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting', 'noDriverFound',
         'claimAnswerLate', 'vehiclePaperEnding',
         'driverUnavailable',
         'emailsHeld',
         'ttnLookupRefused'));

drop policy invoice_writer_select on gestion.staff_alerts;
drop policy invoice_writer_update on gestion.staff_alerts;
create policy invoice_writer_select on gestion.staff_alerts for select to fastgo_invoice_writer
  using (kind in ('ttnDuplicate', 'ttnLookupRefused', 'ttnCreditNoteRejected'));
create policy invoice_writer_update on gestion.staff_alerts for update to fastgo_invoice_writer
  using (kind in ('ttnDuplicate', 'ttnLookupRefused', 'ttnCreditNoteRejected'))
  with check (kind in ('ttnDuplicate', 'ttnLookupRefused', 'ttnCreditNoteRejected'));

-- ---- the definers --------------------------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

-- As in 0114, plus: acceptance closes the open ttnLookupRefused alert too.
create or replace function gestion.ttn_accepted(p_document uuid, p_attempt integer, p_reference text, p_qr text, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_resends integer;
begin
  update gestion.ttn_submissions
     set status = 'accepted', ttn_reference = p_reference, qr_payload = p_qr, accepted_at = p_at,
         lease_until = null, last_error = null
   where document_id = p_document and status = 'sending' and attempts = p_attempt and teif is not null
   returning resends into v_resends;
  if not found then return false; end if;
  update gestion.staff_alerts set handled_at = p_at
   where dedupe_key in ('ttnDuplicate:' || p_document::text,
           'ttnLookupRefused:' || p_document::text || case when v_resends > 0 then ':' || v_resends else '' end)
     and handled_at is null;
  return true;
end $$;

-- As in 0114, plus 'lookupRefused' and the resend number in the keys of a refusal.
create or replace function gestion.ttn_failed(p_document uuid, p_attempt integer, p_kind text, p_code text, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  s record;
  v_number text;
  v_invoice uuid;
  v_order uuid;
  v_entity text;
  v_entity_id text;
  v_details jsonb;
  v_resend text;
begin
  if p_kind not in ('unavailable', 'local', 'rejected', 'duplicate', 'lookupRefused') then
    raise exception 'invalid kind' using errcode = '22023';
  end if;
  select * into s from gestion.ttn_submissions
   where document_id = p_document and status = 'sending' and attempts = p_attempt for update;
  if not found then return false; end if;
  -- After a resend, the alerts of a document get their own keys.
  v_resend := case when s.resends > 0 then ':' || s.resends else '' end;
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
              case when s.credit_note_id is null then 'ttnRejected:' else 'ttnCreditNoteRejected:' end || p_document::text || v_resend, p_at)
      on conflict do nothing;
    update gestion.staff_alerts set handled_at = p_at
     where dedupe_key = 'ttnLookupRefused:' || p_document::text || v_resend and handled_at is null;
    return true;
  end if;
  update gestion.ttn_submissions
     set status = 'queued', lease_until = null, last_error = p_code,
         duplicates = duplicates + case when p_kind = 'duplicate' then 1 else 0 end,
         lookup_refusals = lookup_refusals + case when p_kind = 'lookupRefused' then 1 else 0 end,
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
  -- R604: the document waits. It is never given up, and never submitted while the look-up is refused. PROVISIONAL (ZA5): from the second.
  elsif p_kind = 'lookupRefused' and s.lookup_refusals + 1 >= 2 then
    insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
      values ('ttnLookupRefused', 'R604', 'accountant', v_entity, v_entity_id, v_details,
              'ttnLookupRefused:' || p_document::text || v_resend, p_at)
      on conflict do nothing;
  end if;
  return true;
end $$;

-- DR25: the accountant sends a refused credit note again. The row lock makes a second caller see it queued (CN002).
create function gestion.resend_credit_note(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  n record;
  s record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := gestion.credit_note_actor('accountant');
  select c.id, c.status into n from gestion.credit_notes c where c.id = p_id and core.staff_reads_finance();
  if not found then raise exception 'credit note not found' using errcode = 'no_data_found'; end if;
  select t.status, t.resends, t.reject_code, t.teif into s from gestion.ttn_submissions t where t.credit_note_id = p_id for update;
  if not found or n.status <> 'issued' or s.status <> 'rejected' then
    raise exception 'TTN did not reject this credit note' using errcode = 'CN002', hint = 'notRejected';
  end if;
  insert into gestion.ttn_resends (credit_note_id, number, reject_code, teif, requested_by, requested_at)
    values (p_id, s.resends + 1, s.reject_code, s.teif, v_actor, p_at);
  update gestion.ttn_submissions
     set status = 'queued', next_attempt_at = p_at, resends = s.resends + 1, teif = null, reject_code = null, last_error = null,
         lookup_refusals = 0
   where credit_note_id = p_id;
  update gestion.staff_alerts set handled_at = p_at
   where dedupe_key = 'ttnCreditNoteRejected:' || p_id::text || case when s.resends > 0 then ':' || s.resends else '' end
     and handled_at is null;
  return p_id;
end $$;
revoke execute on function gestion.resend_credit_note(uuid, timestamptz) from public;
grant execute on function gestion.resend_credit_note(uuid, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;

-- ---- the document an alert is about -----------------------------------------------------------------------------------------------
-- The bodies of 0142, with ttnLookupRefused in the two `document_number` cases.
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
        'document_number', case when new.kind in ('ttnRejected', 'ttnCreditNoteRejected', 'ttnDuplicate', 'ttnLookupRefused') then new.details ->> 'number' end,
        'ticket_ref', case when new.kind = 'claimAnswerLate' then new.details ->> 'ref' end,
        'vehicle_paper', case when new.kind = 'vehiclePaperEnding' then jsonb_build_object('vehicle_id', new.entity_id, 'plate', new.details ->> 'plate',
                               'paper', new.details ->> 'paper', 'until', new.details ->> 'until') end,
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
           'document_number', case when a.kind in ('ttnRejected', 'ttnCreditNoteRejected', 'ttnDuplicate', 'ttnLookupRefused') then s.details ->> 'number' end,
           'ticket_ref', case when a.kind = 'claimAnswerLate' then s.details ->> 'ref' end,
           'vehicle_paper', case when a.kind = 'vehiclePaperEnding' then jsonb_build_object('vehicle_id', a.entity_id, 'plate', s.details ->> 'plate',
                                  'paper', s.details ->> 'paper', 'until', s.details ->> 'until') end,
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
