-- Terms time of the phone sign-up, and the checks and clock of the payments.
--
-- 1. ESP-01 R105, GH-214: the phone sign-up stores the time of the accepted terms (`core.mark_signed_up`), as the Google sign-up
--    and the claim of a light account do.
-- 2. R605 R608, GH-358: the checks of a canceled payment, and the API clock on a driver's correction (RV-08).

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

-- 2. R605 R608, GH-358: a cancel says who (or is the platform's cancel of a cash payment) and is never dated before the entry.
--    Both writers of canceled_at write greatest(<time>, entered_at), so a small clock difference or an offline time is no 500.
alter table gestion.payments drop constraint payments_cancel;
alter table gestion.payments
  -- NULL passes a CHECK, so each side is tested with IS [NOT] NULL on purpose (RV-23).
  add constraint payments_cancel check (
    (canceled_at is null and canceled_by is null and cancel_reason is null)
    or (canceled_at is not null and cancel_reason is not null and btrim(cancel_reason) <> ''
       and (canceled_by is not null or source = 'cashSession'))),
  add constraint payments_canceled_after_entry check (canceled_at is null or canceled_at >= entered_at);

-- 0075's cancel_payment, plus the clamp and the refusal of a NULL time.
drop function gestion.cancel_payment(uuid, text, timestamptz);
create function gestion.cancel_payment(p_payment uuid, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.payment_actor();
  v_reason text := nullif(btrim(p_reason), '');
  v_invoice uuid;
  v_canceled timestamptz;
  v_source text;
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- greatest() below ignores a NULL: refused here.
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if v_reason is null then raise exception 'a reason is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  select p.invoice_id, p.canceled_at, p.source into v_invoice, v_canceled, v_source from gestion.payments p where p.id = p_payment for update;
  if not found then return null; end if;
  -- MER4 (R707): a COD offset is never canceled, its payout is never undone.
  if v_source = 'codPayout' then
    raise exception 'a COD offset is never canceled' using errcode = '55000', hint = 'codPayout';
  end if;
  if v_canceled is not null then
    raise exception 'the payment is already canceled' using errcode = 'serialization_failure', hint = 'alreadyCanceled';
  end if;
  update gestion.payments set canceled_at = greatest(p_at, entered_at), canceled_by = v_actor, cancel_reason = v_reason where id = p_payment;
  perform gestion.invoice_settle(v_invoice);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'paymentCanceled', 'payment', p_payment::text, jsonb_build_object('invoice_id', v_invoice, 'reason', v_reason));
  return gestion.payment_json(p_payment);
end $$;

-- RV-08: 0067's trigger function reads the API clock for a correction. Its two triggers are made again with it.
drop trigger cash_entries_apply on gestion.cash_entries;
drop trigger cash_entries_apply_update on gestion.cash_entries;
drop function gestion.cash_entries_apply();
create function gestion.cash_entries_apply() returns trigger
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_old record;
  -- RV-08: the collection time for a new entry; the time of the correction (`app.at`, set by enter_mission_cash) for an update.
  v_at timestamptz := case when tg_op = 'INSERT' then new.collected_at
                      else coalesce(nullif(current_setting('app.at', true), '')::timestamptz, now()) end;
begin
  if tg_op = 'UPDATE' then
    for v_old in select p.id, p.invoice_id from gestion.payments p
                  where p.cash_entry_id = new.id and p.source = 'cashSession' and p.canceled_at is null for update loop
      update gestion.payments set canceled_at = greatest(v_at, entered_at), canceled_by = null, cancel_reason = 'cashCorrected' where id = v_old.id;
      perform gestion.invoice_settle(v_old.invoice_id);
    end loop;
  end if;
  perform gestion.invoice_apply_cash(new.order_id, v_at);
  return null;
end $$;
create trigger cash_entries_apply after insert on gestion.cash_entries
  for each row when (new.kind = 'freight') execute function gestion.cash_entries_apply();
create trigger cash_entries_apply_update after update of collected_millimes on gestion.cash_entries
  for each row when (new.kind = 'freight' and old.collected_millimes is distinct from new.collected_millimes)
  execute function gestion.cash_entries_apply();

-- 0054's enter_mission_cash, plus `app.at` for that trigger.
drop function gestion.enter_mission_cash(uuid, timestamptz, bigint, text, text);
create function gestion.enter_mission_cash(p_mission uuid, p_at timestamptz, p_collected bigint, p_reason text, p_note text) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_order uuid;
  v_mdriver uuid;
  v_status text;
  v_end text;
  v_session uuid;
  v_status_s text;
  v_segment text;
  v_expected bigint;
  v_remaining bigint;
  v_line record;
  v_n integer;
  v_i integer := 0;
  v_amount bigint;
  v_reason text;
  v_note text := nullif(btrim(p_note), '');
  v_old bigint;
  v_warn integer;
  v_ceiling bigint;
  v_held_before bigint;
  v_before text;
  v_after text;
  v_total_old bigint;
  v_total_new bigint;
  v_stored_reason text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := gestion.cash_actor();
  select m.order_id, m.driver_id into v_order, v_mdriver from core.missions m where m.id = p_mission;
  if v_role <> 'driver' or not found or v_mdriver is distinct from v_actor then
    raise exception 'mission not found' using errcode = 'no_data_found';
  end if;
  if p_collected is not null and p_collected < 1 then
    raise exception 'collected amount invalid' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  if p_reason is not null and p_reason not in ('paidLess', 'paidMore', 'noChange', 'other') then
    raise exception 'reason invalid' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;

  -- lock order as record_cash_collection: order, mission, parcels, then the driver, then the session.
  perform 1 from core.orders o where o.id = v_order for no key update;
  select m.status, m.end_reason into v_status, v_end from core.missions m where m.id = p_mission for share;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for share;
  if v_status is distinct from 'finished' or v_end is not null then
    raise exception 'the mission is not finished' using errcode = '55000', hint = 'notFinished';
  end if;
  perform gestion.cash_lock_driver(v_actor);

  select min(e.session_id::text)::uuid, min(e.segment), coalesce(sum(e.expected_millimes), 0), coalesce(sum(e.collected_millimes), 0), count(*)
    into v_session, v_segment, v_expected, v_total_old, v_n
    from gestion.cash_entries e where e.mission_id = p_mission;
  if v_n = 0 then raise exception 'the mission recorded no cash' using errcode = 'invalid_parameter_value', hint = 'noCash'; end if;
  if exists (select 1 from gestion.mission_cash_entries x where x.mission_id = p_mission) then
    raise exception 'the cash of this mission is already entered' using errcode = 'serialization_failure', hint = 'alreadyEntered';
  end if;
  select s.status into v_status_s from gestion.cash_sessions s where s.id = v_session for update;
  if v_status_s is distinct from 'open' then
    raise exception 'the session is not open' using errcode = 'serialization_failure', hint = 'notOpen';
  end if;

  -- the amount: null or the expected total is "as expected" and ignores the reason
  if p_collected is null or p_collected = v_expected then
    p_collected := v_expected;
    v_reason := null;
    v_note := null;
  else
    v_reason := p_reason;
    if v_reason is null then
      raise exception 'an amount that differs from the expected one needs a reason' using errcode = 'invalid_parameter_value', hint = 'reasonRequired';
    end if;
    if v_reason = 'other' then
      if v_note is null then raise exception 'the reason other needs a note' using errcode = 'invalid_parameter_value', hint = 'noteRequired'; end if;
    else
      v_note := null;
    end if;
  end if;
  v_stored_reason := case when v_reason = 'other' then 'other: ' || v_note else v_reason end;

  select ps.cash_warn_percent into v_warn from core.pricing_settings ps;
  v_ceiling := gestion.cash_ceiling(v_segment);
  v_held_before := gestion.cash_held(v_actor, v_segment);

  -- RV-08: the trigger of a corrected amount (cash_entries_apply) dates its cancel with this time.
  perform set_config('app.at', p_at::text, true);

  -- the spread: the freight first, then the COD by parcel id; each line up to its expected amount, the rest on the last line
  v_remaining := p_collected;
  for v_line in
    select e.id, e.kind, e.parcel_id, e.expected_millimes, e.collected_millimes
      from gestion.cash_entries e where e.mission_id = p_mission order by (e.kind = 'freight') desc, e.parcel_id
  loop
    v_i := v_i + 1;
    v_amount := least(v_line.expected_millimes, v_remaining);
    if v_i = v_n then v_amount := v_remaining; end if; -- what is left goes on the last line
    v_remaining := v_remaining - v_amount;
    if v_amount <> v_line.collected_millimes then
      update gestion.cash_entries
         set collected_millimes = v_amount, reason = case when v_amount = v_line.expected_millimes then null else v_stored_reason end
       where id = v_line.id;
    end if;
    -- AL12, R703: one alert per line that now differs from what was expected
    if v_amount <> v_line.expected_millimes then
      perform gestion.cash_alert('cashCollectionGap', 'R703', 'accountant', v_actor, v_session::text,
        jsonb_build_object('mission_id', p_mission, 'kind', v_line.kind, 'parcel_id', v_line.parcel_id,
                           'expected_millimes', v_line.expected_millimes, 'collected_millimes', v_amount, 'reason', v_stored_reason),
        'cashCollectionGap:' || p_mission || ':' || v_line.kind || ':' || coalesce(v_line.parcel_id::text, ''), p_at);
    end if;
  end loop;
  v_total_new := p_collected;

  insert into gestion.mission_cash_entries (mission_id, driver_id, session_id, collected_millimes, reason, reason_note, entered_at)
  values (p_mission, v_actor, v_session, p_collected, v_reason, v_note, p_at);

  -- R701 (warning level) and R304 (ceiling) on the new total held, when the state goes up (as record_cash_collection)
  v_before := gestion.cash_ceiling_state(v_held_before, v_ceiling, v_warn);
  v_after := gestion.cash_ceiling_state(v_held_before + (v_total_new - v_total_old), v_ceiling, v_warn);
  if v_after = 'reached' and v_before <> 'reached' then
    perform gestion.cash_alert('cashCeiling', 'R304', 'logistics', v_actor, v_session::text,
      jsonb_build_object('segment', v_segment, 'held_millimes', v_held_before + (v_total_new - v_total_old), 'ceiling_millimes', v_ceiling),
      'cashCeiling:' || v_actor || ':' || v_segment || ':' || v_session, p_at);
  elsif v_after = 'warn' and v_before = 'ok' then
    perform gestion.cash_alert('ceilingWarn', 'R701', 'logistics', v_actor, v_session::text,
      jsonb_build_object('segment', v_segment, 'held_millimes', v_held_before + (v_total_new - v_total_old), 'ceiling_millimes', v_ceiling, 'warn_percent', v_warn),
      'ceilingWarn:' || v_actor || ':' || v_segment || ':' || v_session, p_at);
  end if;
  perform gestion.cash_audit(v_actor, v_role, 'cashEntered', v_session::text,
    jsonb_build_object('mission_id', p_mission, 'expected_millimes', v_expected, 'collected_millimes', p_collected, 'reason', v_reason));
  return jsonb_build_object('mission_id', p_mission, 'session_id', v_session, 'expected_millimes', v_expected,
                            'collected_millimes', p_collected, 'reason', v_reason, 'reason_note', v_note,
                            'entered_at', gestion.cash_ts(p_at));
end $$;

revoke execute on function gestion.cancel_payment(uuid, text, timestamptz) from public;
revoke execute on function gestion.cash_entries_apply() from public;
revoke execute on function gestion.enter_mission_cash(uuid, timestamptz, bigint, text, text) from public;
grant execute on function gestion.cancel_payment(uuid, text, timestamptz) to fastgo_app;
grant execute on function gestion.enter_mission_cash(uuid, timestamptz, bigint, text, text) to fastgo_app;

-- Ownership last: CREATE lent to the two writers for these statements only.
grant create on schema gestion to fastgo_invoice_writer, fastgo_cash_writer;
alter function gestion.cancel_payment(uuid, text, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.cash_entries_apply() owner to fastgo_invoice_writer;
alter function gestion.enter_mission_cash(uuid, timestamptz, bigint, text, text) owner to fastgo_cash_writer;
revoke create on schema gestion from fastgo_invoice_writer, fastgo_cash_writer;
