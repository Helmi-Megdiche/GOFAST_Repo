-- BOR3 BO-12 R802 R803 R804 DR21 DR22 (#275, #413, #420): what the claim screens A15 and A16 need. Contract: PR #421.
-- Numbered 0091: another open pull request holds 0090.
--
-- * A credit note may name the claim it compensates (`ticket_id`). R802: the credit notes proposed from the claims of ONE order never exceed its
--   declared value (0 included), or the flat cap the API passes (100 DT, packages/domain) when none was declared. The invoice's own cap
--   stays and goes first: a credit note never exceeds its invoice (R602; Helmi, 22 Dec 2026).
-- * The staff who handle claims read the proof of delivery of the claim's order, through the claim only. The two reads of 0085 and the two
--   new ones share the same rows: the owner check of the sender's reads is unchanged.
-- * #420: an account that is no longer active, or no longer handles claims, gives its unresolved claims back to the queue; a
--   claim reopened after that goes back too.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- gestion.credit_notes: the claim ------------------------------------------------------------------------------------------------
alter table gestion.credit_notes add column ticket_id uuid references core.tickets (id);
create index credit_notes_ticket on gestion.credit_notes (ticket_id) where ticket_id is not null;

-- R602: the claim never changes either (its own trigger, so the guard of 0065 stays as it is).
create function gestion.credit_notes_ticket_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R602: the claim of a credit note never changes' using errcode = 'restrict_violation';
end $$;
revoke execute on function gestion.credit_notes_ticket_guard() from public;
create trigger credit_notes_ticket_guard before update on gestion.credit_notes
  for each row when (new.ticket_id is distinct from old.ticket_id) execute function gestion.credit_notes_ticket_guard();

grant select (id, ref, order_id, category, status, first_closed_at) on core.tickets to fastgo_invoice_writer;
create policy invoice_writer_select on core.tickets for select to fastgo_invoice_writer using (true);
grant select (declared_value_millimes) on core.orders to fastgo_invoice_writer;

grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

-- R802: the cap of an order and what the credit notes of its claims (any status) leave of it.
create function gestion.claim_cap(p_order uuid, p_flat_cap bigint, out o_cap bigint, out o_left bigint)
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select c.cap, greatest(c.cap - coalesce((select sum(n.total_millimes) from core.tickets t join gestion.credit_notes n on n.ticket_id = t.id
                                            where t.order_id = p_order), 0), 0)::bigint
    from (select coalesce(o.declared_value_millimes, p_flat_cap) as cap from core.orders o where o.id = p_order) c
$$;

-- 0065, plus the claim. The old signature goes: the two new arguments have defaults, so a call with four arguments still works.
-- Hints: ticketInvalid, invoiceNotOfOrder, exceedsClaimCap (22023), archived (CN002).
drop function gestion.propose_credit_note(uuid, bigint, text, timestamptz);
create function gestion.propose_credit_note(p_invoice uuid, p_total bigint, p_reason text, p_at timestamptz,
                                            p_ticket text default null, p_flat_cap bigint default null) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_invoice bigint;
  v_taken bigint;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_ticket uuid;
  v_order uuid;
  v_status text;
  v_closed timestamptz;
  v_id uuid;
begin
  if p_at is null or p_total is null or p_total < 1 then
    raise exception 'invalid credit note' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  if p_ticket is not null and p_flat_cap is null then
    raise exception 'p_flat_cap is required with a claim' using errcode = 'null_value_not_allowed';
  end if;
  v_actor := gestion.credit_note_actor('customer_service');
  select i.total_millimes into v_invoice from gestion.invoices i where i.id = p_invoice and core.staff_reads_finance();
  if not found then raise exception 'invoice not found' using errcode = 'no_data_found'; end if;
  if v_reason = '' then
    raise exception 'a reason is required' using errcode = 'invalid_parameter_value', hint = 'reasonRequired';
  end if;
  if p_ticket is not null then
    select t.id, t.order_id, t.status, t.first_closed_at into v_ticket, v_order, v_status, v_closed
      from core.tickets t where t.ref = p_ticket and t.category <> 'contact' and t.order_id is not null;
    if not found then
      raise exception 'unknown claim' using errcode = 'invalid_parameter_value', hint = 'ticketInvalid';
    end if;
    if v_status = 'resolved' and p_at >= v_closed + interval '720 hours' then
      raise exception 'the claim is archived' using errcode = 'CN002', hint = 'archived';
    end if;
    if not exists (select 1 from gestion.invoice_lines l where l.invoice_id = p_invoice and l.order_id = v_order) then
      raise exception 'the invoice does not bill the order of the claim' using errcode = 'invalid_parameter_value', hint = 'invoiceNotOfOrder';
    end if;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('credit_note:' || p_invoice::text, 0));
  -- Always the invoice first, then the order: two proposals from two claims, on two invoices, still see each other.
  if v_ticket is not null then
    perform pg_advisory_xact_lock(hashtextextended('claim_credit:' || v_order::text, 0));
  end if;
  select coalesce(sum(c.total_millimes), 0) into v_taken from gestion.credit_notes c where c.invoice_id = p_invoice;
  if p_total > v_invoice - v_taken then
    raise exception 'more than what is left on the invoice' using errcode = 'invalid_parameter_value', hint = 'exceedsInvoice';
  end if;
  if v_ticket is not null and p_total > (select c.o_left from gestion.claim_cap(v_order, p_flat_cap) c) then
    raise exception 'more than the claims of the order may get' using errcode = 'invalid_parameter_value', hint = 'exceedsClaimCap';
  end if;
  insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at, ticket_id)
    values (p_invoice, p_total, v_reason, v_actor, p_at, v_ticket) returning id into v_id;
  return v_id;
