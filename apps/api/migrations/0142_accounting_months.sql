-- XA10 (GES-05, DR02): the trial balance and the month closing of A24, on the entries of 0136.
--
-- * The books are closed up to ONE day, the last day of the last closed month: months are closed in order and only the last one is reopened. So
--   "is this day closed" is one comparison, and nothing can slip in before a closed month.
-- * A closing stores the balance of each account at the end of its month. The ledger and the trial balance start from the last closing before their
--   first day and reread only what came after it, so they do not slow down as the history grows.
-- * The entries stay derived (0136). What keeps a closed month as it was closed is `gestion.books_guard`, a trigger on each table an entry comes
--   from: it refuses a record whose accounting day is closed (22023 `monthClosed`), whichever function or login writes it.
-- * A writer takes the closing's advisory lock SHARED and then reads the closed day; a closing takes it alone. So a record saved while the month is
--   being closed is either in the stored balances or refused. The closing never queues for the lock (it tries, 55P03 when it cannot), so it cannot be part
--   of a deadlock.
-- * PROVISIONAL (lead; GES-05 is one line of the cahier, and A24 shows only the button and a list "Avant la clôture"):
--   - the accountant closes (A24's button, DR26 "Cpt G"); management reopens, with a reason: two persons, as R803 and CC2 do;
--   - only an ended month, the oldest open one; only the last closed month can be reopened;
--   - "Banque pointée" is the accountant's word (no bank statement in the platform), asked at each closing;
--   - driver cash of the month not counted yet stops the closing unless the accountant accepts it: the driver can then no longer correct that cash,
--     and a difference shows at the count. It is not a plain refusal, because a session its driver never declares cannot be counted (0035);
--   - invoices still waiting for TTN do not stop it: their amounts never change (R602, R604);
--   - "dépenses sans justificatif" of A24 is left out: the platform keeps no expense;
--   - a late correction is a new entry in the open month: a cancel (R608) and a credit note (R603) are dated the day they are made. The cash of
--     a driver is never refused, or a delivery made offline (0115, 0118: dated by the phone) could not be sent once its month is closed: the
--     collection, and the payment the platform makes of it (`cashSession`), keep their real day and are booked in the open month (`accounting_on`).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.accounting_closings (
  id uuid primary key default gen_random_uuid(),
  month date not null,
  closed_by uuid not null references core.accounts (id),
  closed_at timestamptz not null,
  -- The list "Avant la clôture" as it was at the closing.
  open_cash_sessions integer not null,
  undecided_counts integer not null,
  ttn_pending integer not null,
  reopened_by uuid references core.accounts (id),
  reopened_at timestamptz,
  reopen_reason text,
  created_at timestamptz not null default now(),
  constraint accounting_closings_month check (month = date_trunc('month', month)::date),
  constraint accounting_closings_counts check (open_cash_sessions >= 0 and undecided_counts >= 0 and ttn_pending >= 0),
  -- NULL passes a CHECK, so each side is tested with IS [NOT] NULL (RV-23).
  constraint accounting_closings_reopened check (
    (reopened_by is null and reopened_at is null and reopen_reason is null)
    or (reopened_by is not null and reopened_at is not null and reopen_reason is not null and btrim(reopen_reason) <> ''))
);
-- A month is closed once at a time; a reopened closing stays as history.
create unique index accounting_closings_one on gestion.accounting_closings (month) where reopened_at is null;

-- Debits less credits of each account at the end of the month. An account with no line is not stored.
create table gestion.accounting_closing_balances (
  closing_id uuid not null references gestion.accounting_closings (id),
  account text not null,
  balance bigint not null,
  primary key (closing_id, account)
);

create function gestion.accounting_closings_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'UPDATE' and tg_table_name = 'accounting_closings' then
    if old.reopened_at is null and new.reopened_at is not null
       and (new.id, new.month, new.closed_by, new.closed_at, new.open_cash_sessions, new.undecided_counts, new.ttn_pending, new.created_at)
           is not distinct from
           (old.id, old.month, old.closed_by, old.closed_at, old.open_cash_sessions, old.undecided_counts, old.ttn_pending, old.created_at) then
      return new;
    end if;
  end if;
  raise exception 'GES-05: a closing never changes, only its reopening is added' using errcode = 'restrict_violation';
end $$;
create trigger accounting_closings_guard before update or delete on gestion.accounting_closings
  for each row execute function gestion.accounting_closings_guard();
create trigger accounting_closings_no_truncate before truncate on gestion.accounting_closings
  for each statement execute function gestion.accounting_closings_guard();
create trigger accounting_closing_balances_guard before update or delete on gestion.accounting_closing_balances
  for each row execute function gestion.accounting_closings_guard();
create trigger accounting_closing_balances_no_truncate before truncate on gestion.accounting_closing_balances
  for each statement execute function gestion.accounting_closings_guard();

-- ---- RV-21: the app neither reads nor writes the tables -----------------------------------------------------------------------------------
alter table gestion.accounting_closings enable row level security;
alter table gestion.accounting_closings force row level security;
alter table gestion.accounting_closing_balances enable row level security;
alter table gestion.accounting_closing_balances force row level security;
revoke all on gestion.accounting_closings, gestion.accounting_closing_balances from public;
grant select, insert on gestion.accounting_closings, gestion.accounting_closing_balances to fastgo_invoice_writer;
grant update (reopened_by, reopened_at, reopen_reason) on gestion.accounting_closings to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.accounting_closings for all to fastgo_invoice_writer using (true) with check (true);
create policy invoice_writer_all on gestion.accounting_closing_balances for all to fastgo_invoice_writer using (true) with check (true);

-- The day a payment or a collection is booked when its own day was closed (see the header). NULL is the rule.
alter table gestion.payments add column accounting_on date;
alter table gestion.cash_entries add column accounting_on date;
grant select (accounting_on) on gestion.cash_entries to fastgo_invoice_writer;
comment on column gestion.cash_entries.accounting_on is
  'XA10: day of the accounting entry when collected_at was in a closed month; set by gestion.collection_books_guard only.';
comment on column gestion.payments.accounting_on is
  'XA10: day of the accounting entry when paid_on was in a closed month; set by gestion.payment_books_guard only.';

-- What a period reads, so a month costs the month and not the history.
create index payments_booked on gestion.payments ((coalesce(accounting_on, paid_on)));
create index payments_cash_entry on gestion.payments (cash_entry_id) where cash_entry_id is not null;
create index refunds_refunded_on on gestion.refunds (refunded_on);
create index cash_entries_booked on gestion.cash_entries ((coalesce(accounting_on, (collected_at at time zone 'Africa/Tunis')::date)));
create index cod_payouts_transferred_on on gestion.cod_payouts (transferred_on) where status = 'transferred';

grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

-- ---- the closed day and the guard -----------------------------------------------------------------------------------------------------------
-- The last closed day, NULL while no month is closed.
create function gestion.books_closed_through() returns date
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select (max(c.month) + interval '1 month')::date - 1 from gestion.accounting_closings c where c.reopened_at is null
$$;

-- True when `p_day` is closed. Volatile, and the lock comes first: the closed day is then read in a snapshot taken after it (READ COMMITTED).
create function gestion.books_closed_on(p_day date) returns boolean
  language plpgsql set search_path = pg_catalog, gestion, pg_temp as $$
begin
  perform pg_advisory_xact_lock_shared(hashtextextended('accountingClosing', 0));
  return coalesce(p_day <= gestion.books_closed_through(), false);
end $$;

-- The trigger's argument is the column that dates the entry: a day, or an instant taken in Africa/Tunis.
create function gestion.books_guard() returns trigger
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_value text := to_jsonb(new) ->> tg_argv[0];
  v_day date := case when length(v_value) = 10 then v_value::date else (v_value::timestamptz at time zone 'Africa/Tunis')::date end;
begin
  if gestion.books_closed_on(v_day) then
    raise exception 'the accounting month of % is closed', v_day using errcode = 'invalid_parameter_value', hint = 'monthClosed';
  end if;
  return new;
end $$;

create function gestion.payment_books_guard() returns trigger
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
begin
  if tg_op = 'UPDATE' then
    if new.accounting_on is distinct from old.accounting_on then
      raise exception 'R608: a payment never changes, only its cancellation is added' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  -- Never before the collection it takes the cash from.
  new.accounting_on := (select e.accounting_on from gestion.cash_entries e where e.id = new.cash_entry_id);
  if not gestion.books_closed_on(coalesce(new.accounting_on, new.paid_on)) then return new; end if;
  if new.source = 'cashSession' then
    -- The day it is written; that day can be closed too, for cash sent late (0123 writes it at the time of the collection).
    new.accounting_on := greatest((new.entered_at at time zone 'Africa/Tunis')::date, gestion.books_closed_through() + 1);
    return new;
  elsif new.source = 'codPayout' then
    -- The payout is refused as a whole, as its other conflicts are (0075: 55000): the next Tuesday takes the same parcels.
    raise exception 'the accounting month of % is closed', new.paid_on using errcode = '55000', hint = 'monthClosed';
  end if;
  raise exception 'the accounting month of % is closed', new.paid_on using errcode = 'invalid_parameter_value', hint = 'monthClosed';
end $$;

-- A collection of a closed day is booked on the first open day; the driver's correction of it (0054) restates the day it is booked on.
create function gestion.collection_books_guard() returns trigger
  language plpgsql security definer set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_day date := (new.collected_at at time zone 'Africa/Tunis')::date;
begin
  if tg_op = 'INSERT' then
    new.accounting_on := null;
    if gestion.books_closed_on(v_day) then new.accounting_on := gestion.books_closed_through() + 1; end if;
    return new;
  end if;
  if new.accounting_on is distinct from old.accounting_on then
    raise exception 'the accounting day of a collection never changes' using errcode = 'restrict_violation';
  end if;
  if new.collected_millimes is distinct from old.collected_millimes and gestion.books_closed_on(coalesce(new.accounting_on, v_day)) then
    raise exception 'the accounting month of % is closed', coalesce(new.accounting_on, v_day)
      using errcode = 'invalid_parameter_value', hint = 'monthClosed';
  end if;
  return new;
end $$;

revoke execute on function gestion.collection_books_guard() from public;
revoke execute on function gestion.books_closed_through() from public;
revoke execute on function gestion.books_closed_on(date) from public;
revoke execute on function gestion.books_guard() from public;
revoke execute on function gestion.payment_books_guard() from public;
-- The migrator creates the triggers below.
grant execute on function gestion.books_guard() to fastgo_migrator;
grant execute on function gestion.payment_books_guard() to fastgo_migrator;
grant execute on function gestion.collection_books_guard() to fastgo_migrator;

-- ---- the entries: 0136's accounting_lines, with `accounting_on` and its payments in two branches (one OR over two columns read them all) ------
-- A driver's corrected cash (0067, 0123: canceled by no one) restates the collection on its own day, so the payment it replaces is left out with
-- its cancel: the customer would be credited twice until the day of the correction. The same when the accountant had canceled that payment before the
-- correction: the entry then has a later payment.
-- A function of its own: written in the query, this lookup is priced for every payment and the plan reads them all.
create function gestion.payment_restated(p_id uuid) returns boolean
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select exists (select 1 from gestion.payments p join gestion.payments n on n.cash_entry_id = p.cash_entry_id and n.id <> p.id
                  where p.id = p_id and n.entered_at > p.entered_at)
$$;

create or replace function gestion.accounting_lines(p_from date, p_to date)
  returns table (entry_id text, day date, seq bigint, journal text, kind text, reference text, document_number text, party text, invoice_id uuid,
                 line integer, account text, debit bigint, credit bigint)
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  with bounds as (
    select p_from::timestamp at time zone 'Africa/Tunis' as t_from, (p_to + 1)::timestamp at time zone 'Africa/Tunis' as t_to
  ), records as (
    -- An invoice (R601, FIN-02). `invoices_total` (0063) makes the total its net, VAT and stamp; those two stay NULL while no value is decided.
    select 'invoice' as kind, i.id, null::date as on_day, i.issued_at as at, 'sales' as journal, i.number as reference, i.number as document_number,
           i.buyer_name as party, i.id as invoice_id,
           array['customers', 'revenue', 'vat', 'stamp'] as accounts,
           array[i.total_millimes, -i.net_millimes, -coalesce(i.vat_millimes, 0), -coalesce(i.stamp_millimes, 0)] as amounts
      from gestion.invoices i, bounds b where i.issued_at >= b.t_from and i.issued_at < b.t_to
    union all
    -- An issued credit note (R603), taken whole from the revenue: it has no VAT of its own yet (0065).
    select 'creditNote', c.id, null, c.issued_at, 'sales', c.number, i.number, i.buyer_name, i.id,
           array['revenue', 'customers'], array[c.total_millimes, -c.total_millimes]
      from gestion.credit_notes c join gestion.invoices i on i.id = c.invoice_id, bounds b
     where c.status = 'issued' and c.issued_at >= b.t_from and c.issued_at < b.t_to
    union all
    -- A payment, on its day or, when the books of that day were closed already, on the day it was written (`accounting_on`). Cash of a driver was
    -- already collected (below) and only leaves the cash to allocate; a COD offset pays the invoice with what GOFAST owes the merchant (0075).
    select 'payment', p.id, coalesce(p.accounting_on, p.paid_on), p.entered_at, case when p.source <> 'manual' then 'misc' when p.method = 'cash' then 'cash' else 'bank' end,
           p.reference, i.number, i.buyer_name, i.id,
           array[case p.source when 'cashSession' then 'cashToAllocate' when 'codPayout' then 'merchantCod'
                   else case p.method when 'cash' then 'cashDesk' else 'bank' end end, 'customers'], array[p.amount_millimes, -p.amount_millimes]
      from gestion.payments p join gestion.invoices i on i.id = p.invoice_id
     where coalesce(p.accounting_on, p.paid_on) between p_from and p_to
       and not (p.source = 'cashSession' and p.canceled_at is not null and (p.canceled_by is null or gestion.payment_restated(p.id)))
    union all
    -- Its cancel, an entry of its own on the day of the cancel (R608).
    select 'paymentCancel', p.id, null, p.canceled_at, case when p.source <> 'manual' then 'misc' when p.method = 'cash' then 'cash' else 'bank' end,
           p.reference, i.number, i.buyer_name, i.id,
           array[case p.source when 'cashSession' then 'cashToAllocate' when 'codPayout' then 'merchantCod'
                   else case p.method when 'cash' then 'cashDesk' else 'bank' end end, 'customers'], array[-p.amount_millimes, p.amount_millimes]
      from gestion.payments p join gestion.invoices i on i.id = p.invoice_id, bounds b
     where p.canceled_at >= b.t_from and p.canceled_at < b.t_to
       and not (p.source = 'cashSession' and p.canceled_at is not null and (p.canceled_by is null or gestion.payment_restated(p.id)))
    union all
    -- Money given back on a credit note (R606).
    select 'refund', r.id, r.refunded_on, r.entered_at, case r.method when 'cash' then 'cash' else 'bank' end, r.reference, c.number, i.buyer_name, i.id,
           array['customers', case r.method when 'cash' then 'cashDesk' else 'bank' end], array[r.amount_millimes, -r.amount_millimes]
      from gestion.refunds r join gestion.credit_notes c on c.id = r.credit_note_id join gestion.invoices i on i.id = r.invoice_id
     where r.refunded_on between p_from and p_to
    union all
    -- Cash a driver collected: freight waits for its invoice, COD is owed to the merchant (R701 to R704).
    select case e.kind when 'cod' then 'codCollected' else 'freightCollected' end, e.id, e.accounting_on, e.collected_at, 'cash', o.tracking_number, null, null, null,
           array['driverCash', case e.kind when 'cod' then 'merchantCod' else 'cashToAllocate' end],
           array[e.collected_millimes, -e.collected_millimes]
      from gestion.cash_entries e join core.orders o on o.id = e.order_id
     where coalesce(e.accounting_on, (e.collected_at at time zone 'Africa/Tunis')::date) between p_from and p_to
    union all
    -- The count of a session (R702, R703): the driver is cleared of what was expected, the cash desk gets what was counted, the rest is the gap.
    select 'cashCount', s.id, null, s.counted_at, 'cash', (select r.number from gestion.cash_receipts r where r.session_id = s.id and r.party = 'cashier'),
           null, null, null,
           array['cashDesk', 'cashGap', 'driverCash'],
           array[s.counted_millimes, s.expected_at_count_millimes - s.counted_millimes, -s.expected_at_count_millimes]
      from gestion.cash_sessions s, bounds b where s.counted_at >= b.t_from and s.counted_at < b.t_to
    union all
    -- A COD payout sent to the merchant (D10). Its deductions are payments (above); its fee is 0 by a constraint of 0075, a fee will need its line.
    select 'codPayout', k.id, k.transferred_on, k.transferred_at, 'bank', k.transfer_reference, null, c.legal_name, null,
           array['merchantCod', 'bank'], array[k.net_millimes, -k.net_millimes]
      from gestion.cod_payouts k join core.companies c on c.id = k.company_id
     where k.status = 'transferred' and k.transferred_on between p_from and p_to
  )
  select r.kind || ':' || r.id, coalesce(r.on_day, (r.at at time zone 'Africa/Tunis')::date), (extract(epoch from r.at) * 1000000)::bigint,
         r.journal, r.kind, r.reference, r.document_number, r.party, r.invoice_id,
         l.line::integer, l.account, greatest(l.amount, 0), greatest(-l.amount, 0)
    from records r cross join lateral unnest(r.accounts, r.amounts) with ordinality l (account, amount, line)
   where l.amount <> 0
$$;

-- The balance of each account before `p_from`: the last closing before that day, and the entries since.
create function gestion.accounting_opening(p_from date) returns table (account text, balance bigint)
  language plpgsql stable set search_path = pg_catalog, gestion, pg_temp as $$
declare
  v_closing uuid;
  v_since date;
begin
  select c.id, (c.month + interval '1 month')::date into v_closing, v_since
    from gestion.accounting_closings c
   where c.reopened_at is null and (c.month + interval '1 month')::date <= p_from
   order by c.month desc limit 1;
  return query
    select x.account, sum(x.amount)::bigint from (
      select b.account, b.balance as amount from gestion.accounting_closing_balances b where b.closing_id = v_closing
      union all
      select l.account, l.debit - l.credit from gestion.accounting_lines(coalesce(v_since, '-infinity'), p_from - 1) l
    ) x group by x.account;
end $$;

create or replace function gestion.accounting_ledger(p_account text, p_from date, p_to date, p_after_day date, p_after_seq bigint, p_after_entry text,
                                          p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_opening bigint;
  v_role text := gestion.ledger_reader();
  v_result jsonb;
begin
  if p_account is null or p_from is null or p_to is null or p_limit is null then
    raise exception 'p_account, p_from, p_to and p_limit are required' using errcode = 'invalid_parameter_value';
  end if;
  select coalesce(sum(o.balance), 0)::bigint into v_opening from gestion.accounting_opening(p_from) o where o.account = p_account;
  with lines as materialized (
    select l.*, v_opening + sum(l.debit - l.credit) over (order by l.day, l.seq, l.entry_id) as balance
      from gestion.accounting_lines(p_from, p_to) l where l.account = p_account
  ), page as (
    select l.* from lines l
     where p_after_day is null or (l.day, l.seq, l.entry_id) > (p_after_day, p_after_seq, p_after_entry)
     order by l.day, l.seq, l.entry_id
     limit p_limit + 1
  )
  select jsonb_build_object(
    'opening', v_opening,
    'totals', (select jsonb_build_object('debit_millimes', coalesce(sum(l.debit), 0), 'credit_millimes', coalesce(sum(l.credit), 0)) from lines l),
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'entry_id', p.entry_id, 'day', to_char(p.day, 'YYYY-MM-DD'), 'seq', p.seq::text, 'journal', p.journal,
        'source', jsonb_build_object('kind', p.kind, 'reference', gestion.ledger_reference(v_role, p.kind, p.reference), 'document_number', p.document_number, 'party', p.party,
                                     'invoice_id', p.invoice_id),
        'debit_millimes', p.debit, 'credit_millimes', p.credit, 'balance', p.balance) order by p.day, p.seq, p.entry_id) from page p), '[]'::jsonb))
    into v_result;
  return v_result;
