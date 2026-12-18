-- BO-04 DR06: staff change an order before pickup, with a new price (PATCH /v1/orders/{id}). Numbered 0059: main has 0058.
--
-- * The order's own columns and its parcels are written by the app login itself: the policy `orders_update` (0004) already limits an order
--   UPDATE to agent, operations, logistics and admin (`staff_moves_orders`), which are the roles of DR06; the parcels' policy is the same.
--   Only the column grants are new. Never the status, the owner, the tracking number, the payment mode, the freight payer or the COD (0004, 0023).
-- * The addresses and the recipient are the order's own rows, archived (0011): an edit never changes a row of the address book. The definer
--   below writes NEW rows (same owner) and points the order at them, so logistics (who may not write a customer's rows) can edit too, and the
--   old rows stay as they were. It checks the role itself and that the order exists; the API holds the order lock and has decided everything.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant update (service, total_millimes, lines, null_lines, price_list_valid_from, departure_zone_id, arrival_zone_id, address_unconfirmed,
              sender_name, pickup_slot_start, pickup_slot_end, delivery_slot_start, delivery_slot_end, delivery_instructions,
              content, fragile, packaging, declared_value_millimes)
  on core.orders to fastgo_app;

grant update (pickup_address_id) on core.orders to fastgo_order_writer;

-- A new recipient phone ends the links sent before (R406): the definer sets their expiry to the edit time (core.recipient_link, 0005, only reads
-- links that expire after the time asked, so the link view answers null, the 404 of an unknown token). The app has no UPDATE or DELETE on the table.
-- The position the recipient shared (0057) is erased; the writer already has delete on it.
grant update (expires_at) on core.recipient_links to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;

-- p_pickup, p_delivery: null (keep the row) or {line, landmark, x, y, zone_id} (x and y null: no pin). p_recipient: null or {name, phone, locale}
-- (every key set: the API merged them with the stored values; `phone` only when it is new: then the old links stop and the position is erased). A new recipient row is made when the recipient, its address or its language change.
create function core.edit_order_parties(p_order uuid, p_at timestamptz, p_pickup jsonb, p_delivery jsonb, p_recipient jsonb) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_owner_account uuid;
  v_owner_company uuid;
  v_rcp uuid;
  v_addr uuid;
  v_new uuid;
  v_name text;
  v_phone text;
  v_locale text;
begin
  if not core.staff_moves_orders() then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select o.owner_account_id, o.owner_company_id, o.recipient_id into v_owner_account, v_owner_company, v_rcp
    from core.orders o where o.id = p_order for no key update;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;

  if p_pickup is not null then
    insert into core.addresses (owner_account_id, owner_company_id, line, landmark, location, zone_id, archived_at)
      values (v_owner_account, v_owner_company, p_pickup ->> 'line', coalesce(p_pickup ->> 'landmark', ''),
              case when p_pickup ->> 'x' is null then null
                   else public.ST_SetSRID(public.ST_MakePoint((p_pickup ->> 'x')::double precision, (p_pickup ->> 'y')::double precision), 4326)::public.geography end,
              (p_pickup ->> 'zone_id')::uuid, p_at)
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
                (p_delivery ->> 'zone_id')::uuid, p_at)
        returning id into v_addr;
    end if;
    select r.name, r.phone_e164, r.locale into v_name, v_phone, v_locale from core.recipients r where r.id = v_rcp;
    insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, archived_at)
      values (v_owner_account, v_owner_company, coalesce(p_recipient ->> 'name', v_name), coalesce(p_recipient ->> 'phone', v_phone), v_addr,
              coalesce(p_recipient ->> 'locale', v_locale), p_at)
      returning id into v_new;
    update core.orders set recipient_id = v_new, recipient_locale = coalesce(p_recipient ->> 'locale', recipient_locale) where id = p_order;
    if p_recipient ->> 'phone' is not null then
      update core.recipient_links set expires_at = p_at where order_id = p_order and expires_at > p_at;
      delete from core.recipient_positions where order_id = p_order;
    end if;
  end if;
end $$;

revoke execute on function core.edit_order_parties(uuid, timestamptz, jsonb, jsonb, jsonb) from public;
grant execute on function core.edit_order_parties(uuid, timestamptz, jsonb, jsonb, jsonb) to fastgo_app;
alter function core.edit_order_parties(uuid, timestamptz, jsonb, jsonb, jsonb) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
