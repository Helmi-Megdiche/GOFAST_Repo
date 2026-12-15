-- GH-234 (FIN-06, R304, R701-R705, C3): the driver's cash sessions. Decisions: the plan on #234 (issue body, comments of 14 and 15 Dec 2026),
-- approved by Helmi on 15 Dec 2026. Every value the cahier does not give is marked `PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026)`.
-- Numbered 0033: main's highest is 0032; the lead renumbers it when the PR opens (rule of 14 Dec: above the highest on main), as 0028 was.
--
-- Parts, in order: rights and settings (part 1: this block), the definers and their ownership (part 2, below the line "part 2").
--
-- RV-21: the app login (and the worker) get SELECT under RLS on the four tables and NO write; every write is a SECURITY DEFINER function owned by
--   the NOLOGIN role fastgo_cash_writer (pattern of 0031's claim writer). The writer has column grants and `with check (true)` policies.
-- RV-23: every CHECK says what NULL does (the step columns are `is not null` flags, never compared with `=`).
-- RV-15: ONE reader of what a mission collects (core.mission_cash_lines) and ONE builder of the answer (gestion.cash_session_json).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- settings (PROVISIONAL, admin-editable later) --------------------------------------------------------------------------------
-- The B2C ceiling is sourced (500 DT, GOFAST 6 Nov 2026, CASH_CEILING_B2C_MILLIMES); the warning level and the cutoff hour are
-- PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026). A test compares the defaults with packages/domain.
alter table core.pricing_settings
  add column cash_ceiling_b2c_millimes bigint not null default 500000,
  add column cash_warn_percent integer not null default 80,
  add column cash_handover_cutoff_hour integer not null default 18,
  add constraint pricing_settings_cash_ceiling_b2c_millimes check (cash_ceiling_b2c_millimes >= 0),
  add constraint pricing_settings_cash_warn_percent check (cash_warn_percent between 1 and 100),
  add constraint pricing_settings_cash_handover_cutoff_hour check (cash_handover_cutoff_hour between 0 and 23);

-- ---- gestion.cash_sessions ------------------------------------------------------------------------------------------------------
-- One row per handover. A driver has at most one `open` session (the unique index): collections go to it; once it is `declared`, the next
-- collection opens a new one. The expected total is never stored: it is the sum of the entries (R705), except `expected_at_count_millimes`,
-- the sum the cashier's count was compared with (frozen at the count, the entries of a declared session never change anyway).
create table gestion.cash_sessions (
  id uuid primary key default gen_random_uuid(),
  driver_id uuid not null references core.accounts (id),
  status text not null,
  opened_at timestamptz not null,
  declared_millimes bigint,
  declared_at timestamptz,
  counted_millimes bigint,
  expected_at_count_millimes bigint,
  counted_at timestamptz,
  counted_by uuid references core.accounts (id),
  count_reason text,
  driver_confirmed_at timestamptz,
  driver_agreed boolean,
  driver_reason text,
  escalated_by uuid references core.accounts (id),
  escalated_at timestamptz,
  escalation_reason text,
  resolved_decision text,
  resolved_by uuid references core.accounts (id),
  resolved_at timestamptz,
  resolution_reason text,
  closed_at timestamptz,
  constraint cash_sessions_status check (status in ('open', 'declared', 'counted', 'gapPending', 'escalated', 'closed')),
  constraint cash_sessions_declared_millimes check (declared_millimes >= 0),
  constraint cash_sessions_counted_millimes check (counted_millimes >= 0 and expected_at_count_millimes >= 0),
  constraint cash_sessions_resolved_decision check (resolved_decision in ('justified', 'unjustified')),
  -- RV-23: a step is its columns all set or all NULL. The count_reason is optional (no gap), so it is not in the group.
  constraint cash_sessions_declared_pair check ((declared_millimes is null) = (declared_at is null)),
  constraint cash_sessions_count_group check (num_nonnulls(counted_millimes, expected_at_count_millimes, counted_at, counted_by) in (0, 4)),
  constraint cash_sessions_confirm_pair check ((driver_confirmed_at is null) = (driver_agreed is null)),
  constraint cash_sessions_escalation_group check (num_nonnulls(escalated_by, escalated_at, escalation_reason) in (0, 3)),
  constraint cash_sessions_resolution_group check (num_nonnulls(resolved_decision, resolved_by, resolved_at, resolution_reason) in (0, 4)),
  -- A reason is never blank (btrim). A NULL reason passes here on purpose: whether one is needed is said by the two checks below.
  constraint cash_sessions_reasons_not_blank check (
    (count_reason is null or btrim(count_reason) <> '') and (driver_reason is null or btrim(driver_reason) <> '')
    and (escalation_reason is null or btrim(escalation_reason) <> '') and (resolution_reason is null or btrim(resolution_reason) <> '')),
  -- R703: a count that differs from the expected amount carries the cashier's reason. counted_millimes NULL (not counted yet) passes; the
  -- group above makes expected_at_count_millimes non-NULL whenever counted_millimes is.
  constraint cash_sessions_gap_reason check (counted_millimes is null or counted_millimes = expected_at_count_millimes or count_reason is not null),
  -- R702: a driver who disagrees says why. driver_agreed NULL (no answer) and true pass.
  constraint cash_sessions_driver_reason check (driver_agreed is distinct from false or driver_reason is not null),
  -- R705, CC2 (the net behind the service's check): who counted neither escalates nor resolves. NULL counter passes (not counted yet);
  -- IS DISTINCT FROM treats a NULL resolver as someone else.
  constraint cash_sessions_other_resolver check (
    counted_by is null or (counted_by is distinct from resolved_by and counted_by is distinct from escalated_by)),
  -- What each status holds. d = declared, c = counted, f = answered, e = escalated, r = resolved, z = closed. All are IS NOT NULL tests (never
  -- NULL); an unknown status is false. `closed` is reached by the driver's answer (agreed, gap 0, no resolution) or by a resolution.
  constraint cash_sessions_status_columns check (
    (count_reason is null or counted_millimes is not null)
    and (driver_reason is null or driver_confirmed_at is not null)
    and case status
      when 'open' then not (declared_millimes is not null or counted_millimes is not null or driver_confirmed_at is not null
                            or escalated_by is not null or resolved_by is not null or closed_at is not null)
      when 'declared' then declared_millimes is not null and not (counted_millimes is not null or driver_confirmed_at is not null
                            or escalated_by is not null or resolved_by is not null or closed_at is not null)
      when 'counted' then declared_millimes is not null and counted_millimes is not null and not (driver_confirmed_at is not null
                            or escalated_by is not null or resolved_by is not null or closed_at is not null)
      when 'gapPending' then declared_millimes is not null and counted_millimes is not null and driver_confirmed_at is not null
                            and not (escalated_by is not null or resolved_by is not null or closed_at is not null)
      when 'escalated' then declared_millimes is not null and counted_millimes is not null and driver_confirmed_at is not null
                            and escalated_by is not null and not (resolved_by is not null or closed_at is not null)
      when 'closed' then declared_millimes is not null and counted_millimes is not null and driver_confirmed_at is not null
                            and closed_at is not null
                            and (escalated_by is null or resolved_by is not null)
                            and (resolved_by is not null or (driver_agreed is true and counted_millimes = expected_at_count_millimes))
      else false end)
);
create unique index cash_sessions_one_open on gestion.cash_sessions (driver_id) where status = 'open';
create index cash_sessions_driver on gestion.cash_sessions (driver_id, opened_at desc);
create index cash_sessions_status on gestion.cash_sessions (status, opened_at desc);

-- ---- gestion.cash_entries: what the driver collected, append-only -----------------------------------------------------------------
create table gestion.cash_entries (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references gestion.cash_sessions (id),
  driver_id uuid not null references core.accounts (id),
  mission_id uuid not null references core.missions (id),
  order_id uuid not null references core.orders (id),
  parcel_id uuid references core.parcels (id),
  segment text not null,
  kind text not null,
  expected_millimes bigint not null,
  collected_millimes bigint not null,
  reason text,
  collected_at timestamptz not null,
  constraint cash_entries_segment check (segment in ('b2b', 'b2c')),
  constraint cash_entries_kind check (kind in ('freight', 'cod')),
  -- A COD entry is for one parcel, a freight entry for the whole order. Both sides are never NULL.
  constraint cash_entries_kind_parcel check ((kind = 'cod') = (parcel_id is not null)),
  constraint cash_entries_expected check (expected_millimes > 0),
  constraint cash_entries_collected check (collected_millimes >= 0),
  constraint cash_entries_reason_not_blank check (reason is null or btrim(reason) <> ''),
  -- A collected amount that differs from the expected one carries a reason (a NULL reason does not pass).
  constraint cash_entries_gap_reason check (collected_millimes = expected_millimes or (reason is not null and btrim(reason) <> ''))
);
-- R607: the freight once per ORDER and a COD once per PARCEL, whatever the mission (two missions of one order never record them twice).
create unique index cash_entries_one_freight on gestion.cash_entries (order_id) where kind = 'freight';
create unique index cash_entries_one_cod on gestion.cash_entries (parcel_id) where kind = 'cod';
create index cash_entries_session on gestion.cash_entries (session_id);

-- Same wording as audit_events_immutable (0003). Fires for the superuser too.
create function gestion.cash_append_only() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception '% is append-only (% refused)', tg_table_name, tg_op using errcode = 'insufficient_privilege';
end $$;
create trigger cash_entries_no_change before update or delete on gestion.cash_entries
  for each row execute function gestion.cash_append_only();
create trigger cash_entries_no_truncate before truncate on gestion.cash_entries
  for each statement execute function gestion.cash_append_only();

-- An entry goes to an `open` session of the SAME driver (the net behind the definer; FOR SHARE so a handover in flight waits for it).
create function gestion.cash_entries_guard() returns trigger
  language plpgsql set search_path = pg_catalog, gestion as $$
declare
  v record;
begin
  select s.status, s.driver_id into v from gestion.cash_sessions s where s.id = new.session_id for share;
  if not found or v.status <> 'open' or v.driver_id <> new.driver_id then
    raise exception 'cash entry: the session is not an open session of this driver' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger cash_entries_guard before insert on gestion.cash_entries
  for each row execute function gestion.cash_entries_guard();

-- ---- gestion.cash_receipts: two per answered count (R702, T27), append-only ----------------------------------------------------------
-- PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026): `RC-` + at least 6 digits from a sequence. NOT legal numbering (gaps are fine).
-- Like core.ticket_ref (0031): lpad alone would cut a long number, the case keeps every digit.
create sequence gestion.cash_receipt_seq;
create function gestion.cash_receipt_number(n bigint) returns text
  language sql immutable set search_path = pg_catalog as $$
  select 'RC-' || case when n < 100000 then lpad(n::text, 6, '0') else n::text end
