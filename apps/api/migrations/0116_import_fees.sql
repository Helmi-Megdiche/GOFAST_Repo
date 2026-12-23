-- RA13 (R504, R505): the report of an import keeps the later fees it announced. All three, or none (a report written before this).
alter table core.order_imports
  add column retry_fee_millimes bigint,
  add column return_fee_millimes bigint,
  add column travel_fee_millimes bigint,
  add constraint order_imports_fees check (
    (retry_fee_millimes is null and return_fee_millimes is null and travel_fee_millimes is null)
    or (retry_fee_millimes is not null and return_fee_millimes is not null and travel_fee_millimes is not null
        and retry_fee_millimes >= 0 and return_fee_millimes >= 0 and travel_fee_millimes >= 0));

-- 0092's definer with the fees of the run. Its owner drops it.
select set_config('role', 'fastgo_order_writer', true);
drop function core.record_order_import(uuid, text, boolean, timestamptz, jsonb, jsonb);
select set_config('role', 'none', true);

create function core.record_order_import(p_id uuid, p_file_name text, p_dry_run boolean, p_at timestamptz, p_lines jsonb, p_surcharges jsonb,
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
  insert into core.order_import_lines (import_id, line, status, recipient_name, city, price_millimes, order_id, tracking_number, errors)
  select p_id, l.line, l.status, l.recipient_name, l.city, l.price_millimes, l.order_id, l.tracking_number, l.errors
    from jsonb_to_recordset(p_lines) as l(line integer, status text, recipient_name text, city text, price_millimes bigint, order_id uuid,
                                          tracking_number text, errors jsonb);
end $$;
revoke execute on function core.record_order_import(uuid, text, boolean, timestamptz, jsonb, jsonb, jsonb) from public;
grant execute on function core.record_order_import(uuid, text, boolean, timestamptz, jsonb, jsonb, jsonb) to fastgo_app;
grant create on schema core to fastgo_order_writer;
alter function core.record_order_import(uuid, text, boolean, timestamptz, jsonb, jsonb, jsonb) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
