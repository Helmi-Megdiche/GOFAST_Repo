-- Five faults of the review.
--
-- 1. R202: a credit note draft is proposed once. `gestion.entry_keys` (0098) keeps the scope of the call with the draft, in the same
--    transaction; `propose_credit_note` (0091) takes the scope and its expiry.
-- 2. DR33: the last management account that can sign in is not taken away (`update_staff_user`, `approve_role_change` of 0098).
-- 3. T60: the emergency reset of a second factor (0013) also ends the account's open sessions.
-- 4. ADM5: the worker asks whether an invitation is still open before it sends the link (`staff_invitation_sendable`).
-- 5. FIN-08: a COD transfer (0075) is not dated before the payout's own Tuesday (hint beforePayout).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') or not pg_has_role(current_user, 'fastgo_staff_auth', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_invoice_writer and fastgo_staff_auth: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- 1. one draft per keyed proposal -------------------------------------------------------------------------------------------------
alter table gestion.entry_keys add column credit_note_id uuid unique references gestion.credit_notes (id);
alter table gestion.entry_keys drop constraint entry_keys_one_entry;
alter table gestion.entry_keys add constraint entry_keys_one_entry check (num_nonnulls(payment_id, refund_id, credit_note_id) = 1);

grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

-- 0091's propose_credit_note, plus the scope. The invoice's lock is taken before the claim is read.
drop function gestion.propose_credit_note(uuid, bigint, text, timestamptz, text, bigint);
create function gestion.propose_credit_note(p_invoice uuid, p_total bigint, p_reason text, p_at timestamptz,
                                            p_ticket text default null, p_flat_cap bigint default null,
                                            p_scope text default null, p_scope_expires timestamptz default null) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_invoice bigint;
  v_taken bigint;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_ticket uuid;
  v_order uuid;
  v_status text;
  v_closed timestamptz;
  v_id uuid;
  k record;
begin
  if p_at is null or p_total is null or p_total < 1 then
    raise exception 'invalid credit note' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  if p_ticket is not null and p_flat_cap is null then
    raise exception 'p_flat_cap is required with a claim' using errcode = 'null_value_not_allowed';
  end if;
  v_actor := gestion.credit_note_actor('customer_service');
  select i.total_millimes into v_invoice from gestion.invoices i where i.id = p_invoice and core.staff_reads_finance();
  if not found then raise exception 'invoice not found' using errcode = 'no_data_found'; end if;
  if v_reason = '' then
    raise exception 'a reason is required' using errcode = 'invalid_parameter_value', hint = 'reasonRequired';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('credit_note:' || p_invoice::text, 0));
  -- R202: the scope of the call, read under the invoice's lock and before any rule on the claim or the amount left: the same proposal again
  -- writes nothing, whatever became of the draft since.
  if p_scope is not null then
    if p_scope_expires is null then raise exception 'p_scope_expires is required' using errcode = 'invalid_parameter_value'; end if;
    select e.expires_at, c.id, c.invoice_id, c.total_millimes, c.reason, c.proposed_by,
           (select t.ref from core.tickets t where t.id = c.ticket_id) as ticket_ref into k
      from gestion.entry_keys e left join gestion.credit_notes c on c.id = e.credit_note_id where e.scope = p_scope;
    if found then
      if k.expires_at > p_at then
        if (k.invoice_id, k.total_millimes, k.reason, k.proposed_by) is distinct from (p_invoice, p_total, v_reason, v_actor)
           or k.ticket_ref is distinct from p_ticket then
          raise exception 'the key was used for another entry' using errcode = 'invalid_parameter_value', hint = 'keyReused';
        end if;
        return k.id;
      end if;
      delete from gestion.entry_keys e where e.scope = p_scope;
    end if;
  end if;
  if p_ticket is not null then
    select t.id, t.order_id, t.status, t.first_closed_at into v_ticket, v_order, v_status, v_closed
      from core.tickets t where t.ref = p_ticket and t.category <> 'contact' and t.order_id is not null;
    if not found then
      raise exception 'unknown claim' using errcode = 'invalid_parameter_value', hint = 'ticketInvalid';
    end if;
    if v_status = 'resolved' and p_at >= v_closed + interval '720 hours' then
      raise exception 'the claim is archived' using errcode = 'CN002', hint = 'archived';
    end if;
    if not exists (select 1 from gestion.invoice_lines l where l.invoice_id = p_invoice and l.order_id = v_order) then
      raise exception 'the invoice does not bill the order of the claim' using errcode = 'invalid_parameter_value', hint = 'invoiceNotOfOrder';
    end if;
  end if;
  -- Always the invoice first, then the order: two proposals from two claims, on two invoices, still see each other.
  if v_ticket is not null then
    perform pg_advisory_xact_lock(hashtextextended('claim_credit:' || v_order::text, 0));
  end if;
  select coalesce(sum(c.total_millimes), 0) into v_taken from gestion.credit_notes c where c.invoice_id = p_invoice;
  if p_total > v_invoice - v_taken then
    raise exception 'more than what is left on the invoice' using errcode = 'invalid_parameter_value', hint = 'exceedsInvoice';
  end if;
  if v_ticket is not null and p_total > (select c.o_left from gestion.claim_cap(v_order, p_flat_cap) c) then
    raise exception 'more than the claims of the order may get' using errcode = 'invalid_parameter_value', hint = 'exceedsClaimCap';
  end if;
  insert into gestion.credit_notes (invoice_id, total_millimes, reason, proposed_by, proposed_at, ticket_id)
    values (p_invoice, p_total, v_reason, v_actor, p_at, v_ticket) returning id into v_id;
  if p_scope is not null then
    insert into gestion.entry_keys (scope, credit_note_id, expires_at) values (p_scope, v_id, p_scope_expires);
  end if;
  return v_id;
