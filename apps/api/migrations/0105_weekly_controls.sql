-- RB1 (R706, T46): the weekly control of management. With one accountant, management checks each week the cash gaps, the canceled payments
-- and the credit notes, and marks the week as checked. (0104 is taken by another pull request.)
--
-- * Why definers: management reads neither payments nor the mark table under RLS. Both functions check the STORED role themselves
--   (management, active; 42501 = 403). EXECUTE: `fastgo_app` only. Staff and driver names only, no customer name, address or phone.
-- * `gestion.weekly_item_ids` is the one definition of what a week holds: the lists, the counts of `recent_weeks` and the counts kept with a
--   mark all come from it. A week is Monday 00:00 to the next Monday 00:00 in Africa/Tunis, half-open.
-- * A cash gap (R703) is one of two disjoint cases: (1) the counted amount is not the expected one, in the week of `counted_at`; (2) the two are
--   equal and the driver disagrees (`driver_agreed` false, the session is `gapPending`), in the week of `driver_confirmed_at`. (2) uses the date of
--   the answer: a count of an ended week can be disputed later, and by the date of the count it would enter a week already read or checked. Both
--   dates are written once and never change, so the set of an ended week stays the same, but for a step dated
--   before Monday 00:00 whose transaction commits after it (milliseconds, accepted). `driver_agreed` NULL (no answer) is no dispute (RV-23).
-- * A week with a gap still to decide (`status` other than `closed`) is not marked: the mark is final, so a decision taken after it would escape
--   the control.
-- * A mark is written once and never changed: the app has no right on the table, and a guard refuses UPDATE, DELETE and TRUNCATE.
-- * PROVISIONAL (RB1, the cahier sets none of these): the week bounds; a gap counts in the week of its count (of the driver's answer for case 2),
--   a payment in the week it was canceled, a credit note in the week it was issued; only an ended week with no open gap can be checked, and the
--   mark is final, whatever the number of accountants; 26 weeks in `recent_weeks`, so an ended week older than those is no longer announced;
--   `required` when fewer than 2 accountants are active (none counts as one).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.weekly_checks (
  week_start date primary key,
  checked_by uuid not null references core.accounts (id),
  checked_at timestamptz not null,
  -- The counts as they were at the check.
  cash_gaps integer not null,
  canceled_payments integer not null,
  credit_notes integer not null,
  created_at timestamptz not null default now(),
  constraint weekly_checks_monday check (extract(isodow from week_start) = 1),
  constraint weekly_checks_counts check (cash_gaps >= 0 and canceled_payments >= 0 and credit_notes >= 0)
);

create function gestion.weekly_checks_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'R706: the mark of a week is never changed or deleted' using errcode = 'restrict_violation';
end $$;
create trigger weekly_checks_guard before update or delete on gestion.weekly_checks
  for each row execute function gestion.weekly_checks_guard();
create trigger weekly_checks_no_truncate before truncate on gestion.weekly_checks
  for each statement execute function gestion.weekly_checks_guard();

-- ---- RV-21: the app neither reads nor writes the table -----------------------------------------------------------------------------------
alter table gestion.weekly_checks enable row level security;
alter table gestion.weekly_checks force row level security;
revoke all on gestion.weekly_checks from public;
grant select, insert on gestion.weekly_checks to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.weekly_checks for all to fastgo_invoice_writer using (true) with check (true);

-- 0075 gave (id, counted_at): the columns of a gap, read only.
grant select (driver_id, counted_by, expected_at_count_millimes, counted_millimes, count_reason, status, escalated_by, escalated_at,
              escalation_reason, resolved_decision, resolved_by, resolved_at, resolution_reason, driver_agreed, driver_confirmed_at,
              driver_reason)
  on gestion.cash_sessions to fastgo_invoice_writer;

-- The read scans 26 weeks.
create index cash_sessions_counted_at on gestion.cash_sessions (counted_at) where counted_at is not null;
create index cash_sessions_disputed_at on gestion.cash_sessions (driver_confirmed_at) where driver_agreed is false;
create index payments_canceled_at on gestion.payments (canceled_at) where canceled_at is not null;
create index credit_notes_issued_at on gestion.credit_notes (issued_at) where status = 'issued';

-- ---- what a week holds (internal: no EXECUTE for any login) --------------------------------------------------------------------------------
create function gestion.weekly_item_ids(p_week date) returns table (kind text, id uuid)
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  with w as (
    select (p_week::timestamp at time zone 'Africa/Tunis') as t_from, ((p_week + 7)::timestamp at time zone 'Africa/Tunis') as t_to
  )
  select 'cashGap', s.id from gestion.cash_sessions s, w
   where s.counted_at >= w.t_from and s.counted_at < w.t_to and s.counted_millimes <> s.expected_at_count_millimes
  union all
  select 'cashGap', s.id from gestion.cash_sessions s, w
   where s.driver_agreed is false and s.counted_millimes = s.expected_at_count_millimes
     and s.driver_confirmed_at >= w.t_from and s.driver_confirmed_at < w.t_to
  union all
  select 'canceledPayment', p.id from gestion.payments p, w where p.canceled_at >= w.t_from and p.canceled_at < w.t_to
  union all
  select 'creditNote', c.id from gestion.credit_notes c, w where c.status = 'issued' and c.issued_at >= w.t_from and c.issued_at < w.t_to
$$;

create function gestion.weekly_party(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core, pg_temp as $$
  select (select jsonb_build_object('id', a.id, 'name', coalesce(a.full_name, '')) from core.accounts a where a.id = p_id)
$$;

create function gestion.weekly_mark(p_week date) returns jsonb
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select (select jsonb_build_object('by', gestion.weekly_party(k.checked_by), 'at', gestion.payment_ts(k.checked_at))
            from gestion.weekly_checks k where k.week_start = p_week)
$$;

-- ---- the reading -----------------------------------------------------------------------------------------------------------------------------
create function gestion.weekly_control(p_week date, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  c_tz constant text := 'Africa/Tunis';
  v_current date;
  v_result jsonb;
begin
  -- A NULL user matches no account (RV-23).
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active' and a.role = 'management') then
    raise exception 'forbidden: not a reader of the weekly control' using errcode = 'insufficient_privilege';
  end if;
  if p_week is null or p_at is null or extract(isodow from p_week) <> 1 then
    raise exception 'p_week (a Monday) and p_at are required' using errcode = 'invalid_parameter_value';
  end if;
  -- The Monday of the week of `p_at` in Tunis.
  v_current := date_trunc('week', p_at at time zone c_tz)::date;

  with items as (
    select i.kind, i.id from gestion.weekly_item_ids(p_week) i
  ), gaps as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'session_id', s.id,
             'driver', gestion.weekly_party(s.driver_id),
             'counted_at', gestion.payment_ts(s.counted_at),
             'counted_by', gestion.weekly_party(s.counted_by),
             'expected_millimes', s.expected_at_count_millimes,
             'counted_millimes', s.counted_millimes,
             'gap_millimes', s.counted_millimes - s.expected_at_count_millimes,
             'count_reason', s.count_reason,
             'driver_agreed', s.driver_agreed,
             'driver_confirmed_at', gestion.payment_ts(s.driver_confirmed_at),
             'driver_reason', s.driver_reason,
             'status', s.status,
             'escalation', case when s.escalated_by is null then null else jsonb_build_object(
                 'decision', 'unjustified', 'reason', s.escalation_reason, 'by', gestion.weekly_party(s.escalated_by),
                 'at', gestion.payment_ts(s.escalated_at)) end,
             'resolution', case when s.resolved_by is null then null else jsonb_build_object(
                 'decision', s.resolved_decision, 'reason', s.resolution_reason, 'by', gestion.weekly_party(s.resolved_by),
                 'at', gestion.payment_ts(s.resolved_at)) end)
           -- The date that put the gap in the week (see `weekly_item_ids`).
           order by case when s.counted_millimes <> s.expected_at_count_millimes then s.counted_at else s.driver_confirmed_at end, s.id),
           '[]'::jsonb) as list
      from items i join gestion.cash_sessions s on s.id = i.id
     where i.kind = 'cashGap'
  ), canceled as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'payment_id', p.id,
             'invoice_id', p.invoice_id,
             'invoice_number', v.number,
             'amount_millimes', p.amount_millimes,
             'method', p.method,
             'reference', p.reference,
             'paid_on', p.paid_on,
             'entered_by', gestion.weekly_party(p.entered_by),
             'canceled_at', gestion.payment_ts(p.canceled_at),
             'canceled_by', gestion.weekly_party(p.canceled_by),
             'cancel_reason', p.cancel_reason)
           order by p.canceled_at, p.id), '[]'::jsonb) as list
      from items i join gestion.payments p on p.id = i.id join gestion.invoices v on v.id = p.invoice_id
     where i.kind = 'canceledPayment'
  ), notes as (
    select coalesce(jsonb_agg(jsonb_build_object(
             'credit_note_id', c.id,
             'number', c.number,
             'invoice_id', c.invoice_id,
             'invoice_number', v.number,
             'total_millimes', c.total_millimes,
             'reason', c.reason,
             'proposed_by', gestion.weekly_party(c.proposed_by),
             'approved_by', gestion.weekly_party(c.approved_by),
             'issued_by', gestion.weekly_party(c.issued_by),
             'issued_at', gestion.payment_ts(c.issued_at))
           order by c.number), '[]'::jsonb) as list
      from items i join gestion.credit_notes c on c.id = i.id join gestion.invoices v on v.id = c.invoice_id
     where i.kind = 'creditNote'
  ), recent as (
    -- The 26 last ended weeks, newest first.
    select coalesce(jsonb_agg(jsonb_build_object(
             'week_start', to_char(w.day, 'YYYY-MM-DD'),
             'items', (select count(*) from gestion.weekly_item_ids(w.day)),
             'check', gestion.weekly_mark(w.day))
           order by w.day desc), '[]'::jsonb) as list
      from (select v_current - 7 * n as day from generate_series(1, 26) n) w
  ), accountants as (
    select count(*) as n from core.accounts a where a.role = 'accountant' and a.status = 'active' and a.kind = 'staff'
  )
  select jsonb_build_object(
    'week_start', to_char(p_week, 'YYYY-MM-DD'),
    'week_end', to_char(p_week + 6, 'YYYY-MM-DD'),
    'ended', p_week < v_current,
    'active_accountants', accountants.n,
    'required', accountants.n < 2,
    'check', gestion.weekly_mark(p_week),
    'cash_gaps', gaps.list,
    'canceled_payments', canceled.list,
    'credit_notes', notes.list,
    'recent_weeks', recent.list)
    into v_result
    from gaps cross join canceled cross join notes cross join recent cross join accountants;
  return v_result;
