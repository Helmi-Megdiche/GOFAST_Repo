-- GH-38 SUI-02 R406 (T11, EX03): the recipient's personal link. Two definers:
--  * core.recipient_link_view(token hash, at): what the page shows (GET /v1/recipient-links/{token}). It reuses core.recipient_link (0005) for the
--    live rule (link expiry, and the order ended more than 24 h ago) so the two cannot drift. It hands the API the sealed delivery code of each
--    parcel that may still show it (not a final state, code not expired); the API opens the seal. Nothing here is in clear but the recipient's own data.
--  * core.mint_recipient_link(order, token hash, expires_at): the tracking SMS worker writes the link (the app has no way to insert one by itself
--    into another order). Only the hash of the token is stored (R406).
-- Owners as in 0005 and 0011: the reader is fastgo_public_reader, the writer fastgo_order_writer (it reads the order's locale for sms_tracking_payload).

-- What the reader may read for the page, column by column. No sender phone, driver, position or internal note.
grant select (owner_company_id, freight_payer, total_millimes, delivery_instructions) on core.orders to fastgo_public_reader;
grant select (line, landmark) on core.addresses to fastgo_public_reader;
grant select (cod_millimes) on core.parcels to fastgo_public_reader;
grant select (id, legal_name) on core.companies to fastgo_public_reader;
grant select (parcel_id, code_sealed, expires_at) on core.delivery_codes to fastgo_public_reader;
create policy definer_select on core.companies for select to fastgo_public_reader using (true);
create policy definer_select on core.delivery_codes for select to fastgo_public_reader using (true);

-- The writer inserts a link, nothing more (its locale is the order's).
grant insert (order_id, token_hash, locale, expires_at) on core.recipient_links to fastgo_order_writer;
create policy definer_insert on core.recipient_links for insert to fastgo_order_writer with check (true);

-- A parcel in one of these states is over: its code is not shown any more.
create function core.recipient_link_view(p_token_hash text, p_at timestamptz) returns jsonb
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
           -- plus the freight when the recipient pays it and the order has not ended (ended_at, set by core.orders_touch)
           'amount_due_millimes',
             coalesce((select sum(p.cod_millimes) from core.parcels p
                        where p.order_id = o.id and p.status not in ('handed_over', 'returning', 'returned', 'lost', 'canceled')), 0)
             + case when o.freight_payer = 'recipient' and o.ended_at is null then o.total_millimes else 0 end,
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

create function core.mint_recipient_link(p_order uuid, p_token_hash text, p_expires_at timestamptz) returns void
  language sql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
  insert into core.recipient_links (order_id, token_hash, locale, expires_at)
  select o.id, p_token_hash, o.recipient_locale, p_expires_at from core.orders o where o.id = p_order
$$;

-- Execute rights first, while the migrator still owns the functions; then the ownership (as in 0005 and 0011).
revoke execute on function core.recipient_link_view(text, timestamptz) from public;
revoke execute on function core.mint_recipient_link(uuid, text, timestamptz) from public;
grant execute on function core.recipient_link_view(text, timestamptz) to fastgo_app;
grant execute on function core.mint_recipient_link(uuid, text, timestamptz) to fastgo_worker;
grant create on schema core to fastgo_public_reader, fastgo_order_writer;
alter function core.recipient_link_view(text, timestamptz) owner to fastgo_public_reader;
alter function core.mint_recipient_link(uuid, text, timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_public_reader, fastgo_order_writer;
