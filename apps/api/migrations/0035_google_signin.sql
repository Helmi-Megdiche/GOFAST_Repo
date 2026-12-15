-- GH-212 (R103, T07): Google sign-in. Plan 7664720376, answers 7675323573, plan v2 7675669478.
-- Numbered 0025 at first, then 0030, now 0035 (above main 0032 and the open PRs #255 0033, #261 0034). May be renumbered again at merge.
--
-- * `core.accounts.terms_accepted_at`: when a new account accepted the terms (Helmi, 13 Dec). Filled by the Google sign-up here; the
--   phone sign-up fills it in #214.
-- * Three definers, owned by `fastgo_public_reader` like `create_account` and `login_account` (0005, 0006): the read by Google `sub`
--   or e-mail, the join of an existing account (R103, after the SMS code), and the creation of a new individual account (#189). The
--   app writes neither `google_sub` nor `terms_accepted_at` (RV-21). The API writes the audit rows, as for the other sign-ups.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

alter table core.accounts add column terms_accepted_at timestamptz;
grant select (terms_accepted_at) on core.accounts to fastgo_app;
grant select (terms_accepted_at) on core.accounts to fastgo_readonly;
-- The join sets google_sub on an existing account (the insert of a new one is covered by the table INSERT of 0005).
grant update (google_sub) on core.accounts to fastgo_public_reader;

-- The account a Google identity points to: by `sub` first (an account already joined), else by e-mail (R103: a known e-mail joins
-- after a code). Every role and status is answered: the API refuses staff, drivers (403) and closed accounts (401) itself. The phone
-- and the locale are for the SMS of the join code.
create function core.google_account(p_sub text, p_email text)
  returns table (id uuid, role text, status text, phone_e164 text, locale text, google_sub text, matched text)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  (select a.id, a.role, a.status, a.phone_e164, a.locale, a.google_sub, 'sub'::text
     from core.accounts a where p_sub is not null and a.google_sub = p_sub)
  union all
  (select a.id, a.role, a.status, a.phone_e164, a.locale, a.google_sub, 'email'::text
     from core.accounts a
    where p_email is not null and lower(a.email) = lower(p_email)
      and not exists (select 1 from core.accounts b where p_sub is not null and b.google_sub = p_sub))
  limit 1
$$;

-- R103: join an existing account to its Google identity, once the SMS code to its phone was right. Only an active individual or
-- merchant account whose e-mail is this one and that has no Google identity yet; anything else raises check_violation (the API has
-- read the same row just before, so this only happens on a race). A `sub` already on another account raises unique_violation.
create function core.link_google(p_account uuid, p_sub text, p_email text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_sub is null or p_email is null or p_at is null then
    raise exception 'sub, e-mail and time are required' using errcode = 'null_value_not_allowed';
  end if;
  update core.accounts set google_sub = p_sub, updated_at = p_at
   where id = p_account and google_sub is null and status = 'active' and role in ('individual', 'merchant')
     and email is not null and lower(email) = lower(p_email);
  if not found then
    raise exception 'this account cannot be joined to a Google identity' using errcode = 'check_violation';
  end if;
end $$;

-- R103, #189: a new Google account is always an individual one, with the phone verified by its check (`googlePhone`), the Google
-- e-mail and identity, and the time the terms were accepted. A taken phone, e-mail or identity raises unique_violation for the API
-- to turn into RULE_REFUSED, as `create_account` does.
create function core.create_google_account(p_full_name text, p_phone text, p_email text, p_sub text, p_locale text,
                                           p_at timestamptz)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid := gen_random_uuid();
begin
  if p_phone is null or p_sub is null or p_email is null or p_at is null then
    raise exception 'phone, e-mail, identity and time are required' using errcode = 'null_value_not_allowed';
  end if;
  insert into core.accounts (id, kind, role, full_name, phone_e164, email, google_sub, password_hash, locale, phone_verified_at,
                             terms_accepted_at)
    values (v_id, 'customer', 'individual', nullif(btrim(p_full_name), ''), p_phone, p_email, p_sub, null, p_locale, p_at, p_at);
  return v_id;
end $$;

revoke all on function core.google_account(text, text) from public;
revoke all on function core.link_google(uuid, text, text, timestamptz) from public;
revoke all on function core.create_google_account(text, text, text, text, text, timestamptz) from public;
grant execute on function core.google_account(text, text) to fastgo_app;
grant execute on function core.link_google(uuid, text, text, timestamptz) to fastgo_app;
grant execute on function core.create_google_account(text, text, text, text, text, timestamptz) to fastgo_app;

grant create on schema core to fastgo_public_reader;
alter function core.google_account(text, text) owner to fastgo_public_reader;
alter function core.link_google(uuid, text, text, timestamptz) owner to fastgo_public_reader;
alter function core.create_google_account(text, text, text, text, text, timestamptz) owner to fastgo_public_reader;
revoke create on schema core from fastgo_public_reader;
