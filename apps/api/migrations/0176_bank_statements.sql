-- FIN-11 (YB2): the accountant imports a bank statement and matches its lines to payments ALREADY entered. PROVISIONAL: the cahier names the
-- feature only; the windows (45 days before, 7 after), the reference rule and the limits are ours.
--
-- * R-A: a match is a link (`gestion.bank_line_payments`). Nothing here creates, changes, settles or cancels a payment or an invoice, and no
--   accounting entry is made, in any month.
-- * A line never changes content: only its decision (matched, set aside) does. A removed statement keeps its row; its lines are deleted.
-- * The texts are read and reduced by the API with @fastgo/domain (`bankLineKey`, `bankRuns`): SQL only compares them.
-- * RV-21: the app reads under RLS and writes nothing. The writers are definers of fastgo_invoice_writer that check the STORED role (RV-19).
-- * Lock order: the account (advisory, imports and removals), then the lines, then the payments by id. A cancel holds its payment and then
--   takes the line it is linked to; a match never holds a linked payment while it waits for a line.
-- Errors: 42501 forbidden, 40001 state conflict, 22023 rule refusals (the hint says which one). NULL: not found.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

create table gestion.bank_statements (
  id uuid primary key default gen_random_uuid(),
  -- the order of the imports: "the last of its account" (R-F)
  seq bigint generated always as identity,
  account text not null,
  account_key text not null,
  file_name text not null,
  sha256 text not null,
  columns jsonb not null,
  imported_by uuid not null references core.accounts (id),
  imported_at timestamptz not null,
  first_day date not null,
  last_day date not null,
  line_count integer not null,
  known_count integer not null,
  look_alike_count integer not null,
  skipped jsonb not null,
  removed_at timestamptz,
  removed_by uuid references core.accounts (id),
  constraint bank_statements_account check (char_length(account) between 1 and 60 and account_key <> ''),
  constraint bank_statements_file_name check (char_length(file_name) between 1 and 200),
  constraint bank_statements_sha256 check (sha256 ~ '^[0-9a-f]{64}$'),
  constraint bank_statements_counts check (line_count >= 0 and known_count >= 0 and look_alike_count >= 0),
  -- RV-23: IS NULL only, no branch can answer NULL
  constraint bank_statements_removal check ((removed_at is null) = (removed_by is null))
);
-- R-C: one file once, whatever the account or the columns, also for two calls at once.
create unique index bank_statements_file on gestion.bank_statements (sha256) where removed_at is null;
create index bank_statements_account_last on gestion.bank_statements (account_key, seq desc) where removed_at is null;
create index bank_statements_listed on gestion.bank_statements (imported_at desc, seq desc) where removed_at is null;

create table gestion.bank_lines (
  id uuid primary key default gen_random_uuid(),
  -- the order in the file, for the pages of one day
  seq bigint generated always as identity,
  statement_id uuid not null references gestion.bank_statements (id),
  account_key text not null,
  day date not null,
  amount_millimes bigint not null,
  label text not null,
  reference text,
  line_key text not null,
  occurrence integer not null,
  automatic boolean not null default false,
  matched_at timestamptz,
  matched_by uuid references core.accounts (id),
  set_aside_at timestamptz,
  set_aside_by uuid references core.accounts (id),
  set_aside_reason text,
  constraint bank_lines_amount check (amount_millimes <> 0),
  constraint bank_lines_label check (char_length(label) between 1 and 300),
  constraint bank_lines_reference check (char_length(reference) between 1 and 100),
  constraint bank_lines_occurrence check (occurrence >= 1),
  -- RV-23: every branch is IS [NOT] NULL or a NOT NULL column.
  constraint bank_lines_matched check (
    (matched_at is null and matched_by is null and not automatic)
    or (matched_at is not null and ((automatic and matched_by is null) or (not automatic and matched_by is not null)))),
  constraint bank_lines_set_aside check (
    (set_aside_at is null and set_aside_by is null and set_aside_reason is null)
    or (set_aside_at is not null and set_aside_by is not null and set_aside_reason is not null
        and char_length(btrim(set_aside_reason)) between 1 and 200)),
  constraint bank_lines_one_decision check (matched_at is null or set_aside_at is null),
  constraint bank_lines_outgoing check (amount_millimes > 0 or (matched_at is null and set_aside_at is null))
);
-- R-D: what makes a line known. The text key is hashed to stay small in the index.
create unique index bank_lines_known on gestion.bank_lines (account_key, day, amount_millimes, md5(line_key), occurrence);
create index bank_lines_listed on gestion.bank_lines (day desc, seq desc);
-- R-E: the same line under another account name
create index bank_lines_alike on gestion.bank_lines (day, amount_millimes, md5(line_key));
create index bank_lines_statement on gestion.bank_lines (statement_id, day desc, seq desc);

