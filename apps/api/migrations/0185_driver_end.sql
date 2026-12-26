-- Slice ZB3 (BO-11, DR19, R702): the end of a driver. Logistique and Admin close a driver's access and reopen it, correct the name, and cancel an
-- open phone registration.
--
-- * A closed access is `accounts.status = 'closed'`, as for the staff (0089): every offer, assignment, sign-in, position and event already asks for an
--   active account. The name and the number stay (PROVISIONAL): this ends an access, it does not close an account (R105). A driver whose name
--   and number are gone (erased) is still unknown to every read.
-- * Lock order of `core.close_driver`: the registration, then the account (the order of 0106), then the phone and the duty row (0022). The
--   account is locked FOR NO KEY UPDATE, against the FOR SHARE of every assignment and acceptance; the open work is read after it, in statements
--   of their own, so a mission that committed meanwhile is seen.

-- ---- the account of a driver may be closed with its identity ------------------------------------------------------------------------------
alter table core.accounts drop constraint accounts_closed_erased;
alter table core.accounts add constraint accounts_closed_erased check (status <> 'closed' or kind = 'staff' or (
  full_name is null and phone_e164 is null and email is null and google_sub is null and password_hash is null and phone_verified_at is null));
-- R105 erases what a closed customer wrote. What a driver wrote belongs to the delivery, and goes with its own purge.
drop trigger accounts_erase_chat_messages on core.accounts;
create trigger accounts_erase_chat_messages after update of status on core.accounts
  for each row when (new.status = 'closed' and old.status is distinct from 'closed' and new.role <> 'driver')
  execute function core.erase_chat_messages();

grant update (full_name, status, closed_at, sessions_valid_from) on core.accounts to fastgo_driver_writer;
grant select (closed_at, sessions_valid_from) on core.accounts to fastgo_driver_writer;

-- ---- the money (fastgo_cash_writer) -------------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);
-- R702: is there cash the driver still has to hand over, a count they have to confirm, or a gap nobody has decided (R704)? A right count with no answer
-- holds a driver back for the delay of an answer only (`cash_answer_hours`): nobody else can confirm it. Internal: core.close_driver calls it.
create function gestion.driver_cash_open(p_driver uuid, p_at timestamptz) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select exists (
    select 1 from gestion.cash_sessions s
     where s.driver_id = p_driver and s.status <> 'closed'
       and not (s.status = 'counted' and s.counted_millimes = s.expected_at_count_millimes
                and s.counted_at + make_interval(hours => (select ps.cash_answer_hours from core.pricing_settings ps)) <= p_at))
$$;
revoke execute on function gestion.driver_cash_open(uuid, timestamptz) from public;
grant execute on function gestion.driver_cash_open(uuid, timestamptz) to fastgo_driver_writer;
grant execute on function gestion.driver_unavailable_alert(uuid, date[], date[], timestamptz) to fastgo_driver_writer;
select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

-- ---- the work, and the reads that hid a closed driver's name (fastgo_order_writer) -----------------------------------------------------------
grant create on schema core to fastgo_order_writer, fastgo_driver_writer;
select set_config('role', 'fastgo_order_writer', true);
-- What holds a driver back: `openMission`, an offer or a mission not finished; `parcelsHeld`, parcels they still carry. The carrier is found for each
-- parcel, not for the order (two drivers can hold parcels of one order): `taken`, who picked it up; `in_transit`, who delivers it; `delivery_failed`,
-- who failed it last; `returning`, the same when it left for the sender without the depot. Internal: core.close_driver calls it.
create function core.driver_work_open(p_driver uuid) returns text[]
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select array_remove(array[
    case when exists (select 1 from core.missions m
                       where m.driver_id = p_driver and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null)
         then 'openMission' end,
    case when exists (
           select 1 from core.parcels p
            where p.order_id in (select m.order_id from core.missions m where m.driver_id = p_driver)
              and p_driver = case
                    when p.status in ('taken', 'in_transit') then
                      (select m.driver_id from core.missions m
                        where m.order_id = p.order_id and m.kind = case p.status when 'taken' then 'pickup' else 'delivery' end
                          and m.status in ('accepted', 'arrived', 'finished') and m.end_reason is null
                        order by m.accepted_at desc nulls last, m.id desc limit 1)
                    when p.status = 'delivery_failed'
                      or (p.status = 'returning'
                          and (select e.from_status from core.status_events e
                                where e.subject_type = 'parcel' and e.subject_id = p.id and e.to_status = 'returning'
                                order by e.seq desc limit 1) = 'delivery_failed') then
                      (select m.driver_id from core.mission_failures f join core.missions m on m.id = f.mission_id
                        where f.parcel_id = p.id order by f.occurred_at desc, f.id desc limit 1)
                  end)
         then 'parcelsHeld' end], null)
