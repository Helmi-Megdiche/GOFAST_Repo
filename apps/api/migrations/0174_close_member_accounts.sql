-- R105, PRO-01 (Helmi, 25 Dec 2026), one section per item: QA7 (the company's orders and invoices keep its last active member) and QH2 (an admin
-- closes the account of a person removed from a company). Each replaced function is its newest body, changed only for this.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_account_eraser', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_eraser: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- QA7: the last active member of a company ----------------------------------------------------------------------------------------------
-- PROVISIONAL (cahier silent): "another active member" is one who can sign in, so an active account with a password or Google. A person invited
-- who never signed in does not count: else the only one able to sign in would leave a running order or an unpaid invoice to nobody. It also
-- decides the #416 claim check. The body of 0169, with that condition; owner and grants stay.
grant create on schema core to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);
create or replace function core.sole_member_companies() returns setof uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.company_id from core.company_members m
   where m.account_id = core.app_user_id() and m.removed_at is null
     and not exists (select 1 from core.company_members o join core.accounts a on a.id = o.account_id
                      where o.company_id = m.company_id and o.account_id <> m.account_id and o.removed_at is null and a.status = 'active'
                        and (a.password_hash is not null or a.google_sub is not null))
$$;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer;

-- "Block for both": while any order of the company is not final (also one another member created) or an invoice of the company is not fully
-- paid, its last active member does not close. With another active member left, nothing changes. The eraser already reads those orders
-- (0169) and these columns of the invoices (0067).
create policy eraser_select_company on gestion.invoices for select to fastgo_account_eraser
  using (company_id in (select core.sole_member_companies()));

grant create on schema core to fastgo_account_eraser;
select set_config('role', 'fastgo_account_eraser', true);

