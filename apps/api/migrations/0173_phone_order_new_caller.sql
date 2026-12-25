-- BO-04, CMD-03, R101, R102: an agent takes a phone order for a person with no account. The person gets an SMS code, reads it to the agent, and
-- the API then finds or makes the light account with a proved phone; POST /v1/orders with `customer_id` is unchanged (0041).
--
-- Two definers owned by fastgo_account_writer, EXECUTE for the app only. The STORED role of the caller is read (RV-19): Agent, Operations,
-- Admin (DR04), as core.find_customer (0039). The grants are those of 0034, 0076, 0095, 0103 and 0158, plus the new column below.
-- 0171 and 0172 belong to other work: the gap is intended.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- R209: the code a caller read to an agent is the proof of the order taken in that call, and an order never confirms itself with its own proof.
-- The API reads this mark: the first order of such an account, taken by phone, waits for an agent. Never set back: once an order
-- was made after the proof it has no effect.
alter table core.accounts add column phone_proved_to_staff boolean not null default false;
grant select (phone_proved_to_staff) on core.accounts to fastgo_app, fastgo_readonly;
grant insert (phone_proved_to_staff), update (phone_proved_to_staff) on core.accounts to fastgo_account_writer;

-- What the phone is, read before a code is sent: 'none', 'unverified', 'verified' or 'notCustomer' (staff, driver). Every call is written to the
-- audit log, sent or refused, as core.find_customer does (R805): the last four digits of the phone only (RV-18).
create function core.phone_order_phone_state(p_phone text) returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_id uuid;
  v_state text;
begin
  select a.role into v_role from core.accounts a
    where a.id = v_actor and a.status = 'active' and a.role in ('agent', 'operations', 'admin') for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select a.id, case
           when not (a.status = 'active' and a.kind in ('customer', 'merchant') and a.role in ('individual', 'merchant')) then 'notCustomer'
           when a.phone_verified_at is null then 'unverified'
           else 'verified'
         end into v_id, v_state
    from core.accounts a where a.phone_e164 = p_phone;
  v_state := coalesce(v_state, 'none');
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'customer.phoneCode', 'customer', v_id::text,
            jsonb_build_object('state', v_state, 'phone_tail', right(coalesce(p_phone, ''), 4)));
  return v_state;
end $$;

-- Called only after the code is spent. The CustomerLookup of the phone's account, now verified, or of a new light account (no password, no
-- name: the first order names it, 0158). NULL: a staff or driver account holds the phone, nothing changes. The audit row is written here, in
-- the same transaction, only when something changed, with no phone and no name (R805).
create function core.phone_order_caller(p_phone text, p_locale text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_found record;
  v_id uuid;
  v_kind text := 'customer';
  v_name text := '';
  v_action text;
begin
  select a.role into v_role from core.accounts a
   where a.id = v_actor and a.status = 'active' and a.role in ('agent', 'operations', 'admin') for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_phone is null or p_at is null then
    raise exception 'a phone and a time are required' using errcode = 'not_null_violation';
  end if;
  for i in 1..2 loop
    select a.id, a.kind, a.full_name, a.phone_verified_at,
           (a.status = 'active' and a.kind in ('customer', 'merchant') and a.role in ('individual', 'merchant')) as customer
      into v_found
      from core.accounts a where a.phone_e164 = p_phone for update;
    if found then
      if not v_found.customer then return null; end if;
      v_id := v_found.id;
      v_kind := v_found.kind;
      v_name := coalesce(v_found.full_name, '');
      if v_found.phone_verified_at is null then
        update core.accounts a set phone_verified_at = p_at, phone_proved_to_staff = true, updated_at = p_at where a.id = v_id;
        v_action := 'customer.phoneVerified';
      end if;
      exit;
    end if;
    begin
      insert into core.accounts (kind, role, phone_e164, phone_verified_at, phone_proved_to_staff, locale)
        values ('customer', 'individual', p_phone, p_at, true, coalesce(p_locale, 'fr'))
        returning core.accounts.id into v_id;
      v_action := 'account.createLight';
      exit;
    exception when unique_violation then
      -- another call made it between the read and the insert: read it again (once)
      null;
    end;
  end loop;
  if v_id is null then
    raise exception 'phone order account race not settled' using errcode = 'serialization_failure';
  end if;
  if v_action is not null then
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, v_role, v_action, 'account', v_id::text, '{}'::jsonb);
  end if;
  return jsonb_build_object('id', v_id, 'kind', v_kind, 'name', v_name, 'phone_verified', true);
end $$;

revoke all on function core.phone_order_phone_state(text) from public;
grant execute on function core.phone_order_phone_state(text) to fastgo_app;
revoke all on function core.phone_order_caller(text, text, timestamptz) from public;
grant execute on function core.phone_order_caller(text, text, timestamptz) to fastgo_app;
grant create on schema core to fastgo_account_writer;
alter function core.phone_order_phone_state(text) owner to fastgo_account_writer;
alter function core.phone_order_caller(text, text, timestamptz) owner to fastgo_account_writer;
revoke create on schema core from fastgo_account_writer;
