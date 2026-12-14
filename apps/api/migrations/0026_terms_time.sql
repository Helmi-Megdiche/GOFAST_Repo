-- GH-214 (follow-up of #212, Helmi 13 Dec): the phone sign-up stores when the terms were accepted, like the Google sign-up (0025).
-- Numbered 0026 (0017–0025 are reserved by open branches); renumbered at the merge if needed.
--
-- `createAccount` already requires `terms_accepted: true` (the contract). `terms_accepted_at` is consent evidence (INPDP), so no
-- function writes it alone: `core.mark_signed_up` sets the phone verified time and the terms time in one statement, and only on an
-- account whose phone is not verified yet. It cannot record a consent on an existing, verified account, and it never moves a time.
-- Owned by `fastgo_public_reader`, like `mark_phone_verified` (0006), which stays for the order flow: the app writes no
-- `terms_accepted_at` (RV-21).
--
-- NULL `terms_accepted_at` means "signed up before 0026, time not recorded". Never backfill it with a guessed time.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

grant update (terms_accepted_at) on core.accounts to fastgo_public_reader;

create function core.mark_signed_up(p_account uuid, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare v_count integer;
begin
  if p_account is null or p_at is null then
    raise exception 'account and time are required' using errcode = 'null_value_not_allowed';
  end if;
  -- One statement: the terms time is written only by the call that verifies the phone (the where clause), and only if still NULL.
  update core.accounts
     set phone_verified_at = p_at, updated_at = p_at, terms_accepted_at = coalesce(terms_accepted_at, p_at)
   where id = p_account and status = 'active' and phone_verified_at is null;
  get diagnostics v_count = row_count;
  return v_count = 1;
end $$;

revoke all on function core.mark_signed_up(uuid, timestamptz) from public;
grant execute on function core.mark_signed_up(uuid, timestamptz) to fastgo_app;

grant create on schema core to fastgo_public_reader;
alter function core.mark_signed_up(uuid, timestamptz) owner to fastgo_public_reader;
revoke create on schema core from fastgo_public_reader;
