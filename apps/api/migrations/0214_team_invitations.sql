-- SEC2 (PRO-01, R101, R102, EX12): a person joins a company only by their own yes. An invitation is a row of its own: it makes no account and
-- holds no phone number. The person proves the phone with a code on the join page, chooses a password, and only then the account is made.
--
-- * One live invitation per company and phone. It ends when it is accepted (the row goes), canceled (the row stays without the person's data
--   until its date, so that a repeated call answers the same), past its date (the worker deletes it), or when the last member of the company
--   closes their account.
-- * The writers belong to fastgo_account_writer, as those of 0076, with the same lock order: the company's team lock first.
-- * The invitations of 0076 that nobody ever used become rows here and their accounts are erased as core.remove_member does.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_account_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_account_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table core.team_invitations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references core.companies (id),
  name text,
  phone_e164 text,
  email text,
  role text not null constraint team_invitations_role check (role in ('admin', 'user')),
  invited_by uuid references core.accounts (id),
  locale text not null constraint team_invitations_locale check (locale in ('fr', 'ar', 'en')),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  canceled_at timestamptz,
  constraint team_invitations_lifetime check (expires_at > created_at),
  constraint team_invitations_person check (
    case when canceled_at is null then name is not null and phone_e164 is not null
         else name is null and phone_e164 is null and email is null end)
);
create unique index team_invitations_live on core.team_invitations (company_id, phone_e164) where canceled_at is null;
create index team_invitations_phone on core.team_invitations (phone_e164) where canceled_at is null;
create index team_invitations_expires_at on core.team_invitations (expires_at);
create index team_invitations_invited_by on core.team_invitations (invited_by);
alter table core.team_invitations enable row level security;
alter table core.team_invitations force row level security;
revoke all on core.team_invitations from public;
grant select, insert, delete on core.team_invitations to fastgo_account_writer;
grant update (name, phone_e164, email, role, canceled_at) on core.team_invitations to fastgo_account_writer;
create policy account_writer_invitations on core.team_invitations for all to fastgo_account_writer using (true) with check (true);
-- The worker deletes the rows past their date, and reads nothing of the person.
grant select (id, expires_at), delete on core.team_invitations to fastgo_worker;
create policy worker_expired_select on core.team_invitations for select to fastgo_worker using (expires_at <= now());
create policy worker_expired_delete on core.team_invitations for delete to fastgo_worker using (expires_at <= now());

-- The account of a person who accepted: the phone is proved, the password chosen, the terms accepted.
grant insert (password_hash) on core.accounts to fastgo_account_writer;
create policy team_writer_join on core.accounts for insert to fastgo_account_writer
  with check (kind = 'merchant' and role = 'merchant' and status = 'active' and google_sub is null
              and password_hash is not null and phone_verified_at is not null and terms_accepted_at is not null);

-- The old writer made an account at once: nothing calls it any more.
drop function core.invite_member(text, text, text, text, timestamptz);

grant create on schema core to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

-- The live invitations of the caller's company, oldest first (one of them when p_id is given).
create function core.company_team_invitations(p_id uuid, p_at timestamptz)
  returns table (id uuid, name text, phone text, email text, role text, created_at timestamptz, expires_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(false);
begin
  return query
    select i.id, i.name, i.phone_e164, i.email, i.role, i.created_at, i.expires_at
      from core.team_invitations i
     where i.company_id = v_company and i.canceled_at is null and i.expires_at > p_at and (p_id is null or i.id = p_id)
     order by i.created_at, i.id;
end $$;

-- A person removed from THIS company comes back at once with the role given (0076). Any other phone gets an invitation, whether or not it has
-- an account: the answer does not tell. The two refusals are about what the admin's own list shows: a current member (unique_violation,
-- phoneTaken) and a live invitation (55000, alreadyInvited).
create function core.invite_member(p_name text, p_phone text, p_email text, p_role text, p_at timestamptz, p_expires timestamptz)
  returns table (id uuid, invited boolean)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
  v_account uuid;
  v_removed timestamptz;
  v_id uuid;
begin
  if p_phone is null or p_name is null or p_role is null or p_at is null or p_expires is null then
    raise exception 'name, phone, role and times are required' using errcode = 'null_value_not_allowed';
  end if;
  select a.id, m.removed_at into v_account, v_removed
    from core.accounts a join core.company_members m on m.account_id = a.id
   where a.phone_e164 = p_phone and a.status = 'active' and a.role = 'merchant' and m.company_id = v_company;
  if found and v_removed is null then
    raise exception 'already a member' using errcode = 'unique_violation';
  end if;
  delete from core.team_invitations i
   where i.company_id = v_company and i.phone_e164 = p_phone and i.canceled_at is null
     and (i.expires_at <= p_at or v_account is not null);
  if v_account is not null then
    update core.company_members m set removed_at = null, "role" = p_role where m.company_id = v_company and m.account_id = v_account;
    return query select v_account, false;
    return;
  end if;
  if exists (select 1 from core.team_invitations i
              where i.company_id = v_company and i.phone_e164 = p_phone and i.canceled_at is null) then
    raise exception 'already invited' using errcode = '55000', hint = 'alreadyInvited';
  end if;
  insert into core.team_invitations (company_id, name, phone_e164, email, role, invited_by, locale, created_at, expires_at)
    select v_company, p_name, p_phone, p_email, p_role, a.id, a.locale, p_at, p_expires
      from core.accounts a where a.id = core.app_user_id()
    returning team_invitations.id into v_id;
  return query select v_id, true;
