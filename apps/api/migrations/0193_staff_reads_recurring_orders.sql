-- CMD-11, BO-10, DR03: staff read a customer's recurring orders, and see which orders a recurrence placed.
--
-- What: the roles of `core.staff_reads_orders` read `core.recurring_orders`, and through it `core.recurring_order_days`. Read only: they
-- create, change, stop and skip nothing. The two write policies of the days rested on "the recurring order is visible", which now opens to
-- staff, so they write the owner test out. A partial index serves the mark of an order (`recurring_order_days.order_id`). No new grant.

drop policy recurring_orders_select on core.recurring_orders;
create policy recurring_orders_select on core.recurring_orders for select to fastgo_app
  using (owner_account_id = (select core.app_user_id()) or owner_company_id = (select core.app_company_id())
    or (select core.staff_reads_orders()));

drop policy recurring_order_days_insert on core.recurring_order_days;
create policy recurring_order_days_insert on core.recurring_order_days for insert to fastgo_app
  with check (exists (select 1 from core.recurring_orders r where r.id = recurring_order_id
                        and (r.owner_account_id = (select core.app_user_id()) or r.owner_company_id = (select core.app_company_id()))));
drop policy recurring_order_days_update on core.recurring_order_days;
create policy recurring_order_days_update on core.recurring_order_days for update to fastgo_app
  using (exists (select 1 from core.recurring_orders r where r.id = recurring_order_id
                   and (r.owner_account_id = (select core.app_user_id()) or r.owner_company_id = (select core.app_company_id()))))
  with check (exists (select 1 from core.recurring_orders r where r.id = recurring_order_id
                        and (r.owner_account_id = (select core.app_user_id()) or r.owner_company_id = (select core.app_company_id()))));

create index recurring_order_days_order_id on core.recurring_order_days (order_id) where order_id is not null;
