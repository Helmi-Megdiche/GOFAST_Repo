-- CLX3 (ESP-01, R101, R103, #213): the e-mail of an account counts only once a code sent to it was typed back (`email_verified_at`).
--
-- * An e-mail nobody proved never blocks the person who proves it: a Google sign-up or a right e-mail code takes it from the account that only
--   typed it (`core.release_unproved_email`), and that account keeps everything else. R101 (one e-mail, one client) stays in the unique index.
-- * An e-mail nobody proved never triggers the R103 join (`core.google_account`, `core.link_google`).
-- * A staff or driver e-mail is GOFAST's own (ADM5): it always counts as held, whatever this column says, so Google still refuses it (R103).
-- * The app no longer writes `email` itself (RV-21): only definers do, after a proof or at sign-up.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

alter table core.accounts add column email_verified_at timestamptz;

-- Backfill: Google proved the e-mail of every joined account (a join needs the same e-mail, and nothing changes it afterwards). Every other
-- stored e-mail was only typed.
alter table core.accounts no force row level security;
update core.accounts set email_verified_at = coalesce(terms_accepted_at, updated_at)
 where google_sub is not null and email is not null;
alter table core.accounts force row level security;

alter table core.accounts add constraint accounts_email_proof check (email_verified_at is null or email is not null);

-- The proof belongs to one address: whoever changes the e-mail (a sign-up on a light account, staff, a closing) drops it. A definer that has a
-- proof of the new address sets `email_verified_at` in a second UPDATE, which does not name `email` and so does not fire this.
create function core.accounts_drop_email_proof() returns trigger
  language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if lower(new.email) is distinct from lower(old.email) then new.email_verified_at := null; end if;
  return new;
end $$;
revoke all on function core.accounts_drop_email_proof() from public;
create trigger accounts_drop_email_proof before update of email on core.accounts
  for each row execute function core.accounts_drop_email_proof();

revoke update (email) on core.accounts from fastgo_app;
grant select (email_verified_at) on core.accounts to fastgo_app, fastgo_readonly, fastgo_public_reader;
grant select (email_verified_at, kind), update (email_verified_at) on core.accounts to fastgo_account_writer;

-- ORed with the policies of 0034, 0076 and 0095: the e-mail of an active customer or merchant. The column grants keep the rest out of reach of
-- the app, and only definers use this role.
create policy email_proof_update on core.accounts for update to fastgo_account_writer
  using (kind in ('customer', 'merchant') and status = 'active')
  with check (kind in ('customer', 'merchant') and status = 'active');

grant create on schema core to fastgo_account_writer;
set local role fastgo_account_writer;

-- Internal: called only by definers that hold a proof of p_email. Takes the e-mail from an account that never proved it, and says so in the
-- audit log (no address in it). A proved e-mail, a staff one and p_keep are left alone: the unique index then refuses the caller.
create function core.release_unproved_email(p_email text, p_keep uuid, p_at timestamptz) returns void
  language sql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  with released as (
    update core.accounts set email = null, updated_at = p_at
     where lower(email) = lower(p_email) and email_verified_at is null and kind in ('customer', 'merchant') and status = 'active'
       and id is distinct from p_keep
    returning id)
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    select null, null, 'account.email.released', 'account', id::text, '{}'::jsonb from released
$$;
revoke all on function core.release_unproved_email(text, uuid, timestamptz) from public;
grant execute on function core.release_unproved_email(text, uuid, timestamptz) to fastgo_public_reader;

-- The signed-in customer or merchant proved p_email with its code. An e-mail another account proved (or a staff one) raises unique_violation,
-- which the API turns into emailTaken: said only here, after the right code. Closed account, staff or no session: 42501.
create function core.set_verified_email(p_email text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  a record;
begin
  if p_email is null or p_at is null then
    raise exception 'e-mail and time are required' using errcode = 'null_value_not_allowed';
  end if;
  -- both rows in id order: two persons who prove each other's typed e-mail at once wait for each other, with no deadlock
  perform 1 from core.accounts k
   where (k.id = v_actor or lower(k.email) = lower(p_email)) and k.kind in ('customer', 'merchant') and k.status = 'active'
   order by k.id for update;
  select k.role, k.email, k.email_verified_at into a from core.accounts k
   where k.id = v_actor and k.status = 'active' and k.role in ('individual', 'merchant') for update;
  if not found then
    raise exception 'forbidden: not allowed to set this e-mail' using errcode = 'insufficient_privilege';
  end if;
  if a.email_verified_at is not null and lower(a.email) = lower(p_email) then return; end if;
  for i in 1..2 loop
    begin
      perform core.release_unproved_email(p_email, v_actor, p_at);
      update core.accounts set email = p_email, updated_at = p_at where id = v_actor;
      exit;
    exception when unique_violation then
      -- an account that only typed this e-mail was committed in between: released on the second turn; anything else is refused
      if i = 2 then raise; end if;
    end;
  end loop;
  update core.accounts set email_verified_at = p_at where id = v_actor;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, a.role, 'account.email.verified', 'account', v_actor::text, jsonb_build_object('changed', a.email is not null));
end $$;
revoke all on function core.set_verified_email(text, timestamptz) from public;
grant execute on function core.set_verified_email(text, timestamptz) to fastgo_app;

-- For the worker: a code is not sent for an account closed since (R105); the row is then emptied.
create function core.account_is_active(p_account uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.accounts a where a.id = p_account and a.status = 'active')
$$;
revoke all on function core.account_is_active(uuid) from public;
grant execute on function core.account_is_active(uuid) to fastgo_worker;

-- 0095, with the e-mail proved by Google.
create or replace function core.claim_light_account_google(p_phone text, p_name text, p_email text, p_sub text, p_locale text,
                                                           p_at timestamptz)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare v_id uuid;
begin
  if p_phone is null or p_sub is null or p_email is null or p_at is null then
    raise exception 'phone, e-mail, identity and time are required' using errcode = 'null_value_not_allowed';
  end if;
  -- both rows in id order, as set_verified_email: no deadlock with a person who proves this account's typed e-mail at once
  perform 1 from core.accounts a
   where (a.phone_e164 = p_phone or lower(a.email) = lower(p_email)) and a.kind in ('customer', 'merchant') and a.status = 'active'
   order by a.id for update;
  select a.id into v_id from core.accounts a
   where a.phone_e164 = p_phone and a.role = 'individual' and a.status = 'active' and a.password_hash is null and a.google_sub is null
     for update;
  if not found then return null; end if;
  for i in 1..2 loop
    begin
      perform core.release_unproved_email(p_email, v_id, p_at);
      update core.accounts
         set full_name = nullif(btrim(p_name), ''), email = p_email, google_sub = p_sub, locale = coalesce(p_locale, locale),
             terms_accepted_at = p_at, updated_at = p_at, phone_verified_at = coalesce(phone_verified_at, p_at),
             sessions_valid_from = greatest(p_at, sessions_valid_from + interval '1 millisecond')
       where id = v_id;
      exit;
    exception when unique_violation then
      -- an account that only typed this e-mail was committed in between: released on the second turn; anything else is refused
      if i = 2 then raise; end if;
    end;
  end loop;
  update core.accounts set email_verified_at = p_at where id = v_id;
  return v_id;
end $$;

reset role;
revoke create on schema core from fastgo_account_writer;

grant create on schema core to fastgo_public_reader;
set local role fastgo_public_reader;

-- 0042, but a typed e-mail that nobody proved matches nothing.
create or replace function core.google_account(p_sub text, p_email text)
  returns table (id uuid, role text, status text, phone_e164 text, locale text, google_sub text, matched text)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  (select a.id, a.role, a.status, a.phone_e164, a.locale, a.google_sub, 'sub'::text
     from core.accounts a where p_sub is not null and a.google_sub = p_sub)
  union all
  (select a.id, a.role, a.status, a.phone_e164, a.locale, a.google_sub, 'email'::text
     from core.accounts a
    where p_email is not null and lower(a.email) = lower(p_email) and (a.email_verified_at is not null or a.kind = 'staff')
      and not exists (select 1 from core.accounts b where p_sub is not null and b.google_sub = p_sub))
  limit 1
$$;

-- 0095, but only a proved e-mail joins.
create or replace function core.link_google(p_account uuid, p_phone text, p_sub text, p_email text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_phone is null or p_sub is null or p_email is null or p_at is null then
    raise exception 'phone, sub, e-mail and time are required' using errcode = 'null_value_not_allowed';
  end if;
  update core.accounts set google_sub = p_sub, updated_at = p_at, phone_verified_at = coalesce(phone_verified_at, p_at)
   where id = p_account and phone_e164 = p_phone and google_sub is null and status = 'active' and role in ('individual', 'merchant')
     and email is not null and lower(email) = lower(p_email) and email_verified_at is not null;
  if not found then
    raise exception 'this account cannot be joined to a Google identity' using errcode = 'check_violation';
  end if;
end $$;

-- 0042, but the e-mail is proved by Google, and an account that only typed it gives it up.
create or replace function core.create_google_account(p_full_name text, p_phone text, p_email text, p_sub text, p_locale text,
                                                      p_at timestamptz)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid := gen_random_uuid();
begin
  if p_phone is null or p_sub is null or p_email is null or p_at is null then
    raise exception 'phone, e-mail, identity and time are required' using errcode = 'null_value_not_allowed';
  end if;
  for i in 1..2 loop
    begin
      perform core.release_unproved_email(p_email, null, p_at);
      insert into core.accounts (id, kind, role, full_name, phone_e164, email, email_verified_at, google_sub, password_hash, locale,
                                 phone_verified_at, terms_accepted_at)
        values (v_id, 'customer', 'individual', nullif(btrim(p_full_name), ''), p_phone, p_email, p_at, p_sub, null, p_locale, p_at, p_at);
      exit;
    exception when unique_violation then
      -- an account that only typed this e-mail was committed in between: released on the second turn; anything else is refused
      if i = 2 then raise; end if;
    end;
  end loop;
  return v_id;
end $$;

reset role;
revoke create on schema core from fastgo_public_reader;