end $$;

-- False when the caller's company has no such live invitation.
create function core.set_team_invitation_role(p_id uuid, p_role text, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
begin
  update core.team_invitations i set "role" = p_role
   where i.id = p_id and i.company_id = v_company and i.canceled_at is null and i.expires_at > p_at;
  return found;
end $$;

-- 'canceled' by this call, 'already' canceled, or NULL when the company has no such invitation. The person's data goes at once, also from the
-- stored answer of the invite (RV-18); an SMS not yet sent finds no invitation.
create function core.cancel_team_invitation(p_id uuid, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid := core.team_actor(true);
  v_canceled timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select i.canceled_at into v_canceled from core.team_invitations i where i.id = p_id and i.company_id = v_company for update;
  if not found then return null; end if;
  if v_canceled is not null then return 'already'; end if;
  update core.team_invitations set name = null, phone_e164 = null, email = null, canceled_at = p_at where id = p_id;
  delete from core.idempotency_keys where account_id = v_company::text and body ->> 'account_id' = p_id::text;
  return 'canceled';
end $$;

-- What the join page shows. The API calls it only for a phone just proved by its code.
create function core.phone_team_invitations(p_phone text, p_at timestamptz)
  returns table (id uuid, company_name text, role text, expires_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select i.id, c.legal_name, i.role, i.expires_at
    from core.team_invitations i join core.companies c on c.id = i.company_id
   where i.phone_e164 = p_phone and i.canceled_at is null and i.expires_at > p_at and c.status = 'active'
   order by i.created_at, i.id
$$;

-- The account of the person inside the company, or NULL (nothing written) when the invitation is not live for this phone. A phone that got an
-- account meanwhile raises unique_violation (R101). The e-mail was typed by the admin, not proved: when another account has it, it is left out.
create function core.accept_team_invitation(p_id uuid, p_phone text, p_hash text, p_locale text, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_company uuid;
  v_account uuid;
  v_constraint text;
  i core.team_invitations;
begin
  if p_phone is null or p_hash is null or p_at is null then
    raise exception 'phone, password and time are required' using errcode = 'null_value_not_allowed';
  end if;
  select t.company_id into v_company from core.team_invitations t where t.id = p_id and t.phone_e164 = p_phone;
  if not found then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('team:' || v_company::text, 0));
  -- read again under the lock: canceled, accepted or the company closed meanwhile
  select t.* into i from core.team_invitations t join core.companies c on c.id = t.company_id
   where t.id = p_id and t.phone_e164 = p_phone and t.canceled_at is null and t.expires_at > p_at and c.status = 'active' for update of t;
  if not found then return null; end if;
  begin
    insert into core.accounts (kind, role, full_name, phone_e164, email, password_hash, locale, phone_verified_at, terms_accepted_at)
      values ('merchant', 'merchant', i.name, p_phone, i.email, p_hash, p_locale, p_at, p_at) returning id into v_account;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if i.email is null or v_constraint is distinct from 'accounts_email_key' then raise; end if;
    insert into core.accounts (kind, role, full_name, phone_e164, password_hash, locale, phone_verified_at, terms_accepted_at)
      values ('merchant', 'merchant', i.name, p_phone, p_hash, p_locale, p_at, p_at) returning id into v_account;
  end;
  insert into core.company_members (company_id, account_id, role, created_at) values (v_company, v_account, i.role, p_at);
  delete from core.team_invitations where id = p_id;
  return v_account;
end $$;

-- R105, EX12: when the last active member of a company closes their account, the company's live invitations end in the same transaction, as if
-- canceled: nobody is left to answer for them, and accepting one would make a company with members and no admin. core.close_account holds the
-- team lock before the account row, so an acceptance running at the same time comes wholly before the close (which then answers lastAdmin when
-- no admin joined) or after it (and finds no invitation).
create function core.end_company_invitations() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_setting text := coalesce(current_setting('app.company_id', true), '');
  v_company uuid;
begin
  for v_company in
    select gone.company_id from core.company_members gone
     where gone.account_id = new.id
       and not exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                        where m.company_id = gone.company_id and m.removed_at is null and a.status <> 'closed')
     order by gone.company_id
  loop
    -- the stored answers of the invites hold the same data (RV-18); their policy goes by the company of the setting (0076)
    perform set_config('app.company_id', v_company::text, true);
    delete from core.idempotency_keys k using core.team_invitations i
     where k.account_id = v_company::text and i.company_id = v_company and i.canceled_at is null and k.body ->> 'account_id' = i.id::text;
    -- the line a cancellation leaves (team.repo.ts), one per invitation: its id and the company, nothing of the person
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      select core.app_user_id(), core.app_role(), 'team.member_removed', 'teamInvitation', i.id::text, jsonb_build_object('company_id', v_company)
        from core.team_invitations i where i.company_id = v_company and i.canceled_at is null order by i.created_at, i.id;
    update core.team_invitations set name = null, phone_e164 = null, email = null, canceled_at = new.closed_at
     where company_id = v_company and canceled_at is null;
  end loop;
  perform set_config('app.company_id', v_setting, true);
  return null;
end $$;

-- The invitation SMS, read by the worker when it sends: nothing for one that is no longer live.
create function core.sms_team_invitation_payload(p_id uuid, p_at timestamptz) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('phone', i.phone_e164, 'locale', i.locale, 'company_name', c.legal_name)
    from core.team_invitations i join core.companies c on c.id = i.company_id
   where i.id = p_id and i.canceled_at is null and i.expires_at > p_at and c.status = 'active'
$$;

revoke execute on function core.company_team_invitations(uuid, timestamptz) from public;
revoke execute on function core.invite_member(text, text, text, text, timestamptz, timestamptz) from public;
revoke execute on function core.set_team_invitation_role(uuid, text, timestamptz) from public;
revoke execute on function core.cancel_team_invitation(uuid, timestamptz) from public;
revoke execute on function core.phone_team_invitations(text, timestamptz) from public;
revoke execute on function core.accept_team_invitation(uuid, text, text, text, timestamptz) from public;
revoke execute on function core.sms_team_invitation_payload(uuid, timestamptz) from public;
revoke execute on function core.end_company_invitations() from public;
-- The migrator creates the trigger; a trigger function needs no right of the login that fires it.
grant execute on function core.end_company_invitations() to fastgo_migrator;
grant execute on function core.company_team_invitations(uuid, timestamptz) to fastgo_app;
grant execute on function core.invite_member(text, text, text, text, timestamptz, timestamptz) to fastgo_app;
grant execute on function core.set_team_invitation_role(uuid, text, timestamptz) to fastgo_app;
grant execute on function core.cancel_team_invitation(uuid, timestamptz) to fastgo_app;
grant execute on function core.phone_team_invitations(text, timestamptz) to fastgo_app;
grant execute on function core.accept_team_invitation(uuid, text, text, text, timestamptz) to fastgo_app;
grant execute on function core.sms_team_invitation_payload(uuid, timestamptz) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_writer;

create trigger accounts_end_invitations after update of status on core.accounts
  for each row when (old.status <> 'closed' and new.status = 'closed') execute function core.end_company_invitations();

-- ---- the invitations made before ----------------------------------------------------------------------------------------------------------
-- The audit line of the invite says which accounts it made: staff also make merchant accounts nobody has used yet (0095), and those stay.
-- An account also stays when no other active admin would be left in its company: a company keeps an admin (EX12).
create temporary table old_team_invites (account_id uuid primary key, invited_by uuid) on commit drop;
alter table gestion.audit_events no force row level security;
insert into old_team_invites
  select distinct on (e.entity_id) e.entity_id::uuid, e.actor_id from gestion.audit_events e
   where e.action = 'team.member_invited' and e.entity = 'account' and e.entity_id is not null
   order by e.entity_id, e.at desc;
alter table gestion.audit_events force row level security;
grant select on old_team_invites to fastgo_account_writer;

select set_config('role', 'fastgo_account_writer', true);
do $$
declare
  r record;
  v_at timestamptz := now();
begin
  for r in
    select a.id, a.full_name, a.phone_e164, a.email, a.locale, m.company_id, m.role,
           (select b.id from core.accounts b where b.id = o.invited_by) as invited_by
      from old_team_invites o
      join core.accounts a on a.id = o.account_id
      join core.company_members m on m.account_id = a.id
     where m.removed_at is null and a.status = 'active' and a.role = 'merchant' and a.phone_e164 is not null
       and a.password_hash is null and a.google_sub is null and a.phone_verified_at is null
     order by m.company_id, a.id
  loop
    -- read at each turn: of several admins never used, the last one stays
    continue when not exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                               where m.company_id = r.company_id and m.account_id <> r.id and m.role = 'admin'
                                 and m.removed_at is null and a.status = 'active');
    -- the policies of 0076 go by the company of the setting
    perform set_config('app.company_id', r.company_id::text, true);
    delete from core.outbox where topic = 'sms.code' and processed_at is null and payload ->> 'phone' = r.phone_e164;
    delete from core.idempotency_keys where account_id = r.company_id::text and body ->> 'account_id' = r.id::text;
    insert into core.team_invitations (company_id, name, phone_e164, email, role, invited_by, locale, created_at, expires_at)
      values (r.company_id, coalesce(r.full_name, ''), r.phone_e164, r.email, r.role, r.invited_by, r.locale, v_at, v_at + interval '7 days');
    update core.company_members set removed_at = v_at where company_id = r.company_id and account_id = r.id;
    update core.accounts
       set full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null,
           status = 'closed', closed_at = v_at, sessions_valid_from = v_at, updated_at = v_at
     where id = r.id;
  end loop;
  perform set_config('app.company_id', '', true);
end $$;
select set_config('role', 'none', true);
