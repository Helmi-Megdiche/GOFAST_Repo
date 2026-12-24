-- XA11 (GES-06, DR36, screen A26): HR files, leave and clocking, and the `staff_document` kind of the library.
--
-- * Three tables in `gestion`; the app login has no right on them (RV-21). The definers belong to fastgo_account_writer (it reads every
--   account since 0095 and writes the audit log), and each checks the STORED role (RV-19): Direction and RH read, RH writes, nobody else
--   (DR36, admin and operations included).
-- * Data minimisation: no phone, identity number, bank details, address or salary. A file is never deleted; a shift is removed softly.
-- * Every write that depends on another row of the person locks the file FOR UPDATE first.
-- * The audit log is never erased and admin reads it (R805): ids and names of changed fields only, never a value.
-- * PROVISIONAL (cahier silent): the fields, one file per account, the same name and first day refused, no leave balance, whole minutes,
--   24 hours at most for a shift, a night shift counted on the Tunis day it starts.

do $$
declare
  v_role text;
begin
  foreach v_role in array array['fastgo_account_writer', 'fastgo_order_writer', 'fastgo_account_eraser', 'fastgo_invoice_writer'] loop
    if not pg_has_role(current_user, v_role, 'SET') then
      raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', v_role;
    end if;
  end loop;
end $$;

-- ---- the tables -------------------------------------------------------------------------------------------------------------------------------
create table gestion.staff_files (
  id uuid primary key default gen_random_uuid(),
  -- trimmed, single spaces (the API writes it so)
  full_name text not null constraint staff_files_name check (full_name = btrim(full_name) and char_length(full_name) between 1 and 120),
  account_id uuid constraint staff_files_account unique references core.accounts (id),
  job text constraint staff_files_job check (job = btrim(job) and char_length(job) between 1 and 80),
  status text not null constraint staff_files_status check (status in ('employee', 'independent')),
  hired_on date not null,
  -- the last day
  left_on date constraint staff_files_left check (left_on >= hired_on),
  created_at timestamptz not null
);
-- A call sent twice makes no second file, and a file is never deleted. Made after `staff_files_account`: the account is judged first.
create unique index staff_files_same on gestion.staff_files (lower(full_name), hired_on);

create table gestion.staff_leaves (
  id uuid primary key default gen_random_uuid(),
  staff_file_id uuid not null references gestion.staff_files (id),
  kind text not null constraint staff_leaves_kind check (kind in ('paid', 'sick', 'unpaid', 'other')),
  first_day date not null,
  last_day date not null,
  note text constraint staff_leaves_note check (char_length(note) between 1 and 500),
  status text not null default 'requested'
    constraint staff_leaves_status check (status in ('requested', 'approved', 'refused', 'canceled')),
  created_at timestamptz not null,
  created_by uuid not null references core.accounts (id),
  decided_at timestamptz,
  decided_by uuid references core.accounts (id),
  constraint staff_leaves_days check (last_day >= first_day and last_day - first_day < 366),
  constraint staff_leaves_decision check ((status = 'requested') = (decided_at is null) and (decided_at is null) = (decided_by is null))
);
create index staff_leaves_person on gestion.staff_leaves (staff_file_id, first_day);
create index staff_leaves_newest on gestion.staff_leaves (first_day desc, id);

create table gestion.staff_shifts (
  id uuid primary key default gen_random_uuid(),
  staff_file_id uuid not null references gestion.staff_files (id),
  started_at timestamptz not null constraint staff_shifts_start_minute check (date_trunc('minute', started_at, 'UTC') = started_at),
  -- NULL: still at work
  ended_at timestamptz constraint staff_shifts_end_minute check (date_trunc('minute', ended_at, 'UTC') = ended_at),
  work_day date not null generated always as ((started_at at time zone 'Africa/Tunis')::date) stored,
  created_at timestamptz not null,
  created_by uuid not null references core.accounts (id),
  removed_at timestamptz,
  removed_by uuid references core.accounts (id),
  constraint staff_shifts_length check (ended_at > started_at and ended_at - started_at <= interval '24 hours'),
  constraint staff_shifts_removal check ((removed_at is null) = (removed_by is null))
);
create index staff_shifts_person on gestion.staff_shifts (staff_file_id, work_day) where removed_at is null;
create index staff_shifts_day on gestion.staff_shifts (work_day) where removed_at is null;
create index staff_shifts_newest on gestion.staff_shifts (started_at desc, id) where removed_at is null;

-- ---- the rights -------------------------------------------------------------------------------------------------------------------------------
alter table gestion.staff_files enable row level security;
alter table gestion.staff_files force row level security;
alter table gestion.staff_leaves enable row level security;
alter table gestion.staff_leaves force row level security;
alter table gestion.staff_shifts enable row level security;
alter table gestion.staff_shifts force row level security;
revoke all on gestion.staff_files, gestion.staff_leaves, gestion.staff_shifts from public;

grant select on gestion.staff_files, gestion.staff_leaves, gestion.staff_shifts to fastgo_account_writer;
grant insert (full_name, account_id, job, status, hired_on, created_at),
      update (full_name, account_id, job, status, hired_on, left_on) on gestion.staff_files to fastgo_account_writer;
grant insert (staff_file_id, kind, first_day, last_day, note, created_at, created_by),
      update (status, decided_at, decided_by) on gestion.staff_leaves to fastgo_account_writer;
grant insert (staff_file_id, started_at, ended_at, created_at, created_by),
      update (ended_at, removed_at, removed_by) on gestion.staff_shifts to fastgo_account_writer;

create policy account_writer_select on gestion.staff_files for select to fastgo_account_writer using (true);
create policy account_writer_insert on gestion.staff_files for insert to fastgo_account_writer with check (core.actor_has('hr'));
create policy account_writer_update on gestion.staff_files for update to fastgo_account_writer using (true) with check (core.actor_has('hr'));
create policy account_writer_select on gestion.staff_leaves for select to fastgo_account_writer using (true);
create policy account_writer_insert on gestion.staff_leaves for insert to fastgo_account_writer with check (core.actor_has('hr'));
create policy account_writer_update on gestion.staff_leaves for update to fastgo_account_writer using (true) with check (core.actor_has('hr'));
create policy account_writer_select on gestion.staff_shifts for select to fastgo_account_writer using (true);
create policy account_writer_insert on gestion.staff_shifts for insert to fastgo_account_writer with check (core.actor_has('hr'));
create policy account_writer_update on gestion.staff_shifts for update to fastgo_account_writer using (true) with check (core.actor_has('hr'));

