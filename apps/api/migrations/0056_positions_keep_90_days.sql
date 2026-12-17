-- GH-295 (LIV-02, R305, D9): `core.record_positions` ignores a point taken more than 90 days before its reception (D9, PROVISIONAL: the same
-- bound as the purge of the worker). Such a point was stored on arrival and removed by the next purge; it is now counted in `ignored` and never
-- stored. No contract change: `ignored` already covers "any other" point. Numbered 0056: 0054 and 0055 belong to other slices. The body is 0046's,
-- only the check before the duty periods is new. Owner, grants and search_path are unchanged (`create or replace` keeps them).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);

create or replace function core.record_positions(p_items jsonb, p_at timestamptz) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_item jsonb;
  v_event uuid;
  v_occurred timestamptz;
  v_lat double precision;
  v_lng double precision;
  v_acc double precision;
  v_seen jsonb := '{}'::jsonb;
  v_key text;
  v_content text;
  v_old record;
  v_recorded integer := 0;
  v_ignored integer := 0;
  v_max timestamptz;
begin
  if p_at is null or p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'p_items and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  -- RV-19: the stored account decides, not the session's fields.
  if not exists (select 1 from core.accounts a where a.id = v_actor and a.role = 'driver' and a.status = 'active') then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  -- The duty row is locked: two batches of one driver run one after the other, and a duty change waits for this call or comes first.
  perform 1 from core.driver_duty d where d.driver_id = v_actor for update;
  for v_item in select e.value from jsonb_array_elements(p_items) as e (value) loop
    v_event := (v_item ->> 'event_id')::uuid;
    v_occurred := (v_item ->> 'occurred_at')::timestamptz;
    v_lat := (v_item ->> 'lat')::double precision;
    v_lng := (v_item ->> 'lng')::double precision;
    v_acc := (v_item ->> 'accuracy_m')::double precision;
    v_key := v_event::text;
    v_content := concat_ws('|', extract(epoch from v_occurred)::text, v_lat::text, v_lng::text, v_acc::text);
    if v_seen ? v_key then
      if v_seen ->> v_key is distinct from v_content then
        raise exception 'event id reused with other content' using errcode = '55000', hint = 'eventReused';
      end if;
      v_ignored := v_ignored + 1;
      continue;
    end if;
    v_seen := v_seen || jsonb_build_object(v_key, v_content);
    select p.occurred_at, public.ST_Y(p.location) as lat, public.ST_X(p.location) as lng, p.accuracy_m into v_old
      from core.driver_positions p where p.driver_id = v_actor and p.event_id = v_event;
    if found then
      if v_old.occurred_at is distinct from v_occurred or v_old.lat is distinct from v_lat
         or v_old.lng is distinct from v_lng or v_old.accuracy_m is distinct from v_acc then
        raise exception 'event id reused with other content' using errcode = '55000', hint = 'eventReused';
      end if;
      v_ignored := v_ignored + 1;
      continue;
    end if;
    -- D9: a point older than the 90 days kept (the purge's bound) is ignored and never stored, as a point off duty is
    if v_occurred < p_at - interval '90 days' then
      v_ignored := v_ignored + 1;
      continue;
    end if;
    if not exists (select 1 from core.driver_duty_periods p
                    where p.driver_id = v_actor and p.starts_at <= v_occurred and (p.ends_at is null or v_occurred < p.ends_at)) then
      v_ignored := v_ignored + 1;
      continue;
    end if;
    insert into core.driver_positions (driver_id, event_id, occurred_at, received_at, location, accuracy_m)
      values (v_actor, v_event, v_occurred, p_at, public.ST_SetSRID(public.ST_MakePoint(v_lng, v_lat), 4326), v_acc);
    v_recorded := v_recorded + 1;
    v_max := greatest(coalesce(v_max, '-infinity'::timestamptz), least(v_occurred, p_at));
  end loop;
  if v_recorded > 0 then
    update core.driver_duty d set position_at = greatest(coalesce(d.position_at, '-infinity'::timestamptz), v_max) where d.driver_id = v_actor;
  end if;
  return jsonb_build_object('recorded', v_recorded, 'ignored', v_ignored);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;
