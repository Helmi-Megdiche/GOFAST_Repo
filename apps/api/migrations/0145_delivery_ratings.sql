-- ESP-07 (XC3, level 2; mockups AC15, D5, A13): the rating of a delivery.
--
-- * `core.delivery_ratings`: one row per order, from the customer who ordered or from the recipient through their link, whoever answers first.
--   It carries the driver and the time, so a count by driver and by period (BO-17 satisfaction, XB4) reads this table alone.
-- * Who is rated: the driver of the last hand-over of an order that has ended with a parcel handed over (`core.rated_driver`).
-- * No app login reads or writes the table: only the definers below, owned by `fastgo_order_writer`. Each checks its caller itself. The driver
--   has no read at all.
-- * R105: the free comment may name a person, so it is erased with the account that wrote it. The stars stay.
-- * Locks: the customer's account (FOR SHARE), the order row (FOR NO KEY UPDATE, as `core.recipient_link_lock`), then the insert. Time is `p_at` (RV-08).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.delivery_ratings (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null constraint delivery_ratings_once unique references core.orders (id),
  driver_id uuid not null references core.accounts (id),
  rated_by text not null check (rated_by in ('customer', 'recipient')),
  -- the customer's account; the recipient has none
  author_id uuid references core.accounts (id),
  stars smallint not null check (stars between 1 and 5),
  tags text[] not null default '{}' check (tags <@ array['fast', 'courteous', 'careful', 'late'] and array_position(tags, null) is null),
  comment text not null default '' check (char_length(comment) <= 500),
  rated_at timestamptz not null,
  constraint delivery_ratings_author check ((rated_by = 'customer') = (author_id is not null)),
  constraint delivery_ratings_recipient check (rated_by = 'customer' or (tags = '{}' and comment = ''))
);
create index delivery_ratings_driver on core.delivery_ratings (driver_id, rated_at);
create index delivery_ratings_author on core.delivery_ratings (author_id) where author_id is not null;

alter table core.delivery_ratings enable row level security;
alter table core.delivery_ratings force row level security;
revoke all on core.delivery_ratings from public;
grant select, insert, update (comment) on core.delivery_ratings to fastgo_order_writer;
create policy order_writer_select on core.delivery_ratings for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.delivery_ratings for insert to fastgo_order_writer with check (true);
create policy order_writer_update on core.delivery_ratings for update to fastgo_order_writer using (true) with check (true);

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- the one rule -------------------------------------------------------------------------------------------------------------------------
-- The driver a rating of this order counts for; null while there is nothing to rate. Internal.
create function core.rated_driver(p_order uuid) returns uuid
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select e.actor_id
    from core.orders o
    join core.status_events e on e.order_id = o.id and e.subject_type = 'parcel' and e.to_status = 'handed_over'
   where o.id = p_order and o.ended_at is not null and o.status in ('delivered', 'partially_delivered')
     and exists (select 1 from core.missions m where m.order_id = o.id and m.kind = 'delivery' and m.driver_id = e.actor_id)
   order by e.occurred_at desc, e.seq desc
   limit 1
$$;

-- Stores the rating unless there is one. The caller checked who asks and holds the order lock. Returns `ok`, `notDelivered` or `alreadyRated`;
-- the same values from the same author again are `ok` (replay by state). Internal.
create function core.store_rating(p_order uuid, p_by text, p_author uuid, p_stars integer, p_tags text[], p_comment text, p_at timestamptz) returns text
  language plpgsql volatile set search_path = pg_catalog, core, pg_temp as $$
declare
  v_driver uuid := core.rated_driver(p_order);
  v_same boolean;
begin
  if v_driver is null then return 'notDelivered'; end if;
  -- For a company, the rating is the company's: a colleague who sends the same values gets the same answer.
  select r.rated_by = p_by and r.stars = p_stars and r.tags = p_tags and r.comment = p_comment into v_same
    from core.delivery_ratings r where r.order_id = p_order;
  if found then return case when v_same then 'ok' else 'alreadyRated' end; end if;
  insert into core.delivery_ratings (order_id, driver_id, rated_by, author_id, stars, tags, comment, rated_at)
    values (p_order, v_driver, p_by, p_author, p_stars, p_tags, p_comment, p_at);
  return 'ok';
end $$;