$$;
revoke execute on function core.driver_work_open(uuid) from public;
grant execute on function core.driver_work_open(uuid) to fastgo_driver_writer;

-- The body of 0111, with the name of a driver whose access is closed.
create or replace function core.agent_validation_json(p_id uuid)
 returns jsonb
 language sql
 stable security definer
 set search_path = pg_catalog, core, pg_temp
as $$
  select jsonb_build_object(
           'request_id', v.id, 'requested_at', v.requested_at,
           'driver_name', (select a.full_name from core.accounts a where a.id = v.driver_id),
           'validated_at', v.validated_at,
           'validated_by_name', (select a.full_name from core.accounts a where a.id = v.validated_by and a.status <> 'closed'),
           'used_at', v.used_at,
           'open', v.validated_at is null and core.delivery_validatable(v.mission_id, v.parcel_id))
    from core.agent_validations v where v.id = p_id
$$;

-- The body of 0132, the same.
create or replace function core.dispatch_choices(p_order uuid)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path = pg_catalog, core, pg_temp
as $$
begin
  perform core.dispatch_actor(array['logistics', 'operations', 'admin']);
  perform 1 from core.orders o where o.id = p_order;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
             'id', c.id, 'leg', c.leg, 'outcome', c.outcome,
             'decided_at', to_char(c.decided_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'mission_id', c.mission_id, 'driver_id', c.driver_id,
             'candidates', (select coalesce(jsonb_agg(t.e || jsonb_build_object('name',
                                     (select coalesce(a.full_name, '') from core.accounts a
                                       where a.id = (t.e ->> 'driver_id')::uuid)) order by t.i), '[]'::jsonb)
                              from jsonb_array_elements(c.candidates) with ordinality as t (e, i))) order by c.seq desc), '[]'::jsonb)
            from (select * from core.auto_dispatch_choices x where x.order_id = p_order order by x.seq desc limit 50) c);
end $$;

-- The body of 0126, the same.
create or replace function core.parcel_detail(p_parcel uuid, p_answer_hours integer, p_keep_hours integer)
 returns jsonb
 language plpgsql
 stable security definer
 set search_path = pg_catalog, core, pg_temp