end $$;

revoke execute on function gestion.propose_credit_note(uuid, bigint, text, timestamptz, text, bigint, text, timestamptz) from public;
grant execute on function gestion.propose_credit_note(uuid, bigint, text, timestamptz, text, bigint, text, timestamptz) to fastgo_app;

-- ---- 5. the day of a transfer --------------------------------------------------------------------------------------------------------
-- 0075's transfer_cod_payout, plus beforePayout (create or replace keeps the owner and the grants).
create or replace function gestion.transfer_cod_payout(p_id uuid, p_reference text, p_transferred_on date, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_ref text := nullif(btrim(p_reference), '');
  v_status text;
  v_payout_on date;
begin
  if p_at is null or p_transferred_on is null then raise exception 'p_at and p_transferred_on are required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := gestion.credit_note_actor('accountant');
  if v_ref is null then raise exception 'a reference is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  select k.status, k.payout_on into v_status, v_payout_on from gestion.cod_payouts k where k.id = p_id for update;
  if not found then raise exception 'payout not found' using errcode = 'no_data_found'; end if;
  if v_status <> 'prepared' then raise exception 'the payout is not prepared' using errcode = '55000', hint = 'notPrepared'; end if;
  if p_transferred_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the transfer day is in the future' using errcode = 'invalid_parameter_value', hint = 'futureDate';
  end if;
  if p_transferred_on < v_payout_on then
    raise exception 'the transfer day is before the payout' using errcode = 'invalid_parameter_value', hint = 'beforePayout';
  end if;
  update gestion.cod_payouts
     set status = 'transferred', transferred_on = p_transferred_on, transfer_reference = v_ref, transferred_by = v_actor, transferred_at = p_at
   where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'codPayoutTransferred', 'codPayout', p_id::text,
            jsonb_build_object('reference', v_ref, 'transferred_on', p_transferred_on));
  return p_id;
end $$;

select set_config('role', 'fastgo_migrator', true);
revoke create on schema gestion from fastgo_invoice_writer;

-- ---- 2 and 3. the staff accounts (create or replace keeps the owner and the grants) --------------------------------------------------
grant create on schema core to fastgo_staff_auth;
select set_config('role', 'fastgo_staff_auth', true);

