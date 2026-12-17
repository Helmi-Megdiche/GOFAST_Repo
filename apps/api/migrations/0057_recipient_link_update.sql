-- GH-38 SUI-03 R503 R903 R406 D2 T12 T50: the recipient acts on the link (PATCH /v1/recipient-links/{token}). Numbered 0057: main has 0056.
--
-- * Two tables, no right for the app (the recipient has no account: the definers below are the only way in and out):
--   `core.recipient_positions` (one row per order: the position the recipient shared, erased when the link stops working, R406; never read by a
--   staff route) and `core.recipient_slot_choices` (one row per parcel: the window picked after the parcel's latest failure). A choice is
--   READ only while the parcel is `delivery_failed` AND its `failure_id` is the parcel's latest failure: a retry or a return (the parcel leaves
--   `delivery_failed`) and a new failure clear it with no trigger and no change to the dispatch code.
-- * Definers: `recipient_link_extra` (what the page adds: the failures, the choices, the position time; the offer itself is the pure rule of
--   packages/domain, computed by the API), `recipient_link_lock` (the order FOR NO KEY UPDATE, the lock order of 0012, so the answer and the
--   write see the same state), `recipient_link_apply` (all the writes of one PATCH, in one transaction, after the API checked them),
--   `sms_slot_payload` (the sender's phone and language, read when the SMS leaves, R105), `purge_recipient_positions` (R406).
-- * `core.driver_missions` gains the position of the delivery leg and `core.parcel_queue` the picked window.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_public_reader', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET')
     or not pg_has_role(current_user, 'fastgo_driver_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_public_reader, fastgo_order_writer and fastgo_driver_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- tables ----------------------------------------------------------------------------------------------------------------------------
create table core.recipient_positions (
  order_id uuid primary key references core.orders (id),
  lat double precision not null check (lat between -90 and 90),
  lng double precision not null check (lng between -180 and 180),
  accuracy_m double precision not null check (accuracy_m between 0 and 100000),
  shared_at timestamptz not null
);
create table core.recipient_slot_choices (
  parcel_id uuid primary key references core.parcels (id),
  failure_id uuid not null references core.mission_failures (id),
  start_at timestamptz not null,
  end_at timestamptz not null,
  chosen_at timestamptz not null,
  check (end_at > start_at)
);
alter table core.recipient_positions enable row level security;
alter table core.recipient_positions force row level security;
alter table core.recipient_slot_choices enable row level security;
alter table core.recipient_slot_choices force row level security;
revoke all on core.recipient_positions, core.recipient_slot_choices from public;

-- ---- what each definer's owner may read and write ---------------------------------------------------------------------------------------
-- The writer of the PATCH (fastgo_order_writer).
grant select, insert, update, delete on core.recipient_positions, core.recipient_slot_choices to fastgo_order_writer;
create policy order_writer_all on core.recipient_positions for all to fastgo_order_writer using (true) with check (true);
create policy order_writer_all on core.recipient_slot_choices for all to fastgo_order_writer using (true) with check (true);
grant select (id, order_id, token_hash, locale, expires_at) on core.recipient_links to fastgo_order_writer;
grant update (locale) on core.recipient_links to fastgo_order_writer;
create policy order_writer_select on core.recipient_links for select to fastgo_order_writer using (true);
-- The update policies below are column-limited by the grants; only core.recipient_link_apply relies on them.
create policy order_writer_update on core.recipient_links for update to fastgo_order_writer using (true) with check (true);
grant select (ended_at, recipient_locale, sender_phone, recipient_id, owner_account_id, owner_company_id, created_by) on core.orders to fastgo_order_writer;
grant update (recipient_locale, recipient_id) on core.orders to fastgo_order_writer;
grant select (owner_account_id, owner_company_id, label, line, landmark, location, zone_id, archived_at) on core.addresses to fastgo_order_writer;
grant insert (owner_account_id, owner_company_id, line, landmark, location, zone_id, archived_at) on core.addresses to fastgo_order_writer;
grant update (landmark) on core.addresses to fastgo_order_writer;
-- The in-place landmark update must not touch a company's billing address.
grant select (id, billing_address_id) on core.companies to fastgo_order_writer;
create policy order_writer_select on core.companies for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.addresses for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.addresses for update to fastgo_order_writer using (true) with check (true);
grant select (owner_account_id, owner_company_id, name, address_id, locale, archived_at) on core.recipients to fastgo_order_writer;
grant insert (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, archived_at) on core.recipients to fastgo_order_writer;
create policy order_writer_insert on core.recipients for insert to fastgo_order_writer with check (true);
grant select (locale) on core.accounts to fastgo_order_writer;
grant insert (topic, payload) on core.outbox to fastgo_order_writer;
create policy order_writer_insert on core.outbox for insert to fastgo_order_writer with check (true);

-- The reader of the page (fastgo_public_reader): the failures and what the recipient picked and shared.
grant select (attempts) on core.parcels to fastgo_public_reader;
grant select (id, parcel_id, reason_code, occurred_at) on core.mission_failures to fastgo_public_reader;
create policy definer_select on core.mission_failures for select to fastgo_public_reader using (true);
-- Only `shared_at` of a position: the public reader never sees where the recipient is.
grant select (order_id, shared_at) on core.recipient_positions to fastgo_public_reader;
grant select on core.recipient_slot_choices to fastgo_public_reader;
create policy definer_select on core.recipient_positions for select to fastgo_public_reader using (true);
create policy definer_select on core.recipient_slot_choices for select to fastgo_public_reader using (true);

-- The driver's mission read: the position of the order, and the links (to know the link lives; no token hash).
grant select on core.recipient_positions to fastgo_driver_writer;
create policy driver_writer_select on core.recipient_positions for select to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = recipient_positions.order_id and m.driver_id = core.app_user_id()));
grant select (order_id, expires_at) on core.recipient_links to fastgo_driver_writer;
create policy driver_writer_select on core.recipient_links for select to fastgo_driver_writer
  using (exists (select 1 from core.missions m where m.order_id = recipient_links.order_id and m.driver_id = core.app_user_id()));

