-- BOR8 (BO-10, DR12): the view `suspended` of the customer list. core.customer_records is 0095's, with that one branch. No money in the view, so
-- every role of DR12 reads it. Only `suspended_at` is granted to the definer's owner, never the reason (R805).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant select (suspended_at) on core.accounts to fastgo_invoice_writer;
grant select (suspended_at) on core.companies to fastgo_invoice_writer;

grant create on schema core to fastgo_invoice_writer;
set local role fastgo_invoice_writer;

-- Replaced by its owner: the owner and the execute grants stay.
create or replace function core.customer_records(p_id uuid, p_view text, p_name text, p_tax text, p_phone text, p_after_name text, p_after_id uuid,
                                      p_limit integer, p_at timestamptz, p_near_percent integer)
  returns table (id uuid, kind text, name text, status text, tax_number text, created_at timestamptz, orders_30d integer, returned_30d integer,
                 revenue_30d_millimes bigint, has_contract boolean, contract_to_approve boolean, outstanding_millimes bigint,
                 credit_limit_millimes bigint, credit_state text)
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
#variable_conflict use_column
declare
  v_finance boolean;
begin
  if p_at is null or p_limit is null or p_near_percent is null then
    raise exception 'p_at, p_limit and p_near_percent are required' using errcode = 'null_value_not_allowed';
  end if;
  if not core.actor_has('management', 'operations', 'agent', 'customer_service', 'accountant', 'admin') then return; end if;
  v_finance := core.actor_has('management', 'operations', 'accountant', 'admin');
  if p_view in ('overdue', 'to_approve') and not v_finance then
    raise exception 'forbidden: a finance view' using errcode = 'insufficient_privilege';
  end if;
  return query
    with page as (
      select r.id, r.kind, r.name, r.status, r.tax_number, r.created_at
        from (select c.id, 'merchant'::text as kind, c.legal_name as name, c.status, c.tax_number, c.created_at, null::text as phone,
                     c.suspended_at
                from core.companies c
              union all
              select a.id, 'individual'::text, a.full_name, a.status, null::text, a.created_at, a.phone_e164,
                     a.suspended_at
                from core.accounts a
               where a.kind = 'customer' and a.role = 'individual' and (a.status = 'active' or p_id is not null)) r
       where (p_id is null or r.id = p_id)
         and (p_view is null
              or (p_view in ('merchant', 'individual') and r.kind = p_view)
              -- CASE: the definition is asked for the few candidates only, never for every account
              or (p_view = 'overdue' and case when r.id in (select o.id from core.customer_owing() o)
                                              then core.customer_overdue(r.kind, r.id, p_at) else false end)
              or (p_view = 'to_approve' and r.kind = 'merchant' and r.status = 'active'
                  and exists (select 1 from core.contracts k where k.company_id = r.id and k.status = 'draft'))
              or (p_view = 'suspended' and r.status = 'active' and r.suspended_at is not null))
         and ((p_name is null and p_tax is null and p_phone is null)
              or r.name ilike p_name
              or r.tax_number ilike p_tax
              or r.phone = p_phone
              or (r.kind = 'merchant' and exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                                                   where m.company_id = r.id and m.removed_at is null and a.phone_e164 = p_phone)))
         and (p_after_id is null or (coalesce(r.name, ''), r.id) > (p_after_name, p_after_id))
       order by coalesce(r.name, ''), r.id
       limit p_limit)
    select p.id, p.kind, p.name, p.status, p.tax_number, p.created_at, o.orders, o.returned,
           case when v_finance then o.revenue end,
           case when v_finance then f.approved end,
           case when v_finance then f.draft end,
           case when v_finance then f.outstanding end,
           case when v_finance then f.credit_limit end,
           case when v_finance then
             case when core.customer_overdue(p.kind, p.id, p_at) then 'overdue'
                  when f.outstanding >= f.credit_limit then 'limit_reached'
                  -- numeric: a very large ceiling times 100 must not overflow
                  when f.outstanding::numeric * 100 >= f.credit_limit::numeric * p_near_percent then 'near_limit'
                  else 'ok' end
           end
      from page p
     cross join lateral (
       select count(*)::integer as orders, (count(*) filter (where x.status = 'returned'))::integer as returned,
              coalesce(sum(x.total_millimes) filter (where x.status <> 'canceled'), 0)::bigint as revenue
         from core.orders x
        where (case when p.kind = 'merchant' then x.owner_company_id = p.id else x.owner_account_id = p.id end)
          and x.created_at > p_at - interval '30 days') o
     cross join lateral (
       select p.kind = 'merchant' and exists (select 1 from core.contracts k where k.company_id = p.id and k.status = 'approved') as approved,
              p.kind = 'merchant' and p.status = 'active'
                and exists (select 1 from core.contracts k where k.company_id = p.id and k.status = 'draft') as draft,
              -- core.credit_balance has no row for a closed company: both NULL, and the state is 'ok'.
              case when p.kind = 'merchant'
                   then (select b.open_orders_millimes + b.unbilled_millimes + b.invoiced_due_millimes from core.credit_balance(p.id, p_at) b)
                   else core.return_balance(p.id) end as outstanding,
              case when p.kind = 'merchant' then (select b.credit_limit_millimes from core.credit_balance(p.id, p_at) b) end as credit_limit) f
     order by coalesce(p.name, ''), p.id;
end $$;

reset role;
revoke create on schema core from fastgo_invoice_writer;
