-- LIV-08 "reçu au client" (mockups C03, AC14, D5): the receipts of the cash a driver received, for the sender and for the recipient.
--
-- * Which: one per mission of the order whose cash the driver has entered (`gestion.mission_cash_entries`, 0054). The amounts are those of the
--   mission's cash lines, so what was received, never what was expected. No driver, expected amount or reason (R703).
-- * Who: the owner of the order (`gestion.order_cash_receipts`: the account, or the company of a merchant) reads all of them; the holder of a
--   live link (`gestion.recipient_cash_receipts`, R406) those of delivery missions only. Never the public tracking by number (R405).
-- * `paid_at`: the lines' `collected_at`, the end of the mission (LIV-10: an offline finish keeps its own time).
-- * `core.recipient_link_view` (0053) no longer asks for a freight already recorded, as the driver reads since 0097 (R607): after a partial
--   delivery the page would show the same freight as paid and as still to pay.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

grant select (owner_account_id, ended_at) on core.orders to fastgo_cash_writer;
grant select (order_id, token_hash, expires_at) on core.recipient_links to fastgo_cash_writer;
create policy cash_writer_select on core.recipient_links for select to fastgo_cash_writer using (true);

grant create on schema core, gestion to fastgo_cash_writer;
select set_config('role', 'fastgo_cash_writer', true);

-- A freight line exists: that money is in a driver's hand or was, and no later mission asks for it (0097, 0117 order_cash_lines).
create function core.order_freight_recorded(p_order uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select exists (select 1 from gestion.cash_entries e where e.order_id = p_order and e.kind = 'freight')
$$;
revoke execute on function core.order_freight_recorded(uuid) from public;
grant execute on function core.order_freight_recorded(uuid) to fastgo_public_reader;

-- Internal: the caller has checked who asks.
create function gestion.cash_receipts_paid(p_order uuid, p_delivery_only boolean) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'paid_by', case r.kind when 'pickup' then 'sender' else 'recipient' end,
      'amount_millimes', r.freight + r.cod,
      'freight_millimes', r.freight,
      'cod_millimes', r.cod,
      'paid_at', to_char(r.paid_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) order by r.paid_at, r.id), '[]'::jsonb)
    from (
      select m.id, m.kind, max(e.collected_at) as paid_at,
             coalesce(sum(e.collected_millimes) filter (where e.kind = 'freight'), 0)::bigint as freight,
             coalesce(sum(e.collected_millimes) filter (where e.kind = 'cod'), 0)::bigint as cod
        from core.missions m
        join gestion.mission_cash_entries x on x.mission_id = m.id
        join gestion.cash_entries e on e.mission_id = m.id
       where m.order_id = p_order and (not p_delivery_only or m.kind = 'delivery')
       group by m.id, m.kind
    ) r
$$;

-- GET /v1/orders/{id}/cash-receipts. Another account's order is "not found", as `core.order_driver`.
create function gestion.order_cash_receipts(p_order uuid) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if p_order is null then raise exception 'p_order is required' using errcode = 'null_value_not_allowed'; end if;
  perform 1 from core.orders o
   where o.id = p_order and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id());
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  return gestion.cash_receipts_paid(p_order, false);
end $$;

-- RecipientLink.cash_receipts. Null: a dead link (the live rule of core.recipient_link, as core.recipient_driver).
create function gestion.recipient_cash_receipts(p_token_hash text, p_at timestamptz) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
  select gestion.cash_receipts_paid(o.id, true)
    from core.recipient_links l
    join core.orders o on o.id = l.order_id
   where l.token_hash = p_token_hash and l.expires_at > p_at and (o.ended_at is null or o.ended_at + interval '24 hours' > p_at)
$$;

revoke execute on function gestion.cash_receipts_paid(uuid, boolean) from public;
revoke execute on function gestion.order_cash_receipts(uuid) from public;
revoke execute on function gestion.recipient_cash_receipts(text, timestamptz) from public;
grant execute on function gestion.order_cash_receipts(uuid) to fastgo_app;
grant execute on function gestion.recipient_cash_receipts(text, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core, gestion from fastgo_cash_writer;

grant create on schema core to fastgo_public_reader;
select set_config('role', 'fastgo_public_reader', true);

-- The body of 0053 with the freight line changed; owner and grants stay.
create or replace function core.recipient_link_view(p_token_hash text, p_at timestamptz) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object(
           'tracking_number', o.tracking_number,
           'status', o.status,
           'eta_at', (select to_char(core.promised_at(o.service, pk.at, o.delivery_slot_end) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
           'history', coalesce((select jsonb_agg(jsonb_build_object('status', e.to_status, 'at', e.occurred_at)
                                                 order by e.occurred_at, e.seq)
                                  from core.status_events e
                                 where e.order_id = o.id and e.subject_type = 'order'), '[]'::jsonb),
           'locale', rl.locale,
           'sender_name', c.legal_name,
           -- what is STILL to pay at the door: the COD of the parcels not over (not handed over, returning, returned, lost or canceled),
           -- plus the freight when the recipient pays it, the order has not ended (ended_at, set by core.orders_touch) and no mission has
           -- recorded it yet (0166: a partly delivered order)
           'amount_due_millimes',
             coalesce((select sum(p.cod_millimes) from core.parcels p
                        where p.order_id = o.id and p.status not in ('handed_over', 'returning', 'returned', 'lost', 'canceled')), 0)
             + case when o.freight_payer = 'recipient' and o.ended_at is null and not core.order_freight_recorded(o.id)
                    then o.total_millimes else 0 end,
           'address', coalesce(da.line, ''),
           'landmark', nullif(da.landmark, ''),
           -- the order's delivery instructions, "" when none (the recipient's own text, shown to them)
           'instructions', coalesce(o.delivery_instructions, ''),
           'parcels', coalesce((select jsonb_agg(jsonb_build_object(
                                  'position', p.position,
                                  'status', p.status,
                                  'sealed', case when p.status in ('handed_over', 'returning', 'returned', 'lost', 'canceled') or dc.expires_at <= p_at
                                                 then null else dc.code_sealed end)
                                order by p.position, p.id)
                                  from core.parcels p
                                  left join core.delivery_codes dc on dc.parcel_id = p.id
                                 where p.order_id = o.id and p.status <> 'canceled'), '[]'::jsonb))
    from core.recipient_link(p_token_hash, p_at) rl
    join core.orders o on o.tracking_number = rl.tracking_number
    left join core.companies c on c.id = o.owner_company_id
    left join core.recipients r on r.id = o.recipient_id
    left join core.addresses da on da.id = r.address_id
    left join lateral (select min(e.occurred_at) as at from core.status_events e
                        where e.order_id = o.id and e.subject_type = 'order' and e.to_status = 'picked_up') pk on true
$$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_public_reader;
