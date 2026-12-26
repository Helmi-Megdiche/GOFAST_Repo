-- ZC8 (GES-03, screens AL20 and AL03): the driver reads their own vehicle and papers.
--
-- * The rules are those of the back office: a date that is null is missing, one before today in Africa/Tunis is expired (R302,
--   `core.driver_block_reasons`, 0142), and a paper is to renew when it ends within `p_soon` days (0119). The licence never blocks.
-- * Dates only, never the documents library; the vehicle's internal `name` stays with the staff.
-- * Owner fastgo_order_writer: it already reads the vehicles and the profiles, and owns `core.own_driver()`: no new grant on a table.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create function core.own_vehicle_papers(p_at timestamptz, p_soon integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_driver uuid := core.own_driver();
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
begin
  if p_at is null or p_soon is null then
    raise exception 'p_at and p_soon are required' using errcode = 'null_value_not_allowed';
  end if;
  -- one row whatever the driver has: no vehicle, no profile, or both
  return (
    select jsonb_build_object(
             'vehicle', case when v.id is not null then jsonb_build_object('kind', v.kind, 'plate', v.plate) end,
             'papers', (
               select jsonb_agg(jsonb_build_object(
                        'paper', x.paper,
                        'state', case when x.day is null then 'missing' when x.day < v_today then 'expired' else 'ok' end,
                        'until', to_char(x.day, 'YYYY-MM-DD'),
                        'days_left', x.day - v_today,
                        'to_renew', coalesce(x.day - v_today <= p_soon, false),
                        'blocks_missions', x.paper <> 'licence' and coalesce(x.day < v_today, true)) order by x.rank)
                 from (values (1, 'licence', p.licence_until), (2, 'insurance', v.insurance_until),
                              (3, 'inspection', v.inspection_until)) x (rank, paper, day)))
      from (select v_driver as id) d
      left join core.driver_profiles p on p.driver_id = d.id
      left join core.vehicles v on v.driver_id = d.id);
end $$;
revoke execute on function core.own_vehicle_papers(timestamptz, integer) from public;
grant execute on function core.own_vehicle_papers(timestamptz, integer) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
