-- R202 (R608, T26, DR26) and, at the end, DR33: a payment or a refund is recorded once.
--
-- * The answer of a keyed call is kept in core.idempotency_keys AFTER the handler has committed, so it can be missing (a lost COMMIT answer, a store
--   that fails). `gestion.entry_keys` keeps the scope of the call in the SAME transaction as the money row: the same call again gets that row,
--   the same scope with other content is refused (hint keyReused), and after its expiry the scope is free again.
-- * `create_payment` (0067) and `create_refund` (0069) take the scope and its expiry. The money tables and their guards do not change.
--
-- RV-21: no right for the app or the read-only login: the definers of fastgo_invoice_writer write, the worker deletes the expired rows.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.entry_keys (
  scope text primary key,
  payment_id uuid unique references gestion.payments (id),
  refund_id uuid unique references gestion.refunds (id),
  expires_at timestamptz not null,
  -- Exactly one entry. Both sides are tested with IS NULL (RV-23).
  constraint entry_keys_one_entry check ((payment_id is null) <> (refund_id is null))
);
create index entry_keys_expires on gestion.entry_keys (expires_at);

alter table gestion.entry_keys enable row level security;
alter table gestion.entry_keys force row level security;
revoke all on gestion.entry_keys from public;
grant select, insert, delete on gestion.entry_keys to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.entry_keys for all to fastgo_invoice_writer using (true) with check (true);
-- The hourly purge: the expiry, and the delete.
grant select (expires_at) on gestion.entry_keys to fastgo_worker;
grant delete on gestion.entry_keys to fastgo_worker;
create policy worker_select on gestion.entry_keys for select to fastgo_worker using (true);
create policy worker_delete on gestion.entry_keys for delete to fastgo_worker using (true);

-- ---- create_payment: 0067's, plus the scope ------------------------------------------------------------------------------------------
drop function gestion.create_payment(uuid, bigint, text, text, date, timestamptz);
create function gestion.create_payment(p_invoice uuid, p_amount bigint, p_method text, p_reference text, p_paid_on date, p_at timestamptz,
                                        p_scope text default null, p_scope_expires timestamptz default null)
  returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.payment_actor();
  v_ref text := nullif(btrim(p_reference), '');
  v_due bigint;
  v_id uuid;
  k record;
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_amount is null or p_amount < 1 or p_method is null or p_method not in ('cash', 'transfer', 'check') or p_paid_on is null then
    raise exception 'invalid payment' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  if v_ref is null then raise exception 'a reference is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  perform 1 from gestion.invoices i where i.id = p_invoice for update;
  if not found then raise exception 'no such invoice' using errcode = 'invalid_parameter_value', hint = 'invoiceNotFound'; end if;
  -- R202: the scope of the call, read under the invoice's lock and before any rule on the amount left: the same entry again writes nothing.
  if p_scope is not null then
    if p_scope_expires is null then raise exception 'p_scope_expires is required' using errcode = 'invalid_parameter_value'; end if;
    select e.expires_at, p.id, p.invoice_id, p.amount_millimes, p.method, p.reference, p.paid_on, p.entered_by into k
      from gestion.entry_keys e left join gestion.payments p on p.id = e.payment_id where e.scope = p_scope;
    if found then
      if k.expires_at > p_at then
        if (k.invoice_id, k.amount_millimes, k.method, k.reference, k.paid_on, k.entered_by)
           is distinct from (p_invoice, p_amount, p_method, v_ref, p_paid_on, v_actor) then
          raise exception 'the key was used for another entry' using errcode = 'invalid_parameter_value', hint = 'keyReused';
        end if;
        return gestion.payment_json(k.id);
      end if;
      delete from gestion.entry_keys e where e.scope = p_scope;
    end if;
  end if;
  -- The settled due (the issued credit notes and the valid payments are in it), not a stored figure that might be older.
  perform gestion.invoice_settle(p_invoice);
  select i.due_millimes into v_due from gestion.invoices i where i.id = p_invoice;
  if p_paid_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the payment date is in the future' using errcode = 'invalid_parameter_value', hint = 'futureDate';
  end if;
  if p_amount > v_due then raise exception 'more than what is due' using errcode = 'invalid_parameter_value', hint = 'exceedsDue'; end if;
  insert into gestion.payments (invoice_id, amount_millimes, method, reference, paid_on, source, entered_by, entered_at)
    values (p_invoice, p_amount, p_method, v_ref, p_paid_on, 'manual', v_actor, p_at)
    returning id into v_id;
  if p_scope is not null then
    insert into gestion.entry_keys (scope, payment_id, expires_at) values (p_scope, v_id, p_scope_expires);
  end if;
  perform gestion.invoice_settle(p_invoice);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'paymentEntered', 'payment', v_id::text,
            jsonb_build_object('invoice_id', p_invoice, 'amount_millimes', p_amount, 'method', p_method, 'reference', v_ref, 'paid_on', p_paid_on));
  return gestion.payment_json(v_id);
end $$;

-- ---- create_refund: 0069's, plus the scope -------------------------------------------------------------------------------------------
drop function gestion.create_refund(uuid, bigint, text, text, date, timestamptz);
create function gestion.create_refund(p_credit_note uuid, p_amount bigint, p_method text, p_reference text, p_refunded_on date, p_at timestamptz,
                                       p_scope text default null, p_scope_expires timestamptz default null)
  returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.payment_actor();
  v_ref text := nullif(btrim(p_reference), '');
  v_invoice uuid;
  v_cn record;
  v_total bigint;
  v_credited bigint;
  v_paid bigint;
  v_refunded bigint;
  v_cn_refunded bigint;
  v_refundable bigint;
  v_id uuid;
  k record;