$$;
revoke execute on function gestion.cash_receipt_number(bigint) from public;
create table gestion.cash_receipts (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references gestion.cash_sessions (id),
  party text not null,
  number text not null default gestion.cash_receipt_number(nextval('gestion.cash_receipt_seq')) unique,
  issued_at timestamptz not null,
  constraint cash_receipts_party check (party in ('driver', 'cashier')),
  constraint cash_receipts_number_format check (number ~ '^RC-[0-9]{6,}$'),
  constraint cash_receipts_one_per_party unique (session_id, party)
);
create trigger cash_receipts_no_change before update or delete on gestion.cash_receipts
  for each row execute function gestion.cash_append_only();
create trigger cash_receipts_no_truncate before truncate on gestion.cash_receipts
  for each statement execute function gestion.cash_append_only();

-- ---- gestion.staff_alerts: what staff must see (read by C4 / lane G; written by the definers only) ---------------------------------
-- The kinds are those of C3; the later migrations that write the alerts of R303, R403, R404 and R407 extend the list.
create table gestion.staff_alerts (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  rule text not null,
  recipient_role text not null,
  driver_id uuid references core.accounts (id),
  entity text not null,
  entity_id text,
  details jsonb not null default '{}',
  dedupe_key text not null unique,
  created_at timestamptz not null,
  constraint staff_alerts_kind check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashCollectionGap', 'cashEscalated')),
  constraint staff_alerts_rule check (btrim(rule) <> ''),
  constraint staff_alerts_recipient check (btrim(recipient_role) <> '')
);
create index staff_alerts_recipient on gestion.staff_alerts (recipient_role, created_at desc);

-- ---- RV-21: the app reads under RLS, writes nothing -----------------------------------------------------------------------------
select core.protect('gestion.cash_sessions', 'select', false);
select core.protect('gestion.cash_entries', 'select', false);
select core.protect('gestion.cash_receipts', 'select', false);
select core.protect('gestion.staff_alerts', 'select', false);

-- DR27: the staff who read cash (no admin, no agent, no customer service); a driver reads their own. The rows of a session follow the session.
create policy cash_sessions_select on gestion.cash_sessions for select to fastgo_app
  using (driver_id = core.app_user_id() or core.staff_reads_cash());
create policy cash_entries_select on gestion.cash_entries for select to fastgo_app
  using (exists (select 1 from gestion.cash_sessions s where s.id = session_id));
create policy cash_receipts_select on gestion.cash_receipts for select to fastgo_app
  using (exists (select 1 from gestion.cash_sessions s where s.id = session_id));
-- An alert is read by the role it is addressed to (NULL role: nothing).
create policy staff_alerts_select on gestion.staff_alerts for select to fastgo_app
  using (recipient_role = core.app_role());

-- ---- fastgo_cash_writer: what the definers need ---------------------------------------------------------------------------------
grant usage on schema core, gestion to fastgo_cash_writer;

grant select on gestion.cash_sessions, gestion.cash_entries, gestion.cash_receipts to fastgo_cash_writer;
grant insert (driver_id, status, opened_at) on gestion.cash_sessions to fastgo_cash_writer;
grant update (status, declared_millimes, declared_at, counted_millimes, expected_at_count_millimes, counted_at, counted_by, count_reason,
              driver_confirmed_at, driver_agreed, driver_reason, escalated_by, escalated_at, escalation_reason,
              resolved_decision, resolved_by, resolved_at, resolution_reason, closed_at)
  on gestion.cash_sessions to fastgo_cash_writer;
grant insert (session_id, driver_id, mission_id, order_id, parcel_id, segment, kind, expected_millimes, collected_millimes, reason, collected_at)
  on gestion.cash_entries to fastgo_cash_writer;
grant insert (session_id, party, issued_at) on gestion.cash_receipts to fastgo_cash_writer;
grant insert (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at) on gestion.staff_alerts to fastgo_cash_writer;
grant usage on sequence gestion.cash_receipt_seq to fastgo_cash_writer;
grant execute on function gestion.cash_receipt_number(bigint) to fastgo_cash_writer;
create policy cash_writer_select on gestion.cash_sessions for select to fastgo_cash_writer using (true);
create policy cash_writer_insert on gestion.cash_sessions for insert to fastgo_cash_writer with check (true);
create policy cash_writer_update on gestion.cash_sessions for update to fastgo_cash_writer using (true) with check (true);
create policy cash_writer_select on gestion.cash_entries for select to fastgo_cash_writer using (true);
create policy cash_writer_insert on gestion.cash_entries for insert to fastgo_cash_writer with check (true);
create policy cash_writer_select on gestion.cash_receipts for select to fastgo_cash_writer using (true);
create policy cash_writer_insert on gestion.cash_receipts for insert to fastgo_cash_writer with check (true);
create policy cash_writer_insert on gestion.staff_alerts for insert to fastgo_cash_writer with check (true);