create table gestion.bank_line_payments (
  -- R-H: one payment belongs to one line at most
  payment_id uuid primary key references gestion.payments (id),
  line_id uuid not null references gestion.bank_lines (id) on delete cascade
);
create index bank_line_payments_line on gestion.bank_line_payments (line_id);

-- R-I, R-J: the payments that can be matched, by amount and day.
create index payments_matchable on gestion.payments (amount_millimes, paid_on)
  where source = 'manual' and method in ('transfer', 'check') and canceled_at is null;

-- A line never changes content: only its decision moves.
create function gestion.bank_lines_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if (new.id, new.seq, new.statement_id, new.account_key, new.day, new.amount_millimes, new.label, new.reference, new.line_key, new.occurrence)
     is distinct from
     (old.id, old.seq, old.statement_id, old.account_key, old.day, old.amount_millimes, old.label, old.reference, old.line_key, old.occurrence)
  then
    raise exception 'FIN-11: a bank line never changes content' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger bank_lines_guard before update on gestion.bank_lines
  for each row execute function gestion.bank_lines_guard();

-- ---- RV-21: the app reads under RLS (the accountant only, DR26), writes nothing --------------------------------------------------------
select core.protect('gestion.bank_statements', 'select', false);
select core.protect('gestion.bank_lines', 'select', false);
select core.protect('gestion.bank_line_payments', 'select', false);
create policy bank_statements_select on gestion.bank_statements for select to fastgo_app using (core.actor_has('accountant'));
create policy bank_lines_select on gestion.bank_lines for select to fastgo_app using (core.actor_has('accountant'));
create policy bank_line_payments_select on gestion.bank_line_payments for select to fastgo_app using (core.actor_has('accountant'));

grant select, insert on gestion.bank_statements to fastgo_invoice_writer;
grant update (line_count, known_count, look_alike_count, removed_at, removed_by) on gestion.bank_statements to fastgo_invoice_writer;
grant select, insert, delete on gestion.bank_lines to fastgo_invoice_writer;
grant update (automatic, matched_at, matched_by, set_aside_at, set_aside_by, set_aside_reason) on gestion.bank_lines to fastgo_invoice_writer;
grant select, insert, delete on gestion.bank_line_payments to fastgo_invoice_writer;
create policy invoice_writer_all on gestion.bank_statements for all to fastgo_invoice_writer using (true) with check (true);
create policy invoice_writer_all on gestion.bank_lines for all to fastgo_invoice_writer using (true) with check (true);
create policy invoice_writer_all on gestion.bank_line_payments for all to fastgo_invoice_writer using (true) with check (true);

grant create on schema gestion to fastgo_invoice_writer;
select set_config('role', 'fastgo_invoice_writer', true);

-- ---- the actor and the JSON --------------------------------------------------------------------------------------------------------------
create function gestion.bank_accountant() returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if gestion.payment_actor() is distinct from 'accountant' then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  return core.app_user_id();
end $$;

create function gestion.bank_payment_json(p_payment uuid) returns jsonb
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select jsonb_build_object('id', p.id, 'invoice_id', p.invoice_id, 'invoice_number', i.number, 'customer_name', coalesce(i.buyer_name, ''),
                            'amount_millimes', p.amount_millimes, 'method', p.method, 'reference', p.reference, 'paid_on', p.paid_on)
    from gestion.payments p join gestion.invoices i on i.id = p.invoice_id
   where p.id = p_payment
$$;

