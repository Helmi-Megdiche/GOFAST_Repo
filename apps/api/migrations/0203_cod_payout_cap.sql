-- #734 (security review, FIN-08, R703, R707, T28): the merchant is owed the COD of each parcel, never more. A driver who enters more than
-- expected puts the surplus on the last COD line (`gestion.enter_mission_cash`, 0123), and the payout added it up even when the cashier had
-- counted less and the gap was undecided. The line now counts for at most its expected amount, in the payout, in the balance still to
-- prepare (and `gestion.indicators`, which reads it) and in the merchant's home. The cash entry itself keeps what the driver entered: the
-- gap, its alert and its decision (R703, R704) do not change.
-- PROVISIONAL (the cahier is silent): a surplus the recipient really paid stays in the cash session's gap, for the accountant to settle by
-- hand; a payout prepared before this migration is not changed. The three bodies are those of 0077, 0075 and 0079 with that one change.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema gestion to fastgo_invoice_writer;
set local role fastgo_invoice_writer;

create or replace function gestion.cod_eligible_entries(p_payout_on date)
  returns table (company_id uuid, entry_id uuid, collected_millimes bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select o.owner_company_id, e.id, least(e.collected_millimes, e.expected_millimes)::bigint
    from gestion.cash_entries e
    join gestion.cash_sessions s on s.id = e.session_id
    join core.parcels p on p.id = e.parcel_id
    join core.orders o on o.id = e.order_id
   where e.kind = 'cod' and e.collected_millimes > 0 and p.status = 'handed_over' and o.owner_company_id is not null
     -- A session not counted yet has `counted_at` NULL, which this comparison leaves out (RV-23).
     and s.counted_at < (p_payout_on::timestamp at time zone 'Africa/Tunis')
     and not exists (select 1 from gestion.cod_payout_lines l where l.parcel_id = e.parcel_id)
$$;

create or replace function gestion.create_cod_payout(p_company uuid, p_payout_on date, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_entries uuid[];
  v_collected bigint;
  v_fees bigint := 0;
  v_left bigint;
  v_take bigint;
  v_deducted bigint := 0;
  v_takes jsonb := '[]';
  v_id uuid;
  i record;
begin
  if p_at is null or p_payout_on is null then raise exception 'p_at and p_payout_on are required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := gestion.credit_note_actor('accountant');
  if extract(isodow from p_payout_on) <> 2 then
    raise exception 'not a Tuesday' using errcode = 'invalid_parameter_value', hint = 'notTuesday';
  end if;
  if not exists (select 1 from core.companies c where c.id = p_company) then
    raise exception 'company not found' using errcode = 'no_data_found';
  end if;
  if p_payout_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the Tuesday is not there yet' using errcode = '55000', hint = 'tooEarly';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('codPayout:' || p_company::text, 0));
  if exists (select 1 from gestion.cod_payouts k where k.company_id = p_company and k.payout_on = p_payout_on) then
    raise exception 'already prepared' using errcode = '55000', hint = 'alreadyPrepared';
  end if;

  -- The set is read ONCE: the sums and the lines below are of exactly these entries.
  select array_agg(e.id), coalesce(sum(least(e.collected_millimes, e.expected_millimes)), 0) into v_entries, v_collected
    from gestion.cash_entries e
    join gestion.cash_sessions s on s.id = e.session_id
    join core.parcels p on p.id = e.parcel_id
    join core.orders o on o.id = e.order_id
   where e.kind = 'cod' and e.collected_millimes > 0 and p.status = 'handed_over' and o.owner_company_id = p_company
     -- A session not counted yet has `counted_at` NULL, which this comparison leaves out (RV-23).
     and s.counted_at < (p_payout_on::timestamp at time zone 'Africa/Tunis')
     and not exists (select 1 from gestion.cod_payout_lines l where l.parcel_id = e.parcel_id);
  if v_entries is null then raise exception 'nothing to pay' using errcode = '55000', hint = 'nothingToPay'; end if;

  v_left := v_collected - v_fees;
  if exists (select 1 from core.contracts k where k.company_id = p_company and k.status = 'approved' and k.cod_offsets_overdue) then
    -- Each invoice row is locked: a payment entered at the same time waits, or has won and its amount is seen here.
    for i in select v.id, v.number, v.due_on, v.due_millimes from gestion.invoices v
              where v.company_id = p_company and v.due_on < p_payout_on and v.due_millimes > 0 and v.status <> 'paid'
              order by v.due_on, v.number for update loop
      exit when v_left = 0;
      v_take := least(i.due_millimes, v_left);
      v_left := v_left - v_take;
      v_deducted := v_deducted + v_take;
      v_takes := v_takes || jsonb_build_object('id', i.id, 'number', i.number, 'due_on', i.due_on, 'amount', v_take);
    end loop;
  end if;

  insert into gestion.cod_payouts (company_id, payout_on, period_from, period_to, status, collected_millimes, fees_millimes,
                                   deducted_millimes, net_millimes, prepared_by, prepared_at)
    values (p_company, p_payout_on, p_payout_on - 7, p_payout_on - 1, case when v_left = 0 then 'offset' else 'prepared' end,
            v_collected, v_fees, v_deducted, v_left, v_actor, p_at)
    returning id into v_id;
  insert into gestion.cod_payout_lines (payout_id, parcel_id, cash_entry_id, order_id, barcode, tracking_number, cod_millimes,
                                        collected_millimes, fee_millimes, delivered_at)
    select v_id, e.parcel_id, e.id, e.order_id, coalesce(p.barcode, ''), o.tracking_number, e.expected_millimes,
           least(e.collected_millimes, e.expected_millimes), 0,
           e.collected_at
      from gestion.cash_entries e
      join core.parcels p on p.id = e.parcel_id
      join core.orders o on o.id = e.order_id
     where e.id = any (v_entries);

  for i in select (t ->> 'id')::uuid as id, t ->> 'number' as number, (t ->> 'due_on')::date as due_on, (t ->> 'amount')::bigint as amount
             from jsonb_array_elements(v_takes) t loop
    insert into gestion.cod_payout_deductions (payout_id, invoice_id, invoice_number, due_on, amount_millimes)
      values (v_id, i.id, i.number, i.due_on, i.amount);
    insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, cod_payout_id, entered_by, entered_at)
      values (i.id, i.amount, 'codOffset', null, p_payout_on, 'codPayout', v_id, null, p_at);
    perform gestion.invoice_settle(i.id);
  end loop;

  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'codPayoutPrepared', 'codPayout', v_id::text,
            jsonb_build_object('company_id', p_company, 'payout_on', p_payout_on, 'parcels', cardinality(v_entries),
                               'collected_millimes', v_collected, 'deducted_millimes', v_deducted, 'net_millimes', v_left));
  return v_id;
