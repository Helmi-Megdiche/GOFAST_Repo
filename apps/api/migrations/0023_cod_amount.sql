-- GH-187 (PRO-04, LIV-08): the COD amount of merchant orders. Numbered 0023 because 0017 to 0022 are reserved by other branches:
-- it is renumbered at merge to follow the last migration on main.
--
-- 1. RV-22: the service refuses COD from an account that is not a merchant (422 codMerchantOnly) before anything is written; this
--    trigger is the last line behind it. RV-23: the order's company is nullable (an individual's order has none). The condition is
--    written so that NULL refuses: COD above 0 passes only when the order exists, is visible to the caller and has a company
--    (`owner_company_id is not null`). Runs on insert and on any update of the amount or of the order of a parcel.
--    Review S2: COD is set at order time, so a parcel with COD is inserted only while its order is `received` (createOrder
--    inserts its parcels then). The parcels_insert policy lets staff who move orders insert at any status; this closes it for COD.
--    An update of the amount is already refused after `received` by parcels_freeze (0004), and by the grant below.
-- 2. RV-21: the amount is frozen at order time, like the price. 0004 granted UPDATE (cod_millimes) to fastgo_app and the
--    parcels_update policy lets staff (agent, operations, logistics, admin) update a parcel, so staff could change it: revoked.
-- 3. Review S3: a COD parcel carries the strongest proof level (regles.md line 94: COD = code, else an agent by phone with
--    signature and photo). The service sets it at insert; staff keep UPDATE (proof_level), so the CHECK stops them lowering it.
--    Both columns are NOT NULL (RV-23). Safe on existing rows: no route could set COD before this migration, every row has 0.
-- 4. Review B1: the B2B cash ceiling (R304, GOFAST answer of 6 Nov, PROVISIONAL, admin-editable like the others of this row):
--    the service reads it with the other settings. Default = CASH_CEILING_B2B_MILLIMES of packages/domain (a test checks it).

create function core.parcels_cod_merchant_only() returns trigger
  language plpgsql set search_path = pg_catalog, core as $$
begin
  if new.cod_millimes > 0 and not exists (
       select 1 from core.orders o where o.id = new.order_id and o.owner_company_id is not null) then
    raise exception 'COD only on a merchant order (an order with a company)' using errcode = 'check_violation';
  end if;
  if tg_op = 'INSERT' and new.cod_millimes > 0 and not exists (
       select 1 from core.orders o where o.id = new.order_id and o.status = 'received') then
    raise exception 'COD only on an order that is still received (COD is set at order time)' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger parcels_cod_merchant_only before insert or update of cod_millimes, order_id on core.parcels
  for each row execute function core.parcels_cod_merchant_only();

revoke update (cod_millimes) on core.parcels from fastgo_app;

alter table core.parcels
  add constraint parcels_cod_proof_level
  check (cod_millimes = 0 or proof_level = 'codeOrAgentPhoneWithSignatureAndPhoto');

alter table core.pricing_settings
  add column cash_ceiling_b2b_millimes bigint not null default 1000000 check (cash_ceiling_b2b_millimes >= 0);
