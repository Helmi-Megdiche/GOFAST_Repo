-- GH-26 (26a): dispatch and incidents. Staff assign and unassign a driver, reschedule a failed pickup, retry, return or find a parcel, and
-- declare then validate a loss. Decisions: PLAN-PR-26.md (section 4, R1 to R8), supervisor review 7518706371 (Plan OK, 7 Dec 2026).
-- Where a rule has no value from the cahier or from GOFAST, the column or the setting stays NULL and says so in a comment (PROVISIONAL).
-- Numbered 0017 on top of 0016 (#23); renumbered at the merge if the order changes.
--
-- Parts, in order: rights (R8, S2), events (R3), parcels (R2, R5), missions (B1, R4), loss (R1), orders (reschedule), revokes (S4),
-- ownership of the definers.

-- ---- rights: R8 and S2 --------------------------------------------------------------------------------------------------------
-- One list of staff roles per mode, read from the STORED role (RV-19). A test compares it cell by cell with RIGHTS of packages/domain
-- (cahier p.51-52): confirm = DR05, cancel = DR06, queue = DR07 (a read: used by 26b), assign = DR08, incident = DR10,
-- lost = DR11 (declare: "D" or "A"), lostValidate = DR11 "D" only (Ops).
create function core.order_mode_allows(p_mode text, p_role text) returns boolean
  language sql immutable parallel safe set search_path = pg_catalog as $$
  select coalesce(case p_mode
    when 'confirm'      then p_role in ('agent', 'operations', 'admin')
    when 'cancel'       then p_role in ('agent', 'operations', 'logistics', 'admin')
    when 'queue'        then p_role in ('agent', 'operations', 'logistics', 'admin')
    when 'assign'       then p_role in ('operations', 'logistics', 'admin')
    when 'incident'     then p_role in ('agent', 'operations', 'logistics', 'admin')
    when 'lost'         then p_role in ('agent', 'operations', 'logistics')
    when 'lostValidate' then p_role = 'operations'
    else false end, false)
$$;

-- R8: assert_order_actor of 0016, kept line for line (the account row FOR SHARE is the first read, B1 of #23), with the staff modes now read
-- from order_mode_allows. The owner modes (cancel, creator) are unchanged. The staff-only modes never look at the owner.
-- The function is owned by fastgo_order_writer (CREATE OR REPLACE is refused to the migrator): drop and create, rights given back below.
drop function core.assert_order_actor(uuid, text);
create function core.assert_order_actor(p_order uuid, p_mode text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- FOR SHARE (B1 of #23): a close that commits first is seen as closed; a close that comes later waits for this transaction.
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found then raise exception 'forbidden: no active account' using errcode = 'insufficient_privilege'; end if;
  perform 1 from core.orders o
   where o.id = p_order
     and case p_mode
           when 'cancel' then o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id()
                              or core.order_mode_allows('cancel', v_role)
           when 'creator' then o.created_by = v_actor and (o.owner_account_id = v_actor or o.owner_company_id = core.app_company_id())
           when 'confirm' then core.order_mode_allows('confirm', v_role)
           when 'assign' then core.order_mode_allows('assign', v_role)
           when 'incident' then core.order_mode_allows('incident', v_role)
           when 'lost' then core.order_mode_allows('lost', v_role)
           when 'lostValidate' then core.order_mode_allows('lostValidate', v_role)
           else false end;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
end $$;

-- ---- ownership of the definers (kept at the end of the file; each ruling adds its functions here) ----------------------------------
revoke execute on function core.order_mode_allows(text, text) from public;
revoke execute on function core.assert_order_actor(uuid, text) from public;
grant create on schema core to fastgo_order_writer;
alter function core.order_mode_allows(text, text) owner to fastgo_order_writer;
alter function core.assert_order_actor(uuid, text) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
