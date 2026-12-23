-- Terms time of the phone sign-up, and the checks and clock of the payments.
--
-- 1. ESP-01 R105, GH-214: the phone sign-up stores the time of the accepted terms (`core.mark_signed_up`), as the Google sign-up
--    and the claim of a light account do.

-- 1. The phone was proved and the terms accepted (R101, R105): one write, on a new account only.
grant update (terms_accepted_at) on core.accounts to fastgo_public_reader;

create function core.mark_signed_up(p_account uuid, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare v_count integer;
begin
  if p_account is null or p_at is null then
    raise exception 'account and time are required' using errcode = 'null_value_not_allowed';
  end if;
  update core.accounts
     set phone_verified_at = p_at, terms_accepted_at = p_at, updated_at = p_at
   where id = p_account and status = 'active' and phone_verified_at is null;
  get diagnostics v_count = row_count;
  return v_count = 1;
end $$;

revoke all on function core.mark_signed_up(uuid, timestamptz) from public;
grant execute on function core.mark_signed_up(uuid, timestamptz) to fastgo_app;
grant create on schema core to fastgo_public_reader;
alter function core.mark_signed_up(uuid, timestamptz) owner to fastgo_public_reader;
revoke create on schema core from fastgo_public_reader;
