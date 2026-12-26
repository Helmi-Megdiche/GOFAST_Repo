-- BO-12 (R801, T48): a claim that moves to damage or loss states its finding, as at the opening (0128). The API judges it (the rule of
-- @fastgo/domain) in the transaction of the update; the definer keeps the two guards, under the lock of the claim.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant update (found_on, found_time, late_reason) on core.tickets to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);
-- 0194's
create or replace function core.update_claim_staff(p_ref text, p_changes jsonb, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_t core.tickets := core.claim_staff_lock(p_ref);
  v_assignee uuid := (p_changes ->> 'assignee_id')::uuid;
  v_old jsonb;
  v_before jsonb := '{}';
  v_after jsonb := '{}';
  v_key text;
  v_found_on date;
  v_found_time time;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor;
  if v_t.status = 'resolved' and p_at >= v_t.first_closed_at + make_interval(hours => v_t.claim_reopen_days * 24) then
    raise exception 'archived' using errcode = 'object_not_in_prerequisite_state', hint = 'archived';
  end if;
  -- the row is locked by claim_staff_lock, which does not give the finding
  select t.found_on, t.found_time into v_found_on, v_found_time from core.tickets t where t.id = v_t.id;
  v_old := jsonb_build_object('priority', v_t.priority, 'category', v_t.category, 'assignee_id', v_t.assignee_id,
    'state', case when v_t.status = 'resolved' then 'resolved' else 'open' end,
    'found_on', v_found_on, 'found_time', to_char(v_found_time, 'HH24:MI'));
  -- the late reason is never in the audit details
  for v_key in select jsonb_object_keys(p_changes - 'late_reason') loop
    if p_changes -> v_key is distinct from v_old -> v_key then
      v_before := v_before || jsonb_build_object(v_key, v_old -> v_key);
      v_after := v_after || jsonb_build_object(v_key, p_changes -> v_key);
    end if;
  end loop;
  if v_after ? 'category' and (v_t.category = 'contact' or v_after ->> 'category' = 'contact') then
    raise exception 'contact category' using errcode = 'object_not_in_prerequisite_state', hint = 'contactCategory';
  end if;
  -- R801: a finding is stated once (the same one again is a retry after a lost answer, no change), and a claim cannot move to damage or loss without one
  if p_changes ? 'found_on' and v_found_on is not null
     and (p_changes -> 'found_on', coalesce(p_changes -> 'found_time', 'null')) is distinct from (v_old -> 'found_on', v_old -> 'found_time') then
    raise exception 'found already stated' using errcode = 'object_not_in_prerequisite_state', hint = 'foundAlreadyStated';
  end if;
  if v_after ->> 'category' in ('damage', 'loss') and v_found_on is null and not p_changes ? 'found_on' then
    raise exception 'found_on required' using errcode = 'object_not_in_prerequisite_state', hint = 'foundOnRequired';
  end if;
  if v_after ? 'assignee_id' and v_assignee is not null then
    if v_role = 'agent' and v_assignee <> v_actor then
      raise exception 'forbidden: an agent takes a claim only for themself' using errcode = 'insufficient_privilege';
    end if;
    if not exists (select 1 from core.accounts a where a.id = v_assignee and a.status = 'active' and a.role = any (core.claim_handlers())) then
      raise exception 'assignee' using errcode = 'object_not_in_prerequisite_state', hint = 'assigneeInvalid';
    end if;
  end if;
  if v_after <> '{}'::jsonb then
    update core.tickets set
        priority = coalesce(v_after ->> 'priority', priority),
        category = coalesce(v_after ->> 'category', category),
        assignee_id = case when v_after ? 'assignee_id' then v_assignee else assignee_id end,
        status = case v_after ->> 'state' when 'resolved' then 'resolved' when 'open' then 'open' else status end,
        closed_at = case v_after ->> 'state' when 'resolved' then greatest(p_at, created_at, first_closed_at) when 'open' then null else closed_at end,
        waiting_since = case v_after ->> 'state' when 'open' then p_at else waiting_since end,
        found_on = case when v_after ? 'found_on' then (p_changes ->> 'found_on')::date else found_on end,
        found_time = case when v_after ? 'found_on' then (p_changes ->> 'found_time')::time else found_time end,
        late_reason = case when v_after ? 'found_on' then p_changes ->> 'late_reason' else late_reason end,
        updated_at = case when v_after ? 'state' or v_after ? 'category' or v_after ? 'found_on' then greatest(updated_at, p_at) else updated_at end
      where id = v_t.id;
    if v_after ->> 'state' = 'open' then v_before := v_before || jsonb_build_object('closed_at', v_t.closed_at); end if;
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, v_role, 'claim.updated', 'ticket', p_ref, jsonb_build_object('before', v_before, 'after', v_after));
  end if;
  return core.claim_staff_view(p_ref, p_at);
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;
