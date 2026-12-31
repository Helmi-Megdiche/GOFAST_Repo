-- SEC1 (R102): a share of the day's SMS (0205) for the codes of phones that have no account yet. PROVISIONAL (cahier silent): the share
-- itself is in provisional.ts (`smsOwnShare`).
--
-- * `newPhoneCode`: a new kind in the count of the sends, beside `code`.
-- * `core.phone_has_account`: how the worker tells the two apart. Yes or no, for the worker only.

alter table core.sms_sends drop constraint sms_sends_kind;
alter table core.sms_sends add constraint sms_sends_kind check (kind in ('code', 'newPhoneCode', 'notice', 'campaign'));

create function core.phone_has_account(p_phone text) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.accounts a where a.phone_e164 = p_phone)
$$;
revoke all on function core.phone_has_account(text) from public;
grant execute on function core.phone_has_account(text) to fastgo_worker;
grant create on schema core to fastgo_account_writer;
alter function core.phone_has_account(text) owner to fastgo_account_writer;
revoke create on schema core from fastgo_account_writer;