end $$;

-- The trial balance of a period: each account that has a line in it or a balance before it. Every figure is debits less credits but the two movements.
create function gestion.accounting_balance(p_from date, p_to date) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  perform gestion.ledger_reader();
  if p_from is null or p_to is null then
    raise exception 'p_from and p_to are required' using errcode = 'invalid_parameter_value';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object('account', x.account, 'opening', x.opening, 'debit_millimes', x.debit, 'credit_millimes', x.credit)), '[]'::jsonb)
      from (select y.account, sum(y.opening)::bigint as opening, sum(y.debit)::bigint as debit, sum(y.credit)::bigint as credit
              from (select o.account, o.balance as opening, 0::bigint as debit, 0::bigint as credit from gestion.accounting_opening(p_from) o
                    union all
                    select l.account, 0, l.debit, l.credit from gestion.accounting_lines(p_from, p_to) l) y
             group by y.account) x);
end $$;

-- ---- the months ---------------------------------------------------------------------------------------------------------------------------------
-- The month to close next: the one after the last closed, else the month of the first record the platform dated itself (an amount typed with an older day
-- goes into that first closing). NULL while there is none.
create function gestion.accounting_next_month() returns date
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select coalesce(
    gestion.books_closed_through() + 1,
    date_trunc('month', least((select (min(i.issued_at) at time zone 'Africa/Tunis')::date from gestion.invoices i),
                              (select min(coalesce(e.accounting_on, (e.collected_at at time zone 'Africa/Tunis')::date)) from gestion.cash_entries e)))::date)
