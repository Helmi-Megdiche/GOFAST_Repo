-- GES-05 #649.
--
-- `gestion.accounting_months` answered 55000 on an empty ledger: with no month to close, the record `k` was never assigned and plpgsql
--    still read its fields. 0149's body, the checks built only when there is a month. `create or replace` keeps the owner and the grants.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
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
