-- SEC3 (R104, PRO-07, CMD-06): a merchant company without an approved contract, and an account with no delivered order yet.
--
-- * `core.new_account_facts`: what the order path must know of the account that orders. The rule is `newAccountProblem` (packages/domain), its
--   figures are the API's provisional values.
-- * A live API key and a live webhook are created only by a company with an approved contract (`contractRequired`), and the live webhooks of a
--   company without one get no event. No stored row changes: everything works again the day a contract is approved.

do $$
begin
  if not (pg_has_role(current_user, 'fastgo_account_writer', 'SET') and pg_has_role(current_user, 'fastgo_order_writer', 'SET')
          and pg_has_role(current_user, 'fastgo_invoice_writer', 'SET')) then
    raise exception 'fastgo_migrator must be allowed to switch to the writer roles: run the server setup (infra/servers) first';
  end if;
end $$;

grant select (company_id, status) on core.contracts to fastgo_order_writer;
create policy order_writer_select on core.contracts for select to fastgo_order_writer using (true);

-- ---- the definers of 0152 and 0156, with the contract asked first ------------------------------------------------------------------------
select set_config('role', 'fastgo_invoice_writer', true);
grant execute on function core.company_has_approved_contract(uuid) to fastgo_account_writer;
select set_config('role', 'none', true);

grant create on schema core to fastgo_account_writer, fastgo_order_writer;
select set_config('role', 'fastgo_account_writer', true);

create or replace function core.create_api_key(p_name text, p_mode text, p_hash text, p_last4 text, p_at timestamptz, p_max integer) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
  v_id uuid;
begin
  if p_name is null or p_mode is null or p_hash is null or p_last4 is null or p_at is null or p_max is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  if p_mode = 'live' and not core.company_has_approved_contract(v_company) then
    raise exception 'R104: a live key needs an approved contract' using errcode = '55000', hint = 'contractRequired';
  end if;
  if (select count(*) from core.api_keys k join core.accounts a on a.id = k.created_by
       where k.company_id = v_company and k.revoked_at is null and a.status <> 'closed') >= p_max then
    raise exception 'the company has its maximum of working keys' using errcode = '55000', hint = 'tooManyKeys';
  end if;
  insert into core.api_keys (company_id, created_by, name, mode, key_hash, last4, created_at)
    values (v_company, core.app_user_id(), p_name, p_mode, p_hash, p_last4, p_at) returning id into v_id;
  return v_id;
end $$;

create or replace function core.create_webhook(p_id uuid, p_mode text, p_url text, p_secret bytea, p_at timestamptz, p_max integer) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
begin
  if p_id is null or p_mode is null or p_url is null or p_secret is null or p_at is null or p_max is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  if p_mode = 'live' and not core.company_has_approved_contract(v_company) then
    raise exception 'R104: a live webhook needs an approved contract' using errcode = '55000', hint = 'contractRequired';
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

select set_config('role', 'none', true);
select set_config('role', 'fastgo_order_writer', true);

-- ---- the triggers of 0167: live events only for a company with an approved contract ------------------------------------------------------
create or replace function core.webhook_enqueue_status() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.webhook_deliveries (webhook_id, order_id, tracking_number, reference, status, previous_status, occurred_at, next_attempt_at)
    select w.id, o.id, o.tracking_number, o.shop_reference, new.to_status, new.from_status, new.occurred_at, now()
      from core.orders o join core.webhooks w on w.company_id = o.owner_company_id and w.mode = 'live'
     where o.id = new.order_id
       and exists (select 1 from core.contracts k where k.company_id = o.owner_company_id and k.status = 'approved');
  return null;
end $$;

create or replace function core.webhook_enqueue_weight_price() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  insert into core.webhook_deliveries (webhook_id, order_id, type, tracking_number, reference, occurred_at, next_attempt_at)
    select w.id, o.id, 'order.weight_price_changed', o.tracking_number, o.shop_reference,
           -- a withdrawn price has no time of its own: the clock of the change (RV-08), as `parcel_weight_price_moved`
           case when tg_op = 'INSERT' then new.asked_at
                when new.status in ('accepted', 'refused') then new.answered_at
                else coalesce(nullif(current_setting('app.at', true), '')::timestamptz, now()) end,
           now()
      from core.orders o join core.webhooks w on w.company_id = o.owner_company_id and w.mode = 'live'
     where o.id = new.order_id
       and exists (select 1 from core.contracts k where k.company_id = o.owner_company_id and k.status = 'approved');
  return null;
end $$;

-- ---- the order path ------------------------------------------------------------------------------------------------------------------------
-- The account that orders: the company or the person of the session, never another one; a guest has no session and is named by the phone the
-- SMS code proved (no account yet: no order). The orders staff placed are left out of
-- the counts; one that was delivered makes the account known all the same.
create function core.new_account_facts(p_company uuid, p_guest_phone text, p_recipient_phone text, p_since timestamptz)
  returns table (approved boolean, delivered boolean, recent integer, waiting integer, to_recipient integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_account uuid;
begin
  if p_recipient_phone is null or p_since is null then
    raise exception 'p_recipient_phone and p_since are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_company is not null then
    if p_company is distinct from core.app_company_id() then
      raise exception 'another company' using errcode = 'insufficient_privilege';
    end if;
  elsif core.app_user_id() is not null then
    v_account := core.app_user_id();
  else
    select a.id into v_account from core.accounts a where a.phone_e164 = p_guest_phone;
  end if;
  approved := p_company is not null and exists (
    select 1 from core.contracts k join core.companies c on c.id = k.company_id
     where k.company_id = p_company and k.status = 'approved' and c.status = 'active');
  -- An approved company is not limited: its orders are not read.
  if approved then
    delivered := false; recent := 0; waiting := 0; to_recipient := 0;
    return next;
    return;
  end if;
  select coalesce(bool_or(o.status in ('delivered', 'partially_delivered')), false),
         count(*) filter (where by.kind is distinct from 'staff' and o.created_at > p_since),
         count(*) filter (where by.kind is distinct from 'staff' and o.status = 'received'),
         count(*) filter (where by.kind is distinct from 'staff' and o.created_at > p_since and r.phone_e164 = p_recipient_phone)
    into delivered, recent, waiting, to_recipient
    from core.orders o
    left join core.accounts by on by.id = o.created_by
    left join core.recipients r on r.id = o.recipient_id
   -- one of the two is NULL, and matches nothing
   where o.owner_company_id = p_company or o.owner_account_id = v_account;
  return next;
end $$;
revoke execute on function core.new_account_facts(uuid, text, text, timestamptz) from public;
grant execute on function core.new_account_facts(uuid, text, text, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer, fastgo_order_writer;