end $$;

-- ---- the mark ----------------------------------------------------------------------------------------------------------------------------------
-- Management only (the STORED role, the account locked FOR SHARE). 22023: not a Monday, or (hint `running`) the week is not over at `p_at`.
-- 22023 hint `openGaps`: a cash gap of a week not yet marked is not `closed`. No lock: a closed session never reopens, so reading is enough.
-- A week already marked answers its first mark and writes nothing; two calls at once make one mark (the primary key) and one audit entry.
create function gestion.check_week(p_week date, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text := gestion.payment_actor();
  v_gaps integer;
  v_payments integer;
  v_notes integer;
  v_rows integer;
begin
  if v_role is distinct from 'management' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_week is null or p_at is null or extract(isodow from p_week) <> 1 then
    raise exception 'p_week (a Monday) and p_at are required' using errcode = 'invalid_parameter_value';
  end if;
  if p_at < ((p_week + 7)::timestamp at time zone 'Africa/Tunis') then
    raise exception 'the week is not over' using errcode = 'invalid_parameter_value', hint = 'running';
  end if;
  if not exists (select 1 from gestion.weekly_checks k where k.week_start = p_week)
     and exists (select 1 from gestion.weekly_item_ids(p_week) i join gestion.cash_sessions s on s.id = i.id
                  where i.kind = 'cashGap' and s.status <> 'closed') then
    raise exception 'a cash gap of the week is not decided' using errcode = 'invalid_parameter_value', hint = 'openGaps';
  end if;
  select count(*) filter (where i.kind = 'cashGap'), count(*) filter (where i.kind = 'canceledPayment'),
         count(*) filter (where i.kind = 'creditNote')
    into v_gaps, v_payments, v_notes
    from gestion.weekly_item_ids(p_week) i;
  insert into gestion.weekly_checks (week_start, checked_by, checked_at, cash_gaps, canceled_payments, credit_notes)
    values (p_week, v_actor, p_at, v_gaps, v_payments, v_notes)
    on conflict (week_start) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 1 then
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, v_role, 'weeklyControlChecked', 'weekly_control', to_char(p_week, 'YYYY-MM-DD'),
              jsonb_build_object('week_start', to_char(p_week, 'YYYY-MM-DD'), 'cash_gaps', v_gaps, 'canceled_payments', v_payments,
                                 'credit_notes', v_notes, 'before', jsonb_build_object('checked', false),
                                 'after', jsonb_build_object('checked', true)));
  end if;
  return gestion.weekly_mark(p_week);
end $$;

-- ---- rights --------------------------------------------------------------------------------------------------------------------------------
revoke execute on function gestion.weekly_checks_guard() from public;
revoke execute on function gestion.weekly_item_ids(date) from public;
revoke execute on function gestion.weekly_party(uuid) from public;
revoke execute on function gestion.weekly_mark(date) from public;
revoke execute on function gestion.weekly_control(date, timestamptz) from public;
revoke execute on function gestion.check_week(date, timestamptz) from public;
grant execute on function gestion.weekly_control(date, timestamptz) to fastgo_app;
grant execute on function gestion.check_week(date, timestamptz) to fastgo_app;

-- ---- ownership (at the end of the file) --------------------------------------------------------------------------------------------
grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.weekly_item_ids(date) owner to fastgo_invoice_writer;
alter function gestion.weekly_party(uuid) owner to fastgo_invoice_writer;
alter function gestion.weekly_mark(date) owner to fastgo_invoice_writer;
alter function gestion.weekly_control(date, timestamptz) owner to fastgo_invoice_writer;
alter function gestion.check_week(date, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
