-- YC1 (CMD-11): a landmark the recipient corrected through the link (SUI-03) is theirs, for the driver: it may hold a door code. "Order again"
-- (`getOrderCopy`) gives a past order's address back to its sender, so the row says who wrote the landmark. `recipient_link_apply` is the one of
-- 0057 with that mark set in its two landmark writes; nothing else changes. Its owner and grants stay (create or replace).
-- A staff edit (0165) gives the order a new address row, often with the same landmark typed again: the trigger carries the mark over, whatever
-- the new text is. No backfill: nothing said who wrote a landmark before, and no real order exists yet.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

alter table core.addresses add column landmark_by_recipient boolean not null default false;
grant select (landmark_by_recipient), insert (landmark_by_recipient), update (landmark_by_recipient) on core.addresses to fastgo_order_writer;
grant select (landmark_by_recipient) on core.addresses to fastgo_readonly;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create or replace function core.recipient_link_apply(p_token_hash text, p_at timestamptz, p_locale text, p_landmark text, p_position jsonb,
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
        insert into core.addresses (owner_account_id, owner_company_id, line, landmark, location, zone_id, archived_at, landmark_by_recipient)
          values (v_addr.owner_account_id, v_addr.owner_company_id, v_addr.line, p_landmark, v_addr.location, v_addr.zone_id, p_at, true)
          returning id into v_new_addr;
        insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, archived_at)
          values (v_r.owner_account_id, v_r.owner_company_id, v_r.name, v_r.phone_e164, v_new_addr, v_r.locale, p_at)
          returning id into v_new_rcp;
        update core.orders set recipient_id = v_new_rcp where id = v_order;
      else
        update core.addresses set landmark = p_landmark, landmark_by_recipient = true where id = v_addr.id;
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

create function core.keep_landmark_mark() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if exists (select 1 from core.recipients r join core.addresses a on a.id = r.address_id where r.id = old.recipient_id and a.landmark_by_recipient) then
    update core.addresses a set landmark_by_recipient = true
      from core.recipients r where r.id = new.recipient_id and a.id = r.address_id and not a.landmark_by_recipient;
  end if;
  return null;
end $$;
revoke execute on function core.keep_landmark_mark() from public;
-- Creating the trigger needs it; the trigger itself asks nothing of the caller.
grant execute on function core.keep_landmark_mark() to fastgo_migrator;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

create trigger orders_keep_landmark_mark after update of recipient_id on core.orders
  for each row when (old.recipient_id is distinct from new.recipient_id) execute function core.keep_landmark_mark();
