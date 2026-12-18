-- BO-04 DR06: staff change an order before pickup, with a new price (PATCH /v1/orders/{id}). Numbered 0059: main has 0058.
--
-- * ONE definer, core.edit_order, writes the whole edit: the order's columns, its parcels, the new address and recipient rows, the end of the
--   old links and the erased position. The app login gets NO new column right on core.orders or core.parcels (RV-21: 0004 "money, owner and
--   tracking are never updated", 0012 took the status away): the writer role holds them, and only this function and the older definers run as it.
-- * The function re-checks everything under its own lock (RV-01, RV-04), as cancel_order (0012) and assign_mission (0044) do: the role
--   (staff_moves_orders), that the order is `received` or `confirmed`, and that no pickup mission of it is proposed, accepted or arrived.
--   The API checks first and answers 409 `notEditable` / `missionOpen`; here a failed check raises ED001 / ED002, which the API maps to the same
--   409, and nothing is written.
-- * The addresses and the recipient are the order's own rows, archived (0011): an edit never changes a row of the address book. The definer
--   writes NEW rows (same owner) and points the order at them, so logistics (who may not write a customer's rows) can edit too.
-- * R406: sms_tracking_payload (0011) now locks the order FOR SHARE, so a creation SMS that is being prepared and an edit of the phone cannot
--   interleave: the edit waits for the mint, then ends the link it made; or the edit committed first and the SMS reads the new phone.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- What the writer needs for the edit (it already reads the status, the slots, the zones and the parcel ids; the missions and the history time
-- come from 0012). The app login gets nothing here.
grant update (service, total_millimes, lines, null_lines, price_list_valid_from, departure_zone_id, arrival_zone_id, address_unconfirmed,
              sender_name, delivery_slot_start, delivery_slot_end, delivery_instructions, content, fragile, packaging, declared_value_millimes,
              pickup_address_id)
  on core.orders to fastgo_order_writer;
grant select (position) on core.parcels to fastgo_order_writer;
grant update (size, weight_declared_g, proof_level) on core.parcels to fastgo_order_writer;

-- A new recipient phone ends the links sent before (R406): the definer sets their expiry to the edit time (core.recipient_link, 0005, only reads
-- links that expire after the time asked, so the link view answers null, the 404 of an unknown token). The app has no UPDATE or DELETE on the table.
-- The position the recipient shared (0057) is erased; the writer already has delete on it.
grant update (expires_at) on core.recipient_links to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;

-- p_fields: {service, sender_name, pickup_slot_start, pickup_slot_end, delivery_slot_start, delivery_slot_end (null: none), departure_zone_id,
-- arrival_zone_id, address_unconfirmed, delivery_instructions, content, fragile, packaging, declared_value_millimes}, every key set (the API merged
-- the body into the stored order). p_price: null (the lines and the total stay as stored) or {total_millimes, lines, null_lines, price_list_valid_from}.
-- p_parcels: [{size, weight_g, proof_level}] in the order of the order's parcels (position, then id): all of them, none added or removed.
-- p_pickup, p_delivery: null (keep the row) or {line, landmark, x, y, zone_id} (x and y null: no pin). p_recipient: null or {name, phone, locale}
-- (the API merged them with the stored values; `phone` only when it is new: then the old links stop and the position is erased). A new
-- recipient row is made when the recipient, its address or its language change.
create function core.edit_order(p_order uuid, p_at timestamptz, p_fields jsonb, p_price jsonb, p_parcels jsonb, p_pickup jsonb, p_delivery jsonb,
                                p_recipient jsonb) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_owner_account uuid;
  v_owner_company uuid;
  v_rcp uuid;
  v_status text;
  v_addr uuid;
  v_new uuid;
  v_name text;
  v_phone text;
  v_locale text;
  v_at timestamptz;
  v_n integer;
begin
  if not core.staff_moves_orders() then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select o.owner_account_id, o.owner_company_id, o.recipient_id, o.status into v_owner_account, v_owner_company, v_rcp, v_status
    from core.orders o where o.id = p_order for no key update;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  -- The pickup missions are locked after the order, as in cancel_order and assign_mission: an assignment waits for this transaction or has
  -- committed before it, and is then seen below.
  perform 1 from core.missions m where m.order_id = p_order and m.kind = 'pickup' for no key update;
  if v_status not in ('received', 'confirmed') then
    raise exception 'order cannot be edited in this state: %', v_status using errcode = 'ED001';
  end if;
  perform 1 from core.missions m
   where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null;
  if found then raise exception 'order has an open pickup mission' using errcode = 'ED002'; end if;
  if p_fields is null or p_parcels is null or jsonb_typeof(p_parcels) <> 'array' then
    raise exception 'edit without its fields' using errcode = 'invalid_parameter_value';
  end if;

  v_at := core.history_time(p_order, p_at);
  perform set_config('app.at', v_at::text, true);

  if p_pickup is not null then
    insert into core.addresses (owner_account_id, owner_company_id, line, landmark, location, zone_id, archived_at)
      values (v_owner_account, v_owner_company, p_pickup ->> 'line', coalesce(p_pickup ->> 'landmark', ''),
              case when p_pickup ->> 'x' is null then null
                   else public.ST_SetSRID(public.ST_MakePoint((p_pickup ->> 'x')::double precision, (p_pickup ->> 'y')::double precision), 4326)::public.geography end,
              (p_pickup ->> 'zone_id')::uuid, v_at)
      returning id into v_new;
    update core.orders set pickup_address_id = v_new where id = p_order;
  end if;

  if p_delivery is not null or p_recipient is not null then
    select r.address_id into v_addr from core.recipients r where r.id = v_rcp;
    if p_delivery is not null then
      insert into core.addresses (owner_account_id, owner_company_id, line, landmark, location, zone_id, archived_at)
        values (v_owner_account, v_owner_company, p_delivery ->> 'line', coalesce(p_delivery ->> 'landmark', ''),
                case when p_delivery ->> 'x' is null then null
                     else public.ST_SetSRID(public.ST_MakePoint((p_delivery ->> 'x')::double precision, (p_delivery ->> 'y')::double precision), 4326)::public.geography end,
                (p_delivery ->> 'zone_id')::uuid, v_at)
        returning id into v_addr;
    end if;
    select r.name, r.phone_e164, r.locale into v_name, v_phone, v_locale from core.recipients r where r.id = v_rcp;
    insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, archived_at)
      values (v_owner_account, v_owner_company, coalesce(p_recipient ->> 'name', v_name), coalesce(p_recipient ->> 'phone', v_phone), v_addr,
              coalesce(p_recipient ->> 'locale', v_locale), v_at)
      returning id into v_new;
    update core.orders set recipient_id = v_new, recipient_locale = coalesce(p_recipient ->> 'locale', recipient_locale) where id = p_order;
    if p_recipient ->> 'phone' is not null then
      update core.recipient_links set expires_at = v_at where order_id = p_order and expires_at > v_at;
      delete from core.recipient_positions where order_id = p_order;
    end if;
  end if;

  update core.orders set
      service = p_fields ->> 'service',
      sender_name = p_fields ->> 'sender_name',
      pickup_slot_start = (p_fields ->> 'pickup_slot_start')::timestamptz,
      pickup_slot_end = (p_fields ->> 'pickup_slot_end')::timestamptz,
      delivery_slot_start = (p_fields ->> 'delivery_slot_start')::timestamptz,
      delivery_slot_end = (p_fields ->> 'delivery_slot_end')::timestamptz,
      departure_zone_id = (p_fields ->> 'departure_zone_id')::uuid,
      arrival_zone_id = (p_fields ->> 'arrival_zone_id')::uuid,
      address_unconfirmed = (p_fields ->> 'address_unconfirmed')::boolean,
      delivery_instructions = p_fields ->> 'delivery_instructions',
      content = p_fields ->> 'content',
      fragile = (p_fields ->> 'fragile')::boolean,
      packaging = (p_fields ->> 'packaging')::boolean,
      declared_value_millimes = (p_fields ->> 'declared_value_millimes')::bigint
    where id = p_order;
  if p_price is not null then
    -- A price input changed: the new lines and total, on the grid of the creation day (R206). Otherwise they stay as stored.
    update core.orders set total_millimes = (p_price ->> 'total_millimes')::bigint, lines = p_price -> 'lines',
        null_lines = array(select jsonb_array_elements_text(p_price -> 'null_lines')),
        price_list_valid_from = (p_price ->> 'price_list_valid_from')::timestamptz
      where id = p_order;
  end if;

  -- The parcels, by id (never by a position that may be null): exactly the order's own, in the order the API read them.
  with ranked as (select p.id, row_number() over (order by p.position nulls last, p.id) as n from core.parcels p where p.order_id = p_order),
       src as (select t.ord::integer as n, t.e ->> 'size' as size, (t.e ->> 'weight_g')::integer as weight_g, t.e ->> 'proof_level' as proof_level
                 from jsonb_array_elements(p_parcels) with ordinality as t(e, ord))
  update core.parcels p set size = src.size, weight_declared_g = src.weight_g, proof_level = src.proof_level
    from ranked join src on src.n = ranked.n where p.id = ranked.id;
  get diagnostics v_n = row_count;
  if v_n <> jsonb_array_length(p_parcels) or v_n <> (select count(*) from core.parcels p where p.order_id = p_order) then
    raise exception 'the parcels of the edit are not the parcels of the order' using errcode = 'invalid_parameter_value';
  end if;
end $$;

-- R406 (0011 sms_tracking_payload): the same read, but it takes the order FOR SHARE first (an edit takes FOR NO KEY UPDATE, which conflicts).
-- The lock lasts to the end of the worker's transaction, so the mint that follows is covered: it cannot slip between an edit's end of the old
-- links and its commit.
drop function core.sms_tracking_payload(uuid);
create function core.sms_tracking_payload(p_order uuid) returns jsonb
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform 1 from core.orders o where o.id = p_order for share;
  return (select jsonb_build_object('phone', r.phone_e164, 'tracking_number', o.tracking_number, 'locale', o.recipient_locale)
            from core.orders o join core.recipients r on r.id = o.recipient_id
           where o.id = p_order
             and not exists (select 1 from core.accounts a where a.id = o.owner_account_id and a.status = 'closed'));
end $$;

revoke execute on function core.edit_order(uuid, timestamptz, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb) from public;
revoke execute on function core.sms_tracking_payload(uuid) from public;
grant execute on function core.edit_order(uuid, timestamptz, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb) to fastgo_app;
grant execute on function core.sms_tracking_payload(uuid) to fastgo_worker;
alter function core.edit_order(uuid, timestamptz, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb) owner to fastgo_order_writer;
alter function core.sms_tracking_payload(uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
