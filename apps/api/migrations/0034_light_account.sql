-- #181 (CMD-03, R101, R102): the light account of a guest order. No new status and no new column: a light account is an
-- active `individual` with no password and no Google id. Four definers (the phone's state, the light account of an order, the
-- claim at sign-up, the owner of a guest scope), owned by the NEW NOLOGIN role fastgo_account_writer (RV-21, review S2 of #181:
-- not fastgo_public_reader, which owns the definers of the public routes and must not gain writes), search_path pinned, EXECUTE
-- for the app only. The app still has no INSERT on accounts.
-- Number: written as 0019, renumbered 0034 on 15 Dec (rule of the supervisor: above the highest on main, 0032; 0033 is reserved by
-- api/GH-205-driver-missions). It may be renumbered again at merge if main moves first. This file depends only on 0001-0006 and
-- 0029 (core.return_balance, core.return_charges), so a renumber changes nothing else. It does NOT redefine core.close_account:
-- main's latest version (0031) stays.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- fastgo_account_writer: what the four definers need, and nothing more ---------------------------------------------------------
grant usage on schema core to fastgo_account_writer;
-- accounts: read the columns that say "light" (the hash and the Google id only to test them against NULL) and the three the claim's UPDATE reads
-- in its expressions (e-mail and locale for coalesce, sessions_valid_from for greatest); insert a light account only;
-- update only the columns of the claim (never role, status, phone or the Google id) and lock the row.
grant select (id, role, status, phone_e164, password_hash, google_sub, email, locale, sessions_valid_from) on core.accounts to fastgo_account_writer;
grant insert (kind, role, full_name, phone_e164, phone_verified_at, locale) on core.accounts to fastgo_account_writer;
grant update (password_hash, full_name, email, locale, updated_at, sessions_valid_from) on core.accounts to fastgo_account_writer;
create policy account_writer_select on core.accounts for select to fastgo_account_writer using (true);
create policy account_writer_insert on core.accounts for insert to fastgo_account_writer
  with check (kind = 'customer' and role = 'individual' and status = 'active' and password_hash is null and google_sub is null);
-- `using (true)`: the row of a full account must stay lockable (FOR UPDATE) so the race with a sign-up is settled; the check keeps
-- an updated row an active individual, and the column grant above keeps everything else out of reach.
create policy account_writer_update on core.accounts for update to fastgo_account_writer
  using (true) with check (role = 'individual' and status = 'active');
-- R202 (supervisor B1 of the plan): the owner of the order made under a guest scope. Only `guest:` scopes (a print of a phone proof only
-- its holder knows) are visible to this role, and only two columns.
grant select (idempotency_scope, owner_account_id) on core.orders to fastgo_account_writer;
create policy account_writer_guest on core.orders for select to fastgo_account_writer using (idempotency_scope like 'guest:%');
-- R605 (review B1): the return fees of a LIGHT account, read through the one reader of the balance (RV-15).
grant select (account_id, amount_millimes, settled_at) on core.return_charges to fastgo_account_writer;
create policy account_writer_select on core.return_charges for select to fastgo_account_writer
  using (exists (
    select 1 from core.accounts a
     where a.id = account_id and a.role = 'individual' and a.status = 'active' and a.password_hash is null and a.google_sub is null));
grant execute on function core.return_balance(uuid) to fastgo_account_writer;

-- ---- the definers --------------------------------------------------------------------------------------------------------------------

-- 'none', 'light' or 'full': what the order route needs to know about a phone, AFTER the right code (R101: nothing before the code tells
-- whether a phone has an account; the service calls this only once the proof is valid). For a light account, also its unpaid return
-- fees (R605): a light account that owes a fee cannot order in cash again by asking for a new code. NULL is refused, as in
-- light_account_for_order (a NULL phone would answer 'none').
create function core.order_phone_account(p_phone text) returns table (state text, return_balance bigint)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_light boolean;
begin
  if p_phone is null then
    raise exception 'a phone is required' using errcode = 'not_null_violation';
  end if;
  select a.id, (a.role = 'individual' and a.status = 'active' and a.password_hash is null and a.google_sub is null)
    into v_id, v_light from core.accounts a where a.phone_e164 = p_phone;
  if not found then
    return query select 'none'::text, 0::bigint;
  elsif v_light then
    return query select 'light'::text, core.return_balance(v_id);
  else
    return query select 'full'::text, 0::bigint;
  end if;
