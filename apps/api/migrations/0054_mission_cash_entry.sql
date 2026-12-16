-- LIV-08 R703 R701 R304 (T27, T45), GH-51: the driver enters the cash received on a mission (AL12). Numbered 0054: main's highest is 0053.
--
-- 0052 records a finished mission's cash lines as collected as expected. This migration adds the driver's own word on it:
-- `gestion.enter_mission_cash` takes the amount received (null: as expected), spreads it over the mission's lines (the freight, then the COD of
-- each parcel by parcel id; each line up to its expected amount, what is left on the last line), and writes what changed. One entry per mission
-- (`gestion.mission_cash_entries`, mission_id is the key). The expected amounts never change (R705). Only while the session is `open`: after the
-- handover is declared, a difference is the cashier's count to find (R703).
--
-- The cash entries are append-only (0035). The one change allowed is this function's: the trigger below lets `collected_millimes` and `reason` of
-- an entry of an `open` session change when the statement runs as fastgo_cash_writer (the definer's owner), for nobody else, the superuser included.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- gestion.mission_cash_entries: the driver's entry, one row per mission --------------------------------------------------------
create table gestion.mission_cash_entries (
  mission_id uuid primary key references core.missions (id),
  driver_id uuid not null references core.accounts (id),
  session_id uuid not null references gestion.cash_sessions (id),
  collected_millimes bigint not null,
  reason text,
  reason_note text,
  entered_at timestamptz not null,
  constraint mission_cash_entries_collected check (collected_millimes >= 0),
  constraint mission_cash_entries_reason check (reason is null or reason in ('paidLess', 'paidMore', 'noChange', 'other')),
  -- a note goes with `other` and only with it; `other` has a note that is not blank (NULL reason: no note)
  constraint mission_cash_entries_note check (
    (reason is not distinct from 'other' and reason_note is not null and btrim(reason_note) <> '')
    or (reason is distinct from 'other' and reason_note is null))
);
create index mission_cash_entries_session on gestion.mission_cash_entries (session_id);

select core.protect('gestion.mission_cash_entries', 'select', false);
create policy mission_cash_entries_select on gestion.mission_cash_entries for select to fastgo_app
  using (exists (select 1 from gestion.cash_sessions s where s.id = session_id));

grant select, insert on gestion.mission_cash_entries to fastgo_cash_writer;
create policy cash_writer_select on gestion.mission_cash_entries for select to fastgo_cash_writer using (true);
create policy cash_writer_insert on gestion.mission_cash_entries for insert to fastgo_cash_writer with check (true);

-- ---- the one allowed change of a cash entry ---------------------------------------------------------------------------------------
-- 0035: `cash_entries_no_change` refused UPDATE and DELETE. The DELETE keeps its trigger; the UPDATE gets this one.
drop trigger cash_entries_no_change on gestion.cash_entries;
create trigger cash_entries_no_delete before delete on gestion.cash_entries
  for each row execute function gestion.cash_append_only();

create function gestion.cash_entries_amend() returns trigger
  language plpgsql set search_path = pg_catalog, gestion as $$
begin
  if current_user = 'fastgo_cash_writer'
     and (new.id, new.session_id, new.driver_id, new.mission_id, new.order_id, new.parcel_id, new.segment, new.kind, new.expected_millimes, new.collected_at)
         is not distinct from
         (old.id, old.session_id, old.driver_id, old.mission_id, old.order_id, old.parcel_id, old.segment, old.kind, old.expected_millimes, old.collected_at)
     and exists (select 1 from gestion.cash_sessions s where s.id = old.session_id and s.status = 'open') then
    return new;
  end if;
  raise exception '% is append-only (% refused)', tg_table_name, tg_op using errcode = 'insufficient_privilege';
end $$;
create trigger cash_entries_amend before update on gestion.cash_entries
  for each row execute function gestion.cash_entries_amend();

grant update (collected_millimes, reason) on gestion.cash_entries to fastgo_cash_writer;
create policy cash_writer_update on gestion.cash_entries for update to fastgo_cash_writer using (true) with check (true);

-- ---- gestion.enter_mission_cash ---------------------------------------------------------------------------------------------------
-- Errors, each with a hint the API maps: P0002 not found (unknown, foreign, not a driver: the same answer); 55000 notFinished; 22023 noCash /
-- reasonRequired / noteRequired / invalid; 40001 alreadyEntered / notOpen. Locks as record_cash_collection: the order, the mission, the parcels,
-- the driver (advisory), the session row.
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
  v_cutoff integer;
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
  if p_collected is not null and p_collected < 0 then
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

  select ps.cash_handover_cutoff_hour, ps.cash_warn_percent into v_cutoff, v_warn from core.pricing_settings ps;
  v_ceiling := gestion.cash_ceiling(v_segment);
  v_held_before := gestion.cash_held(v_actor, v_segment);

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

revoke execute on function gestion.cash_entries_amend() from public;
revoke execute on function gestion.enter_mission_cash(uuid, timestamptz, bigint, text, text) from public;
grant execute on function gestion.enter_mission_cash(uuid, timestamptz, bigint, text, text) to fastgo_app;

-- Ownership last (as 0035, 0048, 0052): CREATE lent to the cash writer for these statements only.
grant create on schema gestion to fastgo_cash_writer;
alter function gestion.enter_mission_cash(uuid, timestamptz, bigint, text, text) owner to fastgo_cash_writer;
revoke create on schema gestion from fastgo_cash_writer;
