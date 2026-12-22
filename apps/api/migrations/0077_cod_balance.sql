-- MER9 (FIN-08, R707, D10, DR30; numbered 0077: 0076 belongs to another open branch): the COD still to pay out, read for one Tuesday.
-- A read: nothing is written or kept, and no column right is added (0063 to 0075 already give fastgo_invoice_writer every column used).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- The COD cash entries a payout of `p_payout_on` would take, by the rule of `gestion.create_cod_payout` (0075), which keeps its own copy:
-- the two must change together (int/cod-balance.int.test.ts compares them). It does not look at the company's payout of that Tuesday.
-- Not a definer and nobody may call it: it runs inside `gestion.cod_balance`, as its owner.
create function gestion.cod_eligible_entries(p_payout_on date)
  returns table (company_id uuid, entry_id uuid, collected_millimes bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select o.owner_company_id, e.id, e.collected_millimes::bigint
    from gestion.cash_entries e
    join gestion.cash_sessions s on s.id = e.session_id
    join core.parcels p on p.id = e.parcel_id
    join core.orders o on o.id = e.order_id
   where e.kind = 'cod' and e.collected_millimes > 0 and p.status = 'handed_over' and o.owner_company_id is not null
     -- A session not counted yet has `counted_at` NULL, which this comparison leaves out (RV-23).
     and s.counted_at < (p_payout_on::timestamp at time zone 'Africa/Tunis')
     and not exists (select 1 from gestion.cod_payout_lines l where l.parcel_id = e.parcel_id)
$$;

-- The totals and up to p_limit + 1 companies after (p_after_name, p_after_id), in ONE statement, so one snapshot. The STORED role of the
-- caller decides (DR30), 42501 otherwise; 22023 `notTuesday`. `p_company` narrows the items and every total.
create function gestion.cod_balance(p_payout_on date, p_at timestamptz, p_company uuid, p_after_name text, p_after_id uuid, p_limit integer)
  returns jsonb language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_month date;
  v_result jsonb;
begin
  if p_at is null or p_payout_on is null or p_limit is null then
    raise exception 'p_payout_on, p_at and p_limit are required' using errcode = 'null_value_not_allowed';
  end if;
  -- A NULL user matches no account (RV-23).
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                    and a.role in ('management', 'operations', 'accountant', 'admin')) then
    raise exception 'forbidden: not a reader of the COD balance' using errcode = 'insufficient_privilege';
  end if;
  if extract(isodow from p_payout_on) <> 2 then
    raise exception 'not a Tuesday' using errcode = 'invalid_parameter_value', hint = 'notTuesday';
  end if;
  v_month := date_trunc('month', p_at at time zone 'Africa/Tunis')::date;

  with due as (
    select e.company_id, c.legal_name, count(*) as parcel_count, sum(e.collected_millimes)::bigint as collected
      from gestion.cod_eligible_entries(p_payout_on) e
      join core.companies c on c.id = e.company_id
     where (p_company is null or e.company_id = p_company)
       and not exists (select 1 from gestion.cod_payouts k where k.company_id = e.company_id and k.payout_on = p_payout_on)
     group by e.company_id, c.legal_name
  ), page as (
    select * from due d
     where p_after_id is null or (d.legal_name, d.company_id) > (p_after_name, p_after_id)
     order by d.legal_name, d.company_id
     limit p_limit + 1
  )
  select jsonb_build_object(
    'company_count', (select count(*) from due),
    'to_prepare_millimes', (select coalesce(sum(d.collected), 0) from due d),
    'to_transfer_millimes', (select coalesce(sum(k.net_millimes), 0) from gestion.cod_payouts k
                              where k.status = 'prepared' and (p_company is null or k.company_id = p_company)),
    'with_drivers_millimes', (select coalesce(sum(e.collected_millimes), 0)
                                from gestion.cash_entries e
                                join gestion.cash_sessions s on s.id = e.session_id
                                join core.orders o on o.id = e.order_id
                               where e.kind = 'cod' and e.collected_millimes > 0 and s.counted_at is null
                                 and o.owner_company_id is not null and (p_company is null or o.owner_company_id = p_company)),
    'transferred_month_millimes', (select coalesce(sum(k.net_millimes), 0) from gestion.cod_payouts k
                                    where k.status = 'transferred' and k.transferred_on >= v_month
                                      and k.transferred_on < (v_month + interval '1 month')::date
                                      and (p_company is null or k.company_id = p_company)),
    'items', (select coalesce(jsonb_agg(jsonb_build_object('company_id', p.company_id, 'company_name', p.legal_name,
                                                           'parcel_count', p.parcel_count, 'collected_millimes', p.collected)
                                        order by p.legal_name, p.company_id), '[]'::jsonb) from page p)
  ) into v_result;
  return v_result;
end $$;

revoke execute on function gestion.cod_eligible_entries(date) from public;
revoke execute on function gestion.cod_balance(date, timestamptz, uuid, text, uuid, integer) from public;
grant execute on function gestion.cod_balance(date, timestamptz, uuid, text, uuid, integer) to fastgo_app;

-- ---- ownership (at the end of the file) --------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.cod_eligible_entries(date) owner to fastgo_invoice_writer;
alter function gestion.cod_balance(date, timestamptz, uuid, text, uuid, integer) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
