-- SEC4 (R101, R103, #213): an e-mail counts only once it is proved. 0103 already said so for Google; this says it for the sign-in and for the
-- "one e-mail, one client" of R101. An e-mail nobody proved is contact data: it signs nobody in, and several accounts may hold it. A staff or
-- driver e-mail is GOFAST's own and always counts as held (0103).
--
-- * `accounts_email_key` is unique over the proved and the staff e-mails only. A refusal therefore comes from the write that sets the proof (or
--   makes a staff account), never from a typed e-mail.
-- * `core.login_account` finds an account by a proved or staff e-mail only, and also gives the e-mail: the reset compares it with the new password.
-- * `core.release_unproved_email` may now release several rows: it locks them in id order, as its callers do.
-- * `core.has_password`: whether the signed-in person has a password, for the closing of an account (ESP-02). Never the hash.

drop index core.accounts_email_key;
create unique index accounts_email_key on core.accounts (lower(email))
  where email is not null and (email_verified_at is not null or kind = 'staff');
-- The typed ones are still looked up, by the release.
create index accounts_email_typed_idx on core.accounts (lower(email)) where email is not null;

grant create on schema core to fastgo_public_reader;
select set_config('role', 'fastgo_public_reader', true);

-- 0006, with the condition on the e-mail (that of core.google_account, 0103) and one more column.
drop function core.login_account(text, text);
create function core.login_account(p_phone text, p_email text)
  returns table (id uuid, role text, password_hash text, locale text, status text, company_id uuid,
                 valid_from text, email text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if (p_phone is null) = (p_email is null) then
    raise exception 'give exactly one of phone and e-mail' using errcode = 'invalid_parameter_value';
  end if;
  return query
    select a.id, a.role, a.password_hash, a.locale, a.status,
           (select m.company_id from core.company_members m where m.account_id = a.id
             order by m.created_at, m.company_id limit 1),
           extract(epoch from a.sessions_valid_from)::text, a.email
      from core.accounts a
     where (p_phone is not null and a.phone_e164 = p_phone)
        or (p_email is not null and lower(a.email) = lower(p_email) and (a.email_verified_at is not null or a.kind = 'staff'));
end $$;
revoke all on function core.login_account(text, text) from public;
grant execute on function core.login_account(text, text) to fastgo_app;

create function core.has_password() returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.password_hash is not null)
$$;
revoke all on function core.has_password() from public;
grant execute on function core.has_password() to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_public_reader;

grant create on schema core to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

-- 0103, with the rows locked in id order.
create or replace function core.release_unproved_email(p_email text, p_keep uuid, p_at timestamptz) returns void
  language sql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  with held as materialized (
    select a.id from core.accounts a
     where lower(a.email) = lower(p_email) and a.email_verified_at is null and a.kind in ('customer', 'merchant') and a.status = 'active'
       and a.id is distinct from p_keep
     order by a.id for update),
  released as (
    update core.accounts a set email = null, updated_at = p_at from held where a.id = held.id
    returning a.id)
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    select null, null, 'account.email.released', 'account', id::text, '{}'::jsonb from released
$$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer;
