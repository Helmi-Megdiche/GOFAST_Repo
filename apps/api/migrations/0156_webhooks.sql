-- XA4 (PRO-07, EX13): signed webhooks of a merchant company, with retries.
--
-- * `core.webhooks`: the signing secret is sealed by the API (AES-256-GCM, the webhook's id as authenticated data). The app login has no right
--   on the table: it goes through the definers below, owned by fastgo_account_writer, and none of them returns the secret.
-- * `core.webhook_deliveries`: one row per event and webhook, `id` is the `webhook-id` of every try. It holds what rebuilds the body: ids,
--   the tracking number, the statuses and the time; no name, phone or address.
-- * The rows are written by TRIGGERS in the transaction of the change: `core.status_events` (the live webhooks of the order's company) and
--   `core.partner_test_orders` (the test webhooks). Both are one insert-select that takes no lock, so
--   the change of status neither fails nor waits. That is why `webhook_id` has no foreign key: a trigger erases the events with their webhook.
--   An event written while its webhook is being deleted can stay: it is never sent (the worker joins the webhook) and is purged as the others.
-- * The webhooks of a company go with its last member (an account closed), so nothing is sent for a company nobody can open.
-- * Time: `p_at` in the definers (RV-08); the limit of webhooks per company is the API's provisional value, passed in.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.webhooks (
  id uuid primary key,
  company_id uuid not null references core.companies (id),
  mode text not null,
  url text not null,
  secret_sealed bytea not null,
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null,
  last_at timestamptz,
  last_ok boolean,
  last_status integer,
  constraint webhooks_url unique (company_id, mode, url),
  constraint webhooks_mode check (mode in ('live', 'test')),
  constraint webhooks_url_shape check (char_length(url) <= 500 and url like 'https://%'),
  constraint webhooks_last check ((last_at is null) = (last_ok is null))
);

create table core.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  webhook_id uuid not null, -- no foreign key: see above
  seq bigint generated always as identity,
  order_id uuid not null, -- no foreign key: a test order is not in core.orders
  tracking_number text not null,
  status text not null,
  previous_status text,
  occurred_at timestamptz not null,
  attempts integer not null default 0,
  next_attempt_at timestamptz not null,
  done_at timestamptz,
  created_at timestamptz not null default now(),
  state text not null default 'pending',
  constraint webhook_deliveries_state check (state in ('pending', 'sent', 'failed')),
  constraint webhook_deliveries_done check ((state = 'pending') = (done_at is null))
);
create index webhook_deliveries_hook on core.webhook_deliveries (webhook_id);
-- The claim: the oldest pending row of each (webhook, order).
create index webhook_deliveries_head on core.webhook_deliveries (webhook_id, order_id, seq) where state = 'pending';
create index webhook_deliveries_created_at on core.webhook_deliveries (created_at);

alter table core.webhooks enable row level security;
alter table core.webhooks force row level security;
revoke all on core.webhooks from public;
grant select, insert, delete on core.webhooks to fastgo_account_writer;
create policy account_writer_webhooks on core.webhooks for all to fastgo_account_writer using (true) with check (true);
-- The triggers.
grant select (id, company_id, mode) on core.webhooks to fastgo_order_writer;
create policy order_writer_webhooks on core.webhooks for select to fastgo_order_writer using (true);
-- The worker: what a send needs, and the result of the last one.
grant select (id, mode, url, secret_sealed, last_at, last_ok), update (last_at, last_ok, last_status) on core.webhooks to fastgo_worker;
create policy worker_webhooks_select on core.webhooks for select to fastgo_worker using (true);
create policy worker_webhooks_update on core.webhooks for update to fastgo_worker using (true) with check (true);

alter table core.webhook_deliveries enable row level security;
alter table core.webhook_deliveries force row level security;
revoke all on core.webhook_deliveries from public;
grant insert on core.webhook_deliveries to fastgo_order_writer;
create policy order_writer_deliveries on core.webhook_deliveries for insert to fastgo_order_writer with check (true);
-- The events go with their webhook.
grant select (webhook_id), delete on core.webhook_deliveries to fastgo_account_writer;
create policy account_writer_deliveries_select on core.webhook_deliveries for select to fastgo_account_writer using (true);
create policy account_writer_deliveries_delete on core.webhook_deliveries for delete to fastgo_account_writer using (true);
grant select, delete, update (attempts, next_attempt_at, done_at, state) on core.webhook_deliveries to fastgo_worker;
create policy worker_deliveries_select on core.webhook_deliveries for select to fastgo_worker using (true);
create policy worker_deliveries_update on core.webhook_deliveries for update to fastgo_worker using (true) with check (true);
create policy worker_deliveries_delete on core.webhook_deliveries for delete to fastgo_worker using (true);

grant create on schema core to fastgo_account_writer, fastgo_order_writer;