as $$
declare
  v jsonb;
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  select jsonb_build_object(
           'parcel_id', f.parcel_id, 'barcode', coalesce(f.barcode, ''), 'order_id', f.order_id, 'tracking_number', f.tracking_number,
           'order_status', f.order_status, 'status', f.status, 'position', coalesce(f.position, 1),
           'parcel_count', (select count(*) from core.parcels x where x.order_id = f.order_id),
           'attempts', f.attempts, 'failure_reason', f.failure_reason, 'failure_note', f.failure_note, 'failure_at', f.failure_at,
           'failure_photo', f.failure_photo, 'slot_start', f.recipient_slot_start, 'slot_end', f.recipient_slot_end,
           'slot_chosen_at', f.recipient_slot_chosen_at, 'sender_name', f.sender_name,
           'recipient_name', (select r.name from core.recipients r where r.id = o.recipient_id),
           'next_action', f.next_action, 'deadline_at', f.deadline_at, 'claim_ref', f.claim_ref,
           'weight_declared_g', p.weight_declared_g, 'weight_measured_g', p.weight_measured_g,
           'weight_price', core.weight_price_of(o.id),
           -- R504: as hand_back_parcel reads it
           'return_fee_millimes', coalesce(o.return_fee_millimes, (select s.return_fee_millimes from core.pricing_settings s)),
           'loss_declaration', (select core.loss_json(d.id) from core.loss_declarations d where d.parcel_id = p.id
                                 order by (d.validated_by is null) desc, d.declared_at desc, d.id desc limit 1),
           'delivery_mission', (select jsonb_build_object('mission_id', m.id, 'status', m.status, 'driver_name',
                                         (select a.full_name from core.accounts a where a.id = m.driver_id))
                                  from core.missions m
                                 where m.order_id = f.order_id and m.kind = 'delivery' and m.status in ('proposed', 'accepted', 'arrived')
                                   and m.end_reason is null),
           -- LIV-07: the request of the latest try. A request of a mission the parcel left again on a later one is over.
           'agent_validation', (select core.agent_validation_json(v.id) from core.agent_validations v
                                  join core.missions vm on vm.id = v.mission_id
                                 where v.parcel_id = p.id
                                   and not exists (select 1 from core.status_events e
                                                    where e.order_id = f.order_id and e.subject_type = 'parcel' and e.subject_id = p.id
                                                      and e.to_status = 'in_transit' and e.occurred_at > vm.accepted_at)
                                 order by v.requested_at desc, v.id desc limit 1),
           'moves', coalesce((select jsonb_agg(jsonb_build_object(
                                 'from', e.from_status, 'to', e.to_status, 'at', e.occurred_at, 'actor_role', a.role,
                                 'actor_name', case when (a.status <> 'closed' or a.role = 'driver') and a.role in
                                   ('agent', 'operations', 'logistics', 'customer_service', 'accountant', 'management', 'admin', 'driver')
                                   then a.full_name end,
                                 'reason_code', e.reason_code, 'reason_note', e.reason_note) order by e.occurred_at, e.seq)
                                from core.status_events e left join core.accounts a on a.id = e.actor_id
                               where e.order_id = f.order_id and e.subject_type = 'parcel' and e.subject_id = p.id), '[]'::jsonb))
    into v
    from core.parcel_facts(array[p_parcel], p_answer_hours, p_keep_hours) f
    join core.parcels p on p.id = f.parcel_id
    join core.orders o on o.id = f.order_id;
  if v is null then raise exception 'parcel not found' using errcode = 'no_data_found'; end if;
  return v;
end $$;

select set_config('role', 'fastgo_driver_writer', true);

-- ---- the drivers (fastgo_driver_writer) ------------------------------------------------------------------------------------------------------
-- A driver with a page: open or closed, not erased. Its writers ask core.driver_access_check too.
create or replace function core.driver_listed(p_driver uuid)
 returns boolean
 language sql
 stable security definer
 set search_path = pg_catalog, core, pg_temp
as $$
  select exists (select 1 from core.accounts a
                  where a.id = p_driver and a.role = 'driver' and a.phone_e164 is not null)
$$;

-- Refuses a change to a driver whose access is closed (55000, `accessClosed`). The caller has checked who asks and that the driver exists.
create function core.driver_access_check(p_driver uuid) returns void
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if exists (select 1 from core.accounts a where a.id = p_driver and a.role = 'driver' and a.status = 'closed') then
    raise exception 'the access is closed' using errcode = '55000', hint = 'accessClosed';
  end if;
end $$;

-- The body of 0142, with `access_closed_at`. The list has the open accesses or, with p_closed, the closed ones; one driver (p_id) is read either way.
drop function core.driver_list_rows(uuid, text, uuid, integer, timestamptz, integer);
create function core.driver_list_rows(p_id uuid, p_after_name text, p_after_id uuid, p_limit integer, p_at timestamptz, p_soon integer, p_closed boolean)
 returns TABLE(driver_id uuid, name text, phone text, on_duty boolean, last_seen_at timestamptz, device_platform text, vehicle_kind text, zones uuid[], insurance_until text, inspection_until text, insurance text, inspection text, phone_registration_until timestamptz, licence_until text, licence text, renewals jsonb, vehicle jsonb, access_closed_at timestamptz)
 language plpgsql
 stable security definer
 set search_path = pg_catalog, core, pg_temp