create or replace function core.approve_role_change(p_id uuid, p_token text, p_expires timestamptz, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.staff_actor('management');
  c record;
  a record;
  v_before jsonb;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select r.account_id, r.role_after, r.opens_account, r.status, r.requested_by into c from gestion.role_changes r where r.id = p_id;
  if not found then raise exception 'role change not found' using errcode = 'no_data_found'; end if;
  if c.requested_by = v_actor then raise exception 'asked by the approver' using errcode = 'CN001', hint = 'requestedBySelf'; end if;
  if c.account_id = v_actor then raise exception 'about the approver' using errcode = 'CN001', hint = 'ownAccount'; end if;
  if c.status <> 'pending' then raise exception 'not pending' using errcode = '55000', hint = 'notPending'; end if;
  select k.role, k.status, k.password_hash is not null as finished into a from core.accounts k where k.id = c.account_id;
  -- The last management account cannot be demoted here: the approver is another one, who stays.
  -- One admin who can sign in always remains: the asking admin may have been disabled since. Signing in takes a password and a second factor
  -- that is enrolled and not locked (DR33).
  if a.status = 'active' and a.role = 'admin' and c.role_after <> 'admin' and not exists (
       select 1 from core.accounts k join core.staff_totp t on t.account_id = k.id and t.locked_at is null
        where k.id <> c.account_id and k.role = 'admin' and k.status = 'active' and k.password_hash is not null) then
    raise exception 'the last admin' using errcode = '55000', hint = 'lastAdmin';
  end if;
  -- One management account that can sign in remains too: the approver's own factor may be locked while their session is open.
  if a.status = 'active' and a.role = 'management' and a.finished and c.role_after <> 'management'
     and exists (select 1 from core.staff_totp t where t.account_id = c.account_id and t.locked_at is null)
     and not exists (
       select 1 from core.accounts k join core.staff_totp t on t.account_id = k.id and t.locked_at is null
        where k.id <> c.account_id and k.kind = 'staff' and k.role = 'management' and k.status = 'active' and k.password_hash is not null) then
    raise exception 'the last management account' using errcode = '55000', hint = 'lastManagement';
  end if;
  v_before := core.staff_snapshot(c.account_id);
  update gestion.role_changes set status = 'approved', approved_by = v_actor, approved_at = p_at where id = p_id;
  if c.opens_account then
    update core.accounts set "role" = c.role_after, status = 'active', closed_at = null, updated_at = p_at where id = c.account_id;
  else
    update core.accounts set "role" = c.role_after, updated_at = p_at where id = c.account_id;
  end if;
  if c.opens_account and not a.finished then
    perform core.staff_send_invitation(c.account_id, p_token, p_expires, p_at);
  end if;
  perform core.staff_audit(v_actor, 'roleChange.approved', c.account_id,
    jsonb_build_object('change_id', p_id, 'requested_by', c.requested_by, 'before', v_before, 'after', core.staff_snapshot(c.account_id)));
end $$;

create or replace function core.update_staff_user(p_id uuid, p_name text, p_role text, p_active boolean, p_token text, p_expires timestamptz,
                                                  p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.staff_actor('admin');
  a record;
  c record;
  v_pending boolean;
  v_open boolean;
  v_target text;
  v_before jsonb;
  v_after jsonb;
  v_invited boolean := false;
  v_setup boolean;
  v_needs boolean;
  v_first boolean := false;
begin
  if p_at is null or (p_active is not null and p_role is not null) then
    raise exception 'p_at is required, and a role is not sent with active' using errcode = 'invalid_parameter_value';
  end if;
  if p_role is not null
     and p_role not in ('management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'cashier', 'admin', 'hr') then
    raise exception 'a staff role is required' using errcode = 'invalid_parameter_value';
  end if;
  select k.id, k.role, k.status, k.full_name, k.password_hash is not null as finished into a
    from core.accounts k where k.id = p_id;
  if not found then raise exception 'staff account not found' using errcode = 'no_data_found'; end if;
  select r.id, r.role_after into c from gestion.role_changes r where r.account_id = p_id and r.status = 'pending';
  v_pending := found;
  -- An admin changes neither their own role (nor a request about it) nor their own access, so one admin always remains.
  if p_id = v_actor and p_role is not null and (p_role <> a.role or v_pending) then
    raise exception 'own role' using errcode = '55000', hint = 'ownRole';
  end if;
  if p_id = v_actor and p_active is false then
    raise exception 'own access' using errcode = '55000', hint = 'ownActive';
  end if;
  v_before := core.staff_snapshot(p_id);
  v_open := a.status = 'active';
  -- Read before any write, under the staff lock.
  v_setup := core.staff_first_setup();
  -- Nobody could approve any more: no other management account is left, or the one taken away can sign in and no other one can.
  if p_active is false and v_open and a.role = 'management' and a.finished and (
       not exists (
         select 1 from core.accounts k
          where k.id <> p_id and k.kind = 'staff' and k.role = 'management' and k.status = 'active' and k.password_hash is not null)
       or (exists (select 1 from core.staff_totp t where t.account_id = p_id and t.locked_at is null)
           and not exists (
             select 1 from core.accounts k join core.staff_totp t on t.account_id = k.id and t.locked_at is null
              where k.id <> p_id and k.kind = 'staff' and k.role = 'management' and k.status = 'active' and k.password_hash is not null))) then
    raise exception 'the last management account' using errcode = '55000', hint = 'lastManagement';
  end if;
  -- DR33: the actor stays, but their own second factor may be locked or gone while their session is open. An admin who can sign in is not taken
  -- away at once (a role that waits is checked at its approval) when no other one could sign in.
  if v_open and a.role = 'admin' and a.finished
     and not (v_pending and p_role is not null and p_role = c.role_after) -- the same request again changes nothing
     and (p_active is false
          or (p_role <> 'admin' and (not core.role_needs_approval(a.role, p_role) or (v_setup and p_role = 'management'))))
     and exists (select 1 from core.staff_totp t where t.account_id = p_id and t.locked_at is null)
     and not exists (
       select 1 from core.accounts k join core.staff_totp t on t.account_id = k.id and t.locked_at is null
        where k.id <> p_id and k.role = 'admin' and k.status = 'active' and k.password_hash is not null) then
    raise exception 'the last admin' using errcode = '55000', hint = 'lastAdmin';
  end if;

  if p_name is not null and p_name is distinct from a.full_name then
    update core.accounts set full_name = p_name, updated_at = p_at where id = p_id;
  end if;

  if p_active is false then
    -- Taking access away never waits.
    if v_open then
      update core.accounts
         set status = 'closed', closed_at = p_at, updated_at = p_at,
             sessions_valid_from = greatest(p_at, sessions_valid_from + interval '1 millisecond')
       where id = p_id;
    end if;
    update gestion.role_changes set status = 'canceled' where account_id = p_id and status = 'pending';
    delete from core.staff_invitations where account_id = p_id and accepted_at is null;
    perform core.staff_drop_unsent_invitation(p_id);
  elsif p_role is not null or p_active is true then
    v_target := coalesce(p_role, case when v_pending then c.role_after end, a.role);
    if v_pending and v_target = c.role_after then
      null; -- the same request again, or `active: true`: it keeps waiting
    elsif v_target = a.role and p_active is null and not v_pending then
      null; -- the role already there, nothing waiting: nothing to do
    else
      update gestion.role_changes set status = 'canceled' where account_id = p_id and status = 'pending';
      if v_open and v_target = a.role then
        null; -- the role already held asks for nothing: the request, if any, is only canceled
      elsif not v_open and not v_pending and p_active is null then
        -- a disabled account stays disabled and holds no right: the role changes at once, and `active: true` is judged later
        update core.accounts set "role" = v_target, updated_at = p_at where id = p_id;
      else
        v_needs := core.role_needs_approval(case when v_open then a.role end, v_target);
        v_first := v_needs and v_setup and v_target = 'management';
        if v_needs and not v_first then
          -- a closed account shows the role asked for (it gives no right while closed)
          if not v_open then
            update core.accounts set "role" = v_target, updated_at = p_at where id = p_id;
          end if;
          insert into gestion.role_changes (account_id, role_before, role_after, opens_account, requested_by, requested_at)
            values (p_id, case when v_open then a.role end, v_target, not v_open, v_actor, p_at);
        else
          update core.accounts set "role" = v_target, status = 'active', closed_at = null, updated_at = p_at where id = p_id;
          if not v_open and not a.finished then
            v_invited := core.staff_send_invitation(p_id, p_token, p_expires, p_at);
          end if;
        end if;
      end if;
    end if;
  end if;

  v_after := core.staff_snapshot(p_id);
  if v_after is distinct from v_before then
    perform core.staff_audit(v_actor, 'staffUser.updated', p_id, jsonb_build_object('before', v_before, 'after', v_after)
      || case when v_first then jsonb_build_object('first_setup', true) else '{}'::jsonb end);
  end if;
  return v_invited;
end $$;

-- 0013's staff_totp_reset, plus the end of the sessions.
create or replace function core.staff_totp_reset(p_account uuid, p_by uuid, p_reason text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_by is not distinct from p_account then
    raise exception 'a second admin must do it: not the account itself' using errcode = 'insufficient_privilege';
  end if;
  perform 1 from core.accounts a where a.id = p_by and a.status = 'active' and a.role = 'admin';
  if not found then raise exception 'only an active admin may reset' using errcode = 'insufficient_privilege'; end if;
  if p_reason is null or btrim(p_reason) = '' then
    raise exception 'a reason is required' using errcode = 'invalid_parameter_value';
  end if;
  delete from core.staff_totp where account_id = p_account;
  if not found then raise exception 'not enrolled' using errcode = 'no_data_found'; end if;
  -- The lost phone may hold an open session: every session of the account ends.
  update core.accounts
     set sessions_valid_from = greatest(clock_timestamp(), sessions_valid_from + interval '1 millisecond'), updated_at = clock_timestamp()
   where id = p_account;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (p_by, 'admin', 'staff.totp.emergency_reset', 'account', p_account::text, jsonb_build_object('reason', btrim(p_reason)));
end $$;

-- The retries of an invitation last 2 h, and `staff_drop_unsent_invitation` (0089) skips a row the worker holds at that moment: a link that was
-- canceled or replaced since is not sent.
create function core.staff_invitation_sendable(p_token text, p_at timestamptz) returns boolean
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select core.staff_live_invitation(p_token, p_at) is not null
$$;
revoke execute on function core.staff_invitation_sendable(text, timestamptz) from public;
grant execute on function core.staff_invitation_sendable(text, timestamptz) to fastgo_worker;

select set_config('role', 'fastgo_migrator', true);
revoke create on schema core from fastgo_staff_auth;
