-- GH-187 (PRO-04, LIV-08): the COD amount of merchant orders. Numbered 0023 because 0017 to 0022 are reserved by other branches:
-- it is renumbered at merge to follow the last migration on main.
--
-- 1. RV-22: the service refuses COD from an account that is not a merchant (422 codMerchantOnly) before anything is written; this
--    trigger is the last line behind it. RV-23: the order's company is nullable (an individual's order has none). The condition is
--    written so that NULL refuses: COD above 0 passes only when the order exists, is visible to the caller and has a company
--    (`owner_company_id is not null`). Runs on insert and on any update of the amount or of the order of a parcel.
-- 2. RV-21: the amount is frozen at order time, like the price. 0004 granted UPDATE (cod_millimes) to fastgo_app and the
--    parcels_update policy lets staff (agent, operations, logistics, admin) update a parcel, so staff could change it: revoked.

create function core.parcels_cod_merchant_only() returns trigger
  language plpgsql set search_path = pg_catalog, core as $$
begin
  if new.cod_millimes > 0 and not exists (
       select 1 from core.orders o where o.id = new.order_id and o.owner_company_id is not null) then
    raise exception 'COD only on a merchant order (an order with a company)' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger parcels_cod_merchant_only before insert or update of cod_millimes, order_id on core.parcels
  for each row execute function core.parcels_cod_merchant_only();

revoke update (cod_millimes) on core.parcels from fastgo_app;