-- The staff queue read (fastgo_order_writer owns core.parcel_queue; the grant above already covers the choices).

-- ---- definers owned by the reader and the writer ----------------------------------------------------------------------------------------
grant create on schema core to fastgo_public_reader, fastgo_order_writer;

-- What the page adds to `recipient_link_view`: `ended`, the failed parcels (the offer is computed from them by the API), the choices that are
-- still valid, and when a position was shared (never the position). Null for an unknown, expired or closed link, like the view.
create function core.recipient_link_extra(p_token_hash text, p_at timestamptz) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
           'ended', o.ended_at is not null,
           'failed', coalesce((select jsonb_agg(jsonb_build_object('parcel_id', p.id, 'attempts', p.attempts, 'failure_id', f.id,
                                  'reason_code', f.reason_code,
                                  'at', to_char(f.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by f.occurred_at, p.id)
                                 from core.parcels p
                                 join lateral (select x.id, x.reason_code, x.occurred_at from core.mission_failures x
                                                where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
                                where p.order_id = o.id and p.status = 'delivery_failed'), '[]'::jsonb),
           'choices', coalesce((select jsonb_agg(jsonb_build_object('parcel_id', c.parcel_id,
                                  'start_at', to_char(c.start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                  'end_at', to_char(c.end_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                  'chosen_at', to_char(c.chosen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by c.chosen_at, c.parcel_id)
                                 from core.recipient_slot_choices c
                                 join core.parcels p on p.id = c.parcel_id and p.order_id = o.id and p.status = 'delivery_failed'
                                where c.failure_id = (select x.id from core.mission_failures x where x.parcel_id = p.id
                                                       order by x.occurred_at desc, x.id desc limit 1)), '[]'::jsonb),
           'position_shared_at', (select to_char(rp.shared_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                                    from core.recipient_positions rp where rp.order_id = o.id))
    from core.recipient_link(p_token_hash, p_at) rl
    join core.orders o on o.tracking_number = rl.tracking_number
$$;

-- Locks the order of a live link (FOR NO KEY UPDATE, as `core.lock_order`) and says whether there is one.
create function core.recipient_link_lock(p_token_hash text, p_at timestamptz) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  select o.id into v_order from core.recipient_links l join core.orders o on o.id = l.order_id
   where l.token_hash = p_token_hash and l.expires_at > p_at and (o.ended_at is null or o.ended_at + interval '24 hours' > p_at);
  if not found then return false; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  return true;
end $$;

-- The writes of one PATCH. The API checked the values against the offer first (it holds the pure rule); this is the last line: the order has
-- not ended (55000, hint `orderEnded`), the position is in range. NULL = not sent. `p_landmark` '' clears. The window applies to every
-- parcel that is `delivery_failed` with fewer than `p_attempts_max` failed attempts (the same set as the offer). Returns, as a number, how many
-- choices changed (0 for a replay); a changed choice writes ONE sender SMS row (template key + order + window, no phone), unless the order
-- has no sender phone. The caller holds the order lock (`recipient_link_lock`).
create function core.recipient_link_apply(p_token_hash text, p_at timestamptz, p_locale text, p_landmark text, p_position jsonb,
                                          p_slot_start timestamptz, p_slot_end timestamptz, p_attempts_max integer) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
  v_ended timestamptz;
  v_link uuid;
  v_link_locale text;
  v_order_locale text;
  v_recipient uuid;
  v_sender_phone text;
  v_addr record;
  v_r record;
  v_new_addr uuid;
  v_new_rcp uuid;
  v_n integer := 0;
  v_rows integer;
  v_parcel uuid;
  v_failure uuid;
begin
  if p_token_hash is null or p_at is null then
    raise exception 'p_token_hash and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  select o.id, o.ended_at, l.id, l.locale, o.recipient_locale, o.recipient_id, o.sender_phone
    into v_order, v_ended, v_link, v_link_locale, v_order_locale, v_recipient, v_sender_phone
    from core.recipient_links l join core.orders o on o.id = l.order_id
   where l.token_hash = p_token_hash and l.expires_at > p_at and (o.ended_at is null or o.ended_at + interval '24 hours' > p_at);
  if not found then raise exception 'link not found' using errcode = 'no_data_found'; end if;
  if v_ended is not null and (p_landmark is not null or p_position is not null or p_slot_start is not null) then
    raise exception 'the order has ended' using errcode = '55000', hint = 'orderEnded';
  end if;
  if (p_slot_start is null) <> (p_slot_end is null) or p_slot_end <= p_slot_start then
    raise exception 'slot is a start and a later end' using errcode = '22023', hint = 'slot';
  end if;

  -- R903, R904: the link and the order (the next SMS reads the order's language)
  if p_locale is not null then
    if p_locale not in ('fr', 'ar', 'en') then raise exception 'locale' using errcode = '22023', hint = 'locale'; end if;
    if v_link_locale <> p_locale then update core.recipient_links set locale = p_locale where id = v_link; end if;
    if v_order_locale <> p_locale then update core.orders set recipient_locale = p_locale where id = v_order; end if;
  end if;

  -- The landmark of THIS order's delivery address. A row that is also the address book's (not archived), or that another recipient or order
  -- uses, is copied first (archived, as every row an order makes) and the order is pointed at the copy.
  if p_landmark is not null then
    select r.id, r.name, r.phone_e164, r.locale, r.owner_account_id, r.owner_company_id, r.archived_at as r_archived, r.address_id
      into v_r from core.recipients r where r.id = v_recipient;
    select a.id, a.landmark, a.archived_at, a.line, a.location, a.zone_id, a.owner_account_id, a.owner_company_id
      into v_addr from core.addresses a where a.id = v_r.address_id;
    if v_addr.id is not null and v_addr.landmark is distinct from p_landmark then
      if v_addr.archived_at is null or v_r.r_archived is null
         or exists (select 1 from core.recipients x where x.address_id = v_addr.id and x.id <> v_r.id)
         or exists (select 1 from core.orders x where x.recipient_id = v_r.id and x.id <> v_order)
         or exists (select 1 from core.orders x where x.pickup_address_id = v_addr.id)
         or exists (select 1 from core.companies c where c.billing_address_id = v_addr.id) then
        insert into core.addresses (owner_account_id, owner_company_id, line, landmark, location, zone_id, archived_at)
          values (v_addr.owner_account_id, v_addr.owner_company_id, v_addr.line, p_landmark, v_addr.location, v_addr.zone_id, p_at)
          returning id into v_new_addr;
        insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, archived_at)
          values (v_r.owner_account_id, v_r.owner_company_id, v_r.name, v_r.phone_e164, v_new_addr, v_r.locale, p_at)
          returning id into v_new_rcp;
        update core.orders set recipient_id = v_new_rcp where id = v_order;
      else
        update core.addresses set landmark = p_landmark where id = v_addr.id;
      end if;
    end if;
  end if;

  -- D2: the position replaces the previous one; the same values again write nothing (replay by state)
  if p_position is not null then
    if jsonb_typeof(p_position -> 'lat') is distinct from 'number' or jsonb_typeof(p_position -> 'lng') is distinct from 'number'
       or jsonb_typeof(p_position -> 'accuracy_m') is distinct from 'number'
       or (p_position ->> 'lat')::double precision not between -90 and 90 or (p_position ->> 'lng')::double precision not between -180 and 180
       or (p_position ->> 'accuracy_m')::double precision not between 0 and 100000 then
      raise exception 'position out of range' using errcode = '22023', hint = 'position';
    end if;
    insert into core.recipient_positions (order_id, lat, lng, accuracy_m, shared_at)
      values (v_order, (p_position ->> 'lat')::double precision, (p_position ->> 'lng')::double precision,
              (p_position ->> 'accuracy_m')::double precision, p_at)
      on conflict (order_id) do update set lat = excluded.lat, lng = excluded.lng, accuracy_m = excluded.accuracy_m, shared_at = excluded.shared_at
      where (core.recipient_positions.lat, core.recipient_positions.lng, core.recipient_positions.accuracy_m)
            is distinct from (excluded.lat, excluded.lng, excluded.accuracy_m);
  end if;

  -- R503: one choice per covered parcel, bound to the parcel's latest failure
  if p_slot_start is not null then
    for v_parcel in select p.id from core.parcels p
                     where p.order_id = v_order and p.status = 'delivery_failed' and p.attempts < p_attempts_max order by p.id loop
      select x.id into v_failure from core.mission_failures x where x.parcel_id = v_parcel order by x.occurred_at desc, x.id desc limit 1;
      if v_failure is null then continue; end if;
      insert into core.recipient_slot_choices (parcel_id, failure_id, start_at, end_at, chosen_at)
        values (v_parcel, v_failure, p_slot_start, p_slot_end, p_at)
        on conflict (parcel_id) do update set failure_id = excluded.failure_id, start_at = excluded.start_at, end_at = excluded.end_at,
                                              chosen_at = excluded.chosen_at
        where (core.recipient_slot_choices.failure_id, core.recipient_slot_choices.start_at, core.recipient_slot_choices.end_at)
              is distinct from (excluded.failure_id, excluded.start_at, excluded.end_at);
      get diagnostics v_rows = row_count;
      v_n := v_n + v_rows;
    end loop;
    if v_n > 0 and v_sender_phone is not null then
      insert into core.outbox (topic, payload)
        values ('sms.slot', jsonb_build_object('order_id', v_order,
                  'start_at', to_char(p_slot_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'end_at', to_char(p_slot_end at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
    end if;
  end if;
  return v_n;
end $$;

-- T12: the sender's SMS reads the phone and the language when it leaves, nothing before (R105: nothing for a closed account).
create function core.sms_slot_payload(p_order uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('phone', o.sender_phone, 'tracking_number', o.tracking_number,
           'locale', coalesce((select a.locale from core.accounts a where a.id = o.owner_account_id),
                              (select a.locale from core.accounts a where a.id = o.created_by), 'fr'))
    from core.orders o
   where o.id = p_order and o.sender_phone is not null
     and not exists (select 1 from core.accounts a where a.id = o.owner_account_id and a.status = 'closed')
$$;

-- R406: the position is erased once no link of the order works (every link expired, or the order ended more than 24 h ago). Returns the count.
create function core.purge_recipient_positions(p_at timestamptz) returns integer
  language sql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
  with d as (
    delete from core.recipient_positions rp using core.orders o
     where o.id = rp.order_id
       and (o.ended_at + interval '24 hours' <= p_at
            or not exists (select 1 from core.recipient_links l where l.order_id = o.id and l.expires_at > p_at))
    returning 1)
  select count(*)::integer from d
$$;

revoke execute on function core.recipient_link_extra(text, timestamptz) from public;
revoke execute on function core.recipient_link_lock(text, timestamptz) from public;
revoke execute on function core.recipient_link_apply(text, timestamptz, text, text, jsonb, timestamptz, timestamptz, integer) from public;
revoke execute on function core.sms_slot_payload(uuid) from public;
revoke execute on function core.purge_recipient_positions(timestamptz) from public;
grant execute on function core.recipient_link_extra(text, timestamptz) to fastgo_app;
grant execute on function core.recipient_link_lock(text, timestamptz) to fastgo_app;
grant execute on function core.recipient_link_apply(text, timestamptz, text, text, jsonb, timestamptz, timestamptz, integer) to fastgo_app;
grant execute on function core.sms_slot_payload(uuid) to fastgo_worker;
grant execute on function core.purge_recipient_positions(timestamptz) to fastgo_worker;
alter function core.recipient_link_extra(text, timestamptz) owner to fastgo_public_reader;
alter function core.recipient_link_lock(text, timestamptz) owner to fastgo_order_writer;
alter function core.recipient_link_apply(text, timestamptz, text, text, jsonb, timestamptz, timestamptz, integer) owner to fastgo_order_writer;
alter function core.sms_slot_payload(uuid) owner to fastgo_order_writer;
alter function core.purge_recipient_positions(timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_public_reader, fastgo_order_writer;

-- ---- the driver's mission read, with the position (as 0033, one more group of columns) -----------------------------------------------------
grant create on schema core to fastgo_driver_writer;
select set_config('role', 'fastgo_driver_writer', true);
drop function core.driver_missions(text[], timestamptz, uuid, integer, timestamptz, uuid);

create function core.driver_missions(p_statuses text[], p_after_offered timestamptz, p_after_id uuid, p_limit integer, p_at timestamptz,
                                     p_id uuid default null)
  returns table (id uuid, order_id uuid, tracking_number text, kind text, status text, offered_at timestamptz, cursor_at text,
                 expires_at timestamptz, arrived_at timestamptz, finished_at timestamptz, service text,
                 pickup_name text, pickup_street text, pickup_zone_id uuid, pickup_zone_name text, pickup_note text,
                 pickup_latitude double precision, pickup_longitude double precision, pickup_window_start timestamptz, pickup_window_end timestamptz,
                 delivery_name text, delivery_street text, delivery_zone_id uuid, delivery_zone_name text, delivery_note text,
                 delivery_latitude double precision, delivery_longitude double precision, delivery_window_start timestamptz, delivery_window_end timestamptz,
                 parcel_count integer, parcel_size text, weight_grams bigint, cash_to_collect_millimes bigint, proof_level text,
                 accepted_at timestamptz,
                 delivery_position_lat double precision, delivery_position_lng double precision, delivery_position_accuracy_m double precision,
                 delivery_position_shared_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select m.id, m.order_id, o.tracking_number, m.kind, m.status, m.offered_at,
         to_char(m.offered_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
         m.expires_at, m.arrived_at, m.finished_at, o.service,
         o.sender_name, pa.line, coalesce(o.departure_zone_id, pa.zone_id), dz.name,
         case when m.status = 'proposed' then null else nullif(pa.landmark, '') end,
         public.ST_Y(pa.location::public.geometry), public.ST_X(pa.location::public.geometry), o.pickup_slot_start, o.pickup_slot_end,
         case when m.status = 'proposed' then null else r.name end, coalesce(ra.line, ''), coalesce(o.arrival_zone_id, ra.zone_id), az.name,
         case when m.status = 'proposed' then null else nullif(ra.landmark, '') end, public.ST_Y(ra.location::public.geometry), public.ST_X(ra.location::public.geometry),
         o.delivery_slot_start, o.delivery_slot_end,
         p.n, coalesce(p.size, 'document'), p.weight,
         nullif(case when m.kind = 'delivery' then p.cod + (case when o.payment_mode = 'cashDelivery' then o.total_millimes else 0 end)
                     else (case when o.payment_mode = 'cashPickup' then o.total_millimes else 0 end) end, 0),
         coalesce(p.proof, 'codeOrPhotoWithPosition'), m.accepted_at,
         pos.lat, pos.lng, pos.accuracy_m, pos.shared_at
    from core.missions m
    join core.orders o on o.id = m.order_id
    join core.addresses pa on pa.id = o.pickup_address_id
    join core.recipients r on r.id = o.recipient_id
    left join core.addresses ra on ra.id = r.address_id
    left join core.zones dz on dz.id = coalesce(o.departure_zone_id, pa.zone_id)
    left join core.zones az on az.id = coalesce(o.arrival_zone_id, ra.zone_id)
    -- SUI-03 (D2): the position the recipient shared, on the delivery leg only, from `accepted` to `arrived`, while the order has not ended
    -- and the link lives (R406: the worker erases it too). No staff route reads it.
    left join core.recipient_positions pos on pos.order_id = o.id and m.kind = 'delivery' and m.status in ('accepted', 'arrived')
         and o.ended_at is null
         and exists (select 1 from core.recipient_links l where l.order_id = o.id and l.expires_at > p_at)
    cross join lateral (
      select count(*)::integer as n,
             (array['document', 'small', 'medium', 'large'])[max(case pc.size when 'document' then 1 when 'small' then 2 when 'medium' then 3 else 4 end)] as size,
             coalesce(sum(pc.weight_declared_g), 0)::bigint as weight,
             coalesce(sum(pc.cod_millimes), 0)::bigint as cod,
             (array['codeOrPhotoWithPosition', 'codeOrSignatureAndPhoto', 'codeOrAgentPhoneWithSignatureAndPhoto'])
               [max(case pc.proof_level when 'codeOrPhotoWithPosition' then 1 when 'codeOrSignatureAndPhoto' then 2 else 3 end)] as proof
        from core.parcels pc where pc.order_id = m.order_id and pc.status <> 'canceled') p
   where m.driver_id = core.app_user_id()
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'driver' and a.status = 'active')
     and coalesce(o.departure_zone_id, pa.zone_id) is not null and coalesce(o.arrival_zone_id, ra.zone_id) is not null
     and (p_id is not null or (
       m.status in ('proposed', 'accepted', 'arrived')
       -- RV-23: a `proposed` mission with no end (expires_at NULL, G-32) never expires; the other states have no end to compare.
       -- "After it" (the contract): at p_at = expires_at the offer is still on, as accept and refuse say (N1 of review round 1).
       and (m.status <> 'proposed' or m.expires_at is null or m.expires_at >= p_at)
       and (m.status <> 'proposed' or o.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled'))))
     and (p_statuses is null or m.status = any (p_statuses))
     and (p_id is null or m.id = p_id)
     and (p_after_offered is null
          or (m.offered_at, m.id) > (p_after_offered, coalesce(p_after_id, '00000000-0000-0000-0000-000000000000'::uuid)))
   order by m.offered_at, m.id
   limit p_limit
$$;

revoke execute on function core.driver_missions(text[], timestamptz, uuid, integer, timestamptz, uuid) from public;
grant execute on function core.driver_missions(text[], timestamptz, uuid, integer, timestamptz, uuid) to fastgo_app;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_driver_writer;

-- ---- the staff queue, with the window the recipient picked (as 0049, three more columns) ---------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);
drop function core.parcel_queue(text[], integer, timestamptz, uuid, integer);

create function core.parcel_queue(p_status text[], p_after_g integer, p_after_t timestamptz, p_after_id uuid, p_limit integer)
  returns table (parcel_id uuid, barcode text, order_id uuid, tracking_number text, status text, attempts integer,
                 failure_reason text, failure_note text, failure_at timestamptz, failure_photo uuid, cursor_g integer, cursor_t text,
                 recipient_slot_start timestamptz, recipient_slot_end timestamptz, recipient_slot_chosen_at timestamptz)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['operations', 'agent', 'logistics', 'customer_service', 'admin']);
  return query
  with q as (
    select p.id as pid, p.barcode as pbarcode, p.order_id as poid, o.tracking_number as ptn, p.status as pstatus, p.attempts as pattempts,
           f.reason_code as freason, f.reason_note as fnote, f.occurred_at as fat, f.photo_id as fphoto,
           case when f.id is null then 1 else 0 end as g, coalesce(f.occurred_at, o.created_at) as t,
           rc.start_at as rcs, rc.end_at as rce, rc.chosen_at as rcc
      from core.parcels p
      join core.orders o on o.id = p.order_id
      left join lateral (select x.id, x.reason_code, x.reason_note, x.occurred_at, x.photo_id from core.mission_failures x
                          where x.parcel_id = p.id order by x.occurred_at desc, x.id desc limit 1) f on true
      -- SUI-03 (T12): the window the recipient picked after THIS failure, while the parcel is still `delivery_failed` (a retry or a return clears it)
      left join core.recipient_slot_choices rc on rc.parcel_id = p.id and p.status = 'delivery_failed' and rc.failure_id = f.id
     where p.status = any (p_status)
  )
  select q.pid, q.pbarcode, q.poid, q.ptn, q.pstatus, q.pattempts, q.freason, q.fnote, q.fat, q.fphoto, q.g,
         to_char(q.t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), q.rcs, q.rce, q.rcc
    from q
   where p_after_id is null or q.g > p_after_g or (q.g = p_after_g and (q.t < p_after_t or (q.t = p_after_t and q.pid < p_after_id)))
   order by q.g, q.t desc, q.pid desc
   limit p_limit;
end $$;

revoke execute on function core.parcel_queue(text[], integer, timestamptz, uuid, integer) from public;
grant execute on function core.parcel_queue(text[], integer, timestamptz, uuid, integer) to fastgo_app;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
