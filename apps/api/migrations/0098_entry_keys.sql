-- R202 (R608, T26, DR26) and, at the end, DR33 (0097 is taken by an open pull request): a payment or a refund is recorded once.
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
-- 0089's core.approve_role_change, but for that check (create or replace keeps the owner and the grants; fastgo_staff_auth reads staff_totp, 0013).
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
select set_config('role', 'fastgo_migrator', true);
revoke create on schema core from fastgo_staff_auth;
