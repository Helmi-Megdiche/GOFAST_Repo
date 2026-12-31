-- SEC1 (R102): a share of the day's SMS (0205) for the codes asked without an account. PROVISIONAL (cahier silent): the share
-- itself is in provisional.ts (`smsOwnShare`, `smsReserve`).
--
-- * `newPhoneCode`, and `callerCode` when an agent asks for a caller (BO-04): new kinds in the count of the sends, beside `code`.
-- * `core.phone_has_account`: how the worker tells them from `code` where the purpose does not say. Yes or no, for the worker only.
-- * `accountCodesHeld` joins the alert kinds (the list of 0202, one more): codes to accounts are held. `core.sms_held_alert` (0195) writes it for
--   one more reason, `accountCodes`: one alert a day of its own, whatever the reason `quota` has already told.

alter table core.sms_sends drop constraint sms_sends_kind;
alter table core.sms_sends add constraint sms_sends_kind check (kind in ('code', 'newPhoneCode', 'callerCode', 'notice', 'campaign'));

create function core.phone_has_account(p_phone text) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select exists (select 1 from core.accounts a where a.phone_e164 = p_phone)
$$;
revoke all on function core.phone_has_account(text) from public;
grant execute on function core.phone_has_account(text) to fastgo_worker;
grant create on schema core to fastgo_account_writer;
alter function core.phone_has_account(text) owner to fastgo_account_writer;
revoke create on schema core from fastgo_account_writer;

alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting', 'noDriverFound',
         'claimAnswerLate', 'vehiclePaperEnding', 'driverUnavailable', 'emailsHeld', 'ttnLookupRefused', 'smsHeld', 'parcelsToRecover', 'pickupToCheck',
         'accountCodesHeld'));
drop policy order_writer_insert on gestion.staff_alerts;
create policy order_writer_insert on gestion.staff_alerts for insert to fastgo_order_writer
  with check (kind in ('emailsHeld', 'smsHeld', 'accountCodesHeld'));

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);
create or replace function core.sms_held_alert(p_reason text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if p_at is null or p_reason is null or p_reason not in ('quota', 'accountCodes', 'refused', 'down') then
    raise exception 'the reason or the time is missing' using errcode = 'invalid_parameter_value';
  end if;
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, details, dedupe_key, created_at)
  values (case when p_reason = 'accountCodes' then 'accountCodesHeld' else 'smsHeld' end, 'R904', 'operations', 'sms', jsonb_build_object('reason', p_reason),
          'sms:held:' || p_reason || ':' || to_char(p_at at time zone 'Africa/Tunis', 'YYYY-MM-DD'), p_at)
  on conflict do nothing;
end $$;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