-- The library names the person a document is about.
grant select (id, full_name) on gestion.staff_files to fastgo_order_writer;
create policy order_writer_select on gestion.staff_files for select to fastgo_order_writer using (true);

-- ---- the definers -----------------------------------------------------------------------------------------------------------------------------
-- A refusal says its field and its reason in the hint (`field:reason`); the code says the answer: 22007 a bad value (400), 22023 a rule
-- (422), 55000 the state (409).
grant create on schema gestion to fastgo_account_writer;
select set_config('role', 'fastgo_account_writer', true);

-- DR36, by the STORED role (RV-19): Direction and RH read, RH writes.
create function gestion.staff_file_actor(p_write boolean) returns text
  language plpgsql stable set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
begin
  select a.role into v_role from core.accounts a where a.id = core.app_user_id() and a.status = 'active';
  if v_role is null or not (v_role = 'hr' or (v_role = 'management' and p_write is false)) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  return v_role;
end $$;

create function gestion.staff_audit(p_role text, p_action text, p_entity_id text, p_details jsonb) returns void
  language sql volatile set search_path = pg_catalog, core, pg_temp as $$
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (core.app_user_id(), p_role, p_action, 'staffFile', p_entity_id, p_details)
$$;

-- The files by name, or one (p_id). `present`: not left before today in Africa/Tunis. The first page of the list (no p_id, no cursor) is
-- written in the audit log, with neither the search nor the filter.
create function gestion.staff_file_rows(p_id uuid, p_q text, p_present boolean, p_after_name text, p_after_id uuid, p_limit integer,
  p_at timestamptz)
  returns table (id uuid, full_name text, account jsonb, job text, status text, hired_on text, left_on text, present boolean)
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_today date := (p_at at time zone 'Africa/Tunis')::date;
  v_role text := gestion.staff_file_actor(false);
begin
  if p_at is null or p_limit is null then
    raise exception 'p_limit and p_at are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_id is null and p_after_id is null then
    perform gestion.staff_audit(v_role, 'staffFiles.read', 'all', '{}'::jsonb);
  end if;
  return query
    select f.id, f.full_name,
           case when a.id is not null then jsonb_build_object('id', a.id, 'name', coalesce(a.full_name, ''), 'role', a.role) end,
           f.job, f.status, to_char(f.hired_on, 'YYYY-MM-DD'), to_char(f.left_on, 'YYYY-MM-DD'), k.present
      from gestion.staff_files f
      left join core.accounts a on a.id = f.account_id
     cross join lateral (select coalesce(f.left_on >= v_today, true)) k(present)
     where (p_id is null or f.id = p_id)
       and (p_q is null or position(lower(p_q) in lower(f.full_name)) > 0)
       and (p_present is null or k.present = p_present)
       and (p_after_id is null or (f.full_name, f.id) > (p_after_name, p_after_id))
     order by f.full_name, f.id
     limit p_limit;
end $$;

-- One file, read: written in the audit log.
create function gestion.read_staff_file(p_id uuid, p_at timestamptz)
  returns table (id uuid, full_name text, account jsonb, job text, status text, hired_on text, left_on text, present boolean)
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_role text := gestion.staff_file_actor(false);
begin
  if not exists (select 1 from gestion.staff_files f where f.id = p_id) then
    raise exception 'file not found' using errcode = 'no_data_found';
  end if;
  perform gestion.staff_audit(v_role, 'staffFile.read', p_id::text, '{}'::jsonb);
  return query select * from gestion.staff_file_rows(p_id, null, null, null, null, 1, p_at);
end $$;

create function gestion.staff_leaves_requested() returns integer
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform gestion.staff_file_actor(false);
  return (select count(*)::integer from gestion.staff_leaves l where l.status = 'requested');
end $$;

