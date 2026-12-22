-- ADM5 (DR33, DR34, CC3, T60; numbered 0087: 0085 and 0086 belong to other open PRs): the staff accounts, their roles and the invitation.
--
-- * A disabled or awaiting account has status `closed` (every guard already refuses it) and KEEPS its identity: the erasure of 0016 stays for
--   customers, merchants and drivers. `invited` = active with no password. `awaiting_approval` = closed with a pending role change.
-- * The writers are definers owned by the existing NOLOGIN role fastgo_staff_auth (no new role on the servers), held by RLS to the accounts of
--   kind `staff` that are not drivers. Each writer takes the one lock `staff-accounts`, then reads the actor's STORED role (RV-19).
-- * DR34, CC3: what waits for management is decided by ONE function, core.role_needs_approval.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_staff_auth', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_staff_auth: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- core.accounts ----------------------------------------------------------------------------------------------------------------------
alter table core.accounts drop constraint accounts_role_check;
alter table core.accounts add constraint accounts_role_check check (role in ('individual', 'merchant', 'agent', 'operations', 'logistics',
  'customer_service', 'accountant', 'management', 'admin', 'driver', 'cashier', 'hr'));
-- kind and role are NOT NULL, so no NULL passes this by accident (RV-23).
alter table core.accounts drop constraint accounts_closed_erased;
alter table core.accounts add constraint accounts_closed_erased check (status <> 'closed' or (kind = 'staff' and role <> 'driver') or (
  full_name is null and phone_e164 is null and email is null and google_sub is null and password_hash is null and phone_verified_at is null));
alter table core.accounts add column last_sign_in_at timestamptz;
grant select (last_sign_in_at) on core.accounts to fastgo_app, fastgo_readonly;

-- ---- the tables -------------------------------------------------------------------------------------------------------------------------
create table core.staff_invitations (
  account_id uuid primary key references core.accounts (id),
  -- SHA-256 (hex) of the token of the link; the token itself is never kept here.
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  -- Made at the first opening; encrypted with TOTP_KEY and bound to the account id, like core.staff_totp. NULL until then.
  secret_enc bytea check (secret_enc is null or octet_length(secret_enc) > 28),
  sent_at timestamptz not null,
  expires_at timestamptz not null,
  accepted_at timestamptz,
  constraint staff_invitations_lifetime check (expires_at > sent_at)
);
alter table core.staff_invitations enable row level security;
alter table core.staff_invitations force row level security;
-- No right at all for the app, the worker, the read-only login or PUBLIC: the definers answer (RV-21).
revoke all on core.staff_invitations from public;