-- The lines of one page. R-J: the matchable payments of the amounts asked for are read once and grouped by day (delivery prices repeat),
-- then each line to match counts those of its window.
create function gestion.bank_lines_json(p_lines uuid[]) returns table (line_id uuid, body jsonb)
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  with page as materialized (
    select l.*, s.account,
           case when l.amount_millimes < 0 then 'outgoing' when l.matched_at is not null then 'matched'
                when l.set_aside_at is not null then 'setAside' else 'toMatch' end as state
      from gestion.bank_lines l join gestion.bank_statements s on s.id = l.statement_id
     where l.id = any (p_lines)
  ), free as materialized (
    select p.amount_millimes, p.paid_on, count(*) as payments, (array_agg(p.id))[1] as payment_id
      from gestion.payments p
     where p.source = 'manual' and p.method in ('transfer', 'check') and p.canceled_at is null
       and p.amount_millimes in (select g.amount_millimes from page g where g.state = 'toMatch')
       and p.paid_on between (select min(g.day) from page g) - 45 and (select max(g.day) from page g) + 7
       and not exists (select 1 from gestion.bank_line_payments b where b.payment_id = p.id)
     group by p.amount_millimes, p.paid_on
  )
  select l.id, jsonb_build_object(
    'id', l.id, 'statement_id', l.statement_id, 'account', l.account, 'day', l.day, 'label', l.label, 'reference', l.reference,
    'amount_millimes', l.amount_millimes, 'state', l.state, 'automatic', l.automatic, 'matched_at', gestion.payment_ts(l.matched_at),
    'set_aside_reason', l.set_aside_reason,
    'payments', coalesce((select jsonb_agg(gestion.bank_payment_json(b.payment_id) order by b.payment_id)
                            from gestion.bank_line_payments b where b.line_id = l.id), '[]'::jsonb),
    'suggested_payment', case when l.state = 'toMatch' then
      (select case when sum(f.payments) = 1 then gestion.bank_payment_json((array_agg(f.payment_id))[1]) end
         from free f where f.amount_millimes = l.amount_millimes and f.paid_on between l.day - 45 and l.day + 7) end)
    from page l
$$;

create function gestion.bank_line_json(p_line uuid) returns jsonb
  language sql stable set search_path = pg_catalog, gestion, pg_temp as $$
  select j.body from gestion.bank_lines_json(array[p_line]) j
$$;

create function gestion.bank_statement_json(p_statement uuid) returns jsonb
  language sql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
  select jsonb_build_object(
    'id', s.id, 'account', s.account, 'file_name', s.file_name, 'columns', s.columns, 'imported_at', gestion.payment_ts(s.imported_at),
    'imported_by_name', (select a.full_name from core.accounts a where a.id = s.imported_by),
    'first_day', s.first_day, 'last_day', s.last_day, 'line_count', s.line_count, 'known_count', s.known_count,
    'look_alike_count', s.look_alike_count, 'skipped', s.skipped,
    -- R-F
    'removable', s.removed_at is null
      and not exists (select 1 from gestion.bank_statements n where n.account_key = s.account_key and n.removed_at is null and n.seq > s.seq)
      and not exists (select 1 from gestion.bank_lines l
                       where l.statement_id = s.id and (l.matched_by is not null or l.set_aside_at is not null)))
    from gestion.bank_statements s where s.id = p_statement
$$;

