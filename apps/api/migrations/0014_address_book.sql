-- GH-122: the address book and the saved recipients (/v1/me/addresses, /v1/me/recipients).
-- Two decisions in the database, not in the service:
--   RV-21  the app changes only the columns a person edits. Until now it could UPDATE every column of both tables, so a person could
--          move a row to another owner or edit zone_id, location and is_pickup_point. Table-level UPDATE goes; columns are granted.
--   RV-20  an archived row (a "deleted" address or recipient, or a row that belongs to an order) cannot be edited or brought back:
--          the update policies read only rows that are not archived. Archiving itself is an UPDATE of an unarchived row.
-- Insert and select are unchanged: the service sets the owner columns, and the recipient policy of 0001 already ties address_id to the
-- same owner. Nothing in the app deletes a row (no DELETE right): "delete" is archived_at.

revoke update on core.addresses from fastgo_app;
grant update (label, line, landmark, archived_at) on core.addresses to fastgo_app;

revoke update on core.recipients from fastgo_app;
grant update (name, phone_e164, address_id, locale, archived_at) on core.recipients to fastgo_app;

drop policy addresses_update on core.addresses;
create policy addresses_update on core.addresses for update to fastgo_app
  using (archived_at is null and (core.owns(owner_account_id, owner_company_id) or core.staff_writes_customers()))
  with check (core.owns(owner_account_id, owner_company_id) or core.staff_writes_customers());

drop policy recipients_update on core.recipients;
create policy recipients_update on core.recipients for update to fastgo_app
  using (archived_at is null and (core.owns(owner_account_id, owner_company_id) or core.staff_writes_customers()))
  with check ((core.owns(owner_account_id, owner_company_id) or core.staff_writes_customers())
    and (address_id is null or exists (
      select 1 from core.addresses a
       where a.id = address_id
         and a.owner_account_id is not distinct from core.recipients.owner_account_id
         and a.owner_company_id is not distinct from core.recipients.owner_company_id)));

-- Backfill (once, as the migrator, so no RLS): rows created BEFORE this migration still have the old shape. Before GH-122 an order left its
-- pickup address unarchived, and with save: true the order and the book shared ONE recipient row and ONE address row. After 0014 the book edits
-- only rows that are not archived, so without this an edit in the book would still change an old order (RV-24). The new code gives an order its own
-- archived rows and a saved copy; this gives the old orders the same shape.
--   1. each unarchived recipient that an order uses gets a saved copy (a new address row, then a new recipient row: same owner, name, phone, locale,
--      line and landmark; no label, zone or pin), then the order's own recipient and its address row are archived;
--   2. every unarchived address that is an order's pickup address is archived.
-- Idempotent: after one run no unarchived recipient is used by an order and no pickup address is unarchived, so a second run finds nothing.
-- The timestamp is the migration's now(), not application time. No production data exists yet: this matters for dev and staging databases.
-- R__access.sql FORCEs row-level security on these tables, so the owner would see no row: it is lifted for these statements and put back at the
-- end, in this same transaction (one file = one transaction in migrate.ts).
alter table core.addresses no force row level security;
alter table core.recipients no force row level security;
alter table core.orders no force row level security;

do $$
declare
  r record;
  copy_address uuid;
begin
  for r in
    select rc.id, rc.owner_account_id, rc.owner_company_id, rc.name, rc.phone_e164, rc.locale, rc.address_id
      from core.recipients rc
     where rc.archived_at is null and exists (select 1 from core.orders o where o.recipient_id = rc.id)
  loop
    copy_address := null;
    if r.address_id is not null then
      insert into core.addresses (owner_account_id, owner_company_id, line, landmark)
      select a.owner_account_id, a.owner_company_id, a.line, a.landmark from core.addresses a where a.id = r.address_id
      returning id into copy_address;
    end if;
    insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale)
    values (r.owner_account_id, r.owner_company_id, r.name, r.phone_e164, copy_address, r.locale);
    update core.recipients set archived_at = now() where id = r.id;
    update core.addresses set archived_at = now() where id = r.address_id and archived_at is null;
  end loop;
end $$;

update core.addresses set archived_at = now()
 where archived_at is null and id in (select pickup_address_id from core.orders);

alter table core.addresses force row level security;
alter table core.recipients force row level security;
alter table core.orders force row level security;