$$;

-- The list "Avant la clôture" for a month: what is dated up to its end.
create function gestion.accounting_month_checks(p_month date) returns table (open_cash_sessions integer, undecided_counts integer, ttn_pending integer)
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  with b as (select ((p_month + interval '1 month')::date)::timestamp at time zone 'Africa/Tunis' as t_to)
  select (select count(*) from gestion.cash_sessions s, b
           where s.counted_at is null and exists (select 1 from gestion.cash_entries e where e.session_id = s.id
                          and coalesce(e.accounting_on, (e.collected_at at time zone 'Africa/Tunis')::date) < (p_month + interval '1 month')::date))::integer,
         (select count(*) from gestion.cash_sessions s, b where s.counted_at < b.t_to and s.status <> 'closed')::integer,
         (select count(*) from gestion.ttn_submissions t
            left join gestion.invoices i on i.id = t.invoice_id left join gestion.credit_notes c on c.id = t.credit_note_id, b
           where t.status in ('queued', 'sending', 'rejected') and coalesce(i.issued_at, c.issued_at) < b.t_to)::integer
$$;

create function gestion.accounting_closing_json(p_id uuid) returns jsonb
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select jsonb_build_object(
    'month', to_char(c.month, 'YYYY-MM'),
    'closed_by', gestion.weekly_party(c.closed_by),
    'closed_at', gestion.payment_ts(c.closed_at),
    'checks', jsonb_build_object('open_cash_sessions', c.open_cash_sessions, 'undecided_counts', c.undecided_counts, 'ttn_pending', c.ttn_pending),
    'reopened', case when c.reopened_at is null then null else jsonb_build_object(
        'by', gestion.weekly_party(c.reopened_by), 'at', gestion.payment_ts(c.reopened_at), 'reason', c.reopen_reason) end)
    from gestion.accounting_closings c where c.id = p_id