end $$;

-- `credit` of the staff view of a claim. Null for a contact request, an unknown claim and the roles that do not read credit notes (DR25).
create function gestion.claim_credit(p_ref text, p_flat_cap bigint) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_ticket uuid;
  v_order uuid;
begin
  if p_flat_cap is null then raise exception 'p_flat_cap is required' using errcode = 'null_value_not_allowed'; end if;
  -- RV-19: the stored role, the five readers of DR25.
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                    and a.role in ('management', 'operations', 'customer_service', 'accountant', 'admin')) then
    return null;
  end if;
  select t.id, t.order_id into v_ticket, v_order from core.tickets t where t.ref = p_ref and t.category <> 'contact' and t.order_id is not null;
  if not found then return null; end if;
  return (select jsonb_build_object(
      'cap_millimes', c.o_cap,
      'left_millimes', c.o_left,
      'invoices', (select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'number', i.number,
                       'creditable_millimes', greatest(i.total_millimes - coalesce((select sum(n.total_millimes) from gestion.credit_notes n
                                                                                      where n.invoice_id = i.id), 0), 0))
                     order by i.issued_at, i.number), '[]'::jsonb)
                     from gestion.invoices i
                    where i.id in (select l.invoice_id from gestion.invoice_lines l where l.order_id = v_order)),
      'credit_notes', (select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'status', n.status, 'number', n.number, 'invoice_id', n.invoice_id,
                           'invoice_number', i.number, 'total_millimes', n.total_millimes, 'proposed_at', n.proposed_at)
                         order by n.proposed_at, n.id), '[]'::jsonb)
                         from gestion.credit_notes n join gestion.invoices i on i.id = n.invoice_id where n.ticket_id = v_ticket))
    from gestion.claim_cap(v_order, p_flat_cap) c);
end $$;

revoke execute on function gestion.claim_cap(uuid, bigint) from public;
revoke execute on function gestion.propose_credit_note(uuid, bigint, text, timestamptz, text, bigint) from public;
revoke execute on function gestion.claim_credit(text, bigint) from public;
grant execute on function gestion.propose_credit_note(uuid, bigint, text, timestamptz, text, bigint) to fastgo_app;
grant execute on function gestion.claim_credit(text, bigint) to fastgo_app;
select set_config('role', 'fastgo_migrator', true);
revoke create on schema gestion from fastgo_invoice_writer;

