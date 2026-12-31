-- SUI-01, SUI-03, R503: the start of the window an order is expected in (web test of 31 Dec, fault 53).
-- `core.expected_at` (0210) gives its end; alone, it read as "around 20:00" when the driver may come from 16:00. Same rule, same parcels: the
-- window the recipient picked (the latest one), else the delivery slot of a scheduled order, else null: the expected time is no window.
create function core.expected_from(p_order uuid, p_slot_start timestamptz) returns timestamptz
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select case when count(*) = 0 then p_slot_start
              when count(*) = count(v.end_at) then (array_agg(v.start_at order by v.end_at desc, v.start_at))[1] end
    from (select c.start_at, c.end_at
            from core.parcels p
            join lateral (select x.id from core.mission_failures x
                           where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
            left join core.recipient_slot_choices c on c.parcel_id = p.id and c.failure_id = f.id
           where p.order_id = p_order and p.status not in ('returning', 'returned', 'lost', 'canceled')
             and (p.status <> 'handed_over' or c.end_at is not null)) v
$$;
revoke execute on function core.expected_from(uuid, timestamptz) from public;
grant execute on function core.expected_from(uuid, timestamptz) to fastgo_app, fastgo_public_reader;
grant create on schema core to fastgo_order_writer;
alter function core.expected_from(uuid, timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;

grant select (delivery_slot_start) on core.orders to fastgo_public_reader; -- 0051 gave the end

-- ---- public tracking and the recipient link: 0210's bodies, with `eta_from` ------------------------------------------------------------------
grant create on schema core to fastgo_public_reader;
select set_config('role', 'fastgo_public_reader', true);

create or replace function core.tracking(p_number text, p_locale text) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
           'status', o.status,
           'eta_at', (select to_char(core.expected_at(o.id, core.promised_at(o.service, pk.at, o.delivery_slot_end)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
           'eta_from', (select to_char(core.expected_from(o.id, case when o.service = 'scheduled' then o.delivery_slot_start end) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
           'history', coalesce((select jsonb_agg(jsonb_build_object('status', e.to_status, 'at', e.occurred_at)
                                                 order by e.occurred_at, e.seq)
                                  from core.status_events e
                                 where e.order_id = o.id and e.subject_type = 'order'), '[]'::jsonb),
           'from_city', case p_locale when 'ar' then pz.name_ar when 'en' then pz.name_en else pz.name end,
           'to_city', case p_locale when 'ar' then dz.name_ar when 'en' then dz.name_en else dz.name end,
           'parcel_count', (select count(*) from core.parcels p where p.order_id = o.id and p.status <> 'canceled'),
           'parcel_outcomes', coalesce((select jsonb_agg(p.status order by p.position, p.id) from core.parcels p
                                         where p.order_id = o.id and p.status <> 'canceled'), '[]'::jsonb))
    from core.orders o
    left join core.addresses pa on pa.id = o.pickup_address_id
    left join core.recipients r on r.id = o.recipient_id
    left join core.addresses da on da.id = r.address_id
    left join core.zones pz on pz.id = coalesce(o.departure_zone_id, pa.zone_id)
    left join core.zones dz on dz.id = coalesce(o.arrival_zone_id, da.zone_id)
    left join lateral (select min(e.occurred_at) as at from core.status_events e
                        where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
   where o.tracking_number = p_number
$$;

create or replace function core.recipient_link_view(p_token_hash text, p_at timestamptz) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
           'tracking_number', o.tracking_number,
           'status', o.status,
           'eta_at', (select to_char(core.expected_at(o.id, core.promised_at(o.service, pk.at, o.delivery_slot_end)) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
           'eta_from', (select to_char(core.expected_from(o.id, case when o.service = 'scheduled' then o.delivery_slot_start end) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
           'history', coalesce((select jsonb_agg(jsonb_build_object('status', e.to_status, 'at', e.occurred_at)
                                                 order by e.occurred_at, e.seq)
                                  from core.status_events e
                                 where e.order_id = o.id and e.subject_type = 'order'), '[]'::jsonb),
           'locale', rl.locale,
           'sender_name', c.legal_name,
           -- what is STILL to pay at the door: the COD of the parcels not over (not handed over, returning, returned, lost or canceled),
           -- plus the freight when the recipient pays it, the order has not ended (ended_at, set by core.orders_touch) and no mission has
           -- recorded it yet (0166: a partly delivered order)
           'amount_due_millimes',
             coalesce((select sum(p.cod_millimes) from core.parcels p
                        where p.order_id = o.id and p.status not in ('handed_over', 'returning', 'returned', 'lost', 'canceled')), 0)
             + case when o.freight_payer = 'recipient' and o.ended_at is null and not core.order_freight_recorded(o.id)
                    then o.total_millimes else 0 end,
           'address', coalesce(da.line, ''),
           'landmark', nullif(da.landmark, ''),
           -- the order's delivery instructions, "" when none (the recipient's own text, shown to them)
           'instructions', coalesce(o.delivery_instructions, ''),
           'parcels', coalesce((select jsonb_agg(jsonb_build_object(
                                  'position', p.position,
                                  'status', p.status,
                                  'sealed', case when p.status in ('handed_over', 'returning', 'returned', 'lost', 'canceled') or dc.expires_at <= p_at
                                                 then null else dc.code_sealed end)
                                order by p.position, p.id)
                                  from core.parcels p
                                  left join core.delivery_codes dc on dc.parcel_id = p.id
                                 where p.order_id = o.id and p.status <> 'canceled'), '[]'::jsonb))
    from core.recipient_link(p_token_hash, p_at) rl
    join core.orders o on o.tracking_number = rl.tracking_number
    left join core.companies c on c.id = o.owner_company_id
    left join core.recipients r on r.id = o.recipient_id
    left join core.addresses da on da.id = r.address_id
    left join lateral (select min(e.occurred_at) as at from core.status_events e
                        where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
$$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_public_reader;
