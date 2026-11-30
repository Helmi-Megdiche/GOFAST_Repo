-- GH-122: the address book and the saved recipients (/v1/me/addresses, /v1/me/recipients).
-- Two decisions in the database, not in the service:
--   RV-21  the app changes only the columns a person edits. Until now it could UPDATE every column of both tables, so a person could
--          move a row to another owner or edit zone_id, location and is_pickup_point. Table-level UPDATE goes; columns are granted.
--   RV-20  an archived row (a "deleted" address or recipient, or a row that belongs to an order) cannot be edited or brought back:
--          the update policies read only rows that are not archived. Archiving itself is an UPDATE of an unarchived row.
-- Insert is unchanged (the service sets the owner columns, and the recipient policy of 0001 already ties address_id to the same owner); the
-- select and update policies are rewritten below (inline owner tests). Nothing in the app deletes a row (no DELETE right): "delete" is archived_at.

revoke update on core.addresses from fastgo_app;
grant update (label, line, landmark, archived_at) on core.addresses to fastgo_app;

revoke update on core.recipients from fastgo_app;
grant update (name, phone_e164, locale, archived_at) on core.recipients to fastgo_app;

-- RV-21 and the plans of the lists: the owner tests are written inline, as in 0004 (orders_select), because core.owns() has a SET clause and is
-- never inlined: with it the lists scanned both tables for every tenant (a review finding). The same goes for the select policies, which
-- the list routes hit. `recipients.address_id` is the key of the "not the address of a recipient" test of the book.
create index recipients_address on core.recipients (address_id);

drop policy addresses_select on core.addresses;
create policy addresses_select on core.addresses for select to fastgo_app
  using (owner_account_id = (select core.app_user_id())
         or owner_company_id = (select core.app_company_id())
         or core.staff_reads_customers());
drop policy addresses_update on core.addresses;
create policy addresses_update on core.addresses for update to fastgo_app
  using (archived_at is null and (owner_account_id = (select core.app_user_id())
         or owner_company_id = (select core.app_company_id())
         or core.staff_writes_customers()))
  with check (owner_account_id = (select core.app_user_id())
         or owner_company_id = (select core.app_company_id())
         or core.staff_writes_customers());

drop policy recipients_select on core.recipients;
create policy recipients_select on core.recipients for select to fastgo_app
  using (owner_account_id = (select core.app_user_id())
         or owner_company_id = (select core.app_company_id())
         or core.staff_reads_customers());
drop policy recipients_update on core.recipients;
create policy recipients_update on core.recipients for update to fastgo_app
  using (archived_at is null and (owner_account_id = (select core.app_user_id())
         or owner_company_id = (select core.app_company_id())
         or core.staff_writes_customers()))
  with check ((owner_account_id = (select core.app_user_id())
         or owner_company_id = (select core.app_company_id())
         or core.staff_writes_customers())
    and (address_id is null or exists (
      select 1 from core.addresses a
       where a.id = address_id
         and a.owner_account_id is not distinct from core.recipients.owner_account_id
         and a.owner_company_id is not distinct from core.recipients.owner_company_id)));

-- Backfill: rows created BEFORE this migration (or by the old code, see below) have the old shape. Before GH-122 an order left its pickup
-- address unarchived, and with save: true the order and the book shared ONE recipient row and ONE address row. The book edits only rows that are
-- not archived, so without this an edit in the book would still change an old order (RV-24). The new code gives an order its own archived
-- rows and a saved copy; this gives the old orders the same shape.
--   1. each unarchived recipient that an order uses gets a saved copy (a new address row, then a new recipient row: same owner, name, phone,
--      locale, line, landmark and created_at; no label, zone or pin), then the order's own recipient and its address row are archived. A
--      recipient with no address row gets no copy (a saved recipient always has its own address) but is still archived;
--   2. every unarchived address that is an order's pickup address is archived.
-- It is a FUNCTION, not a one-off block, because deploy.sh rolls back the code only, never the database: after a rollback past 0014 the old code
-- writes old-shape rows again, and the migrator calls this again after the roll forward (infra/servers/README.md, "Rollback is code only"). Idempotent: after a run no
-- unarchived recipient is used by an order and no pickup address is unarchived, so a second call finds nothing and returns 0 (the copies made).
-- Only the migrator runs it (SECURITY DEFINER, owned by the migrator; no EXECUTE for the app login). The timestamp is now() of the call.
-- R__access.sql FORCEs row-level security on these tables, so the owner would see no row: it is lifted for the statements and put back at the
-- end, in the same transaction (one migration file = one transaction in migrate.ts; a direct call is one transaction too).
create function core.address_book_backfill() returns integer
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  r record;
  copy_address uuid;
  copies integer := 0;
begin
  alter table core.addresses no force row level security;
  alter table core.recipients no force row level security;
  alter table core.orders no force row level security;

  for r in
    select rc.id, rc.owner_account_id, rc.owner_company_id, rc.name, rc.phone_e164, rc.locale, rc.address_id, rc.created_at
      from core.recipients rc
     where rc.archived_at is null and exists (select 1 from core.orders o where o.recipient_id = rc.id)
  loop
    if r.address_id is not null then
      insert into core.addresses (owner_account_id, owner_company_id, line, landmark, created_at)
      select a.owner_account_id, a.owner_company_id, a.line, a.landmark, a.created_at from core.addresses a where a.id = r.address_id
      returning id into copy_address;
      insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, created_at)
      values (r.owner_account_id, r.owner_company_id, r.name, r.phone_e164, copy_address, r.locale, r.created_at);
      copies := copies + 1;
    end if;
    update core.recipients set archived_at = now() where id = r.id;
    update core.addresses set archived_at = now() where id = r.address_id and archived_at is null;
  end loop;

  update core.addresses set archived_at = now()
   where archived_at is null and id in (select pickup_address_id from core.orders);

  alter table core.addresses force row level security;
  alter table core.recipients force row level security;
  alter table core.orders force row level security;
  return copies;
end $$;
revoke execute on function core.address_book_backfill() from public;

select core.address_book_backfill();
