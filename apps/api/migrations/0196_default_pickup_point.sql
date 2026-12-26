-- PRO-03 EX12 (mockup P06 "Par défaut"): one default pickup point per merchant company. Only a company's pickup point can
-- carry the flag, so the account erasers (which touch personal rows only) never meet it. Deleting a point clears it in the same UPDATE;
-- an older API version, which does not know the column, can still delete the default one: the index then ignores the row.

alter table core.addresses add column is_default boolean not null default false;
alter table core.addresses add constraint addresses_default_point
  check (not is_default or (is_pickup_point and owner_company_id is not null));
create unique index addresses_one_default_point on core.addresses (owner_company_id) where is_default and archived_at is null;

grant update (is_default) on core.addresses to fastgo_app;
grant select (is_default) on core.addresses to fastgo_readonly;