-- ---- the customer -------------------------------------------------------------------------------------------------------------------------
-- Another account's order, staff and drivers included, is "not found" (P0002), as in core.order_proofs (0085).
create function core.order_rating(p_order uuid, p_at timestamptz, p_days integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_utc constant text := 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';
  v_until timestamptz;
  v_r record;
  v_state text;
begin
  if p_order is null or p_at is null or p_days is null then
    raise exception 'p_order, p_at and p_days are required' using errcode = 'null_value_not_allowed';
  end if;
  select o.ended_at + make_interval(days => p_days) into v_until from core.orders o
   where o.id = p_order and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id());
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  select r.rated_by, r.stars, r.tags, r.comment, r.rated_at into v_r from core.delivery_ratings r where r.order_id = p_order;
  v_state := case when v_r.rated_by is not null then 'rated'
                  when core.rated_driver(p_order) is null then 'notDelivered'
                  when v_until <= p_at then 'closed' else 'open' end;
  return jsonb_build_object(
    'state', v_state,
    'open_until', case when v_state = 'open' then to_char(v_until at time zone 'UTC', c_utc) end,
    'rated_by', v_r.rated_by,
    'rating', case when v_r.rated_by = 'customer' then
                jsonb_build_object('stars', v_r.stars, 'tags', to_jsonb(v_r.tags), 'comment', v_r.comment,
                                   'rated_at', to_char(v_r.rated_at at time zone 'UTC', c_utc)) end);
end $$;

-- Returns `ok`, `notDelivered`, `alreadyRated` or `ratingClosed`.
create function core.rate_order(p_order uuid, p_stars integer, p_tags text[], p_comment text, p_at timestamptz, p_days integer) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_until timestamptz;
begin
  if p_order is null or p_stars is null or p_tags is null or p_comment is null or p_at is null or p_days is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  -- The active account first, FOR SHARE, as every writer of a person's rows (0016): a comment sent while the account closes waits, then finds
  -- it closed, so none is written after the erasure (R105).
  perform 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active' for share;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  select o.ended_at + make_interval(days => p_days) into v_until from core.orders o
   where o.id = p_order and (o.owner_account_id = core.app_user_id() or o.owner_company_id = core.app_company_id())
     for no key update;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  if v_until <= p_at and core.rated_driver(p_order) is not null
     and not exists (select 1 from core.delivery_ratings r where r.order_id = p_order) then
    return 'ratingClosed';
  end if;
  return core.store_rating(p_order, 'customer', core.app_user_id(), p_stars,
                           array(select distinct t from unnest(p_tags) t order by t), p_comment, p_at);
end $$;

-- ---- the recipient ------------------------------------------------------------------------------------------------------------------------
-- The live rule is that of core.recipient_link (0005), repeated as in core.recipient_link_lock (0057). Null: a dead link, or nothing to rate.
create function core.recipient_rating(p_token_hash text, p_at timestamptz) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select case when r.id is not null then jsonb_build_object('state', 'rated', 'stars', case when r.rated_by = 'recipient' then r.stars end)
              when core.rated_driver(o.id) is not null then jsonb_build_object('state', 'open', 'stars', null) end
    from core.recipient_links l
    join core.orders o on o.id = l.order_id
    left join core.delivery_ratings r on r.order_id = o.id
   where l.token_hash = p_token_hash and l.expires_at > p_at and (o.ended_at is null or o.ended_at + interval '24 hours' > p_at)
$$;

-- Returns `ok`, `notDelivered` or `alreadyRated`.
create function core.recipient_rate(p_token_hash text, p_at timestamptz, p_stars integer) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_order uuid;
begin
  if p_token_hash is null or p_at is null or p_stars is null then
    raise exception 'every parameter is required' using errcode = 'null_value_not_allowed';
  end if;
  select o.id into v_order from core.recipient_links l join core.orders o on o.id = l.order_id
   where l.token_hash = p_token_hash and l.expires_at > p_at and (o.ended_at is null or o.ended_at + interval '24 hours' > p_at);
  if not found then raise exception 'link not found' using errcode = 'no_data_found'; end if;
  perform 1 from core.orders o where o.id = v_order for no key update;
  return core.store_rating(v_order, 'recipient', null, p_stars, '{}', '', p_at);
end $$;

