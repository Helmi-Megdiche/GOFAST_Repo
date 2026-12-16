-- GH-272 SUI-01: the promised time of an order (`eta_at`) on public tracking, in the order list and in the detail (P1c).
-- Numbered 0051: main has 0050_proof_images.sql, so this one stays above it (the unit test of the numbers checks it). The number may be
-- renamed at merge; it appears only in the file name and in this line.
--
-- The rule (Helmi, 15 Dec 2026), the same CASE as the dashboard of 0038: Express = first `picked_up` event + 12 h; Standard = the next
-- Africa/Tunis midnight after that event; scheduled = the end of the delivery slot. Null while the anchor is null (no pickup yet, no slot).
-- STABLE, not IMMUTABLE: `timestamptz + interval` depends on the session time zone setting.

create function core.promised_at(p_service text, p_picked_up_at timestamptz, p_slot_end timestamptz) returns timestamptz
  language sql stable set search_path = pg_catalog, pg_temp as $$
  select case p_service
           when 'express' then p_picked_up_at + interval '12 hours'
           when 'standard' then ((date_trunc('day', p_picked_up_at at time zone 'Africa/Tunis') + interval '1 day') at time zone 'Africa/Tunis')
           else p_slot_end
         end
$$;
revoke execute on function core.promised_at(text, timestamptz, timestamptz) from public;
grant execute on function core.promised_at(text, timestamptz, timestamptz) to fastgo_app, fastgo_public_reader, fastgo_order_writer;

-- Public tracking reads the two more columns of the order (by column, R405: no personal field).
grant select (service, delivery_slot_end) on core.orders to fastgo_public_reader;

-- core.tracking(text, text) as in 0011, with `eta_at` filled (UTC ISO with milliseconds, the format of the dashboard). The migrator cannot
-- replace a function it does not own (no inherit): its owner `fastgo_public_reader` replaces it, with CREATE lent for this statement only
-- (as 0027). The role switch is local to the migration's transaction. `create or replace` keeps the owner and the grants.
grant create on schema core to fastgo_public_reader;
select set_config('role', 'fastgo_public_reader', true);
create or replace function core.tracking(p_number text, p_locale text) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
           'status', o.status,
           'eta_at', (select to_char(core.promised_at(o.service, pk.at, o.delivery_slot_end) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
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
select set_config('role', 'none', true);
revoke create on schema core from fastgo_public_reader;
