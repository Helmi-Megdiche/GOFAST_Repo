-- SUI-06 (mockups C03, D1): the driver of a delivery under way, for the customer who ordered and for the recipient through their link.
--
-- * Who: the owner of the order (`core.order_driver`: the account, or the company of a merchant) and the holder of a live link
--   (`core.recipient_driver`, R406). Never the public tracking by number (R405), which does not change.
-- * When ("pendant la livraison"): while the delivery mission is `accepted` (the departure, LIV-05) or `arrived`. Before the departure, once the
--   mission is finished, taken back or failed, or once the order has ended, nothing is given: neither the name nor a point.
-- * Which point: the latest one of `core.driver_last_position` (0081, the one place that knows the source; on duty only), only when it was taken
--   since THIS departure: a point of the ride before is not of this delivery. PROVISIONAL: older than `driver_presence_seconds` (G-40, 300 s, as
--   on the dispatch map) or less precise than `p_max_accuracy_m`, it is not given.
-- * Several deliveries at once (Helmi, 24 Dec 2026; the 2 minutes are PROVISIONAL): from the driver's "arrived" at another stop (the pickup of this order too) until a point taken more than 2 minutes
--   after that mission ended, no point is given: it would be that person's address. An offer never accepted hides nothing. A point sent before "arrived" is given.
-- * The first name alone, never the full name, phone or id. `destination` is the pin of the order's address, never the position the recipient shared.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- Internal: the caller has checked who asks.
create function core.driver_on_the_way(p_order uuid, p_at timestamptz, p_max_accuracy_m double precision) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select coalesce((
    select jsonb_build_object(
        'state', 'onTheWay',
        'first_name', a.first_name,
        'position', case when pos.taken_at is not null then jsonb_build_object(
                      'lat', pos.lat, 'lng', pos.lng,
                      'at', to_char(pos.taken_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) end,
        'destination', case when ra.location is not null then jsonb_build_object(
                         'lat', public.ST_Y(ra.location::public.geometry), 'lng', public.ST_X(ra.location::public.geometry)) end)
      from core.missions m
      join core.orders o on o.id = m.order_id and o.ended_at is null
      join core.accounts a on a.id = m.driver_id
      cross join core.pricing_settings s
      left join core.recipients r on r.id = o.recipient_id
      left join core.addresses ra on ra.id = r.address_id
      left join lateral (select p.* from core.driver_last_position(m.driver_id) p
                          where p.taken_at >= m.accepted_at
                            and p.taken_at >= p_at - make_interval(secs => s.driver_presence_seconds)
                            and p.accuracy_m <= p_max_accuracy_m
                            and not exists (select 1 from core.missions x
                                             where x.driver_id = m.driver_id and x.id <> m.id
                                               and ((x.status = 'arrived' and x.end_reason is null) or (x.accepted_at is not null and x.finished_at + interval '2 minutes' >= p.taken_at)))) pos on true
     -- missions_one_active_delivery (0037): one row at most
     where m.order_id = p_order and m.kind = 'delivery' and m.status in ('accepted', 'arrived') and m.end_reason is null
  ), jsonb_build_object('state', 'none', 'first_name', null, 'position', null, 'destination', null))
$$;

-- GET /v1/orders/{id}/driver. Another account's order is "not found", as `core.order_rating`.
create function core.order_driver(p_order uuid, p_at timestamptz, p_max_accuracy_m double precision) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_order is null or p_at is null or p_max_accuracy_m is null then
    raise exception 'p_order, p_at and p_max_accuracy_m are required' using errcode = 'null_value_not_allowed';
  end if;
  perform 1 from core.orders o
   where o.id = p_order and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id());
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  return core.driver_on_the_way(p_order, p_at, p_max_accuracy_m);
end $$;

-- GET /v1/recipient-links/{token}/driver. Null: a dead link (the live rule of core.recipient_link, repeated as in core.recipient_rating).
create function core.recipient_driver(p_token_hash text, p_at timestamptz, p_max_accuracy_m double precision) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select core.driver_on_the_way(o.id, p_at, p_max_accuracy_m)
    from core.recipient_links l
    join core.orders o on o.id = l.order_id
   where l.token_hash = p_token_hash and l.expires_at > p_at and (o.ended_at is null or o.ended_at + interval '24 hours' > p_at)
$$;

revoke execute on function core.driver_on_the_way(uuid, timestamptz, double precision) from public;
revoke execute on function core.order_driver(uuid, timestamptz, double precision) from public;
revoke execute on function core.recipient_driver(text, timestamptz, double precision) from public;
grant execute on function core.order_driver(uuid, timestamptz, double precision) to fastgo_app;
grant execute on function core.recipient_driver(text, timestamptz, double precision) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