-- ---- the import ---------------------------------------------------------------------------------------------------------------------------
-- p_lines: [{row, day, label, reference, amount_millimes, key, label_runs, reference_runs}], `key` = bankLineKey, `*_runs` = bankRuns joined
-- by one space. p_refs: {payment id: bankReferenceRuns(its reference)}, the references the API read; whether each payment can still be
-- matched is judged here, the chosen ones again under lock. `known_rows` in the answer: the file's rows taken as already known.
create function gestion.import_bank_statement(p_account text, p_account_key text, p_file_name text, p_sha256 text, p_columns jsonb,
                                              p_lines jsonb, p_skipped jsonb, p_refs jsonb, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.bank_accountant();
  v_role constant text := 'accountant';
  v_id uuid;
  v_account text;
  v_total integer;
  v_added integer;
  v_alike integer;
  v_known integer[];
  v_new jsonb;
  v_lines uuid[];
  v_pays uuid[];
  v_matched uuid[];
begin
  if p_at is null or p_lines is null or p_refs is null or p_skipped is null or coalesce(jsonb_array_length(p_lines), 0) = 0 then
    raise exception 'invalid statement' using errcode = 'invalid_parameter_value';
  end if;
  -- one import or removal of an account at a time
  perform pg_advisory_xact_lock(hashtextextended('bankAccount:' || p_account_key, 0));
  -- the spelling of the first statement of the account
  select s.account into v_account from gestion.bank_statements s
   where s.account_key = p_account_key and s.removed_at is null order by s.seq limit 1;
  select count(*)::integer into v_total from jsonb_array_elements(p_lines);
  insert into gestion.bank_statements (account, account_key, file_name, sha256, columns, imported_by, imported_at, first_day, last_day,
                                       line_count, known_count, look_alike_count, skipped)
    select coalesce(v_account, p_account), p_account_key, p_file_name, p_sha256, p_columns, v_actor, p_at, min(x.day), max(x.day), 0, 0, 0, p_skipped
      from jsonb_to_recordset(p_lines) x (day date)
    on conflict (sha256) where removed_at is null do nothing
    returning id into v_id;
  if v_id is null then
    raise exception 'the file was imported already' using errcode = 'serialization_failure', hint = 'alreadyImported';
  end if;
  -- R-D: the n-th of identical lines in the file; a line an earlier statement has is not added again
  with x as materialized (
    select gen_random_uuid() as id, y.*, row_number() over (partition by y.day, y.amount_millimes, y.key order by y."row") as occurrence
      from jsonb_to_recordset(p_lines) y ("row" integer, day date, label text, reference text, amount_millimes bigint, key text,
                                          label_runs text, reference_runs text)
  ), added as (
    insert into gestion.bank_lines (id, statement_id, account_key, day, amount_millimes, label, reference, line_key, occurrence)
      select x.id, v_id, p_account_key, x.day, x.amount_millimes, x.label, x.reference, x.key, x.occurrence from x order by x."row"
      on conflict (account_key, day, amount_millimes, md5(line_key), occurrence) do nothing
      returning id
  )
  select count(a.id)::integer,
         coalesce(array_agg(x."row" order by x."row") filter (where a.id is null), '{}'),
         coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'day', x.day, 'amount_millimes', x.amount_millimes, 'label_runs', x.label_runs,
                                               'reference_runs', x.reference_runs))
                    filter (where a.id is not null and x.amount_millimes > 0), '[]'::jsonb)
    into v_added, v_known, v_new
    from x left join added a on a.id = x.id;
  -- R-E: the same line (day, amount, text) under another account name; or, on this account, another text exists on that day and amount when the smallest or the largest of the other statements' texts differs; never pair by
  -- pair, many lines share a day and an amount
  with others as materialized (
    select o.day, o.amount_millimes, min(o.line_key) as first_key, max(o.line_key) as last_key
      from gestion.bank_lines o
     where o.account_key = p_account_key and o.statement_id <> v_id
       and o.day between (select s.first_day from gestion.bank_statements s where s.id = v_id)
                     and (select s.last_day from gestion.bank_statements s where s.id = v_id)
     group by o.day, o.amount_millimes
  )
  select count(*)::integer into v_alike from gestion.bank_lines n
    left join others o on o.day = n.day and o.amount_millimes = n.amount_millimes
   where n.statement_id = v_id
     and (o.first_key <> n.line_key or o.last_key <> n.line_key
          or exists (select 1 from gestion.bank_lines a
                      where a.day = n.day and a.amount_millimes = n.amount_millimes and md5(a.line_key) = md5(n.line_key)
                        and a.account_key <> p_account_key));
  -- R-I: one payment only for the line, and no other new line claims it. A reference is found as a sequence of whole runs of the line's
  -- label or of its reference, never across the two. Delivery prices repeat, so lines and payments of one amount are never compared pair by
  -- pair: the references of an amount are grouped (same reference, same day), and a line is cut into the windows of n runs that start like
  -- one of them, then looked up by equality. `BANK_LIMITS.referenceRuns` (10) bounds n and the frame that holds a window.
  with refs as materialized (
    select p.amount_millimes as amount, r.ref, p.paid_on, count(*) as payments, (array_agg(p.id))[1] as payment_id
      from (select key::uuid as id, value as ref from jsonb_each_text(p_refs)) r
      join gestion.payments p on p.id = r.id and p.source = 'manual' and p.method in ('transfer', 'check') and p.canceled_at is null
     where not exists (select 1 from gestion.bank_line_payments b where b.payment_id = p.id)
     group by p.amount_millimes, r.ref, p.paid_on
  ), lengths as materialized (
    select distinct r.amount, split_part(r.ref, ' ', 1) as first_run, cardinality(string_to_array(r.ref, ' ')) as n from refs r
  ), starts as (
    -- at each run of a text, that run and the 9 that follow
    select l.id as line_id, l.day, l.amount_millimes as amount,
           array_agg(u.run) over (partition by l.id, t.of order by u.g rows between current row and 9 following) as runs
      from jsonb_to_recordset(v_new) l (id uuid, day date, amount_millimes bigint, label_runs text, reference_runs text)
     cross join lateral (values (1, l.label_runs), (2, l.reference_runs)) t (of, text)
     cross join lateral unnest(string_to_array(t.text, ' ')) with ordinality u (run, g)
  ), pieces as (
    -- a window cut short by the end of its text is shorter than n runs and equals no reference of n
    select x.line_id, x.day, x.amount, array_to_string(x.runs[1 : k.n], ' ') as piece
      from starts x
      join lengths k on k.amount = x.amount and k.first_run = x.runs[1]
  ), fits as materialized (
    -- a text can hold one reference twice: once per line here
    select distinct x.line_id, r.amount, r.ref, r.paid_on, r.payments, r.payment_id
      from pieces x
      join refs r on r.amount = x.amount and r.ref = x.piece and r.paid_on between x.day - 45 and x.day + 7
  ), counted as (
    select f.line_id, f.payment_id, sum(f.payments) over (partition by f.line_id) as of_line,
           count(*) over (partition by f.amount, f.ref, f.paid_on) as of_payment
      from fits f
  )
  select array_agg(a.line_id order by a.payment_id), array_agg(a.payment_id order by a.payment_id) into v_lines, v_pays
    from counted a where a.of_line = 1 and a.of_payment = 1;
  if v_pays is not null then
    -- under lock, by id: a cancel waits for this transaction, or has ended and is seen by the next statement
    perform 1 from gestion.payments p where p.id = any (v_pays) order by p.id for no key update;
    with linked as (
      insert into gestion.bank_line_payments (payment_id, line_id)
        select c.payment_id, c.line_id from unnest(v_pays, v_lines) c (payment_id, line_id)
          join gestion.payments p on p.id = c.payment_id and p.canceled_at is null
          join gestion.bank_lines l on l.id = c.line_id and l.amount_millimes = p.amount_millimes
        on conflict (payment_id) do nothing
        returning line_id
    )
    select array_agg(k.line_id) into v_matched from linked k;
    update gestion.bank_lines set matched_at = p_at, automatic = true where id = any (v_matched);
  end if;
  update gestion.bank_statements set line_count = v_added, known_count = v_total - v_added, look_alike_count = v_alike where id = v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'bankStatementImported', 'bankStatement', v_id::text,
            jsonb_build_object('account', coalesce(v_account, p_account), 'file_name', p_file_name, 'line_count', v_added,
              'known_count', v_total - v_added, 'look_alike_count', v_alike, 'matched_count', coalesce(cardinality(v_matched), 0),
              'skipped_count', jsonb_array_length(p_skipped)));
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    select v_actor, v_role, 'bankLineMatched', 'bankLine', b.line_id::text,
           jsonb_build_object('payment_ids', jsonb_build_array(b.payment_id), 'automatic', true)
      from gestion.bank_line_payments b where b.line_id = any (v_matched);
  return gestion.bank_statement_json(v_id)
         || jsonb_build_object('matched_count', coalesce(cardinality(v_matched), 0), 'known_rows', to_jsonb(v_known));