as $$
#variable_conflict use_column
declare
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
begin
  perform core.driver_staff_actor(array['management', 'operations', 'logistics', 'admin']);
  if p_at is null or p_limit is null or p_soon is null or p_closed is null then
    raise exception 'p_limit, p_at, p_soon and p_closed are required' using errcode = 'null_value_not_allowed';
  end if;
  return query
    select a.id, coalesce(a.full_name, ''), a.phone_e164, coalesce(u.on_duty, false), dv.last_seen_at, dv.platform,
           v.kind,
           coalesce((select array_agg(z.zone_id order by z.zone_id) from core.driver_zones z where z.driver_id = a.id), '{}'::uuid[]),
           to_char(v.insurance_until, 'YYYY-MM-DD'), to_char(v.inspection_until, 'YYYY-MM-DD'),
           case when v.insurance_until is null then 'missing' when v.insurance_until < v_today then 'expired' else 'ok' end,
           case when v.inspection_until is null then 'missing' when v.inspection_until < v_today then 'expired' else 'ok' end,
           -- no phone in use (dv.id is null) and not past its end, else null
           case when dv.id is null and r.expires_at > p_at then r.expires_at end,
           to_char(p.licence_until, 'YYYY-MM-DD'),
           case when p.licence_until is null then 'missing' when p.licence_until < v_today then 'expired' else 'ok' end,
           core.driver_paper_renewals(p.licence_until, v.insurance_until, v.inspection_until, v_today, p_soon),
           case when v.id is not null then jsonb_build_object('id', v.id, 'name', v.name, 'plate', v.plate) end,
           a.closed_at
      from core.accounts a
      left join core.driver_duty u on u.driver_id = a.id
      left join core.driver_profiles p on p.driver_id = a.id
      left join core.vehicles v on v.driver_id = a.id
      left join core.driver_phone_registrations r on r.driver_id = a.id
      left join lateral (select x.id, x.last_seen_at, x.platform from core.driver_devices x
                          where x.driver_id = a.id and x.removed_at is null
                          order by x.last_seen_at desc nulls last, x.id limit 1) dv on true
     where a.role = 'driver' and a.phone_e164 is not null
       and case when p_id is null then (a.status = 'closed') = p_closed else a.id = p_id end
       and (p_after_id is null or (coalesce(a.full_name, ''), a.id) > (p_after_name, p_after_id))
     order by coalesce(a.full_name, ''), a.id
     limit p_limit;
end $$;

create or replace function core.driver_renewals_total(p_soon integer, p_at timestamptz)
 returns integer
 language sql
 stable security definer
 set search_path = pg_catalog, core, pg_temp
as $$
  select coalesce(sum(jsonb_array_length(r.renewals)), 0)::integer
    from core.driver_list_rows(null, null, null, 2147483647, p_at, p_soon, false) r
$$;

-- The driver of a staff write, locked (see the lock order above); their registration first.
create function core.lock_driver(p_driver uuid) returns core.accounts
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v core.accounts;
begin
  perform 1 from core.driver_phone_registrations r where r.driver_id = p_driver for update;
  select a.id, a.status, a.full_name, a.closed_at into v.id, v.status, v.full_name, v.closed_at from core.accounts a
   where a.id = p_driver and a.role = 'driver' and a.phone_e164 is not null for no key update;
  if not found then raise exception 'driver not found' using errcode = 'no_data_found'; end if;
  return v;
end $$;

-- DR19: closes the access. Replay by state: an access already closed changes nothing.
create function core.close_driver(p_driver uuid, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_open text[];
  v_device uuid;
  v_vehicle uuid;
  v_registration boolean;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if (core.lock_driver(p_driver)).status = 'closed' then return; end if;
  -- The missions before the cash: a mission that ends meanwhile is seen as open, or its cash is.
  v_open := core.driver_work_open(p_driver);
  if gestion.driver_cash_open(p_driver, p_at) then v_open := v_open || 'openCashSession'::text; end if;
  if cardinality(v_open) > 0 then
    raise exception 'the driver has open work' using errcode = '55000', hint = array_to_string(v_open, ',');
  end if;

  delete from core.driver_phone_registrations r where r.driver_id = p_driver;
  v_registration := found;
  -- DR20: the phone, its sessions (driver_device_active) and the duty, as a removal by hand, with its line in the log
  select d.id into v_device from core.driver_devices d where d.driver_id = p_driver and d.removed_at is null;
  if found then perform core.remove_driver_device(v_device, p_at); end if;
  update core.driver_duty d set on_duty = false, since = greatest(p_at, coalesce(d.since, p_at)) where d.driver_id = p_driver and d.on_duty;
  update core.vehicles v set driver_id = null where v.driver_id = p_driver returning v.id into v_vehicle;
  if v_vehicle is not null then
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (core.app_user_id(), v_role, 'vehicle.changed', 'vehicle', v_vehicle::text,
              jsonb_build_object('before', jsonb_build_object('driver_id', p_driver), 'after', jsonb_build_object('driver_id', null), 'typed', '[]'::jsonb));
  end if;
  -- the alerts that say this driver is away
  perform gestion.driver_unavailable_alert(p_driver, '{}'::date[], '{}'::date[], p_at);
  update core.accounts a
     set status = 'closed', closed_at = p_at, updated_at = p_at, sessions_valid_from = greatest(p_at, a.sessions_valid_from + interval '1 millisecond')
   where a.id = p_driver;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driver.access.closed', 'account', p_driver::text,
            jsonb_build_object('phone_removed', v_device is not null, 'registration_canceled', v_registration, 'vehicle_id', v_vehicle));