-- The audit trail (0003): insert only, the columns the definers write; `actor_id` may be NULL (the worker's reconcile).
grant insert (actor_id, actor_role, action, entity, entity_id, details) on gestion.audit_events to fastgo_cash_writer;
create policy audit_insert_cash_writer on gestion.audit_events for insert to fastgo_cash_writer with check (true);

-- What the definers read of the world. A row lock (FOR SHARE) needs UPDATE on one column and an UPDATE policy that sees the row; the policy's
-- WITH CHECK is false, so the writer can LOCK an account, an order, a mission or a parcel but never change one (as the claim writer, 0031).
-- The columns chosen are the harmless ones: updated_at (accounts, orders, parcels), expires_at (missions, never set by anyone yet).
grant select (id, role, status, full_name) on core.accounts to fastgo_cash_writer;
grant update (updated_at) on core.accounts to fastgo_cash_writer;
-- Own row, and the people a cash session names (driver, counter, escalator, resolver): the names of the answers.
create policy cash_writer_select on core.accounts for select to fastgo_cash_writer
  using (id = core.app_user_id() or exists (
    select 1 from gestion.cash_sessions s
     where core.accounts.id in (s.driver_id, s.counted_by, s.escalated_by, s.resolved_by)));
create policy cash_writer_lock on core.accounts for update to fastgo_cash_writer using (id = core.app_user_id()) with check (false);
grant select (id, tracking_number, owner_company_id, payment_mode, total_millimes) on core.orders to fastgo_cash_writer;
grant update (updated_at) on core.orders to fastgo_cash_writer;
create policy cash_writer_select on core.orders for select to fastgo_cash_writer using (true);
create policy cash_writer_lock on core.orders for update to fastgo_cash_writer using (true) with check (false);
grant select (id, order_id, driver_id, kind, status, end_reason) on core.missions to fastgo_cash_writer;
grant update (expires_at) on core.missions to fastgo_cash_writer;
create policy cash_writer_select on core.missions for select to fastgo_cash_writer using (true);
create policy cash_writer_lock on core.missions for update to fastgo_cash_writer using (true) with check (false);
grant select (id, order_id, status, cod_millimes) on core.parcels to fastgo_cash_writer;
grant update (updated_at) on core.parcels to fastgo_cash_writer;
create policy cash_writer_select on core.parcels for select to fastgo_cash_writer using (true);
create policy cash_writer_lock on core.parcels for update to fastgo_cash_writer using (true) with check (false);
grant select (cash_ceiling_b2b_millimes, cash_ceiling_b2c_millimes, cash_warn_percent, cash_handover_cutoff_hour)
  on core.pricing_settings to fastgo_cash_writer;

-- ================================================================ part 2: the definers ================================================================
-- All SECURITY DEFINER, `set search_path = pg_catalog, core, gestion, pg_temp`, EXECUTE revoked from PUBLIC and granted one by one, owned by
-- fastgo_cash_writer (the ownership block at the end of the file, as 0028). Every time comes from the API clock (`p_at`, RV-08), never now().
-- The rules are the domain's (packages/domain/src/cash/cash.ts): the service calls checkCashMove first and answers with the cahier's codes; the
-- definers re-check what the input can reach (compare-and-set on the status the service saw, CHECKs) as the last line (RV-22, RV-04).
--
-- LOCK ORDER (the same everywhere, 0028 lock order): the actor's account FOR SHARE, then (collection only) the order, the mission and the
-- parcels FOR SHARE, then the driver's advisory lock (cash_lock_driver), then the session rows FOR UPDATE, other accounts last. Advisory locks are
-- transaction-level only (PgBouncer, transaction mode). Entries go only to `open` sessions and a count acts on `declared`, so a declared
-- total never changes. cash_blocked waits on the shared advisory lock; a collection that starts after the check may cross the ceiling by one
-- mission (accepted, documented). Errors: P0002 not found / not visible (404), 42501 role (403), 40001 state conflict (409), 22023 input (422),
-- 55000 the mission is not finished (hint notFinished), 23514 cash_sessions_other_resolver (CC2, 403 SAME_ACTOR).

-- ---- small helpers (internal: no EXECUTE for the app) ---------------------------------------------------------------------------------
create function gestion.cash_ts(p timestamptz) returns text
  language sql immutable set search_path = pg_catalog as $$
  select to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- R304, D8 (PROVISIONAL, plan #234): the handover is due the Tunis day after the oldest unremitted collection, at the cutoff hour (Tunis).
-- Same rule as handoverDueAt of the domain; Africa/Tunis has no daylight saving, and the date is the Tunis calendar date.
create function gestion.cash_due_at(p_oldest timestamptz, p_cutoff integer) returns timestamptz
  language sql immutable set search_path = pg_catalog as $$
  select ((date(p_oldest at time zone 'Africa/Tunis') + 1) + make_interval(hours => p_cutoff)) at time zone 'Africa/Tunis'
$$;

-- R701: ceilingState of the domain, integers only.
create function gestion.cash_ceiling_state(p_held bigint, p_ceiling bigint, p_warn integer) returns text
  language sql immutable set search_path = pg_catalog as $$
  select case when p_held > 0 and p_held >= p_ceiling then 'reached'
              when p_held > 0 and p_held * 100 >= p_ceiling * p_warn then 'warn'
              else 'ok' end
$$;

-- DR27: the stored-role twin of core.staff_reads_cash() (which reads the session's role, for RLS).
create function gestion.cash_reads(p_role text) returns boolean
  language sql immutable set search_path = pg_catalog as $$
  select coalesce(p_role in ('management', 'operations', 'logistics', 'accountant', 'cashier'), false)
$$;

create function gestion.cash_ceiling(p_segment text) returns bigint
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select case p_segment when 'b2b' then s.cash_ceiling_b2b_millimes else s.cash_ceiling_b2c_millimes end from core.pricing_settings s
$$;

-- What a driver holds in a segment: the cash of the open and declared sessions (not yet counted).
create function gestion.cash_held(p_driver uuid, p_segment text) returns bigint
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select coalesce(sum(e.collected_millimes), 0)::bigint
    from gestion.cash_entries e join gestion.cash_sessions s on s.id = e.session_id
   where s.driver_id = p_driver and s.status in ('open', 'declared') and e.segment = p_segment
$$;

-- Transaction-level advisory locks, one key per driver: collections and steps take it exclusive, cash_blocked shared.
create function gestion.cash_lock_driver(p_driver uuid) returns void
  language plpgsql set search_path = pg_catalog as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('cash:' || p_driver::text, 0));
end $$;
create function gestion.cash_lock_driver_shared(p_driver uuid) returns void
  language plpgsql set search_path = pg_catalog as $$
begin
  perform pg_advisory_xact_lock_shared(hashtextextended('cash:' || p_driver::text, 0));
end $$;

-- The caller, checked on the STORED account (RV-19): active, locked FOR SHARE FIRST. Returns the stored role.
create function gestion.cash_actor() returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active' for share;
  if not found then raise exception 'forbidden: no active account' using errcode = 'insufficient_privilege'; end if;
  return v_role;
end $$;

create function gestion.cash_party(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select case when p_id is null then null
              else (select jsonb_build_object('id', a.id, 'name', coalesce(a.full_name, '')) from core.accounts a where a.id = p_id) end
$$;

create function gestion.cash_audit(p_actor uuid, p_role text, p_action text, p_entity_id text, p_details jsonb) returns void
  language sql set search_path = pg_catalog, gestion, pg_temp as $$
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
  values (p_actor, p_role, p_action, 'cash_session', p_entity_id, p_details)
$$;

-- One alert per dedupe key: a second one is ignored. Returns whether a row was written.
create function gestion.cash_alert(p_kind text, p_rule text, p_role text, p_driver uuid, p_entity_id text, p_details jsonb, p_key text, p_at timestamptz)
  returns boolean
  language plpgsql set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_rows integer;
begin
  insert into gestion.staff_alerts (kind, rule, recipient_role, driver_id, entity, entity_id, details, dedupe_key, created_at)
  values (p_kind, p_rule, p_role, p_driver, 'cash_session', p_entity_id, p_details, p_key, p_at)
  on conflict do nothing;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end $$;

-- ---- RV-15: what a mission collects, ONE reader ---------------------------------------------------------------------------------
-- Freight: the order total, on the pickup leg when the order is `cashPickup`, on the delivery leg when `cashDelivery`; `account` collects none.
-- COD: one line per parcel with COD above 0, on the delivery leg only.
-- p_collected = false is the OFFER (what the driver would still collect: the parcels left to deliver, not handed over, returning, returned, lost or
-- canceled; used by cash_blocked, before the mission). p_collected = true is the COLLECTION (what a finished mission collected: the parcels
-- handed over; used by record_cash_collection); on a delivery leg the freight needs at least one parcel handed over. Both variants leave out
-- what an entry already holds (the freight once per order, a COD once per parcel): a later mission never counts them twice (B1). Invoker rights: only the cash definers (same owner) call it.
create function core.mission_cash_lines(p_mission uuid, p_collected boolean default false)
  returns table (kind text, parcel_id uuid, amount bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select 'freight'::text, null::uuid, o.total_millimes
    from core.missions m join core.orders o on o.id = m.order_id
   where m.id = p_mission and o.total_millimes > 0
     and not exists (select 1 from gestion.cash_entries e where e.order_id = o.id and e.kind = 'freight')
     and case when m.kind = 'pickup' then o.payment_mode = 'cashPickup'
              -- R607: the delivery-leg freight is collected when the first parcel is handed over (B1: a failed delivery collects nothing)
              else o.payment_mode = 'cashDelivery'
                   -- the offer needs a parcel still to deliver (nothing left to deliver, nothing to collect)
                   and exists (select 1 from core.parcels p where p.order_id = o.id
                                  and case when p_collected then p.status = 'handed_over'
                                           else p.status not in ('handed_over', 'returning', 'returned', 'lost', 'canceled') end) end
  union all
  select 'cod'::text, p.id, p.cod_millimes
    from core.missions m join core.parcels p on p.order_id = m.order_id
   where m.id = p_mission and m.kind = 'delivery' and p.cod_millimes > 0
     and not exists (select 1 from gestion.cash_entries e where e.parcel_id = p.id and e.kind = 'cod')
     and case when p_collected then p.status = 'handed_over'
              else p.status not in ('handed_over', 'returning', 'returned', 'lost', 'canceled') end
$$;

-- ---- RV-15: the one builder of every answer (CashSession, CashSessionDetail) -------------------------------------------------------
create function gestion.cash_ceiling_json(p_driver uuid, p_segment text) returns jsonb
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_build_object('held_millimes', gestion.cash_held(p_driver, p_segment), 'ceiling_millimes', gestion.cash_ceiling(p_segment),
                            'state', gestion.cash_ceiling_state(gestion.cash_held(p_driver, p_segment), gestion.cash_ceiling(p_segment),
                                                                 (select s.cash_warn_percent from core.pricing_settings s)))
$$;

-- `p_at` is the API clock: `late` and `handover_due_at` depend on it. The expected amounts come from the entries (R705). Internal: it ignores who
-- asks, so no login may call it (read_cash_session below checks first). `ceilings` only for an `open` session.
create function gestion.cash_session_json(p_session uuid, p_at timestamptz, p_detail boolean default false) returns jsonb
  language plpgsql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  s gestion.cash_sessions;
  v_cutoff integer;
  v_oldest timestamptz;
  v_due timestamptz;
  v_totals jsonb;
  v_out jsonb;
begin
  select * into s from gestion.cash_sessions where id = p_session;
  if not found then raise exception 'cash session not found' using errcode = 'no_data_found'; end if;
  select ps.cash_handover_cutoff_hour into v_cutoff from core.pricing_settings ps;
  select min(e.collected_at) into v_oldest from gestion.cash_entries e where e.session_id = p_session;
  v_due := case when v_oldest is null then null else gestion.cash_due_at(v_oldest, v_cutoff) end;
  select jsonb_build_object(
           'total_millimes', coalesce(sum(e.collected_millimes), 0),
           'b2b_millimes', coalesce(sum(e.collected_millimes) filter (where e.segment = 'b2b'), 0),
           'b2c_millimes', coalesce(sum(e.collected_millimes) filter (where e.segment = 'b2c'), 0),
           'cod_millimes', coalesce(sum(e.collected_millimes) filter (where e.kind = 'cod'), 0),
           'freight_millimes', coalesce(sum(e.collected_millimes) filter (where e.kind = 'freight'), 0))
    into v_totals from gestion.cash_entries e where e.session_id = p_session;
  v_out := jsonb_build_object(
    'id', s.id,
    'driver', gestion.cash_party(s.driver_id),
    'status', s.status,
    'opened_at', gestion.cash_ts(s.opened_at),
    'handover_due_at', gestion.cash_ts(v_due),
    'late', s.status in ('open', 'declared') and v_due is not null and p_at >= v_due,
    'expected', v_totals,
    'ceilings', case when s.status = 'open'
                     then jsonb_build_object('b2b', gestion.cash_ceiling_json(s.driver_id, 'b2b'), 'b2c', gestion.cash_ceiling_json(s.driver_id, 'b2c')) end,
    'declared_millimes', s.declared_millimes,
    'declared_at', gestion.cash_ts(s.declared_at),
    'counted_millimes', s.counted_millimes,
    'counted_at', gestion.cash_ts(s.counted_at),
    'counted_by', gestion.cash_party(s.counted_by),
    'count_reason', s.count_reason,
    'gap_millimes', s.counted_millimes - s.expected_at_count_millimes,
    'driver_confirmed_at', gestion.cash_ts(s.driver_confirmed_at),
    'driver_agreed', s.driver_agreed,
    'driver_reason', s.driver_reason,
    'resolution', case when s.resolved_by is not null then jsonb_build_object(
        'decision', s.resolved_decision, 'reason', s.resolution_reason, 'by', gestion.cash_party(s.resolved_by), 'at', gestion.cash_ts(s.resolved_at)) end,
    'escalation', case when s.escalated_by is not null then jsonb_build_object(
        'decision', 'unjustified', 'reason', s.escalation_reason, 'by', gestion.cash_party(s.escalated_by), 'at', gestion.cash_ts(s.escalated_at)) end,
    'receipts', coalesce((select jsonb_agg(jsonb_build_object('number', r.number, 'party', r.party, 'issued_at', gestion.cash_ts(r.issued_at)) order by r.number)
                            from gestion.cash_receipts r where r.session_id = p_session), '[]'::jsonb));
  if p_detail then
    v_out := v_out || jsonb_build_object('entries', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'mission_id', e.mission_id, 'tracking_number', o.tracking_number, 'parcel_id', e.parcel_id,
                                          'segment', e.segment, 'kind', e.kind, 'expected_millimes', e.expected_millimes,
                                          'collected_millimes', e.collected_millimes, 'reason', e.reason, 'collected_at', gestion.cash_ts(e.collected_at))
                       order by e.collected_at, e.id)
        from gestion.cash_entries e join core.orders o on o.id = e.order_id where e.session_id = p_session), '[]'::jsonb));
  end if;
  return v_out;