end $$;

-- ---- the removal (R-F) ----------------------------------------------------------------------------------------------------------------------
-- False: no such statement. Sent again for a removed one: true and nothing written.
create function gestion.remove_bank_statement(p_id uuid, p_at timestamptz) returns boolean
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.bank_accountant();
  s record;
  v_lines integer;
begin
  select b.account_key, b.account, b.seq into s from gestion.bank_statements b where b.id = p_id;
  if not found then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended('bankAccount:' || s.account_key, 0));
  if exists (select 1 from gestion.bank_statements b where b.id = p_id and b.removed_at is not null) then return true; end if;
  if exists (select 1 from gestion.bank_statements b where b.account_key = s.account_key and b.removed_at is null and b.seq > s.seq) then
    raise exception 'a later statement of the account exists' using errcode = 'serialization_failure', hint = 'notLast';
  end if;
  -- the lines first, so a match or a set-aside in progress ends before they are judged
  perform 1 from gestion.bank_lines l where l.statement_id = p_id order by l.id for update;
  if exists (select 1 from gestion.bank_lines l where l.statement_id = p_id and (l.matched_by is not null or l.set_aside_at is not null)) then
    raise exception 'a line was decided by a person' using errcode = 'serialization_failure', hint = 'linesDecided';
  end if;
  delete from gestion.bank_lines l where l.statement_id = p_id;
  get diagnostics v_lines = row_count;
  update gestion.bank_statements set removed_at = p_at, removed_by = v_actor where id = p_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'bankStatementRemoved', 'bankStatement', p_id::text,
            jsonb_build_object('account', s.account, 'line_count', v_lines));
  return true;
