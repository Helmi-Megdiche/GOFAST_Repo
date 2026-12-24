-- ESP-07 (mockup AC15, "Sami a livré votre colis"): the customer who is asked to rate sees the first name of the driver of the last hand-over.
--
-- The body of `core.order_rating` is 0145's with `driver_first_name` added; `create or replace` keeps the owner and the grants. No cahier rule
-- forbids it: R405 keeps names out of the public tracking, which does not change, nor does the recipient's link. The first name alone (0022),
-- never the full name, phone or id.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant select (first_name) on core.accounts to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

create or replace function core.order_rating(p_order uuid, p_at timestamptz, p_days integer) returns jsonb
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
    -- AC15: only while the card asks for a rating. `first_name` is null once the driver's account is closed.
    'driver_first_name', case when v_state = 'open' then
                           (select a.first_name from core.accounts a where a.id = core.rated_driver(p_order)) end,
    'rating', case when v_r.rated_by = 'customer' then
                jsonb_build_object('stars', v_r.stars, 'tags', to_jsonb(v_r.tags), 'comment', v_r.comment,
                                   'rated_at', to_char(v_r.rated_at at time zone 'UTC', c_utc)) end);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
