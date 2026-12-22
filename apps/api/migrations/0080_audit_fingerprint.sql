-- ADM1 (R805, T49, DR35): the fingerprint of each audit entry, the chain that links them, and the check of both.
--
-- What this can show: an entry edited, removed or given another place directly in the database (by someone who can get past the
-- append-only triggers), and a link of the chain edited, removed or moved (`sealed_at` is information only: the chain does not cover it).
-- What it cannot show on its own: someone who can rewrite the log AND the whole chain after it, or cut the end of both, leaves a chain
-- that checks. That is only caught by comparing with a copy of the head kept outside the database, which is why the worker logs the head
-- after every pass that sealed something. An entry not linked yet (at most about a minute) is covered by its own fingerprint only, so
-- it can still be rewritten with its fingerprint, or removed, without a trace.

-- The fingerprint: SHA-256 of the row's values, each quoted as an SQL literal, so a NULL differs from an empty text (RV-23) and no value
-- can pass for two. `at` goes in as epoch microseconds: no session setting (TimeZone, DateStyle) changes the result. An infinite time has
-- no epoch and goes in as its text. A forged entry has to show, not stop the check: only one text of over
-- 500 MB, which no honest entry holds, makes it fail, and then with an error, never as `intact`.
create function gestion.audit_fingerprint(
  p_id uuid, p_at timestamptz, p_actor_id uuid, p_actor_role text, p_action text, p_entity text, p_entity_id text, p_details jsonb,
  p_request_id text
) returns text language sql immutable set search_path = pg_catalog as $$
  select encode(sha256(convert_to(concat_ws(',',
    quote_nullable(p_id::text),
    quote_nullable(case when isfinite(p_at) then trunc(extract(epoch from p_at) * 1000000)::text else p_at::text end),
    quote_nullable(p_actor_id::text), quote_nullable(p_actor_role), quote_nullable(p_action), quote_nullable(p_entity),
    quote_nullable(p_entity_id), quote_nullable(p_details::text), quote_nullable(p_request_id)), 'UTF8')), 'hex')
$$;
-- A pure function of its arguments. Every role that writes an entry calls it through the trigger, today's and those to come.
grant execute on function gestion.audit_fingerprint(uuid, timestamptz, uuid, text, text, text, text, jsonb, text) to public;

alter table gestion.audit_events add column fingerprint text;

create function gestion.audit_events_fingerprint() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  -- Always overwritten: what the caller sent is not trusted.
  new.fingerprint := gestion.audit_fingerprint(new.id, new.at, new.actor_id, new.actor_role, new.action, new.entity, new.entity_id,
    new.details, new.request_id);
  return new;
end $$;
create trigger audit_events_fingerprint before insert on gestion.audit_events
  for each row execute function gestion.audit_events_fingerprint();

-- The entries written before this migration. The table forces RLS and is append-only: both lifted for the one statement, in the same
-- transaction.
alter table gestion.audit_events no force row level security;
alter table gestion.audit_events disable trigger audit_events_no_change;
update gestion.audit_events set fingerprint =
  gestion.audit_fingerprint(id, at, actor_id, actor_role, action, entity, entity_id, details, request_id);
alter table gestion.audit_events enable trigger audit_events_no_change;
alter table gestion.audit_events force row level security;
alter table gestion.audit_events alter column fingerprint set not null;

-- The list reads newest first by (at, id), and the sealer reads by (at, id): one index for both.
create index audit_events_at_id on gestion.audit_events (at, id);
drop index gestion.audit_events_at;

-- ---- the chain -----------------------------------------------------------------------------------------------------------------------
create table gestion.audit_seals (
  seq bigint primary key check (seq > 0),
  event_id uuid not null unique references gestion.audit_events (id),
  fingerprint text not null,
  chain text not null,
  sealed_at timestamptz not null default now()
);
select core.protect('gestion.audit_seals', 'select', false);
-- In a sub-select the role is read once per statement, not once per row: the check reads the whole log. Same rule as 0003.
create policy audit_seals_select_app on gestion.audit_seals for select to fastgo_app using ((select core.staff_reads_audit()));
alter policy audit_select_app on gestion.audit_events using ((select core.staff_reads_audit()));

create function gestion.audit_seals_immutable() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  raise exception 'audit_seals is append-only (% refused)', tg_op using errcode = 'insufficient_privilege';
end $$;
create trigger audit_seals_no_change before update or delete on gestion.audit_seals
  for each row execute function gestion.audit_seals_immutable();
create trigger audit_seals_no_truncate before truncate on gestion.audit_seals
  for each statement execute function gestion.audit_seals_immutable();

-- The worker links the entries: of an entry it reads the id, the time and the fingerprint, never what it says.
grant select (id, at, fingerprint) on gestion.audit_events to fastgo_worker;
create policy audit_select_worker on gestion.audit_events for select to fastgo_worker using (true);
grant select, insert on gestion.audit_seals to fastgo_worker;
create policy audit_seals_select_worker on gestion.audit_seals for select to fastgo_worker using (true);
create policy audit_seals_insert_worker on gestion.audit_seals for insert to fastgo_worker with check (true);

