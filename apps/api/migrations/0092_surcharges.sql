-- ADM4 (CMD-04, R204, R207, T38): the night, rain and high-demand surcharges.
--
-- * `core.pricing_settings` holds each surcharge: on or off, its amount, its ceiling, and the night hours in Africa/Tunis. Every value is null until
--   GOFAST gives it, and a surcharge is never on while one of its values is missing (R207: a name and a ceiling before the validation).
-- * The amounts, ceilings and hours change by request and approval (0086). `core.switch_surcharge` switches approved values on or off.
-- * A quote keeps the surcharges of its price by name (R205, R207), with the pickup slot start they were made for; the order keeps the list too
--   (core.edit_order writes it when the night follows a new slot), and an import report keeps those of its lines (P03).
-- * The previous API version cannot run on this schema (it writes `core.quotes.surcharge`): accepted as in 0083, no server runs main yet.
-- RV-21: the app writes nothing here; the writers are definers.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- the values -------------------------------------------------------------------------------------------------------------------------
alter table core.pricing_settings
  add column night_active boolean not null default false,
  add column night_surcharge_millimes bigint,
  add column night_ceiling_millimes bigint,
  add column night_start_hour integer,
  add column night_end_hour integer,
  add column demand_active boolean not null default false,
  add column demand_surcharge_millimes bigint,
  add column demand_ceiling_millimes bigint;

-- The rain columns of 0008 could only be set by hand: a 0 there is no value, and a rain surcharge that is on with a value missing is switched
-- off, never completed with an amount.
update core.pricing_settings set rain_surcharge_millimes = nullif(rain_surcharge_millimes, 0), rain_ceiling_millimes = nullif(rain_ceiling_millimes, 0);
update core.pricing_settings set rain_active = false
 where rain_active and (rain_surcharge_millimes is null or rain_ceiling_millimes is null);

-- A null value passes a CHECK: the bounds let it, the `_complete` checks test it with IS NOT NULL (RV-23).
alter table core.pricing_settings
  add constraint pricing_settings_night_amounts check (night_surcharge_millimes between 1 and 100000000
    and night_ceiling_millimes between 1 and 100000000),
  add constraint pricing_settings_night_hours check (night_start_hour between 0 and 23 and night_end_hour between 0 and 23),
  add constraint pricing_settings_rain_amounts check (rain_surcharge_millimes between 1 and 100000000
    and rain_ceiling_millimes between 1 and 100000000),
  add constraint pricing_settings_demand_amounts check (demand_surcharge_millimes between 1 and 100000000
    and demand_ceiling_millimes between 1 and 100000000),
  add constraint pricing_settings_night_complete check (not night_active or (night_surcharge_millimes is not null
    and night_ceiling_millimes is not null and night_start_hour is not null and night_end_hour is not null)),
  add constraint pricing_settings_rain_complete check (not rain_active or (rain_surcharge_millimes is not null
    and rain_ceiling_millimes is not null)),
  add constraint pricing_settings_demand_complete check (not demand_active or (demand_surcharge_millimes is not null
    and demand_ceiling_millimes is not null));

-- ---- the values change by request and approval (0086) -----------------------------------------------------------------------------------
-- 0086's rule with the 8 values of the surcharges. None is nullable: once set, a surcharge is switched off instead.
create or replace function gestion.setting_rule(p_setting text) returns table (unit text, nullable boolean, minimum bigint, maximum bigint)
  language sql immutable set search_path = pg_catalog as $$
  select r.unit, r.nullable, r.minimum, r.maximum
    from (values
      ('cash_ceiling_b2b_millimes',   'millimes', false, 0::bigint, 9007199254740991::bigint),
      ('cash_ceiling_b2c_millimes',   'millimes', false, 0,  9007199254740991),
      ('cash_warn_percent',           'percent',  false, 1,  100),
      ('cash_handover_cutoff_hour',   'hour',     false, 0,  23),
      ('auto_confirm_max_millimes',   'millimes', false, 0,  9007199254740991),
      ('mission_offer_seconds',       'seconds',  true,  1,  86400),
      ('mission_refusals_alert',      'count',    true,  1,  1000),
      ('driver_presence_seconds',     'seconds',  false, 1,  86400),
      ('proof_distance_alert_m',      'meters',   true,  1,  100000),
      ('driver_alerts_escalate_count', 'count',   true,  1,  1000),
      ('driver_alerts_window_hours',  'hours',    true,  1,  8760),
      ('promise_express_hours',       'hours',    false, 1,  720),
      ('promise_standard_days',       'days',     false, 1,  30),
      ('night_surcharge_millimes',    'millimes', false, 1,  100000000),
      ('night_ceiling_millimes',      'millimes', false, 1,  100000000),
      ('night_start_hour',            'hour',     false, 0,  23),
      ('night_end_hour',              'hour',     false, 0,  23),
      ('rain_surcharge_millimes',     'millimes', false, 1,  100000000),
      ('rain_ceiling_millimes',       'millimes', false, 1,  100000000),
      ('demand_surcharge_millimes',   'millimes', false, 1,  100000000),
      ('demand_ceiling_millimes',     'millimes', false, 1,  100000000),
      ('credit_limit_millimes',       'millimes', false, 0,  9007199254740991)
    ) r(setting, unit, nullable, minimum, maximum)
   where r.setting = p_setting
