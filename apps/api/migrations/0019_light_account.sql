-- #181 (CMD-03, R101, R102): the light account of a guest order. No new status and no new column: a light account is an
-- active `individual` with no password and no Google id. Three definers, owned by fastgo_public_reader like
-- core.create_account (0005), search_path pinned, EXECUTE for the app only. The app still has no INSERT on accounts.
-- Number: 0017 and 0018 are kept for #26 (26a, 26b); this one is renumbered before its PR if another merges first.

-- 'none', 'light' or 'full': what the order route needs to know about a phone, AFTER the right code (R101: nothing before
-- the code tells whether a phone has an account; the service calls this only once the proof is valid).
create function core.order_phone_account(p_phone text) returns text
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(
    (select case when a.role = 'individual' and a.status = 'active' and a.password_hash is null and a.google_sub is null
                 then 'light' else 'full' end
       from core.accounts a where a.phone_e164 = p_phone),
    'none')
$$;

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
create function core.claim_light_account(p_phone text, p_name text, p_email text, p_hash text, p_locale text, p_at timestamptz)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare v_id uuid;
begin
  update core.accounts
     set password_hash = p_hash, full_name = p_name, email = p_email, locale = coalesce(p_locale, locale), updated_at = p_at,
         sessions_valid_from = greatest(p_at, sessions_valid_from + interval '1 millisecond')
   where phone_e164 = p_phone and role = 'individual' and status = 'active' and password_hash is null and google_sub is null
  returning id into v_id;
  return v_id;
end $$;

-- The owner already updates the password columns (set_password, 0006); the claim also writes name, e-mail and locale.
grant update (full_name, email, locale) on core.accounts to fastgo_public_reader;

-- EXECUTE first, while the migrator still owns the functions (0005).
revoke all on function core.order_phone_account(text) from public;
-- R202 (supervisor B1): the owner of the order made under a guest scope. A guest call has no actor, and RLS shows nothing
-- to nobody, so the retry of a guest order whose first answer was lost reads the owner here, then the order as that
-- owner. Only `guest:` scopes (a print of a phone proof only its holder knows); the answer is an account id, nothing else.
grant select (idempotency_scope, owner_account_id) on core.orders to fastgo_public_reader;
create function core.guest_order_owner(p_scope text) returns uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select o.owner_account_id from core.orders o where p_scope like 'guest:%' and o.idempotency_scope = p_scope
$$;

revoke all on function core.guest_order_owner(text) from public;
revoke all on function core.light_account_for_order(text, text, text, timestamptz) from public;
revoke all on function core.claim_light_account(text, text, text, text, text, timestamptz) from public;
grant execute on function core.order_phone_account(text) to fastgo_app;
grant execute on function core.guest_order_owner(text) to fastgo_app;
grant execute on function core.light_account_for_order(text, text, text, timestamptz) to fastgo_app;
grant execute on function core.claim_light_account(text, text, text, text, text, timestamptz) to fastgo_app;
grant create on schema core to fastgo_public_reader;
alter function core.order_phone_account(text) owner to fastgo_public_reader;
alter function core.guest_order_owner(text) owner to fastgo_public_reader;
alter function core.light_account_for_order(text, text, text, timestamptz) owner to fastgo_public_reader;
alter function core.claim_light_account(text, text, text, text, text, timestamptz) owner to fastgo_public_reader;
revoke create on schema core from fastgo_public_reader;