begin
  if v_role is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_amount is null or p_amount < 1 or p_method is null or p_method not in ('cash', 'transfer', 'check') or p_refunded_on is null then
    raise exception 'invalid refund' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  if v_ref is null then raise exception 'a reference is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  select c.invoice_id into v_invoice from gestion.credit_notes c where c.id = p_credit_note;
  if not found then raise exception 'no such credit note' using errcode = 'invalid_parameter_value', hint = 'creditNoteNotFound'; end if;
  select i.total_millimes into v_total from gestion.invoices i where i.id = v_invoice for update;
  -- R202: the scope of the call, read under the invoice's lock and before any rule on the amount left: the same entry again writes nothing.
  if p_scope is not null then
    if p_scope_expires is null then raise exception 'p_scope_expires is required' using errcode = 'invalid_parameter_value'; end if;
    select e.expires_at, r.id, r.credit_note_id, r.amount_millimes, r.method, r.reference, r.refunded_on, r.entered_by into k
      from gestion.entry_keys e left join gestion.refunds r on r.id = e.refund_id where e.scope = p_scope;
    if found then
      if k.expires_at > p_at then
        if (k.credit_note_id, k.amount_millimes, k.method, k.reference, k.refunded_on, k.entered_by)
           is distinct from (p_credit_note, p_amount, p_method, v_ref, p_refunded_on, v_actor) then
          raise exception 'the key was used for another entry' using errcode = 'invalid_parameter_value', hint = 'keyReused';
        end if;
        return gestion.refund_json(k.id);
      end if;
      delete from gestion.entry_keys e where e.scope = p_scope;
    end if;
  end if;
  select c.status, c.total_millimes into v_cn from gestion.credit_notes c where c.id = p_credit_note;
  if v_cn.status is distinct from 'issued' then
    raise exception 'the credit note is not issued' using errcode = 'invalid_parameter_value', hint = 'creditNoteNotFound';
  end if;
  if p_refunded_on > (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the refund date is in the future' using errcode = 'invalid_parameter_value', hint = 'futureDate';
  end if;
  select coalesce(sum(c.total_millimes), 0) into v_credited from gestion.credit_notes c where c.invoice_id = v_invoice and c.status = 'issued';
  select coalesce(sum(p.amount_millimes), 0) into v_paid from gestion.payments p where p.invoice_id = v_invoice and p.canceled_at is null;
  select coalesce(sum(r.amount_millimes), 0) into v_refunded from gestion.refunds r where r.invoice_id = v_invoice;
  select coalesce(sum(r.amount_millimes), 0) into v_cn_refunded from gestion.refunds r where r.credit_note_id = p_credit_note;
  v_refundable := least(v_cn.total_millimes - v_cn_refunded, v_paid - v_refunded - (v_total - v_credited));
  if p_amount > v_refundable then raise exception 'more than what can be refunded' using errcode = 'invalid_parameter_value', hint = 'exceedsRefundable'; end if;
  insert into gestion.refunds (credit_note_id, invoice_id, amount_millimes, method, reference, refunded_on, entered_by, entered_at)
    values (p_credit_note, v_invoice, p_amount, p_method, v_ref, p_refunded_on, v_actor, p_at)
    returning id into v_id;
  if p_scope is not null then
    insert into gestion.entry_keys (scope, refund_id, expires_at) values (p_scope, v_id, p_scope_expires);
  end if;
  perform gestion.invoice_settle(v_invoice);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'refundEntered', 'refund', v_id::text,
            jsonb_build_object('credit_note_id', p_credit_note, 'invoice_id', v_invoice, 'amount_millimes', p_amount, 'method', p_method,
                               'reference', v_ref, 'refunded_on', p_refunded_on));
  return gestion.refund_json(v_id);
end $$;

-- ---- rights and ownership, as before -------------------------------------------------------------------------------------------------
revoke execute on function gestion.create_payment(uuid, bigint, text, text, date, timestamptz, text, timestamptz) from public;
revoke execute on function gestion.create_refund(uuid, bigint, text, text, date, timestamptz, text, timestamptz) from public;
grant execute on function gestion.create_payment(uuid, bigint, text, text, date, timestamptz, text, timestamptz) to fastgo_app;
grant execute on function gestion.create_refund(uuid, bigint, text, text, date, timestamptz, text, timestamptz) to fastgo_app;
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.create_payment(uuid, bigint, text, text, date, timestamptz, text, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.create_refund(uuid, bigint, text, text, date, timestamptz, text, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;

-- ---- DR33: the last admin who can sign in ----------------------------------------------------------------------------------------------
-- 0089's core.approve_role_change and core.update_staff_user, but for that check (create or replace keeps the owner and the grants; fastgo_staff_auth reads staff_totp, 0013).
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

-- 0089's core.update_staff_user, plus the same check on the changes that count at once.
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
  -- Nobody could approve any more.
  if p_active is false and v_open and a.role = 'management' and a.finished and not exists (
       select 1 from core.accounts k
        where k.id <> p_id and k.kind = 'staff' and k.role = 'management' and k.status = 'active' and k.password_hash is not null) then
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
select set_config('role', 'fastgo_migrator', true);
revoke create on schema core from fastgo_staff_auth;