$$;

-- The month to close with its list, and the last `p_limit` closings, newest first.
create function gestion.accounting_months(p_at timestamptz, p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_next date;
  k record;
begin
  perform gestion.ledger_reader();
  if p_at is null or p_limit is null then
    raise exception 'p_at and p_limit are required' using errcode = 'invalid_parameter_value';
  end if;
  v_next := gestion.accounting_next_month();
  if v_next is not null then select * into k from gestion.accounting_month_checks(v_next); end if;
  return jsonb_build_object(
    'closed_through', to_char(gestion.books_closed_through(), 'YYYY-MM-DD'),
    'next', case when v_next is null then null else jsonb_build_object(
      'month', to_char(v_next, 'YYYY-MM'),
      'ended', (v_next + interval '1 month')::date <= (p_at at time zone 'Africa/Tunis')::date,
      'checks', jsonb_build_object('open_cash_sessions', k.open_cash_sessions, 'undecided_counts', k.undecided_counts, 'ttn_pending', k.ttn_pending)) end,
    'closings', coalesce((select jsonb_agg(gestion.accounting_closing_json(c.id) order by c.closed_at desc, c.id)
                            from (select x.id, x.closed_at from gestion.accounting_closings x order by x.closed_at desc, x.id limit p_limit) c), '[]'::jsonb));
end $$;

-- Alone with the books: tried for about 3 seconds, never queued for (see the header).
create function gestion.books_lock() returns void
  language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  for n in 1..30 loop
    if pg_try_advisory_xact_lock(hashtextextended('accountingClosing', 0)) then return; end if;
    perform pg_sleep(0.1);
  end loop;
  raise exception 'the books are being written' using errcode = 'lock_not_available';
end $$;

-- Refusals: 42501; 22023 with a hint: `running`, `notNext`, `bankNotChecked`, `openCash`. A month already closed gives its closing, nothing is written.
create function gestion.close_accounting_month(p_month date, p_bank_checked boolean, p_open_cash_accepted boolean, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.credit_note_actor('accountant');
  v_id uuid;
  v_end date;
  k record;
begin
  if p_month is null or p_at is null or p_month <> date_trunc('month', p_month)::date then
    raise exception 'p_month (a first day) and p_at are required' using errcode = 'invalid_parameter_value';
  end if;
  perform gestion.books_lock();
  select c.id into v_id from gestion.accounting_closings c where c.month = p_month and c.reopened_at is null;
  if found then return gestion.accounting_closing_json(v_id); end if;
  v_end := (p_month + interval '1 month')::date - 1;
  if v_end >= (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the month is not over' using errcode = 'invalid_parameter_value', hint = 'running';
  end if;
  if p_month is distinct from gestion.accounting_next_month() then
    raise exception 'not the next month to close' using errcode = 'invalid_parameter_value', hint = 'notNext';
  end if;
  if p_bank_checked is not true then
    raise exception 'the bank is not checked' using errcode = 'invalid_parameter_value', hint = 'bankNotChecked';
  end if;
  select * into k from gestion.accounting_month_checks(p_month);
  if k.open_cash_sessions > 0 and p_open_cash_accepted is not true then
    raise exception 'cash of the month is not counted' using errcode = 'invalid_parameter_value', hint = 'openCash';
  end if;
  insert into gestion.accounting_closings (month, closed_by, closed_at, open_cash_sessions, undecided_counts, ttn_pending)
    values (p_month, v_actor, p_at, k.open_cash_sessions, k.undecided_counts, k.ttn_pending) returning id into v_id;
  -- The closing just written ends after `v_end`'s month began, so accounting_opening reads the one before it: ask for the first day of the month.
  insert into gestion.accounting_closing_balances (closing_id, account, balance)
    select v_id, x.account, sum(x.amount)::bigint from (
      select o.account, o.balance as amount from gestion.accounting_opening(p_month) o
      union all
      select l.account, l.debit - l.credit from gestion.accounting_lines(p_month, v_end) l
    ) x group by x.account;
  if (select coalesce(sum(b.balance), 0) from gestion.accounting_closing_balances b where b.closing_id = v_id) <> 0 then
    raise exception 'GES-05: the balances of the month do not sum to 0';
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'accountingMonthClosed', 'accountingMonth', to_char(p_month, 'YYYY-MM'),
            jsonb_build_object('open_cash_sessions', k.open_cash_sessions, 'undecided_counts', k.undecided_counts, 'ttn_pending', k.ttn_pending));
  return gestion.accounting_closing_json(v_id);
end $$;

-- Management only. 22023 `reasonRequired`; 55000 `notClosed`, or `notLast` when a later month is closed.
create function gestion.reopen_accounting_month(p_month date, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.credit_note_actor('management');
  v_reason text := nullif(btrim(p_reason), '');
  v_id uuid;
begin
  if p_month is null or p_at is null then
    raise exception 'p_month and p_at are required' using errcode = 'invalid_parameter_value';
  end if;
  if v_reason is null then
    raise exception 'a reason is required' using errcode = 'invalid_parameter_value', hint = 'reasonRequired';
  end if;
  perform gestion.books_lock();
  select c.id into v_id from gestion.accounting_closings c where c.month = p_month and c.reopened_at is null;
  if not found then raise exception 'the month is not closed' using errcode = '55000', hint = 'notClosed'; end if;
  if exists (select 1 from gestion.accounting_closings c where c.month > p_month and c.reopened_at is null) then
    raise exception 'a later month is closed' using errcode = '55000', hint = 'notLast';
  end if;
  update gestion.accounting_closings set reopened_by = v_actor, reopened_at = p_at, reopen_reason = v_reason where id = v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'management', 'accountingMonthReopened', 'accountingMonth', to_char(p_month, 'YYYY-MM'), jsonb_build_object('reason', v_reason));
  return gestion.accounting_closing_json(v_id);
end $$;

revoke execute on function gestion.payment_restated(uuid) from public;
revoke execute on function gestion.accounting_opening(date) from public;
revoke execute on function gestion.accounting_balance(date, date) from public;
revoke execute on function gestion.accounting_next_month() from public;
revoke execute on function gestion.accounting_month_checks(date) from public;
revoke execute on function gestion.accounting_closing_json(uuid) from public;
revoke execute on function gestion.accounting_months(timestamptz, integer) from public;
revoke execute on function gestion.books_lock() from public;
revoke execute on function gestion.close_accounting_month(date, boolean, boolean, timestamptz) from public;
revoke execute on function gestion.reopen_accounting_month(date, text, timestamptz) from public;
grant execute on function gestion.accounting_balance(date, date) to fastgo_app;
grant execute on function gestion.accounting_months(timestamptz, integer) to fastgo_app;
grant execute on function gestion.close_accounting_month(date, boolean, boolean, timestamptz) to fastgo_app;
grant execute on function gestion.reopen_accounting_month(date, text, timestamptz) to fastgo_app;

select set_config('role', 'fastgo_migrator', true);
revoke create on schema gestion from fastgo_invoice_writer;

-- ---- every record that makes an entry --------------------------------------------------------------------------------------------------------------
create trigger invoices_books before insert on gestion.invoices for each row execute function gestion.books_guard('issued_at');
create trigger credit_notes_books before update on gestion.credit_notes
  for each row when (new.status = 'issued' and old.status is distinct from 'issued') execute function gestion.books_guard('issued_at');
create trigger payments_books before insert or update on gestion.payments for each row execute function gestion.payment_books_guard();
create trigger payments_books_cancel before update on gestion.payments
  for each row when (new.canceled_at is not null and old.canceled_at is null) execute function gestion.books_guard('canceled_at');
create trigger refunds_books before insert on gestion.refunds for each row execute function gestion.books_guard('refunded_on');
create trigger cod_payouts_books before update on gestion.cod_payouts
  for each row when (new.status = 'transferred' and old.status is distinct from 'transferred') execute function gestion.books_guard('transferred_on');
create trigger cash_entries_books before insert or update on gestion.cash_entries for each row execute function gestion.collection_books_guard();
create trigger cash_sessions_books before update on gestion.cash_sessions
  for each row when (new.counted_at is not null and old.counted_at is null) execute function gestion.books_guard('counted_at');