end $$;

-- ---- the decisions of a person ---------------------------------------------------------------------------------------------------------------
create function gestion.match_bank_line(p_line uuid, p_payments uuid[], p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.bank_accountant();
  l record;
  v_given integer := coalesce(cardinality(p_payments), 0);
  v_found integer;
  v_sum numeric;
begin
  select b.amount_millimes, b.matched_at, b.set_aside_at into l from gestion.bank_lines b where b.id = p_line for update;
  if not found then return null; end if;
  if l.amount_millimes < 0 or l.matched_at is not null or l.set_aside_at is not null then
    raise exception 'the line is not to match' using errcode = 'serialization_failure', hint = 'notToMatch';
  end if;
  if v_given not between 1 and 50 or (select count(distinct x) from unnest(p_payments) x) <> v_given then
    raise exception 'invalid payments' using errcode = 'invalid_parameter_value', hint = 'notMatchable';
  end if;
  -- under lock, by id: a cancel or another match waits, or has ended and is seen by the next statement
  perform 1 from gestion.payments p where p.id = any (p_payments) order by p.id for no key update;
  select count(*)::integer, sum(p.amount_millimes) into v_found, v_sum from gestion.payments p
   where p.id = any (p_payments) and p.source = 'manual' and p.method in ('transfer', 'check') and p.canceled_at is null
     and not exists (select 1 from gestion.bank_line_payments b where b.payment_id = p.id);
  if v_found <> v_given then
    raise exception 'a payment cannot be matched' using errcode = 'invalid_parameter_value', hint = 'notMatchable';
  end if;
  if v_sum <> l.amount_millimes then
    raise exception 'the sum is not the line amount' using errcode = 'invalid_parameter_value', hint = 'sumDiffers';
  end if;
  insert into gestion.bank_line_payments (payment_id, line_id) select x, p_line from unnest(p_payments) x;
  update gestion.bank_lines set matched_at = p_at, matched_by = v_actor where id = p_line;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'bankLineMatched', 'bankLine', p_line::text,
            jsonb_build_object('payment_ids', to_jsonb(p_payments), 'automatic', false));
  return gestion.bank_line_json(p_line);
end $$;

create function gestion.set_aside_bank_line(p_line uuid, p_reason text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.bank_accountant();
  v_reason text := nullif(btrim(p_reason), '');
  l record;
begin
  if v_reason is null then raise exception 'a reason is required' using errcode = 'invalid_parameter_value', hint = 'required'; end if;
  select b.amount_millimes, b.matched_at, b.set_aside_at into l from gestion.bank_lines b where b.id = p_line for update;
  if not found then return null; end if;
  if l.amount_millimes < 0 or l.matched_at is not null or l.set_aside_at is not null then
    raise exception 'the line is not to match' using errcode = 'serialization_failure', hint = 'notToMatch';
  end if;
  update gestion.bank_lines set set_aside_at = p_at, set_aside_by = v_actor, set_aside_reason = v_reason where id = p_line;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'bankLineSetAside', 'bankLine', p_line::text, '{}');
  return gestion.bank_line_json(p_line);