end $$;

-- DR19: opens it again, with no phone and no vehicle. Replay by state.
create function core.reopen_driver(p_driver uuid, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if (core.lock_driver(p_driver)).status = 'active' then return; end if;
  update core.accounts set status = 'active', closed_at = null, updated_at = p_at where id = p_driver;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driver.access.reopened', 'account', p_driver::text, '{}'::jsonb);
end $$;

-- DR19: the name. The log is never erased, so it says that the name changed, not the names.
create function core.rename_driver(p_driver uuid, p_name text, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_name text;
begin
  if p_name is null or btrim(p_name) = '' or p_at is null then
    raise exception 'a driver has a name, and p_at is required' using errcode = 'check_violation';
  end if;
  v_name := (core.lock_driver(p_driver)).full_name;
  perform core.driver_access_check(p_driver);
  if v_name = btrim(p_name) then return; end if;
  update core.accounts set full_name = btrim(p_name), updated_at = p_at where id = p_driver;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driver.name.changed', 'account', p_driver::text, '{}'::jsonb);
end $$;

-- The body of 0106: a closed access says so (`accessClosed`) instead of an unknown driver.
create or replace function core.open_driver_registration(p_driver uuid, p_phone text, p_at timestamptz, p_until timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_phone text;
begin
  if p_driver is null or p_phone is null or p_at is null or p_until is null then
    raise exception 'driver, phone and times are required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.driver_phone_registrations r where r.driver_id = p_driver for update;
  select a.phone_e164 into v_phone from core.accounts a
   where a.id = p_driver and a.role = 'driver' and (a.status = 'active' or a.phone_e164 is not null) for update;
  if not found then raise exception 'driver not found' using errcode = 'no_data_found'; end if;
  perform core.driver_access_check(p_driver);
  if exists (select 1 from core.driver_devices d where d.driver_id = p_driver and d.removed_at is null) then
    raise exception 'the driver has an enrolled phone' using errcode = '55000', hint = 'activePhone';
  end if;
  -- RV-23: an account with no phone yet takes the new one.
  if v_phone is distinct from p_phone then
    if exists (select 1 from core.accounts a where a.phone_e164 = p_phone) then
      raise exception 'phone taken' using errcode = 'unique_violation';
    end if;
    update core.accounts set phone_e164 = p_phone, updated_at = p_at where id = p_driver;
  end if;
  insert into core.driver_phone_registrations (driver_id, opened_by, opened_at, expires_at)
    values (p_driver, core.app_user_id(), p_at, p_until)
    on conflict (driver_id) do update
      set opened_by = excluded.opened_by, opened_at = excluded.opened_at, expires_at = excluded.expires_at, failed_attempts = 0;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driver.phone.registrationOpened', 'account', p_driver::text,
            jsonb_build_object('driver_id', p_driver, 'phone_changed', v_phone is distinct from p_phone));
end $$;

-- DR19, LIV-01: ends an open registration. One already past its end goes too, without a line in the log.
create function core.cancel_driver_registration(p_driver uuid, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.driver_staff_actor(array['logistics', 'admin']);
  v_until timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  perform core.lock_driver(p_driver);
  delete from core.driver_phone_registrations r where r.driver_id = p_driver returning r.expires_at into v_until;
  if v_until is null or v_until <= p_at then return; end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), v_role, 'driver.phone.registrationClosed', 'account', p_driver::text,
            jsonb_build_object('driver_id', p_driver, 'reason', 'canceled'));
end $$;

revoke execute on function core.driver_access_check(uuid), core.driver_list_rows(uuid, text, uuid, integer, timestamptz, integer, boolean),
  core.lock_driver(uuid), core.close_driver(uuid, timestamptz), core.reopen_driver(uuid, timestamptz), core.rename_driver(uuid, text, timestamptz),
  core.cancel_driver_registration(uuid, timestamptz) from public;
grant execute on function core.driver_access_check(uuid) to fastgo_app, fastgo_order_writer;
grant execute on function core.driver_list_rows(uuid, text, uuid, integer, timestamptz, integer, boolean),
  core.close_driver(uuid, timestamptz), core.reopen_driver(uuid, timestamptz), core.rename_driver(uuid, text, timestamptz),
  core.cancel_driver_registration(uuid, timestamptz) to fastgo_app;

select set_config('role', 'fastgo_order_writer', true);
-- The body of 0154: an access closed while this waited for the lock writes no day.
create or replace function core.set_unavailable_days(p_days date[], p_at timestamptz, p_window integer) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_driver uuid := core.own_driver();
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
  v_added date[];
  v_removed integer;
  x record;
begin
  if p_days is null or p_at is null or p_window is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;
  for x in select t.day, (t.i - 1)::integer as n from unnest(p_days) with ordinality as t (day, i) order by t.i loop
    if x.day is null or x.day < v_today or x.day >= v_today + p_window then
      raise exception 'day out of the planning' using errcode = 'DR422', hint = 'days.' || x.n || ':outOfRange';
    end if;
  end loop;
  -- two writes of one driver run one after the other
  perform 1 from core.accounts a where a.id = v_driver for no key update;
  v_driver := core.own_driver();
  delete from core.driver_unavailable_days u where u.driver_id = v_driver and u.day >= v_today and u.day <> all (p_days);
  get diagnostics v_removed = row_count;
  with added as (
    insert into core.driver_unavailable_days (driver_id, day, created_at)
    select v_driver, d, p_at from unnest(p_days) d on conflict do nothing returning day)
  select coalesce(array_agg(a.day order by a.day), '{}') into v_added from added a;
  if v_removed > 0 or cardinality(v_added) > 0 then
    perform gestion.driver_unavailable_alert(v_driver, v_added, p_days, p_at);
  end if;
end $$;

-- The body of 0154, with the check of the access.
create or replace function core.set_driver_shifts(p_driver uuid, p_shifts jsonb, p_at timestamptz)
 returns void
 language plpgsql
 security definer
 set search_path = pg_catalog, core, gestion, pg_temp
as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_before jsonb;
  v_after jsonb;
  x record;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' and a.role in ('logistics', 'admin');
  if not found then
    raise exception 'forbidden: not a writer of the drivers' using errcode = 'insufficient_privilege';
  end if;
  if not core.driver_listed(p_driver) then
    raise exception 'driver not found' using errcode = 'no_data_found';
  end if;
  perform 1 from core.accounts a where a.id = p_driver for no key update;
  -- under the lock, in a statement of its own
  perform core.driver_access_check(p_driver);
  v_before := core.driver_planning(p_driver, p_at, 1) -> 'shifts';
  delete from core.driver_shifts s where s.driver_id = p_driver;
  for x in select t.shift, (t.i - 1)::integer as n from jsonb_array_elements(p_shifts) with ordinality as t (shift, i) order by t.i loop
    begin
      insert into core.driver_shifts (driver_id, weekday, start_time, end_time)
      values (p_driver, (x.shift ->> 'weekday')::smallint, (x.shift ->> 'start_time')::time, (x.shift ->> 'end_time')::time);
      insert into core.driver_shift_zones (driver_id, weekday, zone_id)
      select p_driver, (x.shift ->> 'weekday')::smallint, z.value::uuid from jsonb_array_elements_text(x.shift -> 'zone_ids') z;
    exception when foreign_key_violation then
      raise exception 'not a zone of the driver' using errcode = 'DR422', hint = 'shifts.' || x.n || '.zone_ids:notADriverZone';
    end;
  end loop;
  v_after := core.driver_planning(p_driver, p_at, 1) -> 'shifts';
  if v_after is distinct from v_before then
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'driver.hours.updated', 'account', p_driver::text, jsonb_build_object('before', v_before, 'after', v_after));
  end if;
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer, fastgo_driver_writer;
