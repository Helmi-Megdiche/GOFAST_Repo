-- BO-16 R804 (XB2): a claim whose customer waited 48 h or more for an answer raises an alert for customer service.
--
-- * `claimAnswerLate` joins the alert kinds (the list of 0132, one more). PROVISIONAL (XB2): the recipient role, and one alert per wait.
-- * `core.run_claim_answer_alerts`, the worker's pass: late once `tickets.waiting_since` (0088) is p_delay_s old (CLAIM_REPLY_DELAY_HOURS,
--   passed by the worker). The key holds the ticket and the wait in microseconds, so a new wait alerts again and a handled one does not.
--   An alert whose claim no longer waits on that wait, or is no claim (`contact`), is closed by the server.
-- * `gestion.claim_alert`, the only writer of that alert, as `gestion.order_alert` (0048).
-- * `core.live_alert_enqueue` and `core.staff_alert_items` (0114) add `ticket_ref`, from the alert's details.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') or not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_order_writer and fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
end $$;

alter table gestion.staff_alerts drop constraint staff_alerts_kind;
alter table gestion.staff_alerts add constraint staff_alerts_kind
  check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated',
         'proofCodeRepeated', 'proofRejected', 'proofTampered', 'proofStateChanged', 'missionRefusals',
         'proofFar', 'driverAlertsRepeated', 'ttnDown', 'ttnRejected', 'confirmationWaiting', 'attemptsExhausted',
         'agentValidationRequested', 'proofMissing', 'ttnDuplicate', 'ttnCreditNoteRejected', 'weightPriceWaiting', 'noDriverFound',
         'claimAnswerLate'));

-- ---- the alert of a claim ------------------------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- A definer with INSERT rights on the alerts: the kind, the rule and the role are fixed here. A second alert with the same key is ignored.
create function gestion.claim_alert(p_ticket uuid, p_ref text, p_key text, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  insert into gestion.staff_alerts (kind, rule, recipient_role, entity, entity_id, details, dedupe_key, created_at)
  values ('claimAnswerLate', 'R804', 'customer_service', 'ticket', p_ticket::text, jsonb_build_object('ref', p_ref), p_key, p_at)
  on conflict do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;
revoke execute on function gestion.claim_alert(uuid, text, text, timestamptz) from public;
grant execute on function gestion.claim_alert(uuid, text, text, timestamptz) to fastgo_order_writer;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_cash_writer;

-- ---- the worker job ------------------------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- One pass at p_at (the worker's clock, RV-08). Returns {alerts, closed, skipped}. The ticket is locked and judged again (an answer holds
-- that lock); a ticket another transaction holds is left to the next pass. Each ticket is its own savepoint.
create function core.run_claim_answer_alerts(p_at timestamptz, p_delay_s integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_alerts integer := 0;
  v_closed integer := 0;
  v_skipped integer := 0;
  v_ref text;
  v_key text;
  r record;
begin
  if p_at is null or p_delay_s is null then
    raise exception 'every argument is required' using errcode = 'null_value_not_allowed';
  end if;

  for r in select t.id from core.tickets t
            where t.status = 'open' and t.category <> 'contact' and t.waiting_since <= p_at - make_interval(secs => p_delay_s)
              and not exists (select 1 from gestion.staff_alerts a
                               where a.dedupe_key = 'R804:' || t.id::text || ':' || (extract(epoch from t.waiting_since) * 1000000)::bigint)
            order by t.waiting_since, t.id loop
   begin
    -- the row as it is once locked: answered since the list was read, it matches no more
    select t.ref, 'R804:' || t.id::text || ':' || (extract(epoch from t.waiting_since) * 1000000)::bigint into v_ref, v_key
      from core.tickets t
     where t.id = r.id and t.category <> 'contact' and t.waiting_since <= p_at - make_interval(secs => p_delay_s)
       for share skip locked;
    continue when not found;
    if gestion.claim_alert(r.id, v_ref, v_key, p_at) then
      v_alerts := v_alerts + 1;
    end if;
   exception when others then
    v_skipped := v_skipped + 1; -- this claim only: tried again by the next pass
   end;
  end loop;

  update gestion.staff_alerts set handled_at = p_at
   where handled_at is null and kind = 'claimAnswerLate' and entity = 'ticket'
     and entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' -- as 0113: any other reference is left alone
     and not exists (
       select 1 from core.tickets t
        where t.id = entity_id::uuid and t.category <> 'contact' and t.waiting_since is not null
          and dedupe_key = 'R804:' || t.id::text || ':' || (extract(epoch from t.waiting_since) * 1000000)::bigint);
  get diagnostics v_closed = row_count;
  return jsonb_build_object('alerts', v_alerts, 'closed', v_closed, 'skipped', v_skipped);
end $$;
revoke execute on function core.run_claim_answer_alerts(timestamptz, integer) from public;
grant execute on function core.run_claim_answer_alerts(timestamptz, integer) to fastgo_worker;

-- ---- the claim an alert is about ---------------------------------------------------------------------------------------------------------
create or replace function core.live_alert_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  -- The id is cast only when it reads as a uuid: the event must never make the alert's own insert fail.
  if new.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    if new.entity = 'order' then
      v_order := new.entity_id::uuid;
    elsif new.entity = 'parcel' then
      select p.order_id into v_order from core.parcels p where p.id = new.entity_id::uuid;
    end if;
  end if;
  insert into core.outbox (topic, payload)
    values ('live', jsonb_build_object(
      'name', 'alert.created',
      'data', jsonb_build_object('alert_id', new.id, 'kind', new.kind, 'rule', new.rule, 'recipient_role', new.recipient_role,
        'driver_id', new.driver_id, 'order_id', v_order,
        'tracking_number', (select o.tracking_number from core.orders o where o.id = v_order),
        'document_number', case when new.kind in ('ttnRejected', 'ttnCreditNoteRejected', 'ttnDuplicate') then new.details ->> 'number' end,
        'ticket_ref', case when new.kind = 'claimAnswerLate' then new.details ->> 'ref' end,
        'created_at', to_char(new.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
      'audience', jsonb_build_object('roles', jsonb_build_array(new.recipient_role))));
  return null;
end $$;

create or replace function core.staff_alert_items(p_ids uuid[]) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', a.id, 'kind', a.kind, 'rule', a.rule, 'recipient_role', a.recipient_role,
           'driver', case when d.id is not null then jsonb_build_object('id', d.id, 'name', coalesce(d.full_name, '')) end,
           'order_id', o.id, 'tracking_number', o.tracking_number,
           'document_number', case when a.kind in ('ttnRejected', 'ttnCreditNoteRejected', 'ttnDuplicate') then s.details ->> 'number' end,
           'ticket_ref', case when a.kind = 'claimAnswerLate' then s.details ->> 'ref' end,
           'created_at', to_char(a.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'state', case when a.handled_at is null then 'open' else 'handled' end,
           'handled_at', to_char(a.handled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           'handled_by', case when h.id is not null then jsonb_build_object('id', h.id, 'name', coalesce(h.full_name, '')) end)
           order by a.created_at desc, a.id desc), '[]')
    from (select m.*, case when m.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then m.entity_id::uuid end as ref
            from core.own_staff_alerts() m where m.id = any (p_ids)) a
    left join gestion.staff_alerts s on s.id = a.id
    left join core.parcels p on a.entity = 'parcel' and p.id = a.ref
    left join core.orders o on o.id = case a.entity when 'order' then a.ref when 'parcel' then p.order_id end
    left join core.accounts d on d.id = a.driver_id
    left join core.accounts h on h.id = a.handled_by
$$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