-- ---- the proof of delivery, for the sender (0085) and for the staff of a claim --------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- The rows of 0085, line for line but the owner check: nobody calls it directly.
create function core.order_proof_rows(p_order uuid)
  returns table (o_parcel uuid, o_captured_at timestamptz, o_code_verified boolean, o_image uuid, o_kind text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_proof record;
  v_image record;
  v_shown boolean;
begin
  for v_proof in
    select pr.id, pr.parcel_id, pr.kind, pr.captured_at, pr.code_verified, pr.created_at
      from core.parcels p
      join core.proof_attempts a on a.parcel_id = p.id and a.verdict = 'verified'
      join core.proofs pr on pr.id = a.proof_id
     where p.order_id = p_order
     order by p.position nulls last, p.created_at, p.id
  loop
    v_shown := false;
    o_parcel := v_proof.parcel_id;
    o_captured_at := v_proof.captured_at;
    o_code_verified := v_proof.code_verified;
    for v_image in
      select x.id, x.kind, x.file_id from core.proofs x
       where x.parcel_id = v_proof.parcel_id and x.file_id is not null
         and (x.id = v_proof.id or (v_proof.kind = 'photo' and x.kind = 'signature' and x.created_at = v_proof.created_at))
       order by x.kind = 'signature'
    loop
      perform 1 from core.files f where f.id = v_image.file_id::uuid and f.scanned_at is not null;
      if found then
        o_image := v_image.id;
        o_kind := v_image.kind;
        v_shown := true;
        return next;
      end if;
    end loop;
    if not v_shown then
      o_image := null;
      o_kind := null;
      return next;
    end if;
  end loop;
end $$;

create or replace function core.order_proofs(p_order uuid)
  returns table (o_parcel uuid, o_captured_at timestamptz, o_code_verified boolean, o_image uuid, o_kind text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_order is null then raise exception 'p_order is required' using errcode = 'null_value_not_allowed'; end if;
  perform 1 from core.orders o
    where o.id = p_order and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id());
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  return query select * from core.order_proof_rows(p_order);
end $$;

-- The object key and the type of one image of a verified proof of this order (the rule of 0085); no row when there is none.
create function core.order_proof_file(p_order uuid, p_proof uuid) returns table (o_key text, o_mime text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_file text;
begin
  select x.file_id into v_file
    from core.proofs x
    join core.parcels p on p.id = x.parcel_id
   where x.id = p_proof and p.order_id = p_order
     and exists (select 1 from core.proof_attempts a join core.proofs pr on pr.id = a.proof_id
                  where a.parcel_id = x.parcel_id and a.verdict = 'verified'
                    and (pr.id = x.id or (x.kind = 'signature' and pr.kind = 'photo' and pr.created_at = x.created_at)));
  if v_file is not null then
    return query select f.storage_key, f.mime_type from core.files f where f.id = v_file::uuid and f.scanned_at is not null;
  end if;
end $$;

create or replace function core.proof_file(p_proof uuid) returns table (o_key text, o_mime text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  if p_proof is null then raise exception 'p_proof is required' using errcode = 'null_value_not_allowed'; end if;
  select o.id into v_order
    from core.proofs x join core.parcels p on p.id = x.parcel_id join core.orders o on o.id = p.order_id
   where x.id = p_proof and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id());
  return query select * from core.order_proof_file(v_order, p_proof);
  if not found then raise exception 'proof image not found' using errcode = 'no_data_found'; end if;
end $$;

-- The order of a claim, for the staff who handle claims; null for a contact request, whatever order it names.
create function core.claim_order(p_ref text) returns uuid
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  perform core.dispatch_actor(core.claim_handlers());
  select case when t.category <> 'contact' then t.order_id end into v_order from core.tickets t where t.ref = p_ref;
  if not found then raise exception 'claim not found' using errcode = 'no_data_found'; end if;
  return v_order;
end $$;

create function core.claim_proofs(p_ref text)
  returns table (o_parcel uuid, o_captured_at timestamptz, o_code_verified boolean, o_image uuid, o_kind text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid := core.claim_order(p_ref);
begin
  return query select * from core.order_proof_rows(v_order);
end $$;

create function core.claim_proof_file(p_ref text, p_proof uuid) returns table (o_key text, o_mime text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid := core.claim_order(p_ref);
begin
  if p_proof is null then raise exception 'p_proof is required' using errcode = 'null_value_not_allowed'; end if;
  return query select * from core.order_proof_file(v_order, p_proof);
  if not found then raise exception 'proof image not found' using errcode = 'no_data_found'; end if;
end $$;

-- ---- #420: the claims of an account that no longer handles claims ---------------------------------------------------------------------
-- `updated_at` does not move (T30: the customer sees it). A resolved claim keeps the name of who handled it.
create function core.accounts_release_claims() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if new.status = 'active' and new.role = any (core.claim_handlers()) then return null; end if;
  with released as (
    update core.tickets set assignee_id = null where assignee_id = new.id and status <> 'resolved' returning ref
  )
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    select core.app_user_id(), (select a.role from core.accounts a where a.id = core.app_user_id()), 'claim.updated', 'ticket', r.ref,
           jsonb_build_object('before', jsonb_build_object('assignee_id', new.id), 'after', jsonb_build_object('assignee_id', null),
                              'reason', 'assigneeUnavailable')
      from released r;
  return null;
end $$;

-- An assignee is an active handler when they get the claim and when it is reopened. The account is locked (FOR SHARE), so an assignment and a
-- disabling at the same moment wait for each other: neither leaves the claim with someone who is gone.
create function core.tickets_assignee_check() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform 1 from core.accounts a
    where a.id = new.assignee_id and a.status = 'active' and a.role = any (core.claim_handlers()) for share;
  if found then return new; end if;
  if new.assignee_id is distinct from old.assignee_id then
    raise exception 'assignee' using errcode = 'object_not_in_prerequisite_state', hint = 'assigneeInvalid';
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), (select a.role from core.accounts a where a.id = core.app_user_id()), 'claim.updated', 'ticket', new.ref,
            jsonb_build_object('before', jsonb_build_object('assignee_id', new.assignee_id),
                               'after', jsonb_build_object('assignee_id', null), 'reason', 'assigneeUnavailable'));
  new.assignee_id := null;
  return new;
end $$;

-- The accounts that were already gone before this migration.
update core.tickets t set assignee_id = null
 where t.status <> 'resolved' and t.assignee_id is not null
   and not exists (select 1 from core.accounts a
                    where a.id = t.assignee_id and a.status = 'active' and a.role = any (core.claim_handlers()));

revoke execute on function core.tickets_assignee_check() from public;
grant execute on function core.tickets_assignee_check() to fastgo_migrator;
revoke execute on function core.order_proof_rows(uuid) from public;
revoke execute on function core.order_proof_file(uuid, uuid) from public;
revoke execute on function core.claim_order(text) from public;
revoke execute on function core.claim_proofs(text) from public;
revoke execute on function core.claim_proof_file(text, uuid) from public;
revoke execute on function core.accounts_release_claims() from public;
grant execute on function core.claim_proofs(text) to fastgo_app;
grant execute on function core.claim_proof_file(text, uuid) to fastgo_app;
grant execute on function core.accounts_release_claims() to fastgo_migrator;
select set_config('role', 'fastgo_migrator', true);
revoke create on schema core from fastgo_order_writer;

create trigger accounts_release_claims after update of status, role on core.accounts for each row
  when (new.status is distinct from old.status or new.role is distinct from old.role)
  execute function core.accounts_release_claims();
create trigger tickets_assignee_check before update of assignee_id, status on core.tickets for each row
  when (new.assignee_id is not null
        and (new.assignee_id is distinct from old.assignee_id or (old.status = 'resolved' and new.status <> 'resolved')))
  execute function core.tickets_assignee_check();