end $$;

-- The light account of this phone: the one that exists, or a new one. A phone with a full account is refused with the
-- constraint name accounts_phone_full (the service answers accountExists; it already checked with the function above,
-- so this only fires on a race). Two calls racing on a new phone give one account: the loser of the unique index reads
-- the winner's row. `created` says whether THIS call made it (R209: an order never confirms itself with its own proof).
create function core.light_account_for_order(p_phone text, p_name text, p_locale text, p_at timestamptz)
  returns table (id uuid, created boolean)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_light boolean;
begin
  if p_phone is null or p_at is null then
    raise exception 'a phone and a time are required' using errcode = 'not_null_violation';
  end if;
  for i in 1..2 loop
    select a.id as aid, (a.role = 'individual' and a.status = 'active' and a.password_hash is null and a.google_sub is null)
      into v_id, v_light from core.accounts a where a.phone_e164 = p_phone for update;
    if found then
      if not v_light then
        raise exception 'accountExists' using errcode = 'unique_violation', constraint = 'accounts_phone_full';
      end if;
      return query select v_id, false;
      return;
    end if;
    begin
      insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at, locale)
        values ('customer', 'individual', p_name, p_phone, p_at, coalesce(p_locale, 'fr'))
        returning core.accounts.id into v_id;
      return query select v_id, true;
      return;
    exception when unique_violation then
      -- another call created it between the read and the insert: read it again (once)
      null;
    end;
  end loop;
  raise exception 'light account race not settled' using errcode = 'serialization_failure';
end $$;

-- Sign-up with the phone of a light account (its own code, purpose signUp): the account becomes a full one, with its
-- orders. Returns null when the phone has no light account, so sign-up goes on as today (create_account, phoneTaken).
-- A hash is required (RV-23: a NULL hash would leave the account light and still open a session). The e-mail the person set
-- through PATCH /me is kept when sign-up gives none (review M1).
create function core.claim_light_account(p_phone text, p_name text, p_email text, p_hash text, p_locale text, p_at timestamptz)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare v_id uuid;
begin
  if p_hash is null then
    raise exception 'a password hash is required' using errcode = 'not_null_violation';
  end if;
  update core.accounts
     set password_hash = p_hash, full_name = p_name, email = coalesce(p_email, email), locale = coalesce(p_locale, locale), updated_at = p_at,
         sessions_valid_from = greatest(p_at, sessions_valid_from + interval '1 millisecond')
   where phone_e164 = p_phone and role = 'individual' and status = 'active' and password_hash is null and google_sub is null
  returning id into v_id;
  return v_id;
end $$;

-- R202 (supervisor B1 of the plan): the owner of the order made under a guest scope. A guest call has no actor, and RLS shows nothing
-- to nobody, so the retry of a guest order whose first answer was lost reads the owner here, then the order as that owner.
create function core.guest_order_owner(p_scope text) returns uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select o.owner_account_id from core.orders o where p_scope like 'guest:%' and o.idempotency_scope = p_scope
$$;

-- EXECUTE first, while the migrator still owns the functions (0005).
revoke all on function core.order_phone_account(text) from public;
revoke all on function core.guest_order_owner(text) from public;
revoke all on function core.light_account_for_order(text, text, text, timestamptz) from public;
revoke all on function core.claim_light_account(text, text, text, text, text, timestamptz) from public;
grant execute on function core.order_phone_account(text) to fastgo_app;
grant execute on function core.guest_order_owner(text) to fastgo_app;
grant execute on function core.light_account_for_order(text, text, text, timestamptz) to fastgo_app;
grant execute on function core.claim_light_account(text, text, text, text, text, timestamptz) to fastgo_app;
grant create on schema core to fastgo_account_writer;
alter function core.order_phone_account(text) owner to fastgo_account_writer;
alter function core.guest_order_owner(text) owner to fastgo_account_writer;
alter function core.light_account_for_order(text, text, text, timestamptz) owner to fastgo_account_writer;
alter function core.claim_light_account(text, text, text, text, text, timestamptz) owner to fastgo_account_writer;
revoke create on schema core from fastgo_account_writer;