end $$;

create or replace function gestion.merchant_dashboard(p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_company uuid := core.app_company_id();
  v_today date := (p_at at time zone c_tz)::date;
  v_first timestamptz;
  v_month timestamptz;
  v_tuesday date;
  v_body jsonb;
begin
  -- A NULL role or company is refused too (RV-23).
  if core.app_role() is distinct from 'merchant' or v_company is null then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_first := (v_today - 13)::timestamp at time zone c_tz;
  v_month := (v_today - 29)::timestamp at time zone c_tz;
  -- Days to the next Tuesday (isodow 2); today counts while the company has no payout for today.
  v_tuesday := v_today + ((9 - extract(isodow from v_today)::integer) % 7);
  if exists (select 1 from gestion.cod_payouts k where k.company_id = v_company and k.payout_on = v_tuesday) then
    v_tuesday := v_tuesday + 7;
  end if;

  with parcel as (
    select p.id, p.status, o.pickup_slot_start
      from core.orders o join core.parcels p on p.order_id = o.id
     where o.owner_company_id = v_company
  ), ended as (
    -- `handed_over` is final; a return can start again after a parcel was lost and found, so its first start in the span counts once.
    select e.subject_id as parcel_id, e.to_status, min(e.occurred_at) as at
      from core.status_events e join core.orders o on o.id = e.order_id
     where o.owner_company_id = v_company and e.subject_type = 'parcel' and e.to_status in ('handed_over', 'returning')
       and e.occurred_at >= v_month and e.occurred_at <= p_at
     group by e.subject_id, e.to_status
  ), reason as (
    select f.reason_code, count(*) as n
      from ended r
      cross join lateral (select x.reason_code from core.mission_failures x
                           where x.parcel_id = r.parcel_id and x.occurred_at <= r.at order by x.occurred_at desc, x.id desc limit 1) f
     where r.to_status = 'returning'
     group by f.reason_code
  ), cash as (
    select least(e.collected_millimes, e.expected_millimes) as collected_millimes, e.collected_at, s.counted_at, p.status,
           exists (select 1 from gestion.cod_payout_lines l where l.parcel_id = e.parcel_id) as on_payout
      from gestion.cash_entries e
      join gestion.cash_sessions s on s.id = e.session_id
      join core.orders o on o.id = e.order_id
      join core.parcels p on p.id = e.parcel_id
     where e.kind = 'cod' and o.owner_company_id = v_company
  )
  select jsonb_build_object(
    'parcels', (select jsonb_build_object(
        'in_progress', count(*) filter (where status in ('to_collect', 'taken', 'at_depot', 'in_transit', 'delivery_failed', 'returning')),
        'to_collect_today', count(*) filter (where status = 'to_collect' and (pickup_slot_start at time zone c_tz)::date = v_today),
        'delivery_failed', count(*) filter (where status = 'delivery_failed')) from parcel),
    'deliveries_by_day', (select jsonb_agg(jsonb_build_object('date', to_char(d.day, 'YYYY-MM-DD'), 'delivered',
          (select count(*) from ended e where e.to_status = 'handed_over' and e.at >= v_first and (e.at at time zone c_tz)::date = d.day)) order by d.day)
        from (select v_today - g as day from generate_series(0, 13) g) d),
    'results_30d', (select jsonb_build_object('delivered', count(*) filter (where to_status = 'handed_over'),
                                              'returned', count(*) filter (where to_status = 'returning')) from ended),
    'return_reasons', (select coalesce(jsonb_agg(jsonb_build_object('reason_code', reason_code, 'count', n) order by n desc, reason_code), '[]'::jsonb)
                         from reason),
    'cod', jsonb_build_object(
        'next_payout_on', to_char(v_tuesday, 'YYYY-MM-DD'),
        'to_prepare_millimes', (select coalesce(sum(collected_millimes), 0) from cash
                                 where counted_at is not null and status = 'handed_over' and not on_payout),
        'to_transfer_millimes', (select coalesce(sum(k.net_millimes), 0) from gestion.cod_payouts k
                                  where k.company_id = v_company and k.status = 'prepared'),
        'with_drivers_millimes', (select coalesce(sum(collected_millimes), 0) from cash where counted_at is null),
        'collected_week_millimes', (select coalesce(sum(collected_millimes), 0) from cash
                                     where collected_at >= ((v_tuesday - 7)::timestamp at time zone c_tz))))
    into v_body;
  return v_body;
end $$;

reset role;
revoke create on schema gestion from fastgo_invoice_writer;
