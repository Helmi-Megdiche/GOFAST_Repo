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
