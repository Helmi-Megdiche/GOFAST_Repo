-- Leftovers of R208 (0126), BO-01 and LIV-06.
--
-- * R208: the freight collected is the floor of an order's price (0126), and the driver's cash entry (0054) can lower it. A higher weight price
--   that the freight covered was then asked only at the next parcel move: the order is now judged when the collected amount changes.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- the price floor moved -----------------------------------------------------------------------------------------------------------------
-- Only an order with a measured price (a row of parcel_weight_prices): refresh_weight_price writes nothing when its price and its question
-- already follow the floor. The caller (gestion.enter_mission_cash) holds the order lock, the first of the lock order.
create function core.cash_weight_price_moved() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if exists (select 1 from core.parcel_weight_prices x join core.parcels p on p.id = x.parcel_id where p.order_id = new.order_id) then
    perform core.refresh_weight_price(new.order_id, coalesce(nullif(current_setting('app.at', true), '')::timestamptz, now()), true);
  end if;
  return null;
end $$;
revoke execute on function core.cash_weight_price_moved() from public;
-- for the trigger below only
grant execute on function core.cash_weight_price_moved() to fastgo_migrator;

select set_config('role', 'none', true);

create trigger cash_weight_price_moved after update of collected_millimes on gestion.cash_entries
  for each row when (new.kind = 'freight' and new.order_id is not null and old.collected_millimes is distinct from new.collected_millimes)
  execute function core.cash_weight_price_moved();

select set_config('role', 'fastgo_order_writer', true);
revoke execute on function core.cash_weight_price_moved() from fastgo_migrator;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