-- The body of 0169, with the company's orders in the active-order check and its invoices in the amount-due check.
create or replace function core.close_account() returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_status text;
  v_phone text;
  v_at timestamptz := now();
  v_last_admin boolean;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- MER6: the company's team lock BEFORE the account row (the one lock order of the team writers above).
  v_last_admin := core.team_close_lock();
  -- B1: the account row first of the person's rows, FOR UPDATE. Every writer takes it FOR SHARE before its own rows, so the order of locks is the same everywhere.
  -- No lock_timeout or statement_timeout yet (PROVISIONAL): a stuck writer holds the close. Follow-up #139.
  select a.role, a.status, a.phone_e164 into v_role, v_status, v_phone from core.accounts a where a.id = v_actor for update;
  if not found or v_role not in ('individual', 'merchant') then
    raise exception 'forbidden: not a customer account' using errcode = 'insufficient_privilege';
  end if;
  if v_status = 'closed' then return 'alreadyClosed'; end if;

  -- Q1, Q2, M1: an order the person owns, or created, that is not in a final state. The list is that of packages/domain FINAL_ORDER_STATES
  -- (as in 0012 cancel_order); the tests compare it with the domain list and with the status CHECK of 0004.
  if exists (select 1 from core.orders o
              where (o.created_by = v_actor or o.owner_account_id = v_actor
                     or o.owner_company_id in (select core.sole_member_companies()))
                and o.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled')) then
    return 'activeOrder';
  end if;
  -- GH-182 (R105, R605): the amount the person owes blocks the close, after the active orders and before the first write. Today the
  -- amount due is only the return balance (no invoices yet, R601 waits for the accountant); core.amount_due is the one reader (RV-15).
  -- QA7: the last active member answers for the company: an invoice not fully paid, due or not yet due.
  if core.amount_due(v_actor) > 0
     or exists (select 1 from gestion.invoices i
                 where i.due_millimes > 0 and i.company_id in (select core.sole_member_companies())) then
    return 'amountDue';
  end if;
  -- GH-24 B3 (lead's ruling, PROVISIONAL until G-26): a claim this person opened that is not resolved blocks the close, like an active order.
  -- A resolved one does not. The messages are kept after the close (business data, G-26 "le reste gardé").
  if exists (select 1 from core.tickets t
              where t.status in ('open', 'to_complete')
                and (t.opened_by = v_actor
                     or (t.category <> 'contact' and exists (select 1 from core.orders o
                                  where o.id = t.order_id
                                    and (o.owner_account_id = v_actor
                                         or o.owner_company_id in (select core.sole_member_companies())))))) then
    return 'openClaim';
  end if;
  -- MER6 (PRO-01, EX12): the last admin of a company that still has other members names another one or removes them first.
  if v_last_admin then return 'lastAdmin'; end if;

  -- S3: before the phone is nulled. A row the worker holds is skipped.
  if v_phone is not null then
    delete from core.outbox where id in (
      select ob.id from core.outbox ob
       where ob.topic = 'sms.code' and ob.processed_at is null and ob.payload ->> 'phone' = v_phone
         for update skip locked);
  end if;
  delete from core.idempotency_keys where account_id = v_actor::text;
  -- MER6: the answer of the invite that created this person belongs to the company's admin and leaves with its 24 h expiry (RV-18, #387).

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

-- For core.close_former_member (below): the rules and the erasure of R105 are written once, here.
grant execute on function core.close_account() to fastgo_account_writer;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_eraser;

-- ---- QH2: an admin closes the account of a person removed from a company -------------------------------------------------------------------
-- A removed person cannot sign in to close it: they ask GOFAST. This also covers a person invited, never signed in, whose phone was proved
-- for a phone order (0171), whom core.remove_member keeps.
grant create on schema core to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

-- 'closed', or the outcome of core.close_account that held it back ('activeOrder', 'amountDue', 'openClaim'), with nothing written.
-- Errors the API maps: 42501 not an admin, P0002 never a member of the company, 55000 + hint stillMember or closed.
create function core.close_former_member(p_company uuid, p_account uuid) returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_company uuid;
  v_setting text;
  v_status text;
  v_outcome text;
begin
  perform 1 from core.accounts a where a.id = v_actor and a.status = 'active' and a.role = 'admin' for share;
  if not found then raise exception 'forbidden: not allowed to close an account' using errcode = 'insufficient_privilege'; end if;
  if p_company is null or p_account is null then
    raise exception 'the company and the person are required' using errcode = 'null_value_not_allowed';
  end if;

  -- The one lock order of the team (0076): the team locks, in id order, before any row of the person.
  for v_company in select m.company_id from core.company_members m where m.account_id = p_account order by m.company_id loop
    perform pg_advisory_xact_lock(hashtextextended('team:' || v_company::text, 0));
  end loop;
  if not exists (select 1 from core.company_members m where m.company_id = p_company and m.account_id = p_account) then
    raise exception 'member not found' using errcode = 'no_data_found';
  end if;
  if exists (select 1 from core.company_members m where m.account_id = p_account and m.removed_at is null) then
    raise exception 'still a member' using errcode = '55000', detail = 'account_id', hint = 'stillMember';
  end if;
  select a.status into v_status from core.accounts a where a.id = p_account;
  if v_status = 'closed' then raise exception 'closed' using errcode = '55000', detail = 'account_id', hint = 'closed'; end if;

  -- core.close_account() closes "the signed-in person" and takes no parameter, so that the app can only ever close its own session's account.
  -- So that its checks and its erasure stay written once, this definer, after its own checks, signs the person in for that one call (local to
  -- the transaction) and signs the admin back in. It reads nothing else from the session: the eraser's policies and the triggers of
  -- core.accounts go by app.user_id (or by no setting at all).
  perform set_config('app.user_id', p_account::text, true);
  v_outcome := core.close_account();
  perform set_config('app.user_id', v_actor::text, true);

  if v_outcome in ('activeOrder', 'amountDue', 'openClaim') then return v_outcome; end if;
  if v_outcome = 'alreadyClosed' then raise exception 'closed' using errcode = '55000', detail = 'account_id', hint = 'closed'; end if;
  if v_outcome is distinct from 'closed' then raise exception 'unexpected outcome of close_account: %', v_outcome; end if;

  -- The stored answer of the company's invite holds the name and the phone (RV-18); the policies of 0076 want the company of the setting.
  v_setting := coalesce(current_setting('app.company_id', true), '');
  perform set_config('app.company_id', p_company::text, true);
  delete from core.idempotency_keys where account_id = p_company::text and body ->> 'account_id' = p_account::text;
  perform set_config('app.company_id', v_setting, true);

  -- dated by the database, as the other audit lines of this role (it has no right to set `at`)
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'admin', 'customer.member_account_closed', 'account', p_account::text,
            jsonb_build_object('company_id', p_company));
  return 'closed';
end $$;
revoke execute on function core.close_former_member(uuid, uuid) from public;
grant execute on function core.close_former_member(uuid, uuid) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer;