-- What the form of a file can be linked to: active staff and drivers without one. Names and roles only.
create function gestion.staff_file_accounts(p_q text) returns table (id uuid, name text, role text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
begin
  perform gestion.staff_file_actor(true);
  if p_q is null or char_length(p_q) < 2 then return; end if;
  return query
    select a.id, a.full_name, a.role from core.accounts a
     where a.status = 'active'
       and a.role in ('management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'cashier', 'admin', 'hr', 'driver')
       and position(lower(p_q) in lower(a.full_name)) > 0
       and not exists (select 1 from gestion.staff_files f where f.account_id = a.id)
     order by a.full_name, a.id
     limit 10;
end $$;

-- Opens a file (p_id NULL) or changes the fields present in p_changes. The same values again write nothing.
create function gestion.save_staff_file(p_id uuid, p_changes jsonb, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := gestion.staff_file_actor(true);
  v_old gestion.staff_files;
  v_new gestion.staff_files;
  v_fields jsonb;
  v_first date;
  v_last date;
  v_constraint text;
begin
  if p_changes is null or p_at is null then
    raise exception 'the changes and the time are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_id is not null then
    select * into v_old from gestion.staff_files f where f.id = p_id for update;
    if not found then raise exception 'file not found' using errcode = 'no_data_found'; end if;
  end if;
  v_new := v_old;
  if p_changes ? 'full_name' then v_new.full_name := p_changes ->> 'full_name'; end if;
  if p_changes ? 'account_id' then v_new.account_id := (p_changes ->> 'account_id')::uuid; end if;
  if p_changes ? 'job' then v_new.job := p_changes ->> 'job'; end if;
  if p_changes ? 'status' then v_new.status := p_changes ->> 'status'; end if;
  if p_changes ? 'hired_on' then v_new.hired_on := (p_changes ->> 'hired_on')::date; end if;
  if p_changes ? 'left_on' then v_new.left_on := (p_changes ->> 'left_on')::date; end if;
  if p_id is not null and v_new is not distinct from v_old then return p_id; end if;
  if v_new.left_on < v_new.hired_on then
    -- said on the date that was sent
    raise exception 'left before hired' using errcode = '22007',
      hint = case when p_changes ? 'left_on' then 'left_on:invalid' else 'hired_on:invalid' end;
  end if;
  -- RV-20: the account is locked, so it does not close while the file takes it.
  if v_new.account_id is not null and v_new.account_id is distinct from v_old.account_id then
    perform 1 from core.accounts a
      where a.id = v_new.account_id and a.status = 'active'
        and a.role in ('management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'cashier', 'admin', 'hr', 'driver')
      for share;
    if not found then raise exception 'account not found' using errcode = '22023', hint = 'account_id:accountNotFound'; end if;
  end if;
  -- the leaves waiting or approved, and the shifts not removed, stay inside the employment
  if p_id is not null and (v_new.hired_on, v_new.left_on) is distinct from (v_old.hired_on, v_old.left_on) then
    select min(x.first), max(x.last) into v_first, v_last from (
      select l.first_day as first, l.last_day as last from gestion.staff_leaves l
       where l.staff_file_id = p_id and l.status in ('requested', 'approved')
      union all
      select s.work_day, s.work_day from gestion.staff_shifts s where s.staff_file_id = p_id and s.removed_at is null) x;
    if v_first < v_new.hired_on then
      raise exception 'entries before' using errcode = '55000', hint = 'hired_on:entriesOutside';
    end if;
    if v_last > v_new.left_on then
      raise exception 'entries after' using errcode = '55000', hint = 'left_on:entriesOutside';
    end if;
  end if;

  begin
    if p_id is null then
      insert into gestion.staff_files (full_name, account_id, job, status, hired_on, created_at)
        values (v_new.full_name, v_new.account_id, v_new.job, v_new.status, v_new.hired_on, p_at)
        returning id into v_new.id;
    else
      update gestion.staff_files set full_name = v_new.full_name, account_id = v_new.account_id, job = v_new.job, status = v_new.status,
             hired_on = v_new.hired_on, left_on = v_new.left_on
       where id = p_id;
    end if;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'staff_files_account' then
      raise exception 'the account has a file' using errcode = '55000', hint = 'account_id:accountHasFile';
    end if;
    raise exception 'the same file' using errcode = '55000', hint = 'full_name:sameFile';
  end;

  if p_id is null then
    perform gestion.staff_audit(v_role, 'staffFile.created', v_new.id::text, '{}'::jsonb);
  else
    select jsonb_agg(n.key order by n.key) into v_fields
      from jsonb_each(to_jsonb(v_new)) n join jsonb_each(to_jsonb(v_old)) o on o.key = n.key
     where n.value is distinct from o.value;
    perform gestion.staff_audit(v_role, 'staffFile.changed', p_id::text, jsonb_build_object('fields', v_fields));
  end if;
  return v_new.id;
end $$;

-- ---- leave
-- The latest first day first, then id. The first page of the list (no p_only, no cursor) is written in the audit log.
create function gestion.staff_leave_rows(p_only uuid, p_file uuid, p_statuses text[], p_after_day date, p_after_id uuid, p_limit integer)
  returns table (id uuid, staff jsonb, kind text, first_day text, last_day text, days integer, note text, status text, created_at text,
                 decided_at text, decided_by jsonb)
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_role text := gestion.staff_file_actor(false);
begin
  if p_limit is null then raise exception 'p_limit is required' using errcode = 'null_value_not_allowed'; end if;
  if p_only is null and p_after_id is null then
    perform gestion.staff_audit(v_role, 'staffLeaves.read', coalesce(p_file::text, 'all'), jsonb_build_object('staff_file_id', p_file));
  end if;
  return query
    select l.id, jsonb_build_object('id', f.id, 'name', f.full_name), l.kind, to_char(l.first_day, 'YYYY-MM-DD'),
           to_char(l.last_day, 'YYYY-MM-DD'), l.last_day - l.first_day + 1, l.note, l.status,
           to_char(l.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           to_char(l.decided_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           case when l.decided_by is not null then jsonb_build_object('id', a.id, 'name', a.full_name) end
      from gestion.staff_leaves l
      join gestion.staff_files f on f.id = l.staff_file_id
      left join core.accounts a on a.id = l.decided_by
     where (p_only is null or l.id = p_only)
       and (p_file is null or l.staff_file_id = p_file)
       and (p_statuses is null or l.status = any (p_statuses))
       and (p_after_id is null or l.first_day < p_after_day or (l.first_day = p_after_day and l.id > p_after_id))
     order by l.first_day desc, l.id
     limit p_limit;
end $$;

create function gestion.add_staff_leave(p_file uuid, p_kind text, p_first date, p_last date, p_note text, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := gestion.staff_file_actor(true);
  v_file gestion.staff_files;
  v_id uuid;
begin
  if num_nulls(p_file, p_kind, p_first, p_last, p_at) > 0 then
    raise exception 'file, kind, days and time are required' using errcode = 'null_value_not_allowed';
  end if;
  select * into v_file from gestion.staff_files f where f.id = p_file for update;
  if not found then raise exception 'file not found' using errcode = '22023', hint = 'staff_file_id:staffNotFound'; end if;
  if p_first < v_file.hired_on then
    raise exception 'before' using errcode = '22023', hint = 'first_day:outsideEmployment';
  end if;
  if p_last > v_file.left_on then
    raise exception 'after' using errcode = '22023', hint = 'last_day:outsideEmployment';
  end if;
  if exists (select 1 from gestion.staff_leaves l where l.staff_file_id = p_file and l.status in ('requested', 'approved')
              and l.first_day <= p_last and l.last_day >= p_first) then
    raise exception 'overlap' using errcode = '55000', hint = 'first_day:leaveOverlap';
  end if;
  insert into gestion.staff_leaves (staff_file_id, kind, first_day, last_day, note, created_at, created_by)
    values (p_file, p_kind, p_first, p_last, p_note, p_at, core.app_user_id()) returning id into v_id;
  perform gestion.staff_audit(v_role, 'staffLeave.added', p_file::text, jsonb_build_object('leave_id', v_id));
  return v_id;
end $$;

-- requested -> approved, refused or canceled; approved -> canceled. The status it has already writes nothing.
create function gestion.decide_staff_leave(p_id uuid, p_status text, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := gestion.staff_file_actor(true);
  v_file uuid;
  v_status text;
begin
  if p_status is null or p_status not in ('approved', 'refused', 'canceled') or p_at is null then
    raise exception 'a decision and the time are required' using errcode = 'invalid_parameter_value';
  end if;
  select l.staff_file_id into v_file from gestion.staff_leaves l where l.id = p_id;
  if not found then raise exception 'leave not found' using errcode = 'no_data_found'; end if;
  perform 1 from gestion.staff_files f where f.id = v_file for update;
  -- a new statement: the leave as it is once the file is locked
  select l.status into v_status from gestion.staff_leaves l where l.id = p_id;
  if v_status = p_status then return; end if;
  if not (v_status = 'requested' or (v_status = 'approved' and p_status = 'canceled')) then
    raise exception 'already decided' using errcode = '55000', hint = 'status:alreadyDecided';
  end if;
  update gestion.staff_leaves set status = p_status, decided_at = p_at, decided_by = core.app_user_id() where id = p_id;
  -- without the outcome or the kind
  perform gestion.staff_audit(v_role, 'staffLeave.decided', v_file::text, jsonb_build_object('leave_id', p_id));
end $$;

-- ---- clocking
-- The live shifts by work day, the latest start first; p_open keeps those with no end (true) or those ended (false).
-- The first page of the list is written in the audit log.
create function gestion.staff_shift_rows(p_only uuid, p_from date, p_to date, p_file uuid, p_after_at timestamptz, p_after_id uuid,
  p_limit integer, p_open boolean)
  returns table (id uuid, staff jsonb, work_day text, started_at text, ended_at text, minutes integer)
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_role text := gestion.staff_file_actor(false);
begin
  if p_limit is null or (p_only is null and num_nulls(p_from, p_to) > 0) then
    raise exception 'the period and p_limit are required' using errcode = 'null_value_not_allowed';
  end if;
  if p_only is null and p_after_id is null then
    perform gestion.staff_audit(v_role, 'staffShifts.read', coalesce(p_file::text, 'all'),
      jsonb_build_object('staff_file_id', p_file, 'from', p_from, 'to', p_to));
  end if;
  return query
    select s.id, jsonb_build_object('id', f.id, 'name', f.full_name), to_char(s.work_day, 'YYYY-MM-DD'),
           to_char(s.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           to_char(s.ended_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
           (extract(epoch from s.ended_at - s.started_at) / 60)::integer
      from gestion.staff_shifts s
      join gestion.staff_files f on f.id = s.staff_file_id
     where s.removed_at is null
       and (p_only is null or s.id = p_only)
       and (p_only is not null or s.work_day between p_from and p_to)
       and (p_file is null or s.staff_file_id = p_file)
       and (p_open is null or (s.ended_at is null) = p_open)
       and (p_after_id is null or s.started_at < p_after_at or (s.started_at = p_after_at and s.id > p_after_id))
     order by s.started_at desc, s.id
     limit p_limit;
end $$;

-- The hours of each person: the closed live shifts by work day. XA12 reads pay from the same rule.
create function gestion.staff_hours(p_from date, p_to date) returns table (staff jsonb, minutes integer, days integer, open integer)
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_role text := gestion.staff_file_actor(false);
begin
  if num_nulls(p_from, p_to) > 0 then raise exception 'the period is required' using errcode = 'null_value_not_allowed'; end if;
  perform gestion.staff_audit(v_role, 'staffHours.read', 'all', jsonb_build_object('from', p_from, 'to', p_to));
  return query
    select jsonb_build_object('id', f.id, 'name', f.full_name),
           coalesce(sum(extract(epoch from s.ended_at - s.started_at)) / 60, 0)::integer,
           (count(distinct s.work_day) filter (where s.ended_at is not null))::integer,
           (count(*) filter (where s.ended_at is null))::integer
      from gestion.staff_shifts s
      join gestion.staff_files f on f.id = s.staff_file_id
     where s.removed_at is null and s.work_day between p_from and p_to
     group by f.id
     order by f.full_name, f.id;
end $$;

-- What a shift may be, once the file is locked: not in the future, 24 hours at most, no time shared with another (an open one has no end).
create function gestion.check_staff_shift(p_file uuid, p_except uuid, p_start timestamptz, p_end timestamptz, p_at timestamptz,
  p_overlap_field text) returns void
  language plpgsql stable set search_path = pg_catalog, core, pg_temp as $$
begin
  if p_start > p_at then raise exception 'future' using errcode = '22023', hint = 'started_at:future'; end if;
  if p_end > p_at then raise exception 'future' using errcode = '22023', hint = 'ended_at:future'; end if;
  if p_end <= p_start then raise exception 'end before start' using errcode = '22007', hint = 'ended_at:invalid'; end if;
  if p_end - p_start > interval '24 hours' then raise exception 'too long' using errcode = '22023', hint = 'ended_at:tooLong'; end if;
  if exists (select 1 from gestion.staff_shifts s
              where s.staff_file_id = p_file and s.removed_at is null and s.id is distinct from p_except
                and s.started_at < coalesce(p_end, 'infinity') and coalesce(s.ended_at, 'infinity') > p_start) then
    raise exception 'overlap' using errcode = '55000', hint = p_overlap_field || ':shiftOverlap';
  end if;
end $$;

create function gestion.add_staff_shift(p_file uuid, p_start timestamptz, p_end timestamptz, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := gestion.staff_file_actor(true);
  v_file gestion.staff_files;
  v_day date := (p_start at time zone 'Africa/Tunis')::date;
  v_id uuid;
begin
  if num_nulls(p_file, p_start, p_at) > 0 then
    raise exception 'file, start and time are required' using errcode = 'null_value_not_allowed';
  end if;
  select * into v_file from gestion.staff_files f where f.id = p_file for update;
  if not found then raise exception 'file not found' using errcode = '22023', hint = 'staff_file_id:staffNotFound'; end if;
  if v_day < v_file.hired_on or v_day > v_file.left_on then
    raise exception 'outside' using errcode = '22023', hint = 'started_at:outsideEmployment';
  end if;
  perform gestion.check_staff_shift(p_file, null, p_start, p_end, p_at, 'started_at');
  insert into gestion.staff_shifts (staff_file_id, started_at, ended_at, created_at, created_by)
    values (p_file, p_start, p_end, p_at, core.app_user_id()) returning id into v_id;
  perform gestion.staff_audit(v_role, 'staffShift.added', p_file::text, jsonb_build_object('shift_id', v_id));
  return v_id;
end $$;

-- Only the end of an open shift. The end it has already writes nothing.
create function gestion.end_staff_shift(p_id uuid, p_end timestamptz, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := gestion.staff_file_actor(true);
  v_file uuid;
  v_shift gestion.staff_shifts;
begin
  if num_nulls(p_end, p_at) > 0 then raise exception 'end and time are required' using errcode = 'null_value_not_allowed'; end if;
  select s.staff_file_id into v_file from gestion.staff_shifts s where s.id = p_id;
  perform 1 from gestion.staff_files f where f.id = v_file for update;
  select * into v_shift from gestion.staff_shifts s where s.id = p_id and s.removed_at is null;
  if not found then raise exception 'shift not found' using errcode = 'no_data_found'; end if;
  if v_shift.ended_at = p_end then return; end if;
  if v_shift.ended_at is not null then
    raise exception 'already ended' using errcode = '55000', hint = 'ended_at:alreadyEnded';
  end if;
  perform gestion.check_staff_shift(v_file, p_id, v_shift.started_at, p_end, p_at, 'ended_at');
  update gestion.staff_shifts set ended_at = p_end where id = p_id;
  perform gestion.staff_audit(v_role, 'staffShift.ended', v_file::text, jsonb_build_object('shift_id', p_id));
end $$;

-- Soft: the row stays, so that pay can always be explained. Sent again: nothing is written.
create function gestion.remove_staff_shift(p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := gestion.staff_file_actor(true);
  v_file uuid;
  v_rows integer;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select s.staff_file_id into v_file from gestion.staff_shifts s where s.id = p_id;
  if not found then raise exception 'shift not found' using errcode = 'no_data_found'; end if;
  perform 1 from gestion.staff_files f where f.id = v_file for update;
  update gestion.staff_shifts set removed_at = p_at, removed_by = core.app_user_id() where id = p_id and removed_at is null;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then return; end if;
  perform gestion.staff_audit(v_role, 'staffShift.removed', v_file::text, jsonb_build_object('shift_id', p_id));
end $$;

revoke execute on function gestion.staff_file_actor(boolean), gestion.staff_audit(text, text, text, jsonb),
  gestion.check_staff_shift(uuid, uuid, timestamptz, timestamptz, timestamptz, text),
  gestion.staff_file_rows(uuid, text, boolean, text, uuid, integer, timestamptz), gestion.read_staff_file(uuid, timestamptz),
  gestion.staff_leaves_requested(), gestion.staff_file_accounts(text), gestion.save_staff_file(uuid, jsonb, timestamptz),
  gestion.staff_leave_rows(uuid, uuid, text[], date, uuid, integer), gestion.add_staff_leave(uuid, text, date, date, text, timestamptz),
  gestion.decide_staff_leave(uuid, text, timestamptz),
  gestion.staff_shift_rows(uuid, date, date, uuid, timestamptz, uuid, integer, boolean), gestion.staff_hours(date, date),
  gestion.add_staff_shift(uuid, timestamptz, timestamptz, timestamptz), gestion.end_staff_shift(uuid, timestamptz, timestamptz),
  gestion.remove_staff_shift(uuid, timestamptz) from public;
grant execute on function
  gestion.staff_file_rows(uuid, text, boolean, text, uuid, integer, timestamptz), gestion.read_staff_file(uuid, timestamptz),
  gestion.staff_leaves_requested(), gestion.staff_file_accounts(text), gestion.save_staff_file(uuid, jsonb, timestamptz),
  gestion.staff_leave_rows(uuid, uuid, text[], date, uuid, integer), gestion.add_staff_leave(uuid, text, date, date, text, timestamptz),
  gestion.decide_staff_leave(uuid, text, timestamptz),
  gestion.staff_shift_rows(uuid, date, date, uuid, timestamptz, uuid, integer, boolean), gestion.staff_hours(date, date),
  gestion.add_staff_shift(uuid, timestamptz, timestamptz, timestamptz), gestion.end_staff_shift(uuid, timestamptz, timestamptz),
  gestion.remove_staff_shift(uuid, timestamptz) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_account_writer;

-- ---- the library: the kind `staff_document`, linked to an HR file ------------------------------------------------------------------------------
alter table core.documents add column staff_file_id uuid references gestion.staff_files (id),
  drop constraint documents_kind, drop constraint documents_link, drop constraint documents_expiry;
alter table core.documents add constraint documents_kind
  check (kind in ('order_document', 'customer_document', 'contract', 'driver_document', 'vehicle_document', 'expense_receipt',
                  'staff_document'));
alter table core.documents add constraint documents_link
  check (num_nonnulls(order_id, company_id, account_id, driver_id, vehicle_id, expense_id, staff_file_id) = 1 and case kind
    when 'order_document' then order_id is not null
    when 'customer_document' then company_id is not null or account_id is not null
    when 'contract' then company_id is not null
    when 'vehicle_document' then vehicle_id is not null
    when 'expense_receipt' then expense_id is not null
    when 'staff_document' then staff_file_id is not null
    else driver_id is not null end);
alter table core.documents add constraint documents_expiry
  check (expires_on is null or kind in ('contract', 'driver_document', 'vehicle_document', 'staff_document'));
create index documents_staff on core.documents (staff_file_id) where staff_file_id is not null;
grant select (staff_file_id), insert (staff_file_id) on core.documents to fastgo_order_writer;

-- ---- its retention: one setting like the others (NULL = nothing is erased) -------------------------------------------------------------
alter table core.pricing_settings
  add column document_staff_months integer,
  add constraint pricing_settings_document_staff_months check (document_staff_months is null or document_staff_months between 1 and 1200);
grant select (document_staff_months), update (document_staff_months) on core.pricing_settings to fastgo_invoice_writer;
grant select (document_staff_months) on core.pricing_settings to fastgo_order_writer, fastgo_account_eraser;

-- 0133, line for line, with the new setting.
create or replace function gestion.setting_rule(p_setting text) returns table (unit text, nullable boolean, minimum bigint, maximum bigint)
  language sql immutable set search_path = pg_catalog as $$
  select r.unit, r.nullable, r.minimum, r.maximum
    from (values
      ('cash_ceiling_b2b_millimes',   'millimes', false, 0::bigint, 9007199254740991::bigint),
      ('cash_ceiling_b2c_millimes',   'millimes', false, 0,  9007199254740991),
      ('cash_warn_percent',           'percent',  false, 1,  100),
      ('cash_handover_cutoff_hour',   'hour',     false, 0,  23),
      ('cash_answer_hours',           'hours',    false, 1,  720),
      ('auto_confirm_max_millimes',   'millimes', false, 0,  9007199254740991),
      ('auto_confirm_refusals_count', 'count',    true,  1,  1000),
      ('auto_confirm_refusals_days',  'days',     false, 1,  365),
      ('mission_offer_seconds',       'seconds',  true,  1,  86400),
      ('mission_refusals_alert',      'count',    true,  1,  1000),
      ('driver_presence_seconds',     'seconds',  false, 1,  86400),
      ('proof_distance_alert_m',      'meters',   true,  1,  100000),
      ('driver_alerts_escalate_count', 'count',   true,  1,  1000),
      ('driver_alerts_window_hours',  'hours',    true,  1,  8760),
      ('promise_express_hours',       'hours',    false, 1,  720),
      ('promise_standard_days',       'days',     false, 1,  30),
      ('confirm_alert_express_minutes',  'minutes', false, 1,  10080),
      ('confirm_alert_standard_minutes', 'minutes', false, 1,  10080),
      ('cancel_fee_millimes',         'millimes', false, 0,  100000000),
      ('retry_fee_millimes',          'millimes', false, 0,  100000000),
      ('return_fee_millimes',         'millimes', false, 0,  100000000),
      ('travel_fee_millimes',         'millimes', false, 0,  100000000),
      ('auto_dispatch_lead_minutes',  'minutes',  true,  0,  1440),
      ('document_order_months',       'months',   true,  1,  1200),
      ('document_customer_months',    'months',   true,  1,  1200),
      ('document_contract_months',    'months',   true,  1,  1200),
      ('document_driver_months',      'months',   true,  1,  1200),
      ('document_vehicle_months',     'months',   true,  1,  1200),
      ('document_staff_months',       'months',   true,  1,  1200),
      ('night_surcharge_millimes',    'millimes', false, 1,  100000000),
      ('night_ceiling_millimes',      'millimes', false, 1,  100000000),
      ('night_start_hour',            'hour',     false, 0,  23),
      ('night_end_hour',              'hour',     false, 0,  23),
      ('rain_surcharge_millimes',     'millimes', false, 1,  100000000),
      ('rain_ceiling_millimes',       'millimes', false, 1,  100000000),
      ('demand_surcharge_millimes',   'millimes', false, 1,  100000000),
      ('demand_ceiling_millimes',     'millimes', false, 1,  100000000),
      ('credit_limit_millimes',       'millimes', false, 0,  9007199254740991)
    ) r(setting, unit, nullable, minimum, maximum)
   where r.setting = p_setting
$$;

alter table gestion.setting_changes drop constraint setting_changes_setting;
alter table gestion.setting_changes add constraint setting_changes_setting check (setting in (
  'cash_ceiling_b2b_millimes', 'cash_ceiling_b2c_millimes', 'cash_warn_percent', 'cash_handover_cutoff_hour', 'cash_answer_hours', 'auto_confirm_max_millimes',
  'auto_confirm_refusals_count', 'auto_confirm_refusals_days',
  'mission_offer_seconds', 'mission_refusals_alert', 'driver_presence_seconds', 'proof_distance_alert_m', 'driver_alerts_escalate_count',
  'driver_alerts_window_hours', 'promise_express_hours', 'promise_standard_days', 'confirm_alert_express_minutes',
  'confirm_alert_standard_minutes', 'cancel_fee_millimes', 'retry_fee_millimes', 'return_fee_millimes', 'travel_fee_millimes', 'auto_dispatch_lead_minutes',
  'document_order_months', 'document_customer_months', 'document_contract_months', 'document_driver_months', 'document_vehicle_months',
  'document_staff_months',
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

-- ---- who reads, adds and removes (packages/domain documents.ts), the bodies of 0149 -------------------------------------------------------
create or replace function core.document_readers(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind
    when 'invoice' then array['management', 'operations', 'customer_service', 'accountant', 'admin']
    when 'credit_note' then array['management', 'operations', 'customer_service', 'accountant', 'admin']
    when 'delivery_proof' then array['operations', 'agent', 'customer_service', 'admin']
    when 'application_paper' then array['management', 'operations', 'logistics', 'admin']
    when 'order_document' then array['operations', 'agent', 'logistics', 'customer_service', 'admin']
    when 'customer_document' then array['management', 'operations', 'agent', 'customer_service', 'accountant', 'admin']
    when 'contract' then array['management', 'operations', 'accountant', 'admin']
    when 'driver_document' then array['management', 'operations', 'logistics', 'admin', 'hr']
    when 'vehicle_document' then array['management', 'operations', 'logistics', 'admin']
    when 'expense_receipt' then array['management', 'operations', 'logistics', 'accountant', 'admin']
    when 'staff_document' then array['management', 'hr']
    else array[]::text[] end
$$;
create or replace function core.document_adders(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind
    when 'order_document' then array['agent', 'logistics', 'customer_service', 'admin']
    when 'customer_document' then array['agent', 'customer_service', 'accountant', 'admin']
    when 'contract' then array['accountant', 'admin']
    when 'driver_document' then array['logistics', 'admin', 'hr']
    when 'vehicle_document' then array['logistics', 'admin']
    when 'expense_receipt' then array['logistics', 'accountant', 'admin']
    when 'staff_document' then array['hr']
    else array[]::text[] end
$$;
-- The adders who remove any upload of the kind; the others remove their own.
create or replace function core.document_managers(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind when 'driver_document' then array['admin', 'hr'] when 'staff_document' then array['hr'] else array['admin'] end
$$;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- The bodies of 0149: a staff document is linked to its HR file.
create or replace function core.document_uploads(p_kinds text[], p_q text, p_match_kinds text[], p_link_type text, p_link_id uuid,
  p_after_at timestamptz, p_after_id uuid, p_limit integer, p_only uuid default null)
  returns table (source text, id uuid, kind text, name text, content_type text, link_type text, link_id uuid, label text,
                 added_at timestamptz, keep_months integer, expires_on date, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan set jit = off as $$
#variable_conflict use_column
begin
  return query
    select 'upload'::text, d.id, d.kind, f.file_name, f.mime_type, l.type, l.id, l.label, d.created_at,
           case d.kind when 'order_document' then s.document_order_months when 'customer_document' then s.document_customer_months
                       when 'contract' then s.document_contract_months when 'driver_document' then s.document_driver_months
                       when 'vehicle_document' then s.document_vehicle_months
                       when 'staff_document' then s.document_staff_months
                       -- an accounting piece (R105): as an invoice, no setting
                       when 'expense_receipt' then 120 end,
           d.expires_on,
           (me.role = any (core.document_managers(d.kind))
             or (d.created_by = me.id and me.role = any (core.document_adders(d.kind))))
             -- nobody removes the receipt of a closed month
             and not coalesce(x.spent_on <= gestion.fleet_books_through(), false)
      from (select a.id, a.role from core.accounts a where a.id = core.app_user_id() and a.status = 'active') me
     cross join core.pricing_settings s
      join core.documents d on d.removed_at is null and me.role = any (core.document_readers(d.kind))
      join core.files f on f.id = d.file_id and f.scanned_at is not null
      left join core.orders o on o.id = d.order_id
      left join core.companies c on c.id = d.company_id
      left join core.accounts p on p.id = coalesce(d.account_id, d.driver_id)
      left join core.vehicles v on v.id = d.vehicle_id
      left join core.accounts w on w.id = v.driver_id
      left join gestion.fleet_expenses x on x.id = d.expense_id
      left join core.vehicles xv on xv.id = x.vehicle_id
      left join gestion.staff_files h on h.id = d.staff_file_id
     cross join lateral (select case when d.order_id is not null then 'order' when d.driver_id is not null then 'driver'
                                     when d.vehicle_id is not null then 'vehicle'
                                     when d.expense_id is not null then 'expense'
                                     when d.staff_file_id is not null then 'staff' else 'customer' end,
                                coalesce(d.order_id, d.company_id, d.account_id, d.driver_id, d.vehicle_id, d.expense_id, d.staff_file_id),
                                -- an expense first: vehicle_label of no vehicle is '', not NULL
                                case when d.expense_id is not null then core.expense_label(x.spent_on, xv.plate, x.supplier)
                                     else coalesce(o.tracking_number, c.legal_name, p.full_name, h.full_name,
                                                   core.vehicle_label(v.plate, v.name, w.full_name), '') end) l(type, id, label)
     where (p_only is null or d.id = p_only)
       -- the receipts of a removed expense are neither listed nor opened
       and x.removed_at is null
       and (p_link_id is null
            or (p_link_type = 'order' and d.order_id = p_link_id)
            or (p_link_type = 'driver' and d.driver_id = p_link_id)
            or (p_link_type = 'vehicle' and d.vehicle_id = p_link_id)
            or (p_link_type = 'expense' and d.expense_id = p_link_id)
            or (p_link_type = 'staff' and d.staff_file_id = p_link_id)
            or (p_link_type = 'customer' and (d.company_id = p_link_id or d.account_id = p_link_id)))
       and (p_after_id is null or (d.created_at, d.id) < (p_after_at, p_after_id))
       and core.document_matches(d.kind, f.file_name, l.label, p_kinds, p_q, p_match_kinds)
     order by d.created_at desc, d.id desc
     limit p_limit;
end $$;

create or replace function core.create_document(p_kind text, p_link uuid, p_expires date, p_key text, p_mime text, p_size integer, p_sha text,
  p_name text, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_file uuid := gen_random_uuid();
  v_order uuid;
  v_company uuid;
  v_account uuid;
  v_driver uuid;
  v_vehicle uuid;
  v_expense uuid;
  v_staff uuid;
  v_id uuid;
begin
  if p_kind is null or p_link is null or p_at is null then
    raise exception 'kind, link and time are required' using errcode = 'null_value_not_allowed';
  end if;
  if (p_key is null) <> (p_mime is null) or (p_key is null) <> (p_size is null) or (p_key is null) <> (p_sha is null)
     or (p_key is null) <> (p_name is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from core.accounts a
    where a.id = v_actor and a.status = 'active' and a.role = any (core.document_adders(p_kind)) for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_kind = 'order_document' then
    select o.id into v_order from core.orders o where o.id = p_link;
  elsif p_kind in ('customer_document', 'contract') then
    -- a contract: an active merchant company only; a closed company keeps the documents of a customer
    select c.id into v_company from core.companies c where c.id = p_link and (p_kind = 'customer_document' or c.status = 'active');
    if v_company is null and p_kind = 'customer_document' then
      select a.id into v_account from core.accounts a
       where a.id = p_link and a.kind = 'customer' and a.role = 'individual' and a.status = 'active' for share;
    end if;
  elsif p_kind = 'vehicle_document' then
    select v.id into v_vehicle from core.vehicles v where v.id = p_link;
  elsif p_kind = 'expense_receipt' then
    -- locked: nothing is added to an expense being removed (RV-20). A closed month takes a receipt too.
    select e.id into v_expense from gestion.fleet_expenses e where e.id = p_link and e.removed_at is null for share;
  elsif p_kind = 'staff_document' then
    -- a file is never deleted: nothing to lock
    select h.id into v_staff from gestion.staff_files h where h.id = p_link;
  else
    select a.id into v_driver from core.accounts a where a.id = p_link and a.role = 'driver' and a.status = 'active' for share;
  end if;
  if num_nonnulls(v_order, v_company, v_account, v_driver, v_vehicle, v_expense, v_staff) = 0 then
    raise exception 'nothing to link to' using errcode = '22023', hint = 'linkNotFound';
  end if;
  if p_key is null then return null; end if;
  if p_key !~ '^document/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'wrong key' using errcode = 'invalid_parameter_value';
  end if;
  insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at, file_name)
    values (v_file, p_key, p_mime, p_size, p_sha, p_at, p_at, p_name);
  insert into core.documents (id, kind, order_id, company_id, account_id, driver_id, vehicle_id, expense_id, staff_file_id, file_id,
                              expires_on, created_by, created_at)
    values (gen_random_uuid(), p_kind, v_order, v_company, v_account, v_driver, v_vehicle, v_expense, v_staff, v_file, p_expires, v_actor,
            p_at) returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'document.added', 'document', v_id::text,
            jsonb_build_object('kind', p_kind, 'link_id', p_link));
  return v_id;
end $$;

create or replace function core.document_links(p_kind text, p_q text) returns table (id uuid, label text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_q text := lower(p_q);
  -- a local number (8 digits) or E.164, spaces allowed
  v_phone text := case when replace(p_q, ' ', '') ~ '^[0-9]{8}$' then '+216' || replace(p_q, ' ', '') else replace(p_q, ' ', '') end;
begin
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                  and a.role = any (core.document_adders(p_kind))) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if v_q is null or char_length(v_q) < 2 then return; end if;
  if p_kind = 'order_document' then
    return query select o.id, o.tracking_number from core.orders o
      where starts_with(lower(o.tracking_number), v_q) order by o.tracking_number limit 10;
  elsif p_kind in ('customer_document', 'contract') then
    return query
      select r.id, r.label from (
        select c.id, c.legal_name as label from core.companies c
         where (p_kind = 'customer_document' or c.status = 'active')
           and (position(v_q in lower(c.legal_name)) > 0
                or exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                            where m.company_id = c.id and m.removed_at is null and a.phone_e164 = v_phone))
        union all
        select a.id, coalesce(a.full_name, '') from core.accounts a
         where p_kind = 'customer_document' and a.kind = 'customer' and a.role = 'individual' and a.status = 'active'
           and (position(v_q in lower(coalesce(a.full_name, ''))) > 0 or a.phone_e164 = v_phone)) r
       order by r.label, r.id limit 10;
  elsif p_kind = 'vehicle_document' then
    -- a plate is found with or without its spaces
    return query select v.id, core.vehicle_label(v.plate, v.name, a.full_name)
      from core.vehicles v left join core.accounts a on a.id = v.driver_id
     where position(v_q in lower(core.vehicle_label(v.plate, v.name, a.full_name))) > 0
        or (core.plate_key(v_q) <> '' and position(core.plate_key(v_q) in core.plate_key(v.plate)) > 0)
     order by v.retired_at nulls first, 2, v.id limit 10;
  elsif p_kind = 'expense_receipt' then
    return query select e.id, core.expense_label(e.spent_on, v.plate, e.supplier)
      from gestion.fleet_expenses e left join core.vehicles v on v.id = e.vehicle_id
     where e.removed_at is null
       and (position(v_q in lower(coalesce(e.supplier, ''))) > 0
            or position(v_q in lower(coalesce(v.plate, ''))) > 0
            or (core.plate_key(v_q) <> '' and position(core.plate_key(v_q) in core.plate_key(v.plate)) > 0)
            or position(v_q in lower(coalesce(v.name, ''))) > 0
            or to_char(e.spent_on, 'YYYY-MM-DD') = v_q)
     order by e.spent_on desc, e.id desc limit 10;
  elsif p_kind = 'staff_document' then
    -- people with or without an account, those who left too
    return query select h.id, h.full_name from gestion.staff_files h
      where position(v_q in lower(h.full_name)) > 0 order by h.full_name, h.id limit 10;
  else
    return query select a.id, a.full_name from core.accounts a
      where a.role = 'driver' and a.status = 'active' and position(v_q in lower(a.full_name)) > 0
      order by a.full_name, a.id limit 10;
  end if;
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

grant create on schema core to fastgo_account_eraser;
select set_config('role', 'fastgo_account_eraser', true);

-- The body of 0149, with the period of the staff documents.
create or replace function core.expire_documents(p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_id uuid;
  v_done integer := 0;
begin
  if p_limit is null or p_limit < 1 then
    raise exception 'p_limit must be at least 1' using errcode = 'invalid_parameter_value';
  end if;
  for v_id in
    select d.id
      from core.documents d
     cross join core.pricing_settings s
     cross join lateral (select case d.kind
                           when 'order_document' then s.document_order_months when 'customer_document' then s.document_customer_months
                           when 'contract' then s.document_contract_months when 'driver_document' then s.document_driver_months
                           when 'vehicle_document' then s.document_vehicle_months
                           when 'staff_document' then s.document_staff_months end) k(months)
     -- an expense receipt is an accounting piece (R105): no period erases it
     where k.months is not null and d.kind <> 'expense_receipt'
       -- greatest() ignores the NULL of a document with no expiry date
       and greatest(d.created_at, (d.expires_on + 1)::timestamp at time zone 'Africa/Tunis') + make_interval(months => k.months) < now()
     order by d.created_at, d.id limit p_limit
       for update of d skip locked
  loop
    perform core.erase_document(v_id);
    v_done := v_done + 1;
  end loop;
  return v_done;
end $$;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_eraser;
