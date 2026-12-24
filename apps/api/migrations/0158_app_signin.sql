-- APP-01: the Android client app signs in with a proved phone (POST /v1/app/sessions, purpose `appSignIn`).
--
-- app_customer_account, owned by fastgo_account_writer like the light-account ones (0034), EXECUTE for the app only. It is called only after the
-- proof of the phone is spent. An active `individual` of the phone is signed in ('ok'); any other account of the phone is
-- 'notCustomer' and nothing changes (PROVISIONAL: the app is for private customers); no account makes a light one ('created'), as a
-- guest order does, but with no name and with the terms time: the website sign-up can claim it, Google can join it.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- What 0034, 0042 and 0103 did not grant: the two times this function reads and fills, and the terms time of a new account.
grant select (phone_verified_at, terms_accepted_at), insert (terms_accepted_at), update (phone_verified_at, terms_accepted_at)
  on core.accounts to fastgo_account_writer;

create function core.app_customer_account(p_phone text, p_locale text, p_at timestamptz)
  returns table (id uuid, state text)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_customer boolean;
begin
  if p_phone is null or p_at is null then
    raise exception 'a phone and a time are required' using errcode = 'not_null_violation';
  end if;
  for i in 1..2 loop
    select a.id, (a.role = 'individual' and a.status = 'active') into v_id, v_customer
      from core.accounts a where a.phone_e164 = p_phone for update;
    if found then
      if not v_customer then
        return query select null::uuid, 'notCustomer'::text;
        return;
      end if;
      update core.accounts a
         set phone_verified_at = coalesce(a.phone_verified_at, p_at), terms_accepted_at = coalesce(a.terms_accepted_at, p_at),
             updated_at = p_at
       where a.id = v_id and (a.phone_verified_at is null or a.terms_accepted_at is null);
      return query select v_id, 'ok'::text;
      return;
    end if;
    begin
      insert into core.accounts (kind, role, phone_e164, phone_verified_at, terms_accepted_at, locale)
        values ('customer', 'individual', p_phone, p_at, p_at, coalesce(p_locale, 'fr'))
        returning core.accounts.id into v_id;
      return query select v_id, 'created'::text;
      return;
    exception when unique_violation then
      -- another call made it between the read and the insert: read it again (once)
      null;
    end;
  end loop;
  raise exception 'app account race not settled' using errcode = 'serialization_failure';
end $$;

-- An account made above has no name, so its invoice would be issued to '-'. Its first order gives it the sender's name, whoever places
-- the order (the customer or an agent), only when the sender's phone is the account's own, and never over a name.
create function core.name_customer_from_order(p_account uuid, p_phone text, p_name text, p_at timestamptz)
  returns void
  language sql security definer set search_path = pg_catalog, core, pg_temp as $$
  update core.accounts a
     set full_name = btrim(p_name), updated_at = p_at
   where a.id = p_account and a.phone_e164 = p_phone and a.role = 'individual' and a.status = 'active'
     and coalesce(btrim(a.full_name), '') = '' and btrim(p_name) <> ''
$$;

revoke all on function core.app_customer_account(text, text, timestamptz) from public;
grant execute on function core.app_customer_account(text, text, timestamptz) to fastgo_app;
revoke all on function core.name_customer_from_order(uuid, text, text, timestamptz) from public;
grant execute on function core.name_customer_from_order(uuid, text, text, timestamptz) to fastgo_app;
grant create on schema core to fastgo_account_writer;
alter function core.app_customer_account(text, text, timestamptz) owner to fastgo_account_writer;
alter function core.name_customer_from_order(uuid, text, text, timestamptz) owner to fastgo_account_writer;
revoke create on schema core from fastgo_account_writer;