end $$;

-- The summary a collection answers with (the mission's entries).
create function gestion.cash_collection_json(p_mission uuid, p_replayed boolean) returns jsonb
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select jsonb_build_object('session_id', min(e.session_id::text)::uuid, 'mission_id', p_mission, 'replayed', p_replayed,
                            'total_millimes', coalesce(sum(e.collected_millimes), 0),
                            'entries', coalesce(jsonb_agg(jsonb_build_object('kind', e.kind, 'parcel_id', e.parcel_id, 'expected_millimes', e.expected_millimes,
                                                                            'collected_millimes', e.collected_millimes, 'reason', e.reason)
                                                          order by e.kind, e.parcel_id), '[]'::jsonb))
    from gestion.cash_entries e where e.mission_id = p_mission
$$;

-- S2: who may ask. The driver themself, staff who read cash (R607 DR27) and dispatch staff (who assign missions); 42501 for anyone else and
-- for a call with no actor. The stored role, account locked FOR SHARE (RV-19).
create function gestion.cash_blocked_caller(p_driver uuid) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := gestion.cash_actor();
begin
  if (v_role = 'driver' and core.app_user_id() = p_driver) or gestion.cash_reads(v_role)
     or v_role in ('logistics', 'operations', 'admin', 'agent') then
    return;
  end if;
  raise exception 'forbidden: this role does not read the driver''s cash position' using errcode = 'insufficient_privilege';
end $$;

-- ---- R304: may this driver take this mission? ------------------------------------------------------------------------------------
-- cashMissionBlocked of the domain, with no override (C3 ruling 4: `overrideActive` is false; stricter than D8, accepted, follow-up noted).
-- toCollect comes from the offer lines; 0 never blocks. A late handover wins over the ceiling. `held` and the ceiling are the mission's segment.
-- Called by the dispatch definers of fastgo_order_writer (P2) and by the app; it waits on the driver's shared advisory lock.
create function gestion.cash_blocked(p_driver uuid, p_mission uuid, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_b2b boolean;
  v_segment text;
  v_to_collect bigint;
  v_cutoff integer;
  v_oldest timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  perform gestion.cash_blocked_caller(p_driver);
  select o.owner_company_id is not null into v_b2b from core.missions m join core.orders o on o.id = m.order_id where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  v_segment := case when v_b2b then 'b2b' else 'b2c' end;
  select coalesce(sum(l.amount), 0) into v_to_collect from core.mission_cash_lines(p_mission, false) l;
  if v_to_collect <= 0 then return null; end if;
  perform gestion.cash_lock_driver_shared(p_driver);
  select ps.cash_handover_cutoff_hour into v_cutoff from core.pricing_settings ps;
  select min(e.collected_at) into v_oldest
    from gestion.cash_entries e join gestion.cash_sessions s on s.id = e.session_id
   where s.driver_id = p_driver and s.status in ('open', 'declared');
  if v_oldest is not null and p_at >= gestion.cash_due_at(v_oldest, v_cutoff) then return 'cashNotRemitted'; end if;
  if gestion.cash_held(p_driver, v_segment) + v_to_collect > gestion.cash_ceiling(v_segment) then return 'cashCeiling'; end if;
  return null;
end $$;

-- The mission-agnostic form (C3 ruling 1): `cashNotRemitted` if late, else `cashCeiling` if a segment has REACHED its ceiling, else null.
create function gestion.cash_blocked(p_driver uuid, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_cutoff integer;
  v_warn integer;
  v_oldest timestamptz;
  v_segment text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  perform gestion.cash_blocked_caller(p_driver);
  perform gestion.cash_lock_driver_shared(p_driver);
  select ps.cash_handover_cutoff_hour, ps.cash_warn_percent into v_cutoff, v_warn from core.pricing_settings ps;
  select min(e.collected_at) into v_oldest
    from gestion.cash_entries e join gestion.cash_sessions s on s.id = e.session_id
   where s.driver_id = p_driver and s.status in ('open', 'declared');
  if v_oldest is not null and p_at >= gestion.cash_due_at(v_oldest, v_cutoff) then return 'cashNotRemitted'; end if;
  foreach v_segment in array array['b2b', 'b2c'] loop
    if gestion.cash_ceiling_state(gestion.cash_held(p_driver, v_segment), gestion.cash_ceiling(v_segment), v_warn) = 'reached' then
      return 'cashCeiling';
    end if;
  end loop;
  return null;
end $$;

-- ---- the collection: called in the transaction that finishes a mission (P1c, #230) ---------------------------------------------------
-- p_amounts: null = everything as expected (AL12); else an array of {kind, parcel_id (null for freight), collected_millimes, reason}: a line
-- that is not listed is collected as expected, a different amount needs a non-blank reason (the alert of R703 is raised at the count, not here).
-- Already recorded: returns the same summary, writes nothing (RV-25). Nothing to collect: null, no session. Every refusal rolls the
-- transaction back, so nothing stays written (RV-04).
create function gestion.record_cash_collection(p_mission uuid, p_at timestamptz, p_amounts jsonb default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_order uuid;
  v_mdriver uuid;
  v_status text;
  v_end text;
  v_segment text;
  v_session uuid;
  v_line record;
  v_el jsonb;
  v_k integer;
  v_matched integer := 0;
  v_collected bigint;
  v_reason text;
  v_cutoff integer;
  v_warn integer;
  v_ceiling bigint;
  v_before text;
  v_after text;
  v_held_before bigint;
  v_total bigint := 0;
  v_b2b boolean;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := gestion.cash_actor();
  if v_role <> 'driver' then raise exception 'forbidden: not a driver' using errcode = 'insufficient_privilege'; end if;
  select m.order_id, m.driver_id into v_order, v_mdriver from core.missions m where m.id = p_mission;
  if not found then raise exception 'mission not found' using errcode = 'no_data_found'; end if;
  if v_mdriver is distinct from v_actor then raise exception 'forbidden: not the driver of this mission' using errcode = 'insufficient_privilege'; end if;
  -- lock order: order, mission, parcels (a dispatch move in flight holds them FOR NO KEY UPDATE and conflicts), then the driver.
  -- The order is FOR NO KEY UPDATE: two collections on two missions of one order queue here (one freight per order, R607), while the
  -- foreign-key checks of a mission insert (FOR KEY SHARE) still pass.
  perform 1 from core.orders o where o.id = v_order for no key update;
  select m.status, m.end_reason into v_status, v_end from core.missions m where m.id = p_mission for share;
  perform 1 from core.parcels p where p.order_id = v_order order by p.id for share;
  if v_status is distinct from 'finished' or v_end is not null then
    raise exception 'the mission is not finished' using errcode = '55000', hint = 'notFinished';
  end if;
  perform gestion.cash_lock_driver(v_actor);

  if exists (select 1 from gestion.cash_entries e where e.mission_id = p_mission) then
    return gestion.cash_collection_json(p_mission, true);
  end if;
  if not exists (select 1 from core.mission_cash_lines(p_mission, true)) then return null; end if;

  if p_amounts is not null then
    if jsonb_typeof(p_amounts) <> 'array' then raise exception 'amounts must be an array' using errcode = 'invalid_parameter_value'; end if;
    if exists (select 1 from jsonb_array_elements(p_amounts) e where jsonb_typeof(e) <> 'object') then
      raise exception 'each amount must be an object' using errcode = 'invalid_parameter_value';
    end if;
  end if;

  select o.owner_company_id is not null into v_b2b from core.orders o where o.id = v_order;
  v_segment := case when v_b2b then 'b2b' else 'b2c' end;
  select ps.cash_handover_cutoff_hour, ps.cash_warn_percent into v_cutoff, v_warn from core.pricing_settings ps;
  v_ceiling := gestion.cash_ceiling(v_segment);
  v_held_before := gestion.cash_held(v_actor, v_segment);

  -- the driver's open session, or a new one opened at the time of this collection
  select s.id into v_session from gestion.cash_sessions s where s.driver_id = v_actor and s.status = 'open' for update;
  if not found then
    insert into gestion.cash_sessions (driver_id, status, opened_at) values (v_actor, 'open', p_at) returning id into v_session;
  end if;

  for v_line in select * from core.mission_cash_lines(p_mission, true) l order by l.kind, l.parcel_id loop
    v_collected := v_line.amount;
    v_reason := null;
    if p_amounts is not null then
      select count(*) into v_k from jsonb_array_elements(p_amounts) e
       where e ->> 'kind' = v_line.kind and lower(e ->> 'parcel_id') is not distinct from v_line.parcel_id::text;
      if v_k > 1 then raise exception 'an amount is given twice' using errcode = 'invalid_parameter_value'; end if;
      if v_k = 1 then
        v_matched := v_matched + 1;
        select e into v_el from jsonb_array_elements(p_amounts) e
         where e ->> 'kind' = v_line.kind and lower(e ->> 'parcel_id') is not distinct from v_line.parcel_id::text;
        if coalesce(jsonb_typeof(v_el -> 'collected_millimes'), '') <> 'number' or (v_el ->> 'collected_millimes') !~ '^[0-9]{1,15}$' then
          raise exception 'collected_millimes must be a whole number of millimes, 0 or more' using errcode = 'invalid_parameter_value';
        end if;
        v_collected := (v_el ->> 'collected_millimes')::bigint;
        v_reason := nullif(btrim(v_el ->> 'reason'), '');
        if v_collected = v_line.amount then
          v_reason := null;
        elsif v_reason is null then
          raise exception 'a collected amount that differs from the expected one needs a reason' using errcode = 'invalid_parameter_value';
        end if;
      end if;
    end if;
    insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, parcel_id, segment, kind, expected_millimes, collected_millimes, reason, collected_at)
    values (v_session, v_actor, p_mission, v_order, v_line.parcel_id, v_segment, v_line.kind, v_line.amount, v_collected, v_reason, p_at);
    -- AL12, R703: less or more than expected is a cash gap the accountant sees, one alert per line.
    if v_collected <> v_line.amount then
      perform gestion.cash_alert('cashCollectionGap', 'R703', 'accountant', v_actor, v_session::text,
        jsonb_build_object('mission_id', p_mission, 'kind', v_line.kind, 'parcel_id', v_line.parcel_id,
                           'expected_millimes', v_line.amount, 'collected_millimes', v_collected, 'reason', v_reason),
        'cashCollectionGap:' || p_mission || ':' || v_line.kind || ':' || coalesce(v_line.parcel_id::text, ''), p_at);
    end if;
    v_total := v_total + v_collected;
  end loop;
  if p_amounts is not null and v_matched <> jsonb_array_length(p_amounts) then
    raise exception 'an amount does not match a line of this mission' using errcode = 'invalid_parameter_value';
  end if;

  -- R701 (warning level) and R304 (ceiling): one alert per driver, segment and session, when the state is first reached.
  v_before := gestion.cash_ceiling_state(v_held_before, v_ceiling, v_warn);
  v_after := gestion.cash_ceiling_state(v_held_before + v_total, v_ceiling, v_warn);
  if v_after = 'reached' and v_before <> 'reached' then
    perform gestion.cash_alert('cashCeiling', 'R304', 'logistics', v_actor, v_session::text,
      jsonb_build_object('segment', v_segment, 'held_millimes', v_held_before + v_total, 'ceiling_millimes', v_ceiling),
      'cashCeiling:' || v_actor || ':' || v_segment || ':' || v_session, p_at);
  elsif v_after = 'warn' and v_before = 'ok' then
    perform gestion.cash_alert('ceilingWarn', 'R701', 'logistics', v_actor, v_session::text,
      jsonb_build_object('segment', v_segment, 'held_millimes', v_held_before + v_total, 'ceiling_millimes', v_ceiling, 'warn_percent', v_warn),
      'ceilingWarn:' || v_actor || ':' || v_segment || ':' || v_session, p_at);
  end if;
  perform gestion.cash_audit(v_actor, v_role, 'cashCollected', v_session::text,
    jsonb_build_object('mission_id', p_mission, 'total_millimes', v_total, 'segment', v_segment));
  return gestion.cash_collection_json(p_mission, false);
end $$;

-- ---- the steps ------------------------------------------------------------------------------------------------------------------
-- Opens a step: the actor (stored role, account FOR SHARE first), the session's visibility (a driver sees their own, staff who read cash see any;
-- anything else: P0002, so a foreign session and an unknown one answer the same, EX17), the role allowed for the step (42501), then the driver's
-- advisory lock and the session row FOR UPDATE. `p_allowed` null = any role that may see it (the read of the service's decide).
create function gestion.cash_open_step(p_session uuid, p_allowed text[], out o_actor uuid, out o_role text, out o_driver uuid)
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  o_actor := core.app_user_id();
  o_role := gestion.cash_actor();
  select s.driver_id into o_driver from gestion.cash_sessions s where s.id = p_session;
  if not found then raise exception 'cash session not found' using errcode = 'no_data_found'; end if;
  if not ((o_role = 'driver' and o_driver = o_actor) or (o_role <> 'driver' and gestion.cash_reads(o_role))) then
    raise exception 'cash session not found' using errcode = 'no_data_found';
  end if;
  if p_allowed is not null and not (o_role = any (p_allowed)) then
    raise exception 'forbidden: this role does not do this step' using errcode = 'insufficient_privilege';
  end if;
  perform gestion.cash_lock_driver(o_driver);
  perform 1 from gestion.cash_sessions s where s.id = p_session for update;
end $$;

-- What the service decides on (checkCashMove), read under the lock it keeps until the step.
create function gestion.lock_cash_session(p_session uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_driver uuid;
  s gestion.cash_sessions;
  v_expected bigint;
begin
  select * into v_actor, v_role, v_driver from gestion.cash_open_step(p_session, null);
  select * into s from gestion.cash_sessions where id = p_session;
  select coalesce(sum(e.collected_millimes), 0)::bigint into v_expected from gestion.cash_entries e where e.session_id = p_session;
  return jsonb_build_object('id', s.id, 'status', s.status, 'driver_id', s.driver_id, 'counted_by', s.counted_by,
    'declared_millimes', s.declared_millimes, 'counted_millimes', s.counted_millimes, 'expected_at_count_millimes', s.expected_at_count_millimes,
    'expected_millimes', v_expected, 'gap_millimes', s.counted_millimes - s.expected_at_count_millimes,
    'totals', (select jsonb_build_object('total_millimes', coalesce(sum(e.collected_millimes), 0),
                 'b2b_millimes', coalesce(sum(e.collected_millimes) filter (where e.segment = 'b2b'), 0),
                 'b2c_millimes', coalesce(sum(e.collected_millimes) filter (where e.segment = 'b2c'), 0),
                 'cod_millimes', coalesce(sum(e.collected_millimes) filter (where e.kind = 'cod'), 0),
                 'freight_millimes', coalesce(sum(e.collected_millimes) filter (where e.kind = 'freight'), 0))
                 from gestion.cash_entries e where e.session_id = p_session));
end $$;

-- GET: the answer for a session the caller may see (no lock).
create function gestion.read_cash_session(p_session uuid, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_driver uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := gestion.cash_actor();
  select s.driver_id into v_driver from gestion.cash_sessions s where s.id = p_session;
  if not found or not ((v_role = 'driver' and v_driver = v_actor) or (v_role <> 'driver' and gestion.cash_reads(v_role))) then
    raise exception 'cash session not found' using errcode = 'no_data_found';
  end if;
  return gestion.cash_session_json(p_session, p_at, true);
end $$;

-- D8: the driver says what they hand over. Net: `open` only, something collected (checkCashMove: notOpen, noCash).
create function gestion.declare_cash_handover(p_session uuid, p_from text, p_declared bigint, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_driver uuid;
  v_status text;
  v_total bigint;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_actor, v_role, v_driver from gestion.cash_open_step(p_session, array['driver']);
  select s.status into v_status from gestion.cash_sessions s where s.id = p_session;
  if v_status is distinct from p_from or v_status <> 'open' then
    raise exception 'state conflict: session %', v_status using errcode = 'serialization_failure';
  end if;
  if p_declared is null or p_declared < 0 then raise exception 'declared amount invalid' using errcode = 'invalid_parameter_value'; end if;
  select coalesce(sum(e.collected_millimes), 0) into v_total from gestion.cash_entries e where e.session_id = p_session;
  if v_total <= 0 then raise exception 'nothing was collected' using errcode = 'invalid_parameter_value'; end if;
  update gestion.cash_sessions set status = 'declared', declared_millimes = p_declared, declared_at = p_at where id = p_session;
  perform gestion.cash_audit(v_actor, v_role, 'cashDeclared', p_session::text, jsonb_build_object('declared_millimes', p_declared, 'expected_millimes', v_total));
  return gestion.cash_session_json(p_session, p_at, false);
end $$;

-- R705, DR28: only the cashier counts, a `declared` session. The expected amount is computed here from the entries and frozen with the count;
-- the caller sends only what they counted. A gap needs a reason (R703: 22023).
create function gestion.count_cash_session(p_session uuid, p_from text, p_counted bigint, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_driver uuid;
  v_status text;
  v_expected bigint;
  v_reason text := nullif(btrim(p_reason), '');
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_actor, v_role, v_driver from gestion.cash_open_step(p_session, array['cashier']);
  select s.status into v_status from gestion.cash_sessions s where s.id = p_session;
  if v_status is distinct from p_from or v_status <> 'declared' then
    raise exception 'state conflict: session %', v_status using errcode = 'serialization_failure';
  end if;
  if p_counted is null or p_counted < 0 then raise exception 'counted amount invalid' using errcode = 'invalid_parameter_value'; end if;
  select coalesce(sum(e.collected_millimes), 0) into v_expected from gestion.cash_entries e where e.session_id = p_session;
  if p_counted <> v_expected and v_reason is null then raise exception 'a gap needs a reason' using errcode = 'invalid_parameter_value'; end if;
  update gestion.cash_sessions
     set status = 'counted', counted_millimes = p_counted, expected_at_count_millimes = v_expected, counted_at = p_at, counted_by = v_actor,
         count_reason = v_reason
   where id = p_session;
  -- R703: a gap is the accountant's to see as soon as it is counted; the confirm raises the same alert (same key) when the driver disagrees.
  if p_counted <> v_expected then
    perform gestion.cash_alert('cashGap', 'R703', 'accountant', v_driver, p_session::text,
      jsonb_build_object('gap_millimes', p_counted - v_expected, 'counted_millimes', p_counted, 'expected_millimes', v_expected),
      'cashGap:' || p_session, p_at);
  end if;
  perform gestion.cash_audit(v_actor, v_role, 'cashCounted', p_session::text,
    jsonb_build_object('counted_millimes', p_counted, 'expected_millimes', v_expected, 'gap_millimes', p_counted - v_expected));
  return gestion.cash_session_json(p_session, p_at, false);
end $$;

-- R702, T27: the driver answers the count. `closed` when they agree and the gap is 0, else `gapPending`. BOTH receipts are issued, whatever
-- the answer. A gapPending session raises the alert of R703 for the accountant.
create function gestion.confirm_cash_count(p_session uuid, p_from text, p_agree boolean, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_driver uuid;
  s gestion.cash_sessions;
  v_reason text := nullif(btrim(p_reason), '');
  v_to text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_actor, v_role, v_driver from gestion.cash_open_step(p_session, array['driver']);
  select * into s from gestion.cash_sessions where id = p_session;
  if s.status is distinct from p_from or s.status <> 'counted' then
    raise exception 'state conflict: session %', s.status using errcode = 'serialization_failure';
  end if;
  if p_agree is null or (not p_agree and v_reason is null) then raise exception 'a disagreement needs a reason' using errcode = 'invalid_parameter_value'; end if;
  v_to := case when p_agree and s.counted_millimes = s.expected_at_count_millimes then 'closed' else 'gapPending' end;
  update gestion.cash_sessions
     set status = v_to, driver_confirmed_at = p_at, driver_agreed = p_agree, driver_reason = v_reason,
         closed_at = case when v_to = 'closed' then p_at end
   where id = p_session;
  insert into gestion.cash_receipts (session_id, party, issued_at) values (p_session, 'driver', p_at), (p_session, 'cashier', p_at);
  if v_to = 'gapPending' then
    perform gestion.cash_alert('cashGap', 'R703', 'accountant', s.driver_id, p_session::text,
      jsonb_build_object('gap_millimes', s.counted_millimes - s.expected_at_count_millimes, 'driver_agreed', p_agree),
      'cashGap:' || p_session, p_at);
  end if;
  perform gestion.cash_audit(v_actor, v_role, 'cashConfirmed', p_session::text,
    jsonb_build_object('agree', p_agree, 'to', v_to, 'gap_millimes', s.counted_millimes - s.expected_at_count_millimes));
  return gestion.cash_session_json(p_session, p_at, false);
end $$;

-- R704, DR29, CC2: the accountant or management settles a `gapPending` session; an `escalated` one is management's. Whoever counted never
-- resolves or escalates: the CHECK cash_sessions_other_resolver raises 23514 on the update (the service answers SAME_ACTOR first). The accountant's
-- unjustified decision escalates (alert for management); every other decision closes.
create function gestion.resolve_cash_gap(p_session uuid, p_from text, p_decision text, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid;
  v_role text;
  v_driver uuid;
  v_status text;
  v_reason text := nullif(btrim(p_reason), '');
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select * into v_actor, v_role, v_driver from gestion.cash_open_step(p_session, array['accountant', 'management']);
  select s.status into v_status from gestion.cash_sessions s where s.id = p_session;
  if v_status is distinct from p_from or v_status not in ('gapPending', 'escalated') or (v_status = 'escalated' and v_role <> 'management') then
    raise exception 'state conflict: session %', v_status using errcode = 'serialization_failure';
  end if;
  if p_decision is null or p_decision not in ('justified', 'unjustified') then raise exception 'decision invalid' using errcode = 'invalid_parameter_value'; end if;
  if v_reason is null then raise exception 'a decision needs a reason' using errcode = 'invalid_parameter_value'; end if;
  if p_decision = 'unjustified' and v_role = 'accountant' then
    update gestion.cash_sessions set status = 'escalated', escalated_by = v_actor, escalated_at = p_at, escalation_reason = v_reason where id = p_session;
    perform gestion.cash_alert('cashEscalated', 'R704', 'management', v_driver, p_session::text,
      jsonb_build_object('reason', v_reason), 'cashEscalated:' || p_session, p_at);
    perform gestion.cash_audit(v_actor, v_role, 'cashEscalated', p_session::text, jsonb_build_object('decision', p_decision));
  else
    update gestion.cash_sessions
       set status = 'closed', resolved_decision = p_decision, resolved_by = v_actor, resolved_at = p_at, resolution_reason = v_reason, closed_at = p_at
     where id = p_session;
    perform gestion.cash_audit(v_actor, v_role, 'cashResolved', p_session::text, jsonb_build_object('decision', p_decision, 'from', v_status));
  end if;
  return gestion.cash_session_json(p_session, p_at, false);
end $$;

-- ---- the worker: R304, a handover that is late raises one alert (logistics) per session -----------------------------------------------
-- Open and declared sessions past their due time. A session another transaction holds is skipped (the next pass takes it); the dedupe key makes
-- a second pass a no-op. Returns the number of NEW alerts. The audit row has no actor (a system job).
create function gestion.reconcile_cash(p_at timestamptz) returns integer
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_cutoff integer;
  v_n integer := 0;
  v_oldest timestamptz;
  r record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select ps.cash_handover_cutoff_hour into v_cutoff from core.pricing_settings ps;
  for r in select s.id, s.driver_id from gestion.cash_sessions s where s.status in ('open', 'declared') order by s.id for share skip locked loop
    select min(e.collected_at) into v_oldest from gestion.cash_entries e where e.session_id = r.id;
    continue when v_oldest is null or p_at < gestion.cash_due_at(v_oldest, v_cutoff);
    if gestion.cash_alert('cashNotRemitted', 'R304', 'logistics', r.driver_id, r.id::text,
         jsonb_build_object('oldest_collected_at', gestion.cash_ts(v_oldest), 'due_at', gestion.cash_ts(gestion.cash_due_at(v_oldest, v_cutoff))),
         'cashNotRemitted:' || r.id, p_at) then
      v_n := v_n + 1;
      perform gestion.cash_audit(null, null, 'cashNotRemittedRaised', r.id::text, jsonb_build_object('driver_id', r.driver_id));
    end if;
  end loop;
  return v_n;
end $$;

-- ---- execute rights: revoked from PUBLIC, granted one by one ------------------------------------------------------------------------
revoke execute on function gestion.cash_ts(timestamptz) from public;
revoke execute on function gestion.cash_due_at(timestamptz, integer) from public;
revoke execute on function gestion.cash_ceiling_state(bigint, bigint, integer) from public;
revoke execute on function gestion.cash_reads(text) from public;
revoke execute on function gestion.cash_ceiling(text) from public;
revoke execute on function gestion.cash_held(uuid, text) from public;
revoke execute on function gestion.cash_lock_driver(uuid) from public;
revoke execute on function gestion.cash_lock_driver_shared(uuid) from public;
revoke execute on function gestion.cash_actor() from public;
revoke execute on function gestion.cash_party(uuid) from public;
revoke execute on function gestion.cash_audit(uuid, text, text, text, jsonb) from public;
revoke execute on function gestion.cash_alert(text, text, text, uuid, text, jsonb, text, timestamptz) from public;
revoke execute on function core.mission_cash_lines(uuid, boolean) from public;
revoke execute on function gestion.cash_ceiling_json(uuid, text) from public;
revoke execute on function gestion.cash_session_json(uuid, timestamptz, boolean) from public;
revoke execute on function gestion.cash_collection_json(uuid, boolean) from public;
revoke execute on function gestion.cash_open_step(uuid, text[]) from public;
revoke execute on function gestion.cash_blocked_caller(uuid) from public;
revoke execute on function gestion.cash_blocked(uuid, uuid, timestamptz) from public;
revoke execute on function gestion.cash_blocked(uuid, timestamptz) from public;
revoke execute on function gestion.record_cash_collection(uuid, timestamptz, jsonb) from public;
revoke execute on function gestion.lock_cash_session(uuid) from public;
revoke execute on function gestion.read_cash_session(uuid, timestamptz) from public;
revoke execute on function gestion.declare_cash_handover(uuid, text, bigint, timestamptz) from public;
revoke execute on function gestion.count_cash_session(uuid, text, bigint, text, timestamptz) from public;
revoke execute on function gestion.confirm_cash_count(uuid, text, boolean, text, timestamptz) from public;
revoke execute on function gestion.resolve_cash_gap(uuid, text, text, text, timestamptz) from public;
revoke execute on function gestion.reconcile_cash(timestamptz) from public;
-- P1c (#230) will call record_cash_collection from its own definer (the mission finish), as the driver: the app may call it too.
grant execute on function gestion.record_cash_collection(uuid, timestamptz, jsonb) to fastgo_app;
grant execute on function gestion.cash_blocked(uuid, uuid, timestamptz) to fastgo_app, fastgo_order_writer;
grant execute on function gestion.cash_blocked(uuid, timestamptz) to fastgo_app, fastgo_order_writer;
grant execute on function gestion.lock_cash_session(uuid) to fastgo_app;
grant execute on function gestion.read_cash_session(uuid, timestamptz) to fastgo_app;
grant execute on function gestion.declare_cash_handover(uuid, text, bigint, timestamptz) to fastgo_app;
grant execute on function gestion.count_cash_session(uuid, text, bigint, text, timestamptz) to fastgo_app;
grant execute on function gestion.confirm_cash_count(uuid, text, boolean, text, timestamptz) to fastgo_app;
grant execute on function gestion.resolve_cash_gap(uuid, text, text, text, timestamptz) to fastgo_app;
grant execute on function gestion.reconcile_cash(timestamptz) to fastgo_worker;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core, gestion to fastgo_cash_writer;
alter function gestion.cash_ts(timestamptz) owner to fastgo_cash_writer;
alter function gestion.cash_due_at(timestamptz, integer) owner to fastgo_cash_writer;
alter function gestion.cash_ceiling_state(bigint, bigint, integer) owner to fastgo_cash_writer;
alter function gestion.cash_reads(text) owner to fastgo_cash_writer;
alter function gestion.cash_ceiling(text) owner to fastgo_cash_writer;
alter function gestion.cash_held(uuid, text) owner to fastgo_cash_writer;
alter function gestion.cash_lock_driver(uuid) owner to fastgo_cash_writer;
alter function gestion.cash_lock_driver_shared(uuid) owner to fastgo_cash_writer;
alter function gestion.cash_actor() owner to fastgo_cash_writer;
alter function gestion.cash_party(uuid) owner to fastgo_cash_writer;
alter function gestion.cash_audit(uuid, text, text, text, jsonb) owner to fastgo_cash_writer;
alter function gestion.cash_alert(text, text, text, uuid, text, jsonb, text, timestamptz) owner to fastgo_cash_writer;
alter function core.mission_cash_lines(uuid, boolean) owner to fastgo_cash_writer;
alter function gestion.cash_ceiling_json(uuid, text) owner to fastgo_cash_writer;
alter function gestion.cash_session_json(uuid, timestamptz, boolean) owner to fastgo_cash_writer;
alter function gestion.cash_collection_json(uuid, boolean) owner to fastgo_cash_writer;
alter function gestion.cash_open_step(uuid, text[]) owner to fastgo_cash_writer;
alter function gestion.cash_blocked_caller(uuid) owner to fastgo_cash_writer;
alter function gestion.cash_blocked(uuid, uuid, timestamptz) owner to fastgo_cash_writer;
alter function gestion.cash_blocked(uuid, timestamptz) owner to fastgo_cash_writer;
alter function gestion.record_cash_collection(uuid, timestamptz, jsonb) owner to fastgo_cash_writer;
alter function gestion.lock_cash_session(uuid) owner to fastgo_cash_writer;
alter function gestion.read_cash_session(uuid, timestamptz) owner to fastgo_cash_writer;
alter function gestion.declare_cash_handover(uuid, text, bigint, timestamptz) owner to fastgo_cash_writer;
alter function gestion.count_cash_session(uuid, text, bigint, text, timestamptz) owner to fastgo_cash_writer;
alter function gestion.confirm_cash_count(uuid, text, boolean, text, timestamptz) owner to fastgo_cash_writer;
alter function gestion.resolve_cash_gap(uuid, text, text, text, timestamptz) owner to fastgo_cash_writer;
alter function gestion.reconcile_cash(timestamptz) owner to fastgo_cash_writer;
revoke create on schema core, gestion from fastgo_cash_writer;