$$;

alter table gestion.setting_changes drop constraint setting_changes_setting;
alter table gestion.setting_changes add constraint setting_changes_setting check (setting in (
  'cash_ceiling_b2b_millimes', 'cash_ceiling_b2c_millimes', 'cash_warn_percent', 'cash_handover_cutoff_hour', 'auto_confirm_max_millimes',
  'mission_offer_seconds', 'mission_refusals_alert', 'driver_presence_seconds', 'proof_distance_alert_m', 'driver_alerts_escalate_count',
  'driver_alerts_window_hours', 'promise_express_hours', 'promise_standard_days', 'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

grant select (night_active, rain_active, demand_active, night_surcharge_millimes, night_ceiling_millimes, night_start_hour, night_end_hour,
              rain_surcharge_millimes, rain_ceiling_millimes, demand_surcharge_millimes, demand_ceiling_millimes),
      update (night_active, rain_active, demand_active, night_surcharge_millimes, night_ceiling_millimes, night_start_hour, night_end_hour,
              rain_surcharge_millimes, rain_ceiling_millimes, demand_surcharge_millimes, demand_ceiling_millimes)
  on core.pricing_settings to fastgo_invoice_writer;

-- ---- the switch -------------------------------------------------------------------------------------------------------------------------
-- Errors the API maps: 42501 wrong role, 22023 + hint surchargeIncomplete. A call that changes nothing writes nothing.
create function core.switch_surcharge(p_code text, p_active boolean, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_before boolean;
  v_complete boolean;
begin
  if p_at is null or p_active is null then raise exception 'p_at and p_active are required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('operations', 'admin');
  if p_code is null or p_code not in ('night', 'rain', 'demand') then
    raise exception 'unknown surcharge' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  select case p_code when 'night' then s.night_active when 'rain' then s.rain_active else s.demand_active end,
         case p_code
           when 'night' then s.night_surcharge_millimes is not null and s.night_ceiling_millimes is not null
                             and s.night_start_hour is not null and s.night_end_hour is not null
           when 'rain' then s.rain_surcharge_millimes is not null and s.rain_ceiling_millimes is not null
           else s.demand_surcharge_millimes is not null and s.demand_ceiling_millimes is not null
         end
    into v_before, v_complete
    from core.pricing_settings s for update;
  if v_before = p_active then return; end if;
  if p_active and not v_complete then
    raise exception 'a value of the surcharge is missing' using errcode = 'invalid_parameter_value', hint = 'surchargeIncomplete';
  end if;
  execute format('update core.pricing_settings set %I = $1', p_code || '_active') using p_active;
  select a.role into v_role from core.accounts a where a.id = v_actor;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'surchargeSwitched', 'surcharge', p_code,
            jsonb_build_object('code', p_code, 'before', v_before, 'after', p_active));
end $$;
revoke execute on function core.switch_surcharge(text, boolean, timestamptz) from public;
grant execute on function core.switch_surcharge(text, boolean, timestamptz) to fastgo_app;
grant create on schema core to fastgo_invoice_writer;
alter function core.switch_surcharge(text, boolean, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema core from fastgo_invoice_writer;

-- ---- the quote keeps every surcharge by name ----------------------------------------------------------------------------------------------
-- [{code, millimes, ceiling_millimes}], the shape of the contract (R205: a quote and its order keep them).
alter table core.quotes
  drop column surcharge,
  add column surcharges jsonb not null default '[]'::jsonb,
  add column pickup_start_at timestamptz,
  add constraint quotes_surcharges check (jsonb_typeof(surcharges) = 'array');
grant select (surcharges, pickup_start_at) on core.quotes to fastgo_readonly;

-- ---- the order keeps the list (same shape); written at creation from the quote, then by core.edit_order. Nothing is backfilled. -------------
alter table core.orders
  add column surcharges jsonb not null default '[]'::jsonb,
  add constraint orders_surcharges check (jsonb_typeof(surcharges) = 'array');
grant insert (surcharges) on core.orders to fastgo_app;
grant select (surcharges) on core.orders to fastgo_readonly;
grant update (surcharges) on core.orders to fastgo_order_writer;
-- the edit keeps the grid date when only the night moved (it reads the column it writes back)
grant select (price_list_valid_from) on core.orders to fastgo_order_writer;

-- ---- the import report keeps those of its lines (P03) -------------------------------------------------------------------------------------
alter table core.order_imports
  add column surcharges jsonb not null default '[]'::jsonb,
  add constraint order_imports_surcharges check (jsonb_typeof(surcharges) = 'array');

-- 0073's definer with the surcharges of the run. Its owner drops it.
select set_config('role', 'fastgo_order_writer', true);
drop function core.record_order_import(uuid, text, boolean, timestamptz, jsonb);
select set_config('role', 'none', true);

create function core.record_order_import(p_id uuid, p_file_name text, p_dry_run boolean, p_at timestamptz, p_lines jsonb, p_surcharges jsonb)
  returns void language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_company uuid := core.app_company_id();
begin
  if v_actor is null or v_company is null
     or not exists (select 1 from core.accounts a where a.id = v_actor and a.status = 'active' and a.role = 'merchant')
     or not exists (select 1 from core.company_members m where m.account_id = v_actor and m.company_id = v_company) then
    raise exception 'forbidden: not a merchant of this company' using errcode = 'insufficient_privilege';
  end if;
  if exists (select 1 from jsonb_to_recordset(p_lines) as l(order_id uuid)
              where l.order_id is not null
                and not exists (select 1 from core.orders o where o.id = l.order_id and o.owner_company_id = v_company)) then
    raise exception 'forbidden: an order of another company' using errcode = 'insufficient_privilege';
  end if;
  insert into core.order_imports (id, company_id, account_id, file_name, dry_run, created_at, line_count, valid_count, refused_count, total_millimes,
                                  surcharges)
  select p_id, v_company, v_actor, p_file_name, p_dry_run, p_at, count(*), count(*) filter (where l.status <> 'refused'),
         count(*) filter (where l.status = 'refused'), coalesce(sum(l.price_millimes), 0), p_surcharges
    from jsonb_to_recordset(p_lines) as l(status text, price_millimes bigint)
  on conflict (id) do nothing;
  if not found then return; end if;
  insert into core.order_import_lines (import_id, line, status, recipient_name, city, price_millimes, order_id, tracking_number, errors)
  select p_id, l.line, l.status, l.recipient_name, l.city, l.price_millimes, l.order_id, l.tracking_number, l.errors
    from jsonb_to_recordset(p_lines) as l(line integer, status text, recipient_name text, city text, price_millimes bigint, order_id uuid,
                                          tracking_number text, errors jsonb);
end $$;
revoke execute on function core.record_order_import(uuid, text, boolean, timestamptz, jsonb, jsonb) from public;
grant execute on function core.record_order_import(uuid, text, boolean, timestamptz, jsonb, jsonb) to fastgo_app;
grant create on schema core to fastgo_order_writer;
alter function core.record_order_import(uuid, text, boolean, timestamptz, jsonb, jsonb) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;

-- ---- the edit writes the list with the price (0059's definer, same signature and owner) ------------------------------------------------------
-- p_price: null, or {total_millimes, lines, null_lines, price_list_valid_from (null: kept), surcharges}.
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);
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