create table gestion.role_changes (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references core.accounts (id),
  -- NULL for a new or a disabled account, which holds no right.
  role_before text check (role_before is null or role_before in
    ('management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'cashier', 'admin', 'hr')),
  role_after text not null check (role_after in
    ('management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'cashier', 'admin', 'hr')),
  -- The approval also gives access to a new or a disabled account, which held no right when it was asked for.
  opens_account boolean not null,
  constraint role_changes_opens check (opens_account = (role_before is null)),
  status text not null default 'pending' check (status in ('pending', 'approved', 'canceled')),
  requested_by uuid not null references core.accounts (id),
  requested_at timestamptz not null,
  approved_by uuid references core.accounts (id),
  approved_at timestamptz,
  constraint role_changes_approval check ((approved_by is not null) = (status = 'approved') and (approved_at is not null) = (status = 'approved')),
  -- CC3 in the table itself. A NULL approver passes on purpose: the line above says when it must be NULL (RV-23).
  constraint role_changes_other_approver check (approved_by is null or (approved_by <> requested_by and approved_by <> account_id))
);
create unique index role_changes_one_pending on gestion.role_changes (account_id) where status = 'pending';
create index role_changes_newest on gestion.role_changes (requested_at desc, id desc);
select core.protect('gestion.role_changes', 'select', false);
create policy role_changes_select on gestion.role_changes for select to fastgo_app
  using ((select core.actor_has('management', 'admin')));

-- ---- what the owner of the definers may do ------------------------------------------------------------------------------------------------
grant select (id, kind, role, status, full_name, email, password_hash, locale, created_at, last_sign_in_at, sessions_valid_from)
  on core.accounts to fastgo_staff_auth;
grant insert (id, kind, role, full_name, email, locale, status, closed_at, created_at) on core.accounts to fastgo_staff_auth;
grant update (role, full_name, status, closed_at, password_hash, sessions_valid_from, last_sign_in_at, updated_at)
  on core.accounts to fastgo_staff_auth;
drop policy staff_auth_select on core.accounts;
create policy staff_auth_select on core.accounts for select to fastgo_staff_auth using (kind = 'staff' and role <> 'driver');
create policy staff_auth_insert_account on core.accounts for insert to fastgo_staff_auth
  with check (kind = 'staff' and role <> 'driver' and password_hash is null and google_sub is null and phone_e164 is null);
create policy staff_auth_update on core.accounts for update to fastgo_staff_auth
  using (kind = 'staff' and role <> 'driver') with check (kind = 'staff' and role <> 'driver');

grant select, insert, delete on core.staff_invitations to fastgo_staff_auth;
grant update (token_hash, secret_enc, sent_at, expires_at, accepted_at) on core.staff_invitations to fastgo_staff_auth;
create policy staff_auth_all on core.staff_invitations for all to fastgo_staff_auth using (true) with check (true);
grant select, insert on gestion.role_changes to fastgo_staff_auth;
grant update (status, approved_by, approved_at) on gestion.role_changes to fastgo_staff_auth;
create policy staff_auth_all on gestion.role_changes for all to fastgo_staff_auth using (true) with check (true);

-- The invitation e-mail: written here, and an unsent one removed here (UPDATE (attempts) only for FOR UPDATE; its check refuses a write).
grant select (id, topic, payload, processed_at), insert (topic, payload), update (attempts), delete on core.outbox to fastgo_staff_auth;
create policy staff_auth_outbox_insert on core.outbox for insert to fastgo_staff_auth with check (topic = 'email.staffInvitation');
create policy staff_auth_outbox_select on core.outbox for select to fastgo_staff_auth
  using (topic = 'email.staffInvitation' and processed_at is null);
create policy staff_auth_outbox_lock on core.outbox for update to fastgo_staff_auth
  using (topic = 'email.staffInvitation' and processed_at is null) with check (false);
create policy staff_auth_outbox_delete on core.outbox for delete to fastgo_staff_auth
  using (topic = 'email.staffInvitation' and processed_at is null);

-- ---- the helpers (only the definers call them) --------------------------------------------------------------------------------------------
-- DR34, CC3, confirmed by Helmi on 22 Dec 2026: THE list of the roles that carry an accounting right. A change INTO one of them
-- or OUT OF one waits for management. p_before NULL: the account holds no right (new or disabled).
create function core.role_needs_approval(p_before text, p_after text) returns boolean
  language sql immutable set search_path = pg_catalog as $$
  select p_before is distinct from p_after
     and (coalesce(p_after = any (array['accountant', 'management']), false)
       or coalesce(p_before = any (array['accountant', 'management']), false))
$$;

-- CC3, the first setup: while no management account is open (active, or invited), nobody can approve, so the role `management` (never
-- `accountant`) is given without approval, to one person at a time.
create function core.staff_first_setup() returns boolean
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select not exists (select 1 from core.accounts a
                      where a.kind = 'staff' and a.role = 'management' and a.status = 'active')
$$;

-- The one lock of the staff writers, then the actor's stored account: an open staff account with that role (RV-19).
create function core.staff_actor(p_role text) returns uuid
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
declare v_actor uuid := core.app_user_id();
begin
  perform pg_advisory_xact_lock(hashtextextended('staff-accounts', 0));
  perform 1 from core.accounts a
   where a.id = v_actor and a.kind = 'staff' and a.status = 'active' and a.role = p_role;
  if not found then
    raise exception 'forbidden: not allowed on the staff accounts' using errcode = 'insufficient_privilege';
  end if;
  return v_actor;
end $$;

-- What the audit log keeps of an account, before and after (R805). Never a token, a secret or a hash.
create function core.staff_snapshot(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('name', a.full_name, 'role', a.role,
           'status', case when a.status = 'active' then case when a.password_hash is null then 'invited' else 'active' end
                          when c.id is null then 'disabled' else 'awaiting_approval' end,
           'pending_role', c.role_after)
    from core.accounts a left join gestion.role_changes c on c.account_id = a.id and c.status = 'pending'
   where a.id = p_id
$$;

create function core.staff_audit(p_actor uuid, p_action text, p_account uuid, p_details jsonb) returns void
  language sql set search_path = pg_catalog, core, pg_temp as $$
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    select p_actor, a.role, p_action, 'account', p_account::text, p_details from core.accounts a where a.id = p_actor
$$;

create function core.staff_drop_unsent_invitation(p_account uuid) returns void
  language sql set search_path = pg_catalog, core, pg_temp as $$
  delete from core.outbox where id in (
    select o.id from core.outbox o
     where o.topic = 'email.staffInvitation' and o.processed_at is null and o.payload ->> 'account_id' = p_account::text
       for update skip locked)
$$;

-- A new link (the former one stops working: one row per account), and its e-mail in the outbox. The worker empties the payload once sent.
-- An account with no e-mail gets neither: false, nothing is queued.
create function core.staff_send_invitation(p_account uuid, p_token text, p_expires timestamptz, p_at timestamptz) returns boolean
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_account is null or p_token is null or p_expires is null or p_at is null or length(p_token) < 20 then
    raise exception 'account, token and times are required' using errcode = 'null_value_not_allowed';
  end if;
  perform core.staff_drop_unsent_invitation(p_account);
  if not exists (select 1 from core.accounts a where a.id = p_account and a.email is not null) then
    return false;
  end if;
  insert into core.staff_invitations (account_id, token_hash, sent_at, expires_at)
    values (p_account, encode(sha256(convert_to(p_token, 'UTF8')), 'hex'), p_at, p_expires)
    on conflict (account_id) do update
      set token_hash = excluded.token_hash, secret_enc = null, sent_at = excluded.sent_at, expires_at = excluded.expires_at,
          accepted_at = null;
  insert into core.outbox (topic, payload)
    select 'email.staffInvitation', jsonb_build_object('account_id', a.id, 'email', a.email, 'locale', a.locale, 'token', p_token)
      from core.accounts a where a.id = p_account;
  return true;
end $$;

-- The account of a LIVE invitation: not accepted, not expired, the account open and still without a password. Else no row.
create function core.staff_live_invitation(p_token text, p_at timestamptz) returns uuid
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select i.account_id from core.staff_invitations i join core.accounts a on a.id = i.account_id
   where i.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex') and i.accepted_at is null and i.expires_at > p_at
     and a.status = 'active' and a.password_hash is null
$$;

-- ---- the steps of the admin and of management ---------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/users/users.repo.ts): P0002 not found, 42501 not allowed, CN001 + hint requestedBySelf / ownAccount
-- (SAME_ACTOR), 55000 + hint ownRole / ownActive / notInvited / notPending / lastAdmin / lastManagement, 23505 the e-mail is taken (R101).

create function core.create_staff_user(p_name text, p_email text, p_role text, p_locale text, p_token text, p_expires timestamptz,
                                       p_at timestamptz)
  returns table (new_id uuid, invited boolean)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.staff_actor('admin');
  v_id uuid;
  v_wait boolean;
  v_first boolean;
begin
  if p_name is null or p_email is null or p_role is null or p_locale is null or p_at is null
     or p_role not in ('management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'cashier', 'admin', 'hr') then
    raise exception 'name, e-mail, staff role, locale and time are required' using errcode = 'invalid_parameter_value';
  end if;
  v_first := p_role = 'management' and core.staff_first_setup();
  v_wait := core.role_needs_approval(null, p_role) and not v_first;
  -- no RETURNING: the SELECT policy would be asked for the new row before the statement ends
  v_id := gen_random_uuid();
  insert into core.accounts (id, kind, role, full_name, email, locale, status, closed_at, created_at)
    values (v_id, 'staff', p_role, p_name, p_email, p_locale, case when v_wait then 'closed' else 'active' end,
            case when v_wait then p_at end, p_at);
  if v_wait then
    insert into gestion.role_changes (account_id, role_before, role_after, opens_account, requested_by, requested_at)
      values (v_id, null, p_role, true, v_actor, p_at);
  else
    perform core.staff_send_invitation(v_id, p_token, p_expires, p_at);
  end if;
  perform core.staff_audit(v_actor, 'staffUser.created', v_id,
    jsonb_build_object('before', null, 'after', core.staff_snapshot(v_id))
      || case when v_first then jsonb_build_object('first_setup', true) else '{}'::jsonb end);
  return query select v_id, not v_wait;
end $$;

-- True when this call sent an invitation (the API counts it in the hourly limit, and a refusal there rolls the call back).
create function core.update_staff_user(p_id uuid, p_name text, p_role text, p_active boolean, p_token text, p_expires timestamptz,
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

create function core.resend_staff_invitation(p_id uuid, p_token text, p_expires timestamptz, p_at timestamptz) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.staff_actor('admin');
  v_invited boolean;
  v_state jsonb;
begin
  -- No e-mail, no invitation to send again.
  select k.status = 'active' and k.password_hash is null and k.email is not null into v_invited from core.accounts k where k.id = p_id;
  if not found then raise exception 'staff account not found' using errcode = 'no_data_found'; end if;
  if not v_invited then raise exception 'the account is not invited' using errcode = '55000', hint = 'notInvited'; end if;
  perform core.staff_send_invitation(p_id, p_token, p_expires, p_at);
  v_state := core.staff_snapshot(p_id);
  perform core.staff_audit(v_actor, 'staffUser.invitationSent', p_id, jsonb_build_object('before', v_state, 'after', v_state));
end $$;

-- DR34, CC3: management approves, never the person who asked nor the person it is for.
create function core.approve_role_change(p_id uuid, p_token text, p_expires timestamptz, p_at timestamptz) returns void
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
  -- One admin who can sign in always remains: the asking admin may have been disabled since.
  if a.status = 'active' and a.role = 'admin' and c.role_after <> 'admin' and not exists (
       select 1 from core.accounts k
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

-- The staff accounts as the admin reads them (the app never reads the password, the second factor or the invitation tables).
create function core.staff_user_rows(p_id uuid, p_roles text[], p_statuses text[], p_after_at timestamptz, p_after_id uuid, p_limit integer)
  returns table (id uuid, name text, email text, role text, status text, two_factor text, last_sign_in_at timestamptz,
                 invitation_sent_at timestamptz, invitation_expires_at timestamptz, created_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
begin
  perform 1 from core.accounts k where k.id = core.app_user_id() and k.status = 'active' and k.role = 'admin';
  if not found then raise exception 'forbidden: not an admin' using errcode = 'insufficient_privilege'; end if;
  return query
    select u.id, u.full_name, u.email, u.role, u.status, u.two_factor, u.last_sign_in_at, u.sent_at, u.expires_at, u.created_at
      from (
        select a.id, a.full_name, a.email, a.role, a.last_sign_in_at, a.created_at, i.sent_at, i.expires_at,
               case when a.status = 'active' then case when a.password_hash is null then 'invited' else 'active' end
                    when exists (select 1 from gestion.role_changes c where c.account_id = a.id and c.status = 'pending')
                      then 'awaiting_approval' else 'disabled' end as status,
               case when t.account_id is null then 'to_configure' when t.locked_at is not null then 'locked' else 'active' end as two_factor
          from core.accounts a
          left join core.staff_totp t on t.account_id = a.id
          left join core.staff_invitations i on i.account_id = a.id and i.accepted_at is null) u
     where (p_id is null or u.id = p_id)
       and (p_roles is null or u.role = any (p_roles))
       and (p_statuses is null or u.status = any (p_statuses))
       and (p_after_at is null or (u.created_at, u.id) > (p_after_at, p_after_id))
     order by u.created_at, u.id
     limit p_limit;
end $$;

-- ---- the invited person (no session) --------------------------------------------------------------------------------------------------------
create function core.staff_invitation_open(p_token text, p_at timestamptz)
  returns table (account_id uuid, name text, email text, role text, expires_at timestamptz, secret_enc bytea)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select a.id, a.full_name, a.email, a.role, i.expires_at, i.secret_enc
    from core.accounts a join core.staff_invitations i on i.account_id = a.id
   where a.id = core.staff_live_invitation(p_token, p_at)
$$;

-- The first secret wins (two openings at once show the same one). NULL when the invitation is not live.
create function core.staff_invitation_secret(p_token text, p_secret_enc bytea, p_at timestamptz) returns bytea
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare v_secret bytea;
begin
  perform pg_advisory_xact_lock(hashtextextended('staff-accounts', 0));
  update core.staff_invitations set secret_enc = coalesce(secret_enc, p_secret_enc)
   where account_id = core.staff_live_invitation(p_token, p_at)
  returning secret_enc into v_secret;
  return v_secret;
end $$;

-- The API has verified the code against p_secret_enc: it must still be the stored one. NULL (nothing written) when the invitation is no
-- longer live. The step is spent: the same code does not sign in.
create function core.accept_staff_invitation(p_token text, p_password_hash text, p_secret_enc bytea, p_step bigint, p_at timestamptz)
  returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_before jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('staff-accounts', 0));
  if p_password_hash is null or p_secret_enc is null or p_step is null or p_at is null
     or p_step > floor(extract(epoch from now()) / 30)::bigint + 1 then
    raise exception 'invalid acceptance' using errcode = 'invalid_parameter_value';
  end if;
  v_id := core.staff_live_invitation(p_token, p_at);
  if v_id is null or not exists (select 1 from core.staff_invitations i where i.account_id = v_id and i.secret_enc = p_secret_enc) then
    return null;
  end if;
  v_before := core.staff_snapshot(v_id);
  update core.accounts set password_hash = p_password_hash, updated_at = p_at where id = v_id;
  delete from core.staff_totp where account_id = v_id;
  insert into core.staff_totp (account_id, secret_enc, last_step) values (v_id, p_secret_enc, p_step);
  -- The secret leaves the invitation: it lives in core.staff_totp only.
  update core.staff_invitations set accepted_at = p_at, secret_enc = null where account_id = v_id;
  perform core.staff_audit(v_id, 'staffUser.invitationAccepted', v_id,
    jsonb_build_object('before', v_before, 'after', core.staff_snapshot(v_id)));
  return v_id;
end $$;

-- Called by the back-office sign-in once it has succeeded.
create function core.staff_signed_in(p_account uuid, p_at timestamptz) returns void
  language sql security definer set search_path = pg_catalog, core, pg_temp as $$
  update core.accounts set last_sign_in_at = p_at where id = p_account and status = 'active'
$$;

-- ---- rights and ownership -----------------------------------------------------------------------------------------------------------------
revoke execute on function core.role_needs_approval(text, text) from public;
revoke execute on function core.staff_first_setup() from public;
revoke execute on function core.staff_actor(text) from public;
revoke execute on function core.staff_snapshot(uuid) from public;
revoke execute on function core.staff_audit(uuid, text, uuid, jsonb) from public;
revoke execute on function core.staff_drop_unsent_invitation(uuid) from public;
revoke execute on function core.staff_send_invitation(uuid, text, timestamptz, timestamptz) from public;
revoke execute on function core.staff_live_invitation(text, timestamptz) from public;
revoke execute on function core.create_staff_user(text, text, text, text, text, timestamptz, timestamptz) from public;
revoke execute on function core.update_staff_user(uuid, text, text, boolean, text, timestamptz, timestamptz) from public;
revoke execute on function core.resend_staff_invitation(uuid, text, timestamptz, timestamptz) from public;
revoke execute on function core.approve_role_change(uuid, text, timestamptz, timestamptz) from public;
revoke execute on function core.staff_user_rows(uuid, text[], text[], timestamptz, uuid, integer) from public;
revoke execute on function core.staff_invitation_open(text, timestamptz) from public;
revoke execute on function core.staff_invitation_secret(text, bytea, timestamptz) from public;
revoke execute on function core.accept_staff_invitation(text, text, bytea, bigint, timestamptz) from public;
revoke execute on function core.staff_signed_in(uuid, timestamptz) from public;
grant execute on function core.create_staff_user(text, text, text, text, text, timestamptz, timestamptz) to fastgo_app;
grant execute on function core.update_staff_user(uuid, text, text, boolean, text, timestamptz, timestamptz) to fastgo_app;
grant execute on function core.resend_staff_invitation(uuid, text, timestamptz, timestamptz) to fastgo_app;
grant execute on function core.approve_role_change(uuid, text, timestamptz, timestamptz) to fastgo_app;
grant execute on function core.staff_user_rows(uuid, text[], text[], timestamptz, uuid, integer) to fastgo_app;
grant execute on function core.staff_invitation_open(text, timestamptz) to fastgo_app;
grant execute on function core.staff_invitation_secret(text, bytea, timestamptz) to fastgo_app;
grant execute on function core.accept_staff_invitation(text, text, bytea, bigint, timestamptz) to fastgo_app;
grant execute on function core.staff_signed_in(uuid, timestamptz) to fastgo_app;

grant create on schema core to fastgo_staff_auth;
alter function core.role_needs_approval(text, text) owner to fastgo_staff_auth;
alter function core.staff_first_setup() owner to fastgo_staff_auth;
alter function core.staff_actor(text) owner to fastgo_staff_auth;
alter function core.staff_snapshot(uuid) owner to fastgo_staff_auth;
alter function core.staff_audit(uuid, text, uuid, jsonb) owner to fastgo_staff_auth;
alter function core.staff_drop_unsent_invitation(uuid) owner to fastgo_staff_auth;
alter function core.staff_send_invitation(uuid, text, timestamptz, timestamptz) owner to fastgo_staff_auth;
alter function core.staff_live_invitation(text, timestamptz) owner to fastgo_staff_auth;
alter function core.create_staff_user(text, text, text, text, text, timestamptz, timestamptz) owner to fastgo_staff_auth;
alter function core.update_staff_user(uuid, text, text, boolean, text, timestamptz, timestamptz) owner to fastgo_staff_auth;
alter function core.resend_staff_invitation(uuid, text, timestamptz, timestamptz) owner to fastgo_staff_auth;
alter function core.approve_role_change(uuid, text, timestamptz, timestamptz) owner to fastgo_staff_auth;
alter function core.staff_user_rows(uuid, text[], text[], timestamptz, uuid, integer) owner to fastgo_staff_auth;
alter function core.staff_invitation_open(text, timestamptz) owner to fastgo_staff_auth;
alter function core.staff_invitation_secret(text, bytea, timestamptz) owner to fastgo_staff_auth;
alter function core.accept_staff_invitation(text, text, bytea, bigint, timestamptz) owner to fastgo_staff_auth;
alter function core.staff_signed_in(uuid, timestamptz) owner to fastgo_staff_auth;

-- ---- hr in the second-factor definers of 0013: line for line, but the role (create or replace keeps the owner and the grants) -------------
select set_config('role', 'fastgo_staff_auth', true);
create or replace function core.staff_totp_secret(p_account uuid) returns table (secret_enc bytea, locked boolean)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select t.secret_enc, (t.locked_at is not null) from core.staff_totp t join core.accounts a on a.id = t.account_id
   where t.account_id = p_account and a.status = 'active'
     and a.role in ('agent', 'operations', 'logistics', 'customer_service', 'accountant', 'management', 'admin', 'cashier', 'hr')
$$;

create or replace function core.staff_totp_enrol(p_account uuid, p_secret_enc bytea, p_by uuid) returns void
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_by is null then
    if exists (select 1 from core.staff_totp t join core.accounts a on a.id = t.account_id where a.role = 'admin' and a.status = 'active') then
      raise exception 'an enrolled admin must do it: pass --by' using errcode = 'insufficient_privilege';
    end if;
  else
    if p_by is not distinct from p_account then
      raise exception 'a second admin must do it: not the account itself' using errcode = 'insufficient_privilege';
    end if;
    perform 1 from core.staff_totp t join core.accounts a on a.id = t.account_id where a.id = p_by and a.role = 'admin' and a.status = 'active';
    if not found then raise exception 'only an active, enrolled admin may enrol' using errcode = 'insufficient_privilege'; end if;
  end if;
  perform 1 from core.accounts a
   where a.id = p_account and a.status = 'active'
     and a.role in ('agent', 'operations', 'logistics', 'customer_service', 'accountant', 'management', 'admin', 'cashier', 'hr');
  if not found then raise exception 'not an active staff account' using errcode = 'no_data_found'; end if;
  if exists (select 1 from core.staff_totp t where t.account_id = p_account) then
    raise exception 'already enrolled: reset it first' using errcode = 'unique_violation';
  end if;
  insert into core.staff_totp (account_id, secret_enc) values (p_account, p_secret_enc);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (p_by, case when p_by is null then null else 'admin' end, 'staff.totp.enrolled', 'account', p_account::text,
            jsonb_build_object('via', 'operator', 'first_setup', p_by is null));
end $$;
select set_config('role', 'fastgo_migrator', true);
revoke create on schema core from fastgo_staff_auth;