end $$;

create function gestion.reopen_bank_line(p_line uuid, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.bank_accountant();
  l record;
begin
  select b.matched_at, b.set_aside_at into l from gestion.bank_lines b where b.id = p_line for update;
  if not found then return null; end if;
  if l.matched_at is null and l.set_aside_at is null then
    raise exception 'the line was not decided' using errcode = 'serialization_failure', hint = 'notDecided';
  end if;
  delete from gestion.bank_line_payments where line_id = p_line;
  update gestion.bank_lines
     set automatic = false, matched_at = null, matched_by = null, set_aside_at = null, set_aside_by = null, set_aside_reason = null
   where id = p_line;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, 'accountant', 'bankLineReopened', 'bankLine', p_line::text, '{}');
  return gestion.bank_line_json(p_line);
end $$;

-- R-L: a canceled payment frees its whole line, in the transaction of the cancel. Nothing here can refuse the cancel.
create function gestion.bank_free_canceled() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_line uuid;
begin
  select b.line_id into v_line from gestion.bank_line_payments b where b.payment_id = new.id;
  if not found then return null; end if;
  perform 1 from gestion.bank_lines l where l.id = v_line for update;
  -- another cancel or a removal may have freed it while this one waited
  if not exists (select 1 from gestion.bank_line_payments b where b.payment_id = new.id and b.line_id = v_line) then return null; end if;
  delete from gestion.bank_line_payments b where b.line_id = v_line;
  update gestion.bank_lines set automatic = false, matched_at = null, matched_by = null where id = v_line;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (new.canceled_by, (select a.role from core.accounts a where a.id = new.canceled_by), 'bankLineReopened', 'bankLine', v_line::text,
            jsonb_build_object('canceled_payment_id', new.id));
  return null;
end $$;

