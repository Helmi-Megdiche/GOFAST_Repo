-- DR06 T29: logistics "acts in their own work", and a `received` order still waits for an agent, so logistics neither edits nor cancels it.
-- PROVISIONAL reading (the cahier does not define "A"); the API and the back office apply the same rule (`inOwnWork`, @fastgo/domain).
--
-- * core.assert_own_work(p_status): raises 42501 when the STORED role of the active account is logistics and the order is `received`.
-- * core.cancel_order (0094's body) and core.edit_order (0092's body) call it right after they lock the order and read its status.
--   Same signatures, owner and grants; nothing else changes.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- Not a definer: only the two definers below call it, and it reads the accounts as their owner.
create function core.assert_own_work(p_status text) returns void
  language plpgsql stable set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_status = 'received'
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active' and a.role = 'logistics') then
    raise exception 'forbidden: the order waits for an agent' using errcode = 'insufficient_privilege';
  end if;
end $$;
revoke execute on function core.assert_own_work(text) from public;

create or replace function core.cancel_order(p_order uuid, p_status text, p_fee text, p_fee_millimes bigint, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_status text;
  v_at timestamptz;
  v_role text;
begin
  perform core.assert_order_actor(p_order, 'cancel');
  select o.status into v_status from core.orders o where o.id = p_order for no key update;
  perform core.assert_own_work(v_status);
  v_at := core.history_time(p_order, p_at);
  perform 1 from core.missions m where m.order_id = p_order and m.kind = 'pickup' for no key update;
  if v_status is distinct from p_status then
    raise exception 'order state conflict: expected %, found %', p_status, v_status using errcode = 'serialization_failure';
  end if;
  -- A final state is never canceled (again): without this a second cancel with p_status = 'canceled' would pass the compare-and-set
  -- and overwrite canceled_at, the fee and canceled_by. The states are those of packages/domain FINAL_ORDER_STATES; which states
  -- may be canceled is still the domain rule (R212), the API decides it; this is only the net.
  if v_status in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled') then
    raise exception 'order in a final state cannot be canceled: %', v_status using errcode = 'object_not_in_prerequisite_state';
  end if;
  if p_fee is null or p_fee not in ('none', 'applies', 'backOfficeDecides') then
    raise exception 'invalid cancel fee' using errcode = 'invalid_parameter_value';
  end if;
  -- The amount is the setting as the API read it ONCE, under the lock (core.pricing_settings is not read again here: a setting edited
  -- in between would raise a 22023 and a 500). The CHECK of the table keeps it non-negative.
  if (p_fee = 'applies') is distinct from (p_fee_millimes is not null) then
    raise exception 'invalid cancel fee amount' using errcode = 'invalid_parameter_value';
  end if;

  -- R505 (BOR5): staff who cancel a `pickup_failed` order with no fee waive every pending travel fee. BEFORE the status moves.
  if v_status = 'pickup_failed' and p_fee = 'none' then
    select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
    if v_role in ('agent', 'operations', 'logistics', 'admin') then
      with w as (
        insert into core.pickup_fees (mission_id, order_id, decision, amount_millimes, decided_by, decided_at)
          select f.mission_id, f.order_id, 'waived', 0, v_actor, v_at from core.pending_pickup_fees(array[p_order]) f
          returning mission_id)
      insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
        select v_actor, v_role, 'pickupFeeDecided', 'order', p_order::text,
               jsonb_build_object('mission_id', w.mission_id, 'before', 'pending', 'after', 'waived', 'amount_millimes', 0)
          from w;
    end if;
  end if;

  perform set_config('app.at', v_at::text, true);
  update core.orders set status = 'canceled', canceled_at = v_at, cancel_fee = p_fee,
         cancel_fee_millimes = case when p_fee = 'applies' then p_fee_millimes end, canceled_by = v_actor
   where id = p_order;
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    values (p_order, 'order', p_order, p_status, 'canceled', v_actor, v_at);
  with u as (update core.parcels set status = 'canceled' where order_id = p_order and status = 'to_collect' returning id)
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    select p_order, 'parcel', u.id, 'to_collect', 'canceled', v_actor, v_at from u;
  with old as (select m.id, m.status from core.missions m
                where m.order_id = p_order and m.kind = 'pickup' and m.status in ('proposed', 'accepted', 'arrived') and m.end_reason is null),
       u as (update core.missions m set status = 'finished', end_reason = 'orderCanceled', finished_at = v_at
              from old where m.id = old.id returning m.id)
  insert into core.status_events (order_id, subject_type, subject_id, from_status, to_status, actor_id, occurred_at)
    select p_order, 'mission', old.id, old.status, 'finished', v_actor, v_at from old join u on u.id = old.id;
end $$;

create or replace function core.edit_order(p_order uuid, p_at timestamptz, p_fields jsonb, p_price jsonb, p_parcels jsonb, p_pickup jsonb, p_delivery jsonb,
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
  perform core.assert_own_work(v_status);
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
    -- A price input changed, or the night followed a new pickup slot (ADM4): the new lines, total and surcharges. A null price_list_valid_from
    -- keeps the stored one (nothing was priced on the grid). Otherwise they all stay as stored.
    update core.orders set total_millimes = (p_price ->> 'total_millimes')::bigint, lines = p_price -> 'lines',
        null_lines = array(select jsonb_array_elements_text(p_price -> 'null_lines')),
        price_list_valid_from = coalesce((p_price ->> 'price_list_valid_from')::timestamptz, price_list_valid_from),
        surcharges = p_price -> 'surcharges'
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
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
