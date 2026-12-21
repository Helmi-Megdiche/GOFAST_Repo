-- INV2 (FIN-04, R602 R603 R803, DR22 DR23 DR24, CC1; numbered 0065: main's highest is 0064): the credit notes (avoirs) of the invoices.
--
-- * R803: customer service PROPOSES, operations APPROVES, the accountant ISSUES: three different people (CC1). The table itself refuses an
--   approver who proposed and an issuer who proposed or approved, for every writer (the definers answer SAME_ACTOR first).
-- * R602: the invoice is never updated by a credit note. An issued credit note never changes and is never deleted (guard trigger, the owner
--   included). `gestion.invoices.due_millimes` is NOT touched here: INV3 owns `gestion.invoice_settle` and will fold the issued credit notes into it.
-- * R603: numbers AV-AAAA-NNNNNNN, continuous per year with no gap, from the same gapless counter table as the invoices (kind 'creditNote'),
--   incremented in the transaction of the issue. The year is the year of `issued_at` in Africa/Tunis.
-- * VAT and stamp: never computed (reponses-gofast.md:30). The amount of a credit note is a tax-included total, as the invoice's.
--
-- RV-21: the app reads under RLS and writes nothing. The writers are the three definers below, owned by the NOLOGIN role fastgo_invoice_writer
-- (same pattern as 0063). PROVISIONAL choices are marked `PROVISIONAL (INV2)`.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.credit_notes (
  id uuid primary key default gen_random_uuid(),
  -- Given at issue only (R603).
  number text unique,
  invoice_id uuid not null references gestion.invoices (id),
  total_millimes bigint not null,
  reason text not null,
  status text not null default 'proposed',
  proposed_by uuid not null references core.accounts (id),
  proposed_at timestamptz not null,
  approved_by uuid references core.accounts (id),
  approved_at timestamptz,
  issued_by uuid references core.accounts (id),
  issued_at timestamptz,
  created_at timestamptz not null default now(),
  constraint credit_notes_number_format check (number ~ '^AV-[0-9]{4}-[0-9]{7}$'),
  constraint credit_notes_total check (total_millimes > 0),
  constraint credit_notes_reason check (btrim(reason) <> '' and char_length(reason) <= 500),
  constraint credit_notes_status check (status in ('proposed', 'approved', 'issued')),
  -- NULL passes a CHECK, so the optional columns are tested with IS NULL on purpose (RV-23).
  constraint credit_notes_approval check ((approved_by is not null and approved_at is not null) = (status in ('approved', 'issued'))
    and (approved_by is null) = (approved_at is null)),
  constraint credit_notes_issue check ((issued_by is not null and issued_at is not null and number is not null) = (status = 'issued')
    and (issued_by is null) = (issued_at is null) and (issued_by is null) = (number is null)),
  -- CC1: three different people. The approver is not the proposer; the issuer is neither of them.
  constraint credit_notes_other_approver check (approved_by is null or approved_by <> proposed_by),
  constraint credit_notes_other_issuer check (issued_by is null or (approved_by is not null and issued_by <> approved_by and issued_by <> proposed_by))
);
create index credit_notes_invoice on gestion.credit_notes (invoice_id);
create index credit_notes_status on gestion.credit_notes (status, created_at desc);

-- R603: the counter of the invoices also numbers the credit notes.
alter table gestion.invoice_counters drop constraint invoice_counters_kind;
alter table gestion.invoice_counters add constraint invoice_counters_kind check (kind in ('invoice', 'creditNote'));

-- R602: the guard. A row is born proposed (no approval, no issue, no number); only proposed -> approved (sets approved_*) and approved -> issued (sets issued_* and the number) may happen; an issued row
-- never changes; DELETE and TRUNCATE never.
create function gestion.credit_notes_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'R602: a credit note is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'proposed' or new.approved_by is not null or new.approved_at is not null
       or new.issued_by is not null or new.issued_at is not null or new.number is not null then
      raise exception 'R602: a credit note is born proposed' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if (new.id, new.invoice_id, new.total_millimes, new.reason, new.proposed_by, new.proposed_at, new.created_at)
     is distinct from
     (old.id, old.invoice_id, old.total_millimes, old.reason, old.proposed_by, old.proposed_at, old.created_at) then
    raise exception 'R602: a credit note never changes' using errcode = 'restrict_violation';
  end if;
  if old.status = 'proposed' and new.status = 'approved' then
    if (new.number, new.issued_by, new.issued_at) is distinct from (old.number, old.issued_by, old.issued_at) then
      raise exception 'R602: an approval sets the approval only' using errcode = 'restrict_violation';
    end if;
  elsif old.status = 'approved' and new.status = 'issued' then
    if (new.approved_by, new.approved_at) is distinct from (old.approved_by, old.approved_at) then
      raise exception 'R602: an issue sets the issue only' using errcode = 'restrict_violation';
    end if;
  else
    raise exception 'R602: an issued credit note never changes' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger credit_notes_guard before insert or update or delete on gestion.credit_notes
  for each row execute function gestion.credit_notes_guard();
create function gestion.credit_notes_no_truncate() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R602: a credit note is never deleted' using errcode = 'restrict_violation';
end $$;
create trigger credit_notes_no_truncate before truncate on gestion.credit_notes
  for each statement execute function gestion.credit_notes_no_truncate();

-- ---- the three steps ---------------------------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/invoices/credit-notes.repo.ts): P0002 unknown (or not visible), 42501 wrong role, 22023 + hint
-- reasonRequired / exceedsInvoice / invalid, CN001 + hint proposedBySelf / approvedBySelf (SAME_ACTOR), CN002 + hint notProposed / notApproved.

