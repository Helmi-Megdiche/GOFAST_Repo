-- BO-10 (A11): the claim queue and the payment list filtered by a customer record: a company id, or a private customer's account id.
-- A company's rows are those of all its members; an account's are those it holds in its own name. Both definers gain `p_record`, placed
-- last with a default (so the previous API version still runs against it), and are otherwise the ones of 0088 and 0067.

-- ---- claim_queue (BO-12) ------------------------------------------------------------------------------------------------------------
drop function core.claim_queue(text, text, text, timestamptz, jsonb, integer, timestamptz);

create function core.claim_queue(p_view text, p_category text, p_priority text, p_due_before timestamptz, p_after jsonb, p_limit integer,
                                 p_at timestamptz, p_record uuid default null) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.claim_reader();
  v_actor uuid := core.app_user_id();
  v_contact boolean := v_role = any (core.claim_handlers());
  v_open boolean := p_view in ('open', 'mine', 'due_soon');
  v_archive timestamptz := p_at - interval '720 hours';
  v_items jsonb;
  v_counts jsonb;
begin
  select jsonb_build_object(
      'open', count(*) filter (where t.status <> 'resolved'),
      'mine', count(*) filter (where t.status <> 'resolved' and t.assignee_id = v_actor),
      'due_soon', count(*) filter (where t.waiting_since <= p_due_before),
      'resolved', count(*) filter (where t.status = 'resolved' and t.first_closed_at > v_archive)) into v_counts
    from core.tickets t
   where (v_contact or t.category <> 'contact')
     and (t.status <> 'resolved' or t.first_closed_at > v_archive)
     and (p_record is null or exists (select 1 from core.orders o
                                       where o.id = t.order_id and (o.owner_account_id = p_record or o.owner_company_id = p_record)));

  with found as (
    select t.id, t.ref, t.category, t.priority, t.status, t.order_id, t.assignee_id, t.waiting_since, t.closed_at, t.first_closed_at,
           t.created_at, t.updated_at, r.rank, r.at, substr(t.ref, 3)::bigint as n
      from core.tickets t
      cross join lateral (select
        case when v_open then case t.priority when 'critical' then 0 when 'high' then 1 else 2 end else 0 end as rank,
        case when v_open then coalesce(t.waiting_since, 'infinity') else t.closed_at end as at) r
     where (v_contact or t.category <> 'contact')
       and (p_category is null or t.category = p_category)
       and (p_priority is null or t.priority = p_priority)
       and (p_record is null or exists (select 1 from core.orders o
                                         where o.id = t.order_id and (o.owner_account_id = p_record or o.owner_company_id = p_record)))
       and case p_view
             when 'open' then t.status <> 'resolved'
             when 'mine' then t.status <> 'resolved' and t.assignee_id = v_actor
             when 'due_soon' then t.waiting_since <= p_due_before
             when 'resolved' then t.status = 'resolved' and t.first_closed_at > v_archive
             when 'archived' then t.status = 'resolved' and t.first_closed_at <= v_archive
             else false end
       and (p_after is null or case when v_open
             then (r.rank, r.at, substr(t.ref, 3)::bigint) > ((p_after ->> 0)::int, (p_after ->> 1)::timestamptz, (p_after ->> 2)::bigint)
             else (r.at, substr(t.ref, 3)::bigint) < ((p_after ->> 1)::timestamptz, (p_after ->> 2)::bigint) end)
     order by r.rank, case when v_open then r.at end, case when not v_open then r.at end desc,
              case when v_open then substr(t.ref, 3)::bigint end, case when not v_open then substr(t.ref, 3)::bigint end desc
     limit p_limit + 1
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'ref', f.ref, 'category', f.category, 'priority', f.priority, 'status', f.status,
      'customer_name', core.claim_customer_name(f.id),
      'order_code', o.tracking_number, 'declared_value_millimes', o.declared_value_millimes,
      'assignee', case when f.assignee_id is not null then jsonb_build_object('id', f.assignee_id, 'name', s.full_name) end,
      'waiting_since', f.waiting_since, 'first_closed_at', f.first_closed_at,
      'created_at', f.created_at, 'updated_at', f.updated_at,
      'key', jsonb_build_array(f.rank, f.at::text, f.n))
      order by f.rank, case when v_open then f.at end, case when not v_open then f.at end desc,
               case when v_open then f.n end, case when not v_open then f.n end desc), '[]'::jsonb) into v_items
    from found f
    left join core.orders o on o.id = f.order_id
    left join core.accounts s on s.id = f.assignee_id;
  return jsonb_build_object('items', v_items, 'counts', v_counts);
end $$;

revoke all on function core.claim_queue(text, text, text, timestamptz, jsonb, integer, timestamptz, uuid) from public;
grant execute on function core.claim_queue(text, text, text, timestamptz, jsonb, integer, timestamptz, uuid) to fastgo_app;
grant create on schema core to fastgo_order_writer;
alter function core.claim_queue(text, text, text, timestamptz, jsonb, integer, timestamptz, uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;

-- ---- list_payments (DR26, A21) ------------------------------------------------------------------------------------------------------
drop function gestion.list_payments(uuid, uuid, text, text, date, date, timestamptz, uuid, integer);

create function gestion.list_payments(p_invoice uuid, p_customer uuid, p_status text, p_method text, p_from date, p_to date,
                                      p_after_at timestamptz, p_after_id uuid, p_limit integer,
                                      p_record uuid default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := gestion.payment_actor();
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  return coalesce((
    select jsonb_agg(gestion.payment_json(x.id) || jsonb_build_object('_c', to_char(x.entered_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) order by x.entered_at desc, x.id desc)
      from (select p.id, p.entered_at
              from gestion.payments p join gestion.invoices i on i.id = p.invoice_id
             where (p_invoice is null or p.invoice_id = p_invoice)
               and (p_customer is null or i.customer_id = p_customer)
               and (p_record is null or i.company_id = p_record or (i.company_id is null and i.customer_id = p_record))
               and (p_status is null or (p_status = 'valid') = (p.canceled_at is null))
               and (p_method is null or p.method = p_method)
               and (p_from is null or p.paid_on >= p_from)
               and (p_to is null or p.paid_on <= p_to)
               and (p_after_at is null or (p.entered_at, p.id) < (p_after_at, p_after_id))
             order by p.entered_at desc, p.id desc
             limit p_limit) x), '[]'::jsonb);
end $$;

revoke all on function gestion.list_payments(uuid, uuid, text, text, date, date, timestamptz, uuid, integer, uuid) from public;
grant execute on function gestion.list_payments(uuid, uuid, text, text, date, date, timestamptz, uuid, integer, uuid) to fastgo_app;
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.list_payments(uuid, uuid, text, text, date, date, timestamptz, uuid, integer, uuid) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
