-- GES-05 #649 and BO-12 DR21.
--
-- 1. `gestion.accounting_months` answered 55000 on an empty ledger: with no month to close, the record `k` was never assigned and plpgsql
--    still read its fields. 0149's body, the checks built only when there is a month. `create or replace` keeps the owner and the grants.
-- 2. `claim.changed` on /v1/live (contract: packages/contract/schemas/live.yaml, live.md), written by triggers as 0064 does: every writer
--    emits it and a change that rolls back emits nothing. The data is the claim's reference only. The audience is roles, never accounts:
--    no customer and no company receives it. A contact request goes to core.claim_handlers(), any other claim to the roles
--    core.claim_reader() of 0088 lets read (DR21).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- 1. the month to close ---------------------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

create or replace function gestion.accounting_months(p_at timestamptz, p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_next date;
  v_checks jsonb;
begin
  perform gestion.ledger_reader();
  if p_at is null or p_limit is null then
    raise exception 'p_at and p_limit are required' using errcode = 'invalid_parameter_value';
  end if;
  v_next := gestion.accounting_next_month();
  if v_next is not null then select to_jsonb(k) into v_checks from gestion.accounting_month_checks(v_next) k; end if;
  return jsonb_build_object(
    'closed_through', to_char(gestion.books_closed_through(), 'YYYY-MM-DD'),
    'next', case when v_next is null then null else jsonb_build_object(
      'month', to_char(v_next, 'YYYY-MM'),
      'ended', (v_next + interval '1 month')::date <= (p_at at time zone 'Africa/Tunis')::date,
      'checks', v_checks) end,
    'closings', coalesce((select jsonb_agg(gestion.accounting_closing_json(c.id) order by c.closed_at desc, c.id)
                            from (select x.id, x.closed_at from gestion.accounting_closings x order by x.closed_at desc, x.id limit p_limit) c), '[]'::jsonb));
end $$;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;

-- ---- 2. claims on the live channel -------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_order_writer;

-- One function for the three tables. A claim it cannot find emits nothing: the event must never make the claim's own write fail.
create function core.live_claim_enqueue() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_ref text;
  v_category text;
begin
  if tg_table_name = 'tickets' then
    v_ref := new.ref;
    v_category := new.category;
  else
    select t.ref, t.category into v_ref, v_category from core.tickets t where t.id = new.ticket_id;
  end if;
  if v_ref is null then return null; end if;
  insert into core.outbox (topic, payload)
    values ('live', jsonb_build_object('name', 'claim.changed', 'data', jsonb_build_object('ticket_ref', v_ref),
      'audience', jsonb_build_object('roles', to_jsonb(case when v_category = 'contact' then core.claim_handlers()
        else array['management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'admin'] end))));
  return null;
end $$;
revoke execute on function core.live_claim_enqueue() from public;

create trigger tickets_live after insert on core.tickets
  for each row execute function core.live_claim_enqueue();
create trigger tickets_live_update after update on core.tickets
  for each row when (old.* is distinct from new.*) execute function core.live_claim_enqueue();
create trigger ticket_messages_live after insert on core.ticket_messages
  for each row execute function core.live_claim_enqueue();
create trigger credit_notes_live after insert on gestion.credit_notes
  for each row when (new.ticket_id is not null) execute function core.live_claim_enqueue();
create trigger credit_notes_live_status after update of status on gestion.credit_notes
  for each row when (new.ticket_id is not null and old.status is distinct from new.status) execute function core.live_claim_enqueue();
alter function core.live_claim_enqueue() owner to fastgo_order_writer;

revoke create on schema core from fastgo_order_writer;
