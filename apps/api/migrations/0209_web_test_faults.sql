-- Faults of the web test of 31 Dec (fix46).

-- ---- CMD-06: the sender's confirmation SMS -------------------------------------------------------------------------------------------------
-- The phone and the language of the account, read when the SMS leaves (R105). Null (nothing to send) when the account is closed or has no
-- phone, the order is canceled, or the order is neither the account's nor its company's.
create function core.sms_order_payload(p_order uuid, p_account uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('phone', a.phone_e164, 'locale', a.locale, 'tracking_number', o.tracking_number)
    from core.orders o join core.accounts a on a.id = p_account
   where o.id = p_order and o.status <> 'canceled'
     and a.status <> 'closed' and a.phone_e164 is not null
     and (o.owner_account_id = a.id
          or exists (select 1 from core.company_members m
                      where m.account_id = a.id and m.company_id = o.owner_company_id and m.removed_at is null))
$$;

revoke execute on function core.sms_order_payload(uuid, uuid) from public;
grant execute on function core.sms_order_payload(uuid, uuid) to fastgo_worker;
grant create on schema core to fastgo_order_writer;
alter function core.sms_order_payload(uuid, uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;

-- ---- R209, BO-05: every cause that keeps an order waiting (packages/domain `HOLD_REASONS`) -------------------------------------------------
alter table core.orders drop constraint orders_hold_reasons;
alter table core.orders add constraint orders_hold_reasons check (hold_reasons <@ array['latePayment', 'repeatedRefusals', 'phoneUnverified',
  'addressUnpinned', 'amountAboveLimit', 'autoConfirmOff', 'priceMissing']::text[]);

-- ---- PRO-02: a line of an import like an order of the last 24 hours -------------------------------------------------------------------------
alter table core.order_import_lines add column already_ordered text;
-- 0116's definer, with that column (create or replace keeps the owner and the grants).
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);
create or replace function core.record_order_import(p_id uuid, p_file_name text, p_dry_run boolean, p_at timestamptz, p_lines jsonb, p_surcharges jsonb,
                                         p_fees jsonb)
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
                                  surcharges, retry_fee_millimes, return_fee_millimes, travel_fee_millimes)
  select p_id, v_company, v_actor, p_file_name, p_dry_run, p_at, count(*), count(*) filter (where l.status <> 'refused'),
         count(*) filter (where l.status = 'refused'), coalesce(sum(l.price_millimes), 0), p_surcharges,
         (p_fees->>'retry_fee_millimes')::bigint, (p_fees->>'return_fee_millimes')::bigint, (p_fees->>'travel_fee_millimes')::bigint
    from jsonb_to_recordset(p_lines) as l(status text, price_millimes bigint)
  on conflict (id) do nothing;
  if not found then return; end if;
  insert into core.order_import_lines (import_id, line, status, recipient_name, city, price_millimes, order_id, tracking_number, errors, already_ordered)
  select p_id, l.line, l.status, l.recipient_name, l.city, l.price_millimes, l.order_id, l.tracking_number, l.errors, l.already_ordered
    from jsonb_to_recordset(p_lines) as l(line integer, status text, recipient_name text, city text, price_millimes bigint, order_id uuid,
                                          tracking_number text, errors jsonb, already_ordered text);
end $$;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- R207: a surcharge never above its ceiling ---------------------------------------------------------------------------------------------
-- At the request (400 on `value`) and at the approval (409), the asked value is compared with the other one in force; an unset one is not
-- checked. Run inside 0086's definers, so a refusal rolls the whole step back.
create function gestion.surcharge_under_ceiling() returns trigger language plpgsql set search_path = pg_catalog, core, pg_temp as $$
declare
  v_code text := split_part(new.setting, '_', 1);
  v_is_amount boolean := new.setting like '%\_surcharge\_millimes';
  v_other bigint;
begin
  execute format('select %I from core.pricing_settings', v_code || case when v_is_amount then '_ceiling_millimes' else '_surcharge_millimes' end)
    into v_other;
  if (v_is_amount and new.value_after > v_other) or (not v_is_amount and v_other > new.value_after) then
    if tg_op = 'INSERT' then
      raise exception 'amount above the ceiling' using errcode = 'invalid_parameter_value', hint = 'amountAboveCeiling', detail = 'value';
    end if;
    raise exception 'amount above the ceiling' using errcode = '55000', hint = 'amountAboveCeiling';
  end if;
  return new;
end $$;
create trigger setting_changes_surcharge_ceiling before insert on gestion.setting_changes for each row
  when (new.setting ~ '^(night|rain|demand)_(surcharge|ceiling)_millimes$') execute function gestion.surcharge_under_ceiling();
create trigger setting_changes_surcharge_ceiling_approved before update of status on gestion.setting_changes for each row
  when (new.status = 'approved' and new.setting ~ '^(night|rain|demand)_(surcharge|ceiling)_millimes$')
  execute function gestion.surcharge_under_ceiling();

-- Nor switched on above it.
create function core.surcharge_switch_under_ceiling() returns trigger language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  if (new.night_active and not old.night_active and new.night_surcharge_millimes > new.night_ceiling_millimes)
     or (new.rain_active and not old.rain_active and new.rain_surcharge_millimes > new.rain_ceiling_millimes)
     or (new.demand_active and not old.demand_active and new.demand_surcharge_millimes > new.demand_ceiling_millimes) then
    raise exception 'amount above the ceiling' using errcode = 'invalid_parameter_value', hint = 'amountAboveCeiling';
  end if;
  return new;
end $$;
create trigger pricing_settings_surcharge_ceiling before update of night_active, rain_active, demand_active on core.pricing_settings
  for each row execute function core.surcharge_switch_under_ceiling();

-- ---- CMD-02: a saved address keeps its délégation (0014's column grant, one more column) ----------------------------------------------------
grant update (zone_id) on core.addresses to fastgo_app;
