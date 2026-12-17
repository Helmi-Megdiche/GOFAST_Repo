-- GH-298 (R303): step c of `core.run_offer_timeouts` (the alert) gets a savepoint per order, like steps a and b: an error in `order_alert` for
-- one order skips that order (counted in `skipped`, tried again by the next pass) and no longer rolls back the whole pass. Numbered 0055: 0054
-- belongs to another lane. The body is 0048's, only step c changes. Owner, grants and search_path are unchanged (`create or replace` keeps the
-- owner and the EXECUTE rights; 0048 is the only definition of the function).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create or replace function core.run_offer_timeouts(p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_seconds integer;
  v_alert integer;
  v_expired integer := 0;
  v_reoffered integer := 0;
  v_alerts integer := 0;
  v_skipped integer := 0;
  v_order uuid;
  v_mission uuid;
  v_end timestamptz;
  v_last text;
  v_has_end boolean;
  v_at timestamptz;
  v_expires timestamptz;
  v_cash text;
  v_taken boolean;
  c record;
  r record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select s.mission_offer_seconds, s.mission_refusals_alert into v_seconds, v_alert from core.pricing_settings s;

  -- a. the offers nobody answered. The order first, then the mission (the lock order of accept_mission and refuse_mission).
  for r in select m.id as mission_id, m.order_id from core.missions m
            where m.kind = 'pickup' and m.status = 'proposed' and m.end_reason is null and m.expires_at is not null and m.expires_at < p_at
            order by m.expires_at, m.id loop
   begin
    perform 1 from core.orders o where o.id = r.order_id for no key update skip locked;
    continue when not found;
    select m.expires_at into v_end from core.missions m
     where m.id = r.mission_id and m.status = 'proposed' and m.end_reason is null and m.expires_at < p_at for update skip locked;
    continue when not found;
    -- the history reads in order: never before the last event of the order
    v_at := greatest(v_end, coalesce((select max(e.occurred_at) from core.status_events e where e.order_id = r.order_id), v_end));
    update core.missions set status = 'expired' where id = r.mission_id;
    insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
      values (r.order_id, 'mission', r.mission_id, 'proposed', 'expired', null, v_at);
    v_expired := v_expired + 1;
   exception when others then
    v_skipped := v_skipped + 1; -- this order only: its savepoint is rolled back, the others go on
   end;
  end loop;

  -- b. the offers to make again
  for r in select o.id as order_id from core.orders o
            where o.status = 'confirmed'
              and not exists (select 1 from core.missions m
                               where m.order_id = o.id and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null)
              and (select m.status from core.missions m where m.order_id = o.id and m.kind = 'pickup'
                    order by m.offered_at desc, m.created_at desc, m.id desc limit 1) in ('refused', 'expired')
              and (select m.expires_at is not null from core.missions m where m.order_id = o.id and m.kind = 'pickup'
                    order by m.offered_at desc, m.created_at desc, m.id desc limit 1)
            order by o.id loop
   begin
    v_order := r.order_id;
    perform 1 from core.orders o where o.id = v_order and o.status = 'confirmed' for no key update skip locked;
    continue when not found;
    perform 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' for no key update;
    -- under the locks: still nothing active, still not ended by staff
    perform 1 from core.missions m
     where m.order_id = v_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
    continue when found;
    select m.status, m.expires_at is not null into v_last, v_has_end from core.missions m where m.order_id = v_order and m.kind = 'pickup'
     order by m.offered_at desc, m.created_at desc, m.id desc limit 1;
    continue when v_last is distinct from 'refused' and v_last is distinct from 'expired';
    continue when not v_has_end;
    v_at := core.history_time(v_order, p_at);
    for c in select x.driver_id from core.dispatch_ranked(v_order, v_at) with ordinality as x
              where x.eligible
                and not exists (select 1 from core.missions m where m.order_id = v_order and m.kind = 'pickup' and m.driver_id = x.driver_id)
              order by x.ordinality loop
      -- the driver rows after the order and mission rows, as assign_mission does; the reasons are judged again under the lock
      perform 1 from core.accounts a where a.id = c.driver_id and a.status = 'active' and a.role = 'driver' for share;
      continue when not found;
      perform 1 from core.driver_duty d where d.driver_id = c.driver_id for share;
      continue when cardinality(core.driver_block_reasons(c.driver_id, v_order, v_at)) > 0;
      v_expires := case when v_seconds is null then null else v_at + make_interval(secs => v_seconds) end;
      v_taken := false;
      begin
        insert into core.missions (order_id, driver_id, kind, status, offered_at, expires_at)
          values (v_order, c.driver_id, 'pickup', 'proposed', v_at, v_expires)
          returning id into v_mission;
        v_cash := gestion.cash_blocked_system(c.driver_id, v_mission, v_at);
        if v_cash is not null then raise exception 'driver blocked by the cash rule: %', v_cash using errcode = 'DR304'; end if;
        v_taken := true;
      exception when sqlstate 'DR304' then
        v_taken := false;
      end;
      continue when not v_taken;
      perform set_config('app.at', v_at::text, true);
      insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at, via)
        values (v_order, 'mission', v_mission, null, 'proposed', null, v_at, 'app');
      v_reoffered := v_reoffered + 1;
      exit;
    end loop;
   exception when others then
    v_skipped := v_skipped + 1; -- this order only (the DR304 skip of a driver is handled inside, above)
   end;
  end loop;

  -- c. the alert of R303
  if v_alert is not null then
    for r in select m.order_id, count(*)::integer as n
               from core.missions m join core.orders o on o.id = m.order_id
              where m.kind = 'pickup' and m.status in ('refused', 'expired') and m.expires_at is not null and o.status = 'confirmed'
              group by m.order_id having count(*) >= v_alert order by m.order_id loop
     begin
      if gestion.order_alert('missionRefusals', 'R303', 'logistics', r.order_id, jsonb_build_object('refusals', r.n),
                             'R303:' || r.order_id, p_at) then
        v_alerts := v_alerts + 1;
      end if;
     exception when others then
      v_skipped := v_skipped + 1; -- this order only: its alert is tried again by the next pass
     end;
    end loop;
  end if;
  return jsonb_build_object('expired', v_expired, 'reoffered', v_reoffered, 'alerts', v_alerts, 'skipped', v_skipped);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