-- ---- the reads -------------------------------------------------------------------------------------------------------------------------------
-- `_at` / `_day`, `_seq` are the cursor keys the API removes.
create function gestion.list_bank_statements(p_after_at timestamptz, p_after_id uuid, p_limit integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.bank_accountant();
begin
  return coalesce((
    select jsonb_agg(gestion.bank_statement_json(x.id)
             || jsonb_build_object('_c', to_char(x.imported_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
             order by x.imported_at desc, x.seq desc)
      from (select s.id, s.imported_at, s.seq from gestion.bank_statements s
             -- two imports of one instant follow the order they were made in; the cursor names the last row, removed or not
             where s.removed_at is null and (p_after_at is null or (s.imported_at, s.seq)
                     < (p_after_at, (select c.seq from gestion.bank_statements c where c.id = p_after_id)))
             order by s.imported_at desc, s.seq desc limit p_limit) x), '[]'::jsonb);
end $$;

create function gestion.list_bank_lines(p_state text, p_statement uuid, p_account_key text, p_from date, p_to date,
                                        p_after_day date, p_after_seq bigint, p_limit integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.bank_accountant();
  v_counts jsonb;
  v_items jsonb;
begin
  -- the counts of the same filters without the state
  select jsonb_build_object(
      'to_match', count(*) filter (where l.amount_millimes > 0 and l.matched_at is null and l.set_aside_at is null),
      'matched', count(*) filter (where l.matched_at is not null),
      'set_aside', count(*) filter (where l.set_aside_at is not null),
      'outgoing', count(*) filter (where l.amount_millimes < 0))
    into v_counts
    from gestion.bank_lines l
   where (p_statement is null or l.statement_id = p_statement) and (p_account_key is null or l.account_key = p_account_key)
     and (p_from is null or l.day >= p_from) and (p_to is null or l.day <= p_to);
  with x as materialized (select l.id, l.day, l.seq from gestion.bank_lines l
           where (p_statement is null or l.statement_id = p_statement) and (p_account_key is null or l.account_key = p_account_key)
             and (p_from is null or l.day >= p_from) and (p_to is null or l.day <= p_to)
             and (p_state is null or p_state = case when l.amount_millimes < 0 then 'outgoing' when l.matched_at is not null then 'matched'
                                                    when l.set_aside_at is not null then 'setAside' else 'toMatch' end)
             and (p_after_day is null or (l.day, l.seq) < (p_after_day, p_after_seq))
           order by l.day desc, l.seq desc limit p_limit
  )
  select coalesce(jsonb_agg(j.body || jsonb_build_object('_day', x.day, '_seq', x.seq::text) order by x.day desc, x.seq desc), '[]'::jsonb)
    into v_items
    from x join gestion.bank_lines_json(array(select y.id from x y)) j on j.line_id = x.id;
  return jsonb_build_object('items', v_items, 'counts', v_counts);
end $$;

-- Without `p_q`: the window of R-I, the amount of the line first, then the nearest day. With it: no window. NULL: no such line.
create function gestion.bank_line_candidates(p_line uuid, p_q text, p_limit integer) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_actor uuid := gestion.bank_accountant();
  l record;
begin
  select b.day, b.amount_millimes into l from gestion.bank_lines b where b.id = p_line;
  if not found then return null; end if;
  return coalesce((
    select jsonb_agg(gestion.bank_payment_json(x.id) order by x.rank)
      from (select p.id,
                   row_number() over (order by (p.amount_millimes = l.amount_millimes) desc, abs(p.paid_on - l.day), p.paid_on desc, p.id) as rank
              from gestion.payments p join gestion.invoices i on i.id = p.invoice_id
             where p.source = 'manual' and p.method in ('transfer', 'check') and p.canceled_at is null
               and not exists (select 1 from gestion.bank_line_payments b where b.payment_id = p.id)
               and case when p_q is null then p.paid_on between l.day - 45 and l.day + 7
                        else strpos(lower(i.number), lower(p_q)) > 0 or strpos(lower(coalesce(i.buyer_name, '')), lower(p_q)) > 0
                             or strpos(lower(p.reference), lower(p_q)) > 0 end
             order by rank limit p_limit) x), '[]'::jsonb);
end $$;

revoke execute on function gestion.bank_accountant(), gestion.bank_payment_json(uuid), gestion.bank_line_json(uuid),
  gestion.bank_lines_json(uuid[]),
  gestion.bank_statement_json(uuid), gestion.bank_free_canceled() from public;
revoke execute on function gestion.import_bank_statement(text, text, text, text, jsonb, jsonb, jsonb, jsonb, timestamptz),
  gestion.remove_bank_statement(uuid, timestamptz), gestion.match_bank_line(uuid, uuid[], timestamptz),
  gestion.set_aside_bank_line(uuid, text, timestamptz), gestion.reopen_bank_line(uuid, timestamptz),
  gestion.list_bank_statements(timestamptz, uuid, integer),
  gestion.list_bank_lines(text, uuid, text, date, date, date, bigint, integer), gestion.bank_line_candidates(uuid, text, integer) from public;
grant execute on function gestion.import_bank_statement(text, text, text, text, jsonb, jsonb, jsonb, jsonb, timestamptz),
  gestion.remove_bank_statement(uuid, timestamptz), gestion.match_bank_line(uuid, uuid[], timestamptz),
  gestion.set_aside_bank_line(uuid, text, timestamptz), gestion.reopen_bank_line(uuid, timestamptz),
  gestion.list_bank_statements(timestamptz, uuid, integer),
  gestion.list_bank_lines(text, uuid, text, date, date, date, bigint, integer), gestion.bank_line_candidates(uuid, text, integer) to fastgo_app;
-- the migrator creates the trigger below
grant execute on function gestion.bank_free_canceled() to fastgo_migrator;

select set_config('role', 'none', true);
revoke create on schema gestion from fastgo_invoice_writer;
create trigger payments_free_bank_line after update of canceled_at on gestion.payments
  for each row when (old.canceled_at is null and new.canceled_at is not null)
  execute function gestion.bank_free_canceled();
