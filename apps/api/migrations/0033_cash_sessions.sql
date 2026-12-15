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
create unique index cash_entries_one_freight on gestion.cash_entries (mission_id) where kind = 'freight';
create unique index cash_entries_one_cod on gestion.cash_entries (mission_id, parcel_id) where kind = 'cod';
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
  constraint staff_alerts_kind check (kind in ('ceilingWarn', 'cashCeiling', 'cashNotRemitted', 'cashGap', 'cashEscalated')),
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