-- ---- the staff (DR19, screen A13) ---------------------------------------------------------------------------------------------------------
-- 0139's function with `ratings` and `stars_total` added. `create or replace` keeps the owner and the grants.
create or replace function core.driver_performance(p_driver uuid, p_at timestamptz, p_days integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_to date;
  v_from date;
  v_result jsonb;
begin
  -- A NULL user matches no account (RV-23).
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                    and a.role in ('management', 'operations', 'logistics', 'admin')) then
    raise exception 'forbidden: not a reader of the drivers' using errcode = 'insufficient_privilege';
  end if;
  if p_driver is null or p_at is null or p_days is null or p_days < 1 then
    raise exception 'p_driver, p_at and p_days are required' using errcode = 'invalid_parameter_value';
  end if;
  if not core.driver_listed(p_driver) then
    raise exception 'driver not found' using errcode = 'no_data_found';
  end if;
  v_to := (p_at at time zone c_tz)::date;
  v_from := v_to - (p_days - 1);

  select jsonb_build_object(
           'driver_id', p_driver, 'from', to_char(v_from, 'YYYY-MM-DD'), 'to', to_char(v_to, 'YYYY-MM-DD'),
           'missions', count(*), 'succeeded', count(*) filter (where r.ok),
           'deliveries_timed', count(r.due_at), 'deliveries_on_time', count(*) filter (where r.handed_at <= r.due_at))
    into v_result
    from core.mission_results(p_driver, v_from::timestamp at time zone c_tz, p_at) r;
  return v_result || (select jsonb_build_object('ratings', count(*), 'stars_total', coalesce(sum(r.stars), 0))
                        from core.delivery_ratings r
                       where r.driver_id = p_driver and r.rated_at >= v_from::timestamp at time zone c_tz and r.rated_at <= p_at);
end $$;

-- The latest ratings of the same days, newest first. Never a name: only whether the customer or the recipient rated.
create function core.driver_ratings(p_driver uuid, p_at timestamptz, p_days integer, p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
begin
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                    and a.role in ('management', 'operations', 'logistics', 'admin')) then
    raise exception 'forbidden: not a reader of the drivers' using errcode = 'insufficient_privilege';
  end if;
  if p_driver is null or p_at is null or p_days is null or p_days < 1 or p_limit is null or p_limit < 1 then
    raise exception 'p_driver, p_at, p_days and p_limit are required' using errcode = 'invalid_parameter_value';
  end if;
  if not core.driver_listed(p_driver) then
    raise exception 'driver not found' using errcode = 'no_data_found';
  end if;
  return jsonb_build_object('items', coalesce((
    select jsonb_agg(jsonb_build_object('id', x.id, 'order_id', x.order_id, 'tracking_number', x.tracking_number, 'rated_by', x.rated_by,
                                        'stars', x.stars, 'tags', to_jsonb(x.tags), 'comment', x.comment,
                                        'rated_at', to_char(x.rated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                     order by x.rated_at desc, x.id)
      from (select r.id, r.order_id, o.tracking_number, r.rated_by, r.stars, r.tags, r.comment, r.rated_at
              from core.delivery_ratings r join core.orders o on o.id = r.order_id
             where r.driver_id = p_driver and r.rated_at <= p_at
               and r.rated_at >= ((p_at at time zone c_tz)::date - (p_days - 1))::timestamp at time zone c_tz
             order by r.rated_at desc, r.id limit p_limit) x), '[]'::jsonb));
end $$;

-- ---- R105 ---------------------------------------------------------------------------------------------------------------------------------
create function core.erase_rating_comments() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  update core.delivery_ratings set comment = '' where author_id = new.id and comment <> '';
  return null;
end $$;

revoke execute on function core.rated_driver(uuid) from public;
revoke execute on function core.store_rating(uuid, text, uuid, integer, text[], text, timestamptz) from public;
revoke execute on function core.order_rating(uuid, timestamptz, integer) from public;
revoke execute on function core.rate_order(uuid, integer, text[], text, timestamptz, integer) from public;
revoke execute on function core.recipient_rating(text, timestamptz) from public;
revoke execute on function core.recipient_rate(text, timestamptz, integer) from public;
revoke execute on function core.driver_ratings(uuid, timestamptz, integer, integer) from public;
revoke execute on function core.erase_rating_comments() from public;
grant execute on function core.order_rating(uuid, timestamptz, integer) to fastgo_app;
grant execute on function core.rate_order(uuid, integer, text[], text, timestamptz, integer) to fastgo_app;
grant execute on function core.recipient_rating(text, timestamptz) to fastgo_app;
grant execute on function core.recipient_rate(text, timestamptz, integer) to fastgo_app;
grant execute on function core.driver_ratings(uuid, timestamptz, integer, integer) to fastgo_app;
-- The migrator creates the trigger; a trigger function needs no right of the login that closes the account.
grant execute on function core.erase_rating_comments() to fastgo_migrator;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

create trigger accounts_erase_rating_comments after update of status on core.accounts
  for each row when (new.status = 'closed' and old.status is distinct from 'closed') execute function core.erase_rating_comments();