-- ---- the triggers: created by the migrator, then given to the writer, as 0135 does -------------------------------------------------------
create function core.webhook_enqueue_status() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.webhook_deliveries (webhook_id, order_id, tracking_number, status, previous_status, occurred_at, next_attempt_at)
    select w.id, o.id, o.tracking_number, new.to_status, new.from_status, new.occurred_at, now()
      from core.orders o join core.webhooks w on w.company_id = o.owner_company_id and w.mode = 'live'
     where o.id = new.order_id;
  return null;
end $$;
revoke execute on function core.webhook_enqueue_status() from public;
create trigger status_events_webhooks after insert on core.status_events
  for each row when (new.subject_type = 'order' and new.from_status is distinct from new.to_status)
  execute function core.webhook_enqueue_status();
alter function core.webhook_enqueue_status() owner to fastgo_order_writer;

create function core.webhook_enqueue_test() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.webhook_deliveries (webhook_id, order_id, tracking_number, status, previous_status, occurred_at, next_attempt_at)
    select w.id, new.id, new.answer ->> 'tracking_number', 'received', null, new.created_at, now()
      from core.webhooks w
     where w.company_id = new.company_id and w.mode = 'test';
  return null;
end $$;
revoke execute on function core.webhook_enqueue_test() from public;
-- A replayed test order inserts nothing (on conflict do nothing), so it fires nothing.
create trigger partner_test_orders_webhooks after insert on core.partner_test_orders
  for each row execute function core.webhook_enqueue_test();
alter function core.webhook_enqueue_test() owner to fastgo_order_writer;

select set_config('role', 'fastgo_account_writer', true);

-- ---- the merchant space and the partner routes --------------------------------------------------------------------------------------------
-- The webhooks of the caller's company, newest first; `p_mode` null: both environments. Never the secret.
create function core.webhooks_of(p_mode text)
  returns table (id uuid, mode text, url text, created_at timestamptz, last_at timestamptz, last_ok boolean, last_status integer)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(false);
begin
  return query
    select w.id, w.mode, w.url, w.created_at, w.last_at, w.last_ok, w.last_status
      from core.webhooks w
     where w.company_id = v_company and (p_mode is null or w.mode = p_mode)
     order by w.created_at desc, w.id desc;
end $$;

-- An admin of the company only; the team lock it takes makes the count exact.
create function core.create_webhook(p_id uuid, p_mode text, p_url text, p_secret bytea, p_at timestamptz, p_max integer) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
begin
  if p_id is null or p_mode is null or p_url is null or p_secret is null or p_at is null or p_max is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  if exists (select 1 from core.webhooks w where w.company_id = v_company and w.mode = p_mode and w.url = p_url) then
    raise exception 'the address is already there' using errcode = '55000', hint = 'alreadyExists';
  end if;
  if (select count(*) from core.webhooks w where w.company_id = v_company) >= p_max then
    raise exception 'the company has its maximum of webhooks' using errcode = '55000', hint = 'tooManyWebhooks';
  end if;
  insert into core.webhooks (id, company_id, mode, url, secret_sealed, created_by, created_at)
    values (p_id, v_company, p_mode, p_url, p_secret, core.app_user_id(), p_at);
end $$;

-- Gone for good, with what was waiting. Another company's, another environment's (`p_mode`) or an unknown one is "not found".
create function core.delete_webhook(p_id uuid, p_mode text)
  returns table (mode text, url text)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_company uuid := core.team_actor(true);
begin
  return query
    delete from core.webhooks w
     where w.id = p_id and w.company_id = v_company and (p_mode is null or w.mode = p_mode)
    returning w.mode, w.url;
  if not found then raise exception 'webhook not found' using errcode = 'no_data_found'; end if;
end $$;

create function core.webhook_forget_deliveries() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  delete from core.webhook_deliveries d where d.webhook_id = old.id;
  return null;
end $$;

create function core.webhooks_forget_company() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  delete from core.webhooks w
   using core.company_members gone
   where gone.account_id = new.id and w.company_id = gone.company_id
     and not exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                      where m.company_id = w.company_id and m.removed_at is null and a.status <> 'closed');
  return null;
end $$;

revoke execute on function core.webhook_forget_deliveries() from public;
revoke execute on function core.webhooks_forget_company() from public;
revoke execute on function core.webhooks_of(text) from public;
revoke execute on function core.create_webhook(uuid, text, text, bytea, timestamptz, integer) from public;
revoke execute on function core.delete_webhook(uuid, text) from public;
-- The migrator creates the triggers; a trigger function needs no right of the login that fires it.
grant execute on function core.webhook_forget_deliveries() to fastgo_migrator;
grant execute on function core.webhooks_forget_company() to fastgo_migrator;
grant execute on function core.webhooks_of(text) to fastgo_app;
grant execute on function core.create_webhook(uuid, text, text, bytea, timestamptz, integer) to fastgo_app;
grant execute on function core.delete_webhook(uuid, text) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer, fastgo_order_writer;

create trigger webhooks_forget_deliveries after delete on core.webhooks
  for each row execute function core.webhook_forget_deliveries();
create trigger accounts_webhooks_forget after update of status on core.accounts
  for each row when (old.status <> 'closed' and new.status = 'closed') execute function core.webhooks_forget_company();