-- Links up to `p_limit` entries that have no link, oldest first, and returns the new head (no row when nothing was linked). One sealer at
-- a time (the lock ends with the transaction). Only entries from one day before the last linked one are looked at: `at` is the start of
-- the writing transaction, so a long one commits behind newer entries. An older one stays unlinked, and the check counts it as waiting. The
-- writer of an entry can give it any time, so one dated in the future never moves that day past the moment it was linked.
create function gestion.seal_audit_events(p_limit int) returns table (seq bigint, chain text)
  language plpgsql set search_path = pg_catalog as $$
#variable_conflict use_column
declare
  v_seq bigint;
  v_chain text;
  v_from timestamptz;
  v_event record;
  v_sealed boolean := false;
begin
  perform pg_advisory_xact_lock(hashtextextended('auditSeal', 0));
  select s.seq, s.chain into v_seq, v_chain from gestion.audit_seals s order by s.seq desc limit 1;
  v_seq := coalesce(v_seq, 0);
  v_chain := coalesce(v_chain, '');
  select least(e.at, s.sealed_at) - interval '24 hours' into v_from
    from gestion.audit_seals s join gestion.audit_events e on e.id = s.event_id order by s.seq desc limit 1;
  for v_event in
    select e.id, e.fingerprint from gestion.audit_events e
     where e.at >= coalesce(v_from, '-infinity') and not exists (select 1 from gestion.audit_seals s where s.event_id = e.id)
     order by e.at, e.id limit p_limit
  loop
    v_seq := v_seq + 1;
    v_chain := encode(sha256(convert_to(v_chain || ':' || v_seq || ':' || v_event.fingerprint, 'UTF8')), 'hex');
    insert into gestion.audit_seals (seq, event_id, fingerprint, chain) values (v_seq, v_event.id, v_event.fingerprint, v_chain);
    v_sealed := true;
  end loop;
  if v_sealed then
    return query select v_seq, v_chain;
  end if;
end $$;
revoke execute on function gestion.seal_audit_events(int) from public;
grant execute on function gestion.seal_audit_events(int) to fastgo_worker;

-- The check of the whole log, in one statement (one snapshot). Under the caller's rights: the RLS of both tables applies.
--   altered: the content no longer gives the fingerprint of the entry, or that of its link; missing: a link whose entry is gone;
--   broken_links: a link that does not follow from the one before (its number, or its chain value); waiting: entries not linked.
--   The first problem is the oldest: linked ones by their number, then the altered entries not linked, by time.
create function gestion.audit_integrity()
  returns table (
    events bigint, sealed bigint, waiting bigint, altered bigint, missing bigint, broken_links bigint,
    first_kind text, first_event_id uuid, first_link bigint, head_link bigint, head_fingerprint text, checked_at timestamptz
  )
  language sql stable set search_path = pg_catalog as $$
  with entries as (
    select e.id, e.at, e.fingerprint,
           gestion.audit_fingerprint(e.id, e.at, e.actor_id, e.actor_role, e.action, e.entity, e.entity_id, e.details, e.request_id) as now_is
      from gestion.audit_events e
  ),
  links as (
    select s.seq, s.event_id, s.fingerprint, s.chain,
           lag(s.seq) over w as previous_seq, lag(s.chain) over w as previous_chain
      from gestion.audit_seals s window w as (order by s.seq)
  ),
  joined as (
    select l.seq, l.event_id as linked_id, l.chain, e.id, e.at,
           e.id is not null and (e.now_is is distinct from e.fingerprint
             or (l.seq is not null and e.fingerprint is distinct from l.fingerprint)) as is_altered,
           l.seq is not null and e.id is null as is_missing,
           l.seq is not null and (l.seq <> coalesce(l.previous_seq, 0) + 1
             or l.chain is distinct from encode(sha256(convert_to(coalesce(l.previous_chain, '') || ':' || l.seq || ':' || l.fingerprint, 'UTF8')), 'hex')
           ) as is_broken
      from entries e full join links l on l.event_id = e.id
  ),
  first as (
    select case when j.is_missing then 'missing' when j.is_altered then 'altered' else 'brokenLink' end as kind,
           coalesce(j.id, j.linked_id) as event_id, j.seq
      from joined j
     where j.is_altered or j.is_missing or j.is_broken
     order by j.seq nulls last, j.at, j.id
     limit 1
  ),
  head as (select l.seq, l.chain from links l order by l.seq desc limit 1)
  select count(j.id), count(j.seq), count(*) filter (where j.seq is null),
         count(*) filter (where j.is_altered), count(*) filter (where j.is_missing), count(*) filter (where j.is_broken),
         (select kind from first), (select event_id from first), (select seq from first),
         (select seq from head), (select chain from head), statement_timestamp()
    from joined j
$$;
revoke execute on function gestion.audit_integrity() from public;
grant execute on function gestion.audit_integrity() to fastgo_app;
