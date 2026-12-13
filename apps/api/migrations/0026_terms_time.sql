-- GH-214 (follow-up of #212, Helmi 13 Dec): the phone sign-up stores when the terms were accepted, like the Google sign-up (0025).
-- Numbered 0026 (0017–0025 are reserved by open branches); renumbered at the merge if needed.
--
-- `createAccount` already requires `terms_accepted: true` (the contract). This definer writes the time on the new account, once: it
-- never moves an existing time (an account that accepted earlier keeps its first acceptance). Owned by `fastgo_public_reader`, like
-- `mark_phone_verified` (0006): the app writes no `terms_accepted_at` (RV-21).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

grant update (terms_accepted_at) on core.accounts to fastgo_public_reader;

create function core.mark_terms_accepted(p_account uuid, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_account is null or p_at is null then
    raise exception 'account and time are required' using errcode = 'null_value_not_allowed';
  end if;
  update core.accounts set terms_accepted_at = p_at where id = p_account and terms_accepted_at is null;
end $$;

revoke all on function core.mark_terms_accepted(uuid, timestamptz) from public;
grant execute on function core.mark_terms_accepted(uuid, timestamptz) to fastgo_app;

grant create on schema core to fastgo_public_reader;
alter function core.mark_terms_accepted(uuid, timestamptz) owner to fastgo_public_reader;
revoke create on schema core from fastgo_public_reader;