-- The caller, checked on the STORED account (RV-19): active and of this role. PROVISIONAL (INV2): no row lock on the account (the writer has no
-- UPDATE right on it, which a FOR SHARE needs).
create function gestion.credit_note_actor(p_role text) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
begin
  if v_actor is null or not exists (select 1 from core.accounts a where a.id = v_actor and a.status = 'active' and a.role = p_role) then
    raise exception 'forbidden: not %', p_role using errcode = 'insufficient_privilege';
  end if;
  return v_actor;
end $$;

-- Step 1 (DR22). The invoice is visible to the caller or unknown (P0002). Two proposals on one invoice queue on the advisory lock, so the cap
-- below sees both: the total of ALL credit notes of the invoice (any status) never exceeds the invoice's total.
create function gestion.propose_credit_note(p_invoice uuid, p_total bigint, p_reason text, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_invoice bigint;
  v_taken bigint;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_id uuid;
begin
  if p_at is null or p_total is null or p_total < 1 then
    raise exception 'invalid credit note' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  v_actor := gestion.credit_note_actor('customer_service');
  select i.total_millimes into v_invoice from gestion.invoices i where i.id = p_invoice and core.staff_reads_finance();
  if not found then raise exception 'invoice not found' using errcode = 'no_data_found'; end if;
  if v_reason = '' then
    raise exception 'a reason is required' using errcode = 'invalid_parameter_value', hint = 'reasonRequired';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('credit_note:' || p_invoice::text, 0));
  select coalesce(sum(c.total_millimes), 0) into v_taken from gestion.credit_notes c where c.invoice_id = p_invoice;
  if p_total > v_invoice - v_taken then
    raise exception 'more than what is left on the invoice' using errcode = 'invalid_parameter_value', hint = 'exceedsInvoice';
  end if;
  insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at)
    values (p_invoice, p_total, v_reason, v_actor, p_at) returning id into v_id;
  return v_id;
end $$;

-- Step 2 (DR23). SAME_ACTOR is answered before the state (CC1).
create function gestion.approve_credit_note(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  n record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := gestion.credit_note_actor('operations');
  select c.id, c.status, c.proposed_by into n from gestion.credit_notes c where c.id = p_id and core.staff_reads_finance() for update;
  if not found then raise exception 'credit note not found' using errcode = 'no_data_found'; end if;
  if n.proposed_by = v_actor then
    raise exception 'the proposer cannot approve' using errcode = 'CN001', hint = 'proposedBySelf';
  end if;
  if n.status <> 'proposed' then
    raise exception 'the credit note is not proposed' using errcode = 'CN002', hint = 'notProposed';
  end if;
  update gestion.credit_notes set status = 'approved', approved_by = v_actor, approved_at = p_at where id = p_id;
  return p_id;
end $$;

-- Step 3 (DR24, R603). The number is taken from the counter in this transaction: a rollback gives it back.
create function gestion.issue_credit_note(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  n record;
  v_year integer;
  v_n integer;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := gestion.credit_note_actor('accountant');
  select c.id, c.status, c.proposed_by, c.approved_by into n from gestion.credit_notes c
    where c.id = p_id and core.staff_reads_finance() for update;
  if not found then raise exception 'credit note not found' using errcode = 'no_data_found'; end if;
  if n.approved_by = v_actor then
    raise exception 'the approver cannot issue' using errcode = 'CN001', hint = 'approvedBySelf';
  end if;
  if n.proposed_by = v_actor then
    raise exception 'the proposer cannot issue' using errcode = 'CN001', hint = 'proposedBySelf';
  end if;
  if n.status <> 'approved' then
    raise exception 'the credit note is not approved' using errcode = 'CN002', hint = 'notApproved';
  end if;
  v_year := extract(year from p_at at time zone 'Africa/Tunis')::integer;
  insert into gestion.invoice_counters (kind, year, last_number) values ('creditNote', v_year, 1)
    on conflict (kind, year) do update set last_number = gestion.invoice_counters.last_number + 1
    returning last_number into v_n;
  update gestion.credit_notes
     set status = 'issued', issued_by = v_actor, issued_at = p_at, number = 'AV-' || v_year::text || '-' || lpad(v_n::text, 7, '0')
   where id = p_id;
  return p_id;
end $$;

-- ---- RV-21: the app reads under RLS, writes nothing ----------------------------------------------------------------------------------
select core.protect('gestion.credit_notes', 'select', false);
-- The same readers as the invoices (finance staff, customer service and operations included).
create policy credit_notes_select on gestion.credit_notes for select to fastgo_app using (core.staff_reads_finance());

grant select, insert on gestion.credit_notes to fastgo_invoice_writer;
grant update (status, approved_by, approved_at, issued_by, issued_at, number) on gestion.credit_notes to fastgo_invoice_writer;
create policy credit_note_writer_all on gestion.credit_notes for all to fastgo_invoice_writer using (true) with check (true);
grant select (role, status) on core.accounts to fastgo_invoice_writer;

revoke execute on function gestion.credit_note_actor(text) from public;
revoke execute on function gestion.propose_credit_note(uuid, bigint, text, timestamptz) from public;
revoke execute on function gestion.approve_credit_note(uuid, timestamptz) from public;
revoke execute on function gestion.issue_credit_note(uuid, timestamptz) from public;
grant execute on function gestion.propose_credit_note(uuid, bigint, text, timestamptz) to fastgo_app;
grant execute on function gestion.approve_credit_note(uuid, timestamptz) to fastgo_app;
grant execute on function gestion.issue_credit_note(uuid, timestamptz) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.credit_note_actor(text) owner to fastgo_invoice_writer;
alter function gestion.propose_credit_note(uuid, bigint, text, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.approve_credit_note(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.issue_credit_note(uuid, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
