-- GH-24 (ESP-06, R801-R804): the client's claims. Decisions: plan 7589071720, supervisor's review 7589640587, revised plan 7592532533.
-- Numbered 0021 at first, renumbered 0031 when the PR opened (rule of 14 Dec: above the highest on main; #182 is 0029, #212 0030).
-- Built on #182: close_account below is 0029's version line for line plus the open-claim check, so this migration must run after 0029.
-- Close audit (supervisor, #24 round 2): the staff close definer of #44 writes the previous `closed_at` in the close audit's details
-- (`{"previous_closed_at": ...}`), as reopen_claim does here; no claim close exists in this migration.
--
-- B1 (RV-21): the app login writes NEITHER table any more. Create, reply and reopen are three SECURITY DEFINER functions owned by the new
--   NOLOGIN role fastgo_claim_writer (pinned search_path, EXECUTE revoked from PUBLIC, granted to the app only). Each reads the stored
--   account (role and status, RV-19) and takes its time from the API clock (`p_at`, RV-08). The staff side (#44) gets definers too.
--   Stricter than the review's words on ticket_messages: the app keeps NO insert there (not even column grants), because a direct insert
--   would skip the state check of reply_claim; the writer has column grants only, never `is_internal` or `author_kind`.
-- B2 (RV-20): every writer reads the account `status = 'active' FOR SHARE` first (core.claim_actor), then locks the ticket. Lock order:
--   account, then ticket, as close_account (account FOR UPDATE).
-- B3 (PROVISIONAL, G-26): an open or to_complete claim the person opened blocks the close (`openClaim`); messages are kept after a close.
-- R801 (48 h after delivery or discovery, reponses-gofast.md:52) is NOT checked here: the discovery date is the client's word.
-- S3: a claim may be opened on any own order in any state (canceled included), several per order.
-- Review round 1, S2: `author_kind` has NO default; a writer that forgets it fails with 23502 in its first test.
-- Review round 1, S3 (Helmi, 14 Dec 2026): the R804 reopen window runs from the FIRST close (`first_closed_at`), never from the latest one.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_claim_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_claim_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_account_eraser', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_eraser: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- core.tickets: the reference, the three statuses and what NULL means (RV-23) ----------------------------------------------
-- Nothing writes core.tickets before this migration (no API route; the web runs on its mock), so the backfill below only names rows.

-- The reference: `T-` and at least 4 digits, set by the database only (answer 3 of the review). Gaps are fine (not legal numbering).
-- lpad alone would cut 12345 to 1234: the case keeps every digit.
create sequence core.ticket_ref_seq;
create function core.ticket_ref(n bigint) returns text
  language sql immutable set search_path = pg_catalog as $$
  select 'T-' || case when n < 1000 then lpad(n::text, 4, '0') else n::text end
$$;
revoke execute on function core.ticket_ref(bigint) from public;

alter table core.tickets add column ref text, add column updated_at timestamptz, add column first_closed_at timestamptz;
update core.tickets set ref = core.ticket_ref(nextval('core.ticket_ref_seq')), updated_at = created_at, first_closed_at = closed_at;
alter table core.tickets
  alter column ref set default core.ticket_ref(nextval('core.ticket_ref_seq')),
  alter column ref set not null,
  alter column updated_at set default now(),
  alter column updated_at set not null;

alter table core.tickets drop constraint tickets_status_check;
alter table core.tickets
  add constraint tickets_ref_unique unique (ref),
  add constraint tickets_ref_format check (ref ~ '^T-[0-9]{4,}$'),
  -- H13: the three stored statuses; "archived" is derived (R804), never stored.
  add constraint tickets_status check (status in ('open', 'to_complete', 'resolved')),
  -- S1 (RV-23): resolved if and only if closed_at is set. Both sides are never NULL (status is NOT NULL, IS NOT NULL is never NULL).
  add constraint tickets_closed_pair check ((status = 'resolved') = (closed_at is not null)),
  add constraint tickets_closed_after check (closed_at is null or closed_at >= created_at),
  -- S3 (RV-23), the window of R804 starts at the first close and is set once (the trigger below). Each CHECK says what NULL means:
  -- a closed claim has a first closing time (closed_at is not null => first_closed_at is not null); a reopened one keeps it (NULL closed_at
  -- passes); the first closing is never after the latest one nor before the creation.
  add constraint tickets_first_closed_set check (closed_at is null or first_closed_at is not null),
  add constraint tickets_first_closed_order check (first_closed_at is null or closed_at is null or first_closed_at <= closed_at),
  add constraint tickets_first_closed_after check (first_closed_at is null or first_closed_at >= created_at),
  add constraint tickets_updated_after check (updated_at >= created_at),
  -- S1: archived is derived from closed_at + 30 days (packages/domain claimStateOf). A later PR that stores it drops this CHECK.
  add constraint tickets_archived_unset check (archived_at is null);

-- S3: first_closed_at is filled by the database on the first close and never changes or clears (a reopen clears closed_at only). A close
-- written by the staff side (#44) needs no extra column. A direct write that tries to move or clear it is refused (check_violation).
create function core.tickets_first_closed() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'INSERT' then
    new.first_closed_at := new.closed_at;
  else
    if old.first_closed_at is not null and new.first_closed_at is distinct from old.first_closed_at then
      raise exception 'first_closed_at is set once and never changes' using errcode = 'check_violation';
    end if;
    if new.first_closed_at is null and new.closed_at is not null then
      new.first_closed_at := new.closed_at;
    end if;
  end if;
  return new;
end $$;
revoke execute on function core.tickets_first_closed() from public;
create trigger tickets_first_closed before insert or update on core.tickets
  for each row execute function core.tickets_first_closed();

-- ---- core.ticket_messages: the author kind, the cap -------------------------------------------------------------------------
-- S4: an answer says who wrote, `client` or `staff`, never a staff name or id. S2 (review round 1): NO default. The client definers write
-- 'client' explicitly (the writer's insert policy forces it); the staff side (#44) writes 'staff' through its own definer. A writer that
-- forgets the column fails with 23502. The default below only fills rows that exist (none in practice), then it is dropped. No app grant.
alter table core.ticket_messages add column author_kind text not null default 'client'
  constraint ticket_messages_author_kind check (author_kind in ('client', 'staff'));
alter table core.ticket_messages alter column author_kind drop default;
-- B4 (RV-22): the last line behind the service's check. CLAIM_MESSAGE_MAX_CHARS of packages/domain (2 000, unsourced technical cap);
-- char_length counts code points, as the domain rule and the contract's maxLength do. The test compares the two values.
alter table core.ticket_messages add constraint ticket_messages_body_max check (char_length(body) <= 2000);

-- ---- B1 (RV-21): the app login reads, it never writes --------------------------------------------------------------------------
revoke insert, update on core.tickets from fastgo_app;
drop policy tickets_insert on core.tickets;
drop policy tickets_update on core.tickets;
revoke insert on core.ticket_messages from fastgo_app;
drop policy ticket_messages_insert on core.ticket_messages;

-- S4: a customer reads a claim through its order's CURRENT owner or company (a member who left the company no longer reads it, nor the staff
-- answers). `opened_by` decides only for a ticket with no order (none is created by this PR). RV-23: both arms say what a NULL order does.
drop policy tickets_select on core.tickets;
create policy tickets_select on core.tickets for select to fastgo_app
  using (core.staff_reads_customers()
         or (order_id is not null and exists (select 1 from core.orders o where o.id = order_id))
         or (order_id is null and opened_by = core.app_user_id()));

-- ---- fastgo_claim_writer: what the three definers need, and nothing for another person ---------------------------------------------
-- Every policy is limited to the caller (core.app_user_id(), core.app_company_id()), like the eraser's (B2 of #23): a wrong WHERE inside a
-- definer cannot reach another person's rows.
grant usage on schema core to fastgo_claim_writer;
-- A row lock needs UPDATE on one column and the UPDATE policy for the row: `updated_at` only, and a WITH CHECK that is false, so the writer
-- can lock the caller's account (FOR SHARE) but never change it (as fastgo_order_writer in 0016).
grant select (id, role, status) on core.accounts to fastgo_claim_writer;
grant update (updated_at) on core.accounts to fastgo_claim_writer;
create policy claim_writer_select on core.accounts for select to fastgo_claim_writer using (id = core.app_user_id());
create policy claim_writer_lock on core.accounts for update to fastgo_claim_writer using (id = core.app_user_id()) with check (false);
grant select (company_id, account_id) on core.company_members to fastgo_claim_writer;
create policy claim_writer_select on core.company_members for select to fastgo_claim_writer using (account_id = core.app_user_id());
-- The caller's own orders only: a NULL company (an individual) matches nothing on that arm (a NULL comparison drops the row).
grant select (id, tracking_number, owner_account_id, owner_company_id) on core.orders to fastgo_claim_writer;
create policy claim_writer_select on core.orders for select to fastgo_claim_writer
  using (owner_account_id = core.app_user_id() or owner_company_id = core.app_company_id());

grant select (id, ref, order_id, opened_by, status, closed_at, first_closed_at, created_at, updated_at) on core.tickets to fastgo_claim_writer;
grant insert (order_id, opened_by, category, created_at, updated_at) on core.tickets to fastgo_claim_writer;
grant update (status, closed_at, updated_at) on core.tickets to fastgo_claim_writer;
grant usage on sequence core.ticket_ref_seq to fastgo_claim_writer;
grant execute on function core.ticket_ref(bigint) to fastgo_claim_writer;
-- The order subqueries run under the writer's own orders policy above: the caller's orders only.
create policy claim_writer_select on core.tickets for select to fastgo_claim_writer
  using (order_id is not null and exists (select 1 from core.orders o where o.id = order_id));
create policy claim_writer_insert on core.tickets for insert to fastgo_claim_writer
  with check (opened_by = core.app_user_id() and status = 'open' and closed_at is null
              and order_id is not null and exists (select 1 from core.orders o where o.id = order_id));
create policy claim_writer_update on core.tickets for update to fastgo_claim_writer
  using (order_id is not null and exists (select 1 from core.orders o where o.id = order_id))
  with check (order_id is not null and exists (select 1 from core.orders o where o.id = order_id));

grant select (id, ticket_id, author_id, created_at) on core.ticket_messages to fastgo_claim_writer;
grant insert (ticket_id, author_id, body, author_kind, created_at) on core.ticket_messages to fastgo_claim_writer;
create policy claim_writer_select on core.ticket_messages for select to fastgo_claim_writer using (author_id = core.app_user_id());
create policy claim_writer_insert on core.ticket_messages for insert to fastgo_claim_writer
  with check (author_id = core.app_user_id() and not is_internal and author_kind = 'client'
              and exists (select 1 from core.tickets t where t.id = ticket_id));

-- ---- the definers ---------------------------------------------------------------------------------------------------------------

-- The caller, checked (RV-19: the stored role and status, never the session's): an active customer account, locked FOR SHARE FIRST (B2).
-- A close that committed first is seen as closed; a close that comes later waits for this transaction. A merchant must still be a member
-- of the company the session names. Not callable by the app (no EXECUTE): only the three definers below run it, as their owner.
create function core.claim_actor() returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
begin
  select a.role into v_role from core.accounts a where a.id = core.app_user_id() and a.status = 'active' for share;
  if not found or v_role not in ('individual', 'merchant') then
    raise exception 'forbidden: no active customer account' using errcode = 'insufficient_privilege';
  end if;
  if v_role = 'merchant' and not exists (
       select 1 from core.company_members m where m.account_id = core.app_user_id() and m.company_id = core.app_company_id()) then
    raise exception 'forbidden: not a member of this company' using errcode = 'insufficient_privilege';
  end if;
  return v_role;
end $$;

-- The caller's claim, locked (after the account, B2). An individual's through their own order, a merchant's through the company's order.
-- Unknown and foreign answer the same (no_data_found, a 404).
create function core.claim_for_update(p_ref text, p_role text, out o_id uuid, out o_status text, out o_closed_at timestamptz,
                                      out o_first_closed_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  select t.id, t.status, t.closed_at, t.first_closed_at into o_id, o_status, o_closed_at, o_first_closed_at
    from core.tickets t join core.orders o on o.id = t.order_id
   where t.ref = p_ref
     and case p_role when 'individual' then o.owner_account_id = core.app_user_id()
                     else o.owner_company_id = core.app_company_id() end
     for update of t;
  if not found then raise exception 'claim not found' using errcode = 'no_data_found'; end if;
end $$;

-- POST /v1/tickets. The service has already trimmed and checked the message and the category (B4); the CHECKs above are the last line.
-- Only an unknown or foreign order is refused here (no_data_found: 422 orderNotFound).
create function core.create_claim(p_order_code text, p_category text, p_body text, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_order uuid;
  v_ticket uuid;
  v_ref text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := core.claim_actor();
  select o.id into v_order from core.orders o
   where o.tracking_number = p_order_code
     and case v_role when 'individual' then o.owner_account_id = v_actor else o.owner_company_id = core.app_company_id() end;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  insert into core.tickets (order_id, opened_by, category, created_at, updated_at)
  values (v_order, v_actor, p_category, p_at, p_at)
  returning id, ref into v_ticket, v_ref;
  insert into core.ticket_messages (ticket_id, author_id, body, author_kind, created_at) values (v_ticket, v_actor, p_body, 'client', p_at);
  return v_ref;
end $$;

-- POST /v1/tickets/{id}/messages. While open or to_complete; a reply to a claim that waited for the client opens it again (as the web
-- mock). A resolved claim answers `resolved` (reopen first), an archived one `archived` (R804), with nothing written.
create function core.reply_claim(p_ref text, p_body text, p_at timestamptz,
                                 out o_outcome text, out o_message uuid, out o_created_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
  v_ticket uuid;
  v_status text;
  v_first timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := core.claim_actor();
  select c.o_id, c.o_status, c.o_first_closed_at into v_ticket, v_status, v_first from core.claim_for_update(p_ref, v_role) c;
  if v_status = 'resolved' then
    -- R804 window: 720 hours exactly (CLAIM_REOPEN_WINDOW_MS of packages/domain; hours, not days, so no time zone moves it), from the
    -- FIRST close (S3), not from the latest one.
    o_outcome := case when p_at >= v_first + interval '720 hours' then 'archived' else 'resolved' end;
    return;
  end if;
  insert into core.ticket_messages (ticket_id, author_id, body, author_kind, created_at)
  values (v_ticket, core.app_user_id(), p_body, 'client', p_at)
  returning id, created_at into o_message, o_created_at;
  update core.tickets set status = 'open', updated_at = greatest(updated_at, p_at) where id = v_ticket;
  o_outcome := 'replied';
end $$;

-- POST /v1/tickets/{id}/reopen (R804, addition). Replay by state: a claim that is not resolved answers `notClosed` and nothing changes
-- (the route answers 200 with the claim as it is). Inside the window it opens again; from closed_at + 720 h it is archived.
create function core.reopen_claim(p_ref text, p_at timestamptz, out o_outcome text, out o_previous_closed_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
  v_ticket uuid;
  v_status text;
  v_closed timestamptz;
  v_first timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := core.claim_actor();
  select c.o_id, c.o_status, c.o_closed_at, c.o_first_closed_at into v_ticket, v_status, v_closed, v_first
    from core.claim_for_update(p_ref, v_role) c;
  if v_status <> 'resolved' then o_outcome := 'notClosed'; return; end if;
  -- S3 (Helmi): the window runs from the FIRST close. The latest close does not restart it.
  if p_at >= v_first + interval '720 hours' then o_outcome := 'archived'; return; end if;
  update core.tickets set status = 'open', closed_at = null, updated_at = greatest(updated_at, p_at) where id = v_ticket;
  -- The closing time this reopen clears, for the audit row (the column is NULL from now on; first_closed_at stays).
  o_previous_closed_at := v_closed;
  o_outcome := 'reopened';
end $$;

revoke execute on function core.claim_actor() from public;
revoke execute on function core.claim_for_update(text, text) from public;
revoke execute on function core.create_claim(text, text, text, timestamptz) from public;
revoke execute on function core.reply_claim(text, text, timestamptz) from public;
revoke execute on function core.reopen_claim(text, timestamptz) from public;
grant execute on function core.create_claim(text, text, text, timestamptz) to fastgo_app;
grant execute on function core.reply_claim(text, text, timestamptz) to fastgo_app;
grant execute on function core.reopen_claim(text, timestamptz) to fastgo_app;
grant create on schema core to fastgo_claim_writer;
alter function core.claim_actor() owner to fastgo_claim_writer;
alter function core.claim_for_update(text, text) owner to fastgo_claim_writer;
alter function core.create_claim(text, text, text, timestamptz) owner to fastgo_claim_writer;
alter function core.reply_claim(text, text, timestamptz) owner to fastgo_claim_writer;
alter function core.reopen_claim(text, timestamptz) owner to fastgo_claim_writer;
revoke create on schema core from fastgo_claim_writer;

-- ---- B3: close_account reads the person's unresolved claims ------------------------------------------------------------------
grant select (opened_by, status) on core.tickets to fastgo_account_eraser;
create policy eraser_select on core.tickets for select to fastgo_account_eraser using (opened_by = core.app_user_id());

-- 0029, line for line, with the open-claim check after the amount due. Owned by fastgo_account_eraser: drop and create, rights given back.
drop function core.close_account();
create function core.close_account() returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_status text;
  v_phone text;
  v_at timestamptz := now();
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- B1: the account row first, FOR UPDATE. Every writer takes it FOR SHARE before its own rows, so the order of locks is the same everywhere.
  -- No lock_timeout or statement_timeout yet (PROVISIONAL): a stuck writer holds the close. Follow-up #139.
  select a.role, a.status, a.phone_e164 into v_role, v_status, v_phone from core.accounts a where a.id = v_actor for update;
  if not found or v_role not in ('individual', 'merchant') then
    raise exception 'forbidden: not a customer account' using errcode = 'insufficient_privilege';
  end if;
  if v_status = 'closed' then return 'alreadyClosed'; end if;

  -- Q1, Q2, M1: an order the person owns, or created, that is not in a final state. The list is that of packages/domain FINAL_ORDER_STATES
  -- (as in 0012 cancel_order); the tests compare it with the domain list and with the status CHECK of 0004.
  if exists (select 1 from core.orders o
              where (o.created_by = v_actor or o.owner_account_id = v_actor)
                and o.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled')) then
    return 'activeOrder';
  end if;
  -- GH-182 (R105, R605): the amount the person owes blocks the close, after the active orders and before the first write. Today the
  -- amount due is only the return balance (no invoices yet, R601 waits for the accountant); core.amount_due is the one reader (RV-15).
  if core.amount_due(v_actor) > 0 then return 'amountDue'; end if;
  -- GH-24 B3 (lead's ruling, PROVISIONAL until G-26): a claim this person opened that is not resolved blocks the close, like an active order.
  -- A resolved one does not. The messages are kept after the close (business data, G-26 "le reste gardé").
  if exists (select 1 from core.tickets t where t.opened_by = v_actor and t.status in ('open', 'to_complete')) then
    return 'openClaim';
  end if;

  -- S3: before the phone is nulled. A row the worker holds is skipped.
  if v_phone is not null then
    delete from core.outbox where id in (
      select ob.id from core.outbox ob
       where ob.topic = 'sms.code' and ob.processed_at is null and ob.payload ->> 'phone' = v_phone
         for update skip locked);
  end if;
  delete from core.idempotency_keys where account_id = v_actor::text;

  -- Q3: the person's own orders keep everything except the delivery instructions.
  update core.orders set delivery_instructions = '' where owner_account_id = v_actor and delivery_instructions <> '';

  -- S1: the saved rows that no order uses (also the ones "deleted" from the book, which only carry archived_at). A recipient used by an
  -- order, and an address used by an order (as its pickup address or as the address of its recipient), stay (Q1).
  update core.recipients r
     set name = null, phone_e164 = null, archived_at = coalesce(r.archived_at, v_at), erased_at = v_at
   where r.owner_account_id = v_actor and r.erased_at is null
     and not exists (select 1 from core.orders o where o.recipient_id = r.id);
  update core.addresses a
     set label = null, line = null, landmark = '', location = null, archived_at = coalesce(a.archived_at, v_at), erased_at = v_at
   where a.owner_account_id = v_actor and a.erased_at is null
     and not exists (select 1 from core.orders o where o.pickup_address_id = a.id)
     and not exists (select 1 from core.recipients r join core.orders o on o.recipient_id = r.id where r.address_id = a.id);

  update core.accounts
     set full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null,
         status = 'closed', closed_at = v_at, sessions_valid_from = v_at, updated_at = v_at
   where id = v_actor;
  return 'closed';
end $$;


revoke execute on function core.close_account() from public;
grant execute on function core.close_account() to fastgo_app;
grant create on schema core to fastgo_account_eraser;
alter function core.close_account() owner to fastgo_account_eraser;
revoke create on schema core from fastgo_account_eraser;
