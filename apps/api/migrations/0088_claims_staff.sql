-- BOR2 BO-12 R804 DR21 (#275): claims as staff handle them. Contract: PR #412.
-- Numbered 0088: 0086 (ceilings) and 0087 (staff accounts) are held by open pull requests.
--
-- * The staff definers belong to `fastgo_order_writer`, as those of dispatch (0081) and zones (0084), and check the STORED role of the
--   caller (RV-19) with core.dispatch_actor. `fastgo_app` gets execute only and still writes no ticket.
-- * T30: what the customer can see is `tickets.updated_at`, `category`, `status` and the messages that are not internal. A note, a priority
--   or an assignee therefore never moves `updated_at`. The app login may read `priority`, `assignee_id` and `waiting_since` of a ticket it
--   sees (its SELECT is on the whole table, 0004): no customer route returns them, and the contract test keeps it so.
-- * `waiting_since`: since when the customer waits for an answer (R804, the 48 h are counted by the API). Null once staff answered and while
--   the claim is not `open`.
-- * PROVISIONAL (DR21 gives Agent the letter A): an agent writes on a claim that is theirs or nobody's.
-- * `archived` stays derived from the FIRST closing + 720 h (0031), never stored.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_claim_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_claim_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- core.tickets: priority, assignee, since when the customer waits ---------------------------------------------------------------
alter table core.tickets
  add column priority text not null default 'normal' constraint tickets_priority check (priority in ('critical', 'high', 'normal')),
  add column assignee_id uuid references core.accounts (id),
  add column waiting_since timestamptz;
-- No staff answer exists before this migration, so an open claim has waited since it was opened. FORCE row security applies to the owner.
alter table core.tickets no force row level security;
update core.tickets set waiting_since = created_at where status = 'open';
alter table core.tickets force row level security;
create index tickets_assignee on core.tickets (assignee_id) where assignee_id is not null;
create index tickets_queue on core.tickets (status, waiting_since);

-- A new claim waits from its opening; one that is not `open` waits for nobody (a close or a question to the customer needs no extra column).
create function core.tickets_waiting() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op = 'INSERT' then new.waiting_since := new.created_at; end if;
  if new.status <> 'open' then new.waiting_since := null; end if;
  return new;
end $$;
revoke execute on function core.tickets_waiting() from public;
create trigger tickets_waiting before insert or update on core.tickets for each row execute function core.tickets_waiting();

-- ---- the customer's reply and reopen start the wait again (0031, line for line but `waiting_since`) -------------------------------------
grant select (waiting_since), update (waiting_since) on core.tickets to fastgo_claim_writer;
grant create on schema core to fastgo_claim_writer;
select set_config('role', 'fastgo_claim_writer', true);
create or replace function core.reply_claim(p_ref text, p_body text, p_at timestamptz,
                                 out o_outcome text, out o_message uuid, out o_created_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
  v_ticket uuid;
  v_status text;
  v_first timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := core.claim_actor();
  select c.o_id, c.o_status, c.o_first_closed_at into v_ticket, v_status, v_first from core.claim_for_update(p_ref, v_role) c;
  if v_status = 'resolved' then
    o_outcome := case when p_at >= v_first + interval '720 hours' then 'archived' else 'resolved' end;
    return;
  end if;
  insert into core.ticket_messages (ticket_id, author_id, body, author_kind, created_at)
  values (v_ticket, core.app_user_id(), p_body, 'client', p_at)
  returning id, created_at into o_message, o_created_at;
  -- A second message before any answer does not push the deadline back.
  update core.tickets set status = 'open', updated_at = greatest(updated_at, p_at), waiting_since = coalesce(waiting_since, p_at)
   where id = v_ticket;
  o_outcome := 'replied';
end $$;
create or replace function core.reopen_claim(p_ref text, p_at timestamptz, out o_outcome text, out o_previous_closed_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text;
  v_ticket uuid;
  v_status text;
  v_closed timestamptz;
  v_first timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := core.claim_actor();
  select c.o_id, c.o_status, c.o_closed_at, c.o_first_closed_at into v_ticket, v_status, v_closed, v_first
    from core.claim_for_update(p_ref, v_role) c;
  if v_status <> 'resolved' then o_outcome := 'notClosed'; return; end if;
  if p_at >= v_first + interval '720 hours' then o_outcome := 'archived'; return; end if;
  update core.tickets set status = 'open', closed_at = null, updated_at = greatest(updated_at, p_at), waiting_since = p_at where id = v_ticket;
  o_previous_closed_at := v_closed;
  o_outcome := 'reopened';
end $$;
select set_config('role', 'fastgo_migrator', true);
revoke create on schema core from fastgo_claim_writer;

-- ---- the reply templates -----------------------------------------------------------------------------------------------------------
create table gestion.ticket_templates (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 80),
  body_fr text not null check (char_length(body_fr) between 1 and 2000),
  body_ar text check (char_length(body_ar) between 1 and 2000),
  body_en text check (char_length(body_en) between 1 and 2000),
  active boolean not null default true,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create unique index ticket_templates_title on gestion.ticket_templates (lower(title));
alter table gestion.ticket_templates enable row level security;
alter table gestion.ticket_templates force row level security;
revoke all on gestion.ticket_templates from public;

-- ---- fastgo_order_writer: what the staff definers need --------------------------------------------------------------------------------
grant select (id, ref, order_id, opened_by, category, status, closed_at, first_closed_at, created_at, updated_at, priority, assignee_id, waiting_since),
  insert (order_id, opened_by, category, created_at, updated_at),
  update (category, status, closed_at, updated_at, priority, assignee_id, waiting_since) on core.tickets to fastgo_order_writer;
create policy order_writer_select on core.tickets for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.tickets for insert to fastgo_order_writer
  with check (category <> 'contact' and opened_by = core.app_user_id() and status = 'open');
create policy order_writer_update on core.tickets for update to fastgo_order_writer using (true) with check (true);
grant usage on sequence core.ticket_ref_seq to fastgo_order_writer;
grant execute on function core.ticket_ref(bigint) to fastgo_order_writer;
grant select (id, ticket_id, author_id, body, is_internal, author_kind, created_at),
  insert (ticket_id, author_id, body, is_internal, author_kind, created_at) on core.ticket_messages to fastgo_order_writer;
create policy order_writer_select on core.ticket_messages for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.ticket_messages for insert to fastgo_order_writer
  with check (author_id = core.app_user_id() and author_kind = 'staff');
grant select (ticket_id, request_type, name, phone_e164, email, tracking_code) on core.ticket_contacts to fastgo_order_writer;
create policy order_writer_select on core.ticket_contacts for select to fastgo_order_writer using (true);
grant select (ticket_id) on core.ticket_files to fastgo_order_writer;
create policy order_writer_select on core.ticket_files for select to fastgo_order_writer using (true);
grant select (declared_value_millimes) on core.orders to fastgo_order_writer;
grant select (legal_name) on core.companies to fastgo_order_writer;
grant usage on schema gestion to fastgo_order_writer;
grant select (id, title, body_fr, body_ar, body_en, active), insert (title, body_fr, body_ar, body_en, created_at, updated_at),
  update (title, body_fr, body_ar, body_en, active, updated_at) on gestion.ticket_templates to fastgo_order_writer;
create policy order_writer_all on gestion.ticket_templates for all to fastgo_order_writer using (true) with check (true);

-- ---- reads -------------------------------------------------------------------------------------------------------------------------
create function core.claim_reader() returns text
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(array['management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'admin']);
  return (select a.role from core.accounts a where a.id = core.app_user_id());
end $$;

-- The active roles that handle claims (technique-api.md line 34).
create function core.claim_handlers() returns text[]
  language sql immutable set search_path = pg_catalog as $$ select array['operations', 'agent', 'customer_service', 'admin'] $$;

-- The person to answer: the owner of the order, else (a company's order) the member who opened the claim, else the one who placed the order.
-- Never a staff member who opened the claim or placed the order by phone.
create function core.claim_customer(p_ticket uuid) returns uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select a.id
    from core.tickets t
    join core.orders o on o.id = t.order_id
    cross join lateral unnest(array[o.owner_account_id, t.opened_by, o.created_by]) with ordinality as c(id, i)
    join core.accounts a on a.id = c.id and a.role in ('individual', 'merchant')
   where t.id = p_ticket and t.category <> 'contact'
   order by c.i limit 1
$$;

-- The name shown for a claim: the order's company, else its owner; a contact request gives its own.
create function core.claim_customer_name(p_ticket uuid) returns text
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select case when t.category = 'contact' then (select c.name from core.ticket_contacts c where c.ticket_id = t.id)
              else coalesce(co.legal_name, a.full_name) end
    from core.tickets t
    left join core.orders o on o.id = t.order_id
    left join core.companies co on co.id = o.owner_company_id
    left join core.accounts a on a.id = core.claim_customer(t.id)
   where t.id = p_ticket
$$;

-- GET /v1/tickets/queue: one page (p_limit + 1 rows, so the API knows whether there is more) and the counts of the tabs.
-- p_due_before: waiting since that time or earlier means late or due soon (the API holds the 48 h and the 4 h).
-- The keyset of the three open views is (priority rank, waiting_since or infinity, ref number); of the two others (-closed_at, ref number).
create function core.claim_queue(p_view text, p_category text, p_priority text, p_due_before timestamptz, p_after jsonb, p_limit integer,
                                 p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.claim_reader();
  v_actor uuid := core.app_user_id();
  v_contact boolean := v_role = any (core.claim_handlers());
  v_open boolean := p_view in ('open', 'mine', 'due_soon');
  v_archive timestamptz := p_at - interval '720 hours';
  v_items jsonb;
  v_counts jsonb;
begin
  select jsonb_build_object(
      'open', count(*) filter (where t.status <> 'resolved'),
      'mine', count(*) filter (where t.status <> 'resolved' and t.assignee_id = v_actor),
      'due_soon', count(*) filter (where t.waiting_since <= p_due_before),
      'resolved', count(*) filter (where t.status = 'resolved' and t.first_closed_at > v_archive)) into v_counts
    from core.tickets t
   where (v_contact or t.category <> 'contact')
     and (t.status <> 'resolved' or t.first_closed_at > v_archive);

  with found as (
    select t.id, t.ref, t.category, t.priority, t.status, t.order_id, t.assignee_id, t.waiting_since, t.closed_at, t.first_closed_at,
           t.created_at, t.updated_at, r.rank, r.at, substr(t.ref, 3)::bigint as n
      from core.tickets t
      cross join lateral (select
        case when v_open then case t.priority when 'critical' then 0 when 'high' then 1 else 2 end else 0 end as rank,
        case when v_open then coalesce(t.waiting_since, 'infinity') else t.closed_at end as at) r
     where (v_contact or t.category <> 'contact')
       and (p_category is null or t.category = p_category)
       and (p_priority is null or t.priority = p_priority)
       and case p_view
             when 'open' then t.status <> 'resolved'
             when 'mine' then t.status <> 'resolved' and t.assignee_id = v_actor
             when 'due_soon' then t.waiting_since <= p_due_before
             when 'resolved' then t.status = 'resolved' and t.first_closed_at > v_archive
             when 'archived' then t.status = 'resolved' and t.first_closed_at <= v_archive
             else false end
       and (p_after is null or case when v_open
             then (r.rank, r.at, substr(t.ref, 3)::bigint) > ((p_after ->> 0)::int, (p_after ->> 1)::timestamptz, (p_after ->> 2)::bigint)
             else (r.at, substr(t.ref, 3)::bigint) < ((p_after ->> 1)::timestamptz, (p_after ->> 2)::bigint) end)
     order by r.rank, case when v_open then r.at end, case when not v_open then r.at end desc,
              case when v_open then substr(t.ref, 3)::bigint end, case when not v_open then substr(t.ref, 3)::bigint end desc
     limit p_limit + 1
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'ref', f.ref, 'category', f.category, 'priority', f.priority, 'status', f.status,
      'customer_name', core.claim_customer_name(f.id),
      'order_code', o.tracking_number, 'declared_value_millimes', o.declared_value_millimes,
      'assignee', case when f.assignee_id is not null then jsonb_build_object('id', f.assignee_id, 'name', s.full_name) end,
      'waiting_since', f.waiting_since, 'first_closed_at', f.first_closed_at,
      'created_at', f.created_at, 'updated_at', f.updated_at,
      'key', jsonb_build_array(f.rank, f.at::text, f.n))
      order by f.rank, case when v_open then f.at end, case when not v_open then f.at end desc,
               case when v_open then f.n end, case when not v_open then f.n end desc), '[]'::jsonb) into v_items
    from found f
    left join core.orders o on o.id = f.order_id
    left join core.accounts s on s.id = f.assignee_id;
  return jsonb_build_object('items', v_items, 'counts', v_counts);
end $$;

-- GET /v1/tickets/{id}/staff-view, and the answer of a write. no_data_found for an unknown claim, and for a contact request to a role that
-- may not read one (the arm of the policy of 0032).
create function core.claim_staff_view(p_ref text, p_at timestamptz) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_role text := core.claim_reader();
  v_handles boolean := v_role = any (core.claim_handlers());
  v_out jsonb;
begin
  select jsonb_build_object(
      'ref', t.ref, 'category', t.category, 'priority', t.priority, 'status', t.status,
      'assignee', case when t.assignee_id is not null then jsonb_build_object('id', t.assignee_id, 'name', s.full_name) end,
      'waiting_since', t.waiting_since, 'first_closed_at', t.first_closed_at,
      'created_at', t.created_at, 'updated_at', t.updated_at,
      'can_act', v_handles
        and (v_role <> 'agent' or t.assignee_id is null or t.assignee_id = core.app_user_id())
        and (t.status <> 'resolved' or t.first_closed_at > p_at - interval '720 hours'),
      'customer', case when t.category <> 'contact' then jsonb_build_object(
          'name', core.claim_customer_name(t.id),
          'phone', case when v_handles then a.phone_e164 end,
          'locale', coalesce(a.locale, 'fr')) end,
      'order', case when o.id is not null then jsonb_build_object(
          'id', o.id, 'code', o.tracking_number, 'status', o.status, 'declared_value_millimes', o.declared_value_millimes,
          'delivered_at', (select max(e.occurred_at) from core.status_events e
                            where e.order_id = o.id and e.subject_type = 'parcel' and e.to_status = 'delivered'),
          'driver_name', (select d.full_name from core.missions m join core.accounts d on d.id = m.driver_id
                           where m.order_id = o.id and m.status in ('accepted', 'arrived', 'finished')
                             and m.end_reason is distinct from 'withdrawn' and m.end_reason is distinct from 'driverRemoved'
                           order by m.created_at desc, m.id desc limit 1)) end,
      'contact', (select jsonb_build_object('request_type', c.request_type, 'name', c.name, 'phone', c.phone_e164, 'email', c.email,
                         'tracking_code', c.tracking_code,
                         'has_file', exists (select 1 from core.ticket_files f where f.ticket_id = t.id))
                    from core.ticket_contacts c where c.ticket_id = t.id),
      'messages', (select coalesce(jsonb_agg(jsonb_build_object(
                         'id', m.id, 'author', m.author_kind,
                         'author_name', case when m.author_kind = 'contact' then core.claim_customer_name(t.id) else w.full_name end,
                         'internal', m.is_internal, 'body', m.body, 'created_at', m.created_at) order by m.created_at, m.id), '[]'::jsonb)
                     from core.ticket_messages m left join core.accounts w on w.id = m.author_id
                    where m.ticket_id = t.id)) into v_out
    from core.tickets t
    left join core.orders o on o.id = t.order_id
    left join core.accounts s on s.id = t.assignee_id
    left join core.accounts a on a.id = core.claim_customer(t.id)
   where t.ref = p_ref and (v_handles or t.category <> 'contact');
  if v_out is null then raise exception 'claim not found' using errcode = 'no_data_found'; end if;
  return v_out;
end $$;

create function core.claim_assignees() returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(core.claim_handlers());
  return (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.full_name, 'role', a.role) order by a.full_name, a.id), '[]'::jsonb)
            from core.accounts a where a.status = 'active' and a.role = any (core.claim_handlers()));
end $$;

-- ---- writes ------------------------------------------------------------------------------------------------------------------------
-- The claim a staff member writes on, locked. 42501: the role, or an agent on a colleague's claim. P0002: unknown.
create function core.claim_staff_lock(p_ref text) returns core.tickets
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
  v_ticket core.tickets;
begin
  perform core.dispatch_actor(core.claim_handlers());
  select t.id, t.order_id, t.category, t.status, t.closed_at, t.first_closed_at, t.updated_at, t.priority, t.assignee_id, t.waiting_since, t.ref
    into v_ticket.id, v_ticket.order_id, v_ticket.category, v_ticket.status, v_ticket.closed_at, v_ticket.first_closed_at, v_ticket.updated_at,
         v_ticket.priority, v_ticket.assignee_id, v_ticket.waiting_since, v_ticket.ref
    from core.tickets t where t.ref = p_ref for update;
  if not found then raise exception 'claim not found' using errcode = 'no_data_found'; end if;
  if v_ticket.assignee_id <> core.app_user_id()
     and exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.role = 'agent') then
    raise exception 'forbidden: a colleague has this claim' using errcode = 'insufficient_privilege';
  end if;
  return v_ticket;
end $$;

-- POST /v1/tickets by staff (a customer on the phone): any order. The first message is the staff member's.
create function core.create_claim_staff(p_order_code text, p_category text, p_body text, p_at timestamptz) returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_ticket uuid;
  v_ref text;
begin
  perform core.dispatch_actor(core.claim_handlers());
  select o.id into v_order from core.orders o where o.tracking_number = p_order_code;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  insert into core.tickets (order_id, opened_by, category, created_at, updated_at) values (v_order, v_actor, p_category, p_at, p_at)
    returning id, ref into v_ticket, v_ref;
  insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind, created_at)
    values (v_ticket, v_actor, p_body, false, 'staff', p_at);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'claim.opened', 'ticket', v_ref,
            jsonb_build_object('category', p_category));
  return v_ref;
end $$;

-- POST /v1/tickets/{id}/messages by staff. `resolved` or `archived`: nothing written. `noClientChannel`: a contact request has no account to
-- answer in, only notes. A note moves nothing the customer can see.
create function core.reply_claim_staff(p_ref text, p_body text, p_internal boolean, p_awaits_client boolean, p_at timestamptz,
                                       out o_outcome text, out o_message uuid, out o_created_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_t core.tickets := core.claim_staff_lock(p_ref);
begin
  if v_t.status = 'resolved' and p_at >= v_t.first_closed_at + interval '720 hours' then o_outcome := 'archived'; return; end if;
  if not p_internal then
    if v_t.category = 'contact' then o_outcome := 'noClientChannel'; return; end if;
    if v_t.status = 'resolved' then o_outcome := 'resolved'; return; end if;
  end if;
  insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind, created_at)
    values (v_t.id, core.app_user_id(), p_body, p_internal, 'staff', p_at)
    returning id, created_at into o_message, o_created_at;
  if not p_internal then
    update core.tickets set status = case when p_awaits_client then 'to_complete' else 'open' end, waiting_since = null,
           updated_at = greatest(updated_at, p_at) where id = v_t.id;
  end if;
  o_outcome := 'replied';
end $$;

-- PATCH /v1/tickets/{id}. `p_changes`: the fields sent, and only them. Archived is answered before anything else. Nothing different: no
-- write, no audit entry. Refusals (55000) carry their reason in the hint.
create function core.update_claim_staff(p_ref text, p_changes jsonb, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_t core.tickets := core.claim_staff_lock(p_ref);
  v_assignee uuid := (p_changes ->> 'assignee_id')::uuid;
  v_old jsonb;
  v_before jsonb := '{}';
  v_after jsonb := '{}';
  v_key text;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor;
  if v_t.status = 'resolved' and p_at >= v_t.first_closed_at + interval '720 hours' then
    raise exception 'archived' using errcode = 'object_not_in_prerequisite_state', hint = 'archived';
  end if;
  v_old := jsonb_build_object('priority', v_t.priority, 'category', v_t.category, 'assignee_id', v_t.assignee_id,
    'state', case when v_t.status = 'resolved' then 'resolved' else 'open' end);
  for v_key in select jsonb_object_keys(p_changes) loop
    if p_changes -> v_key is distinct from v_old -> v_key then
      v_before := v_before || jsonb_build_object(v_key, v_old -> v_key);
      v_after := v_after || jsonb_build_object(v_key, p_changes -> v_key);
    end if;
  end loop;
  if v_after ? 'category' and (v_t.category = 'contact' or v_after ->> 'category' = 'contact') then
    raise exception 'contact category' using errcode = 'object_not_in_prerequisite_state', hint = 'contactCategory';
  end if;
  if v_after ? 'assignee_id' and v_assignee is not null then
    if v_role = 'agent' and v_assignee <> v_actor then
      raise exception 'forbidden: an agent takes a claim only for themself' using errcode = 'insufficient_privilege';
    end if;
    if not exists (select 1 from core.accounts a where a.id = v_assignee and a.status = 'active' and a.role = any (core.claim_handlers())) then
      raise exception 'assignee' using errcode = 'object_not_in_prerequisite_state', hint = 'assigneeInvalid';
    end if;
  end if;
  if v_after <> '{}'::jsonb then
    update core.tickets set
        priority = coalesce(v_after ->> 'priority', priority),
        category = coalesce(v_after ->> 'category', category),
        assignee_id = case when v_after ? 'assignee_id' then v_assignee else assignee_id end,
        status = case v_after ->> 'state' when 'resolved' then 'resolved' when 'open' then 'open' else status end,
        closed_at = case v_after ->> 'state' when 'resolved' then greatest(p_at, created_at, first_closed_at) when 'open' then null else closed_at end,
        waiting_since = case v_after ->> 'state' when 'open' then p_at else waiting_since end,
        updated_at = case when v_after ? 'state' or v_after ? 'category' then greatest(updated_at, p_at) else updated_at end
      where id = v_t.id;
    if v_after ->> 'state' = 'open' then v_before := v_before || jsonb_build_object('closed_at', v_t.closed_at); end if;
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, v_role, 'claim.updated', 'ticket', p_ref, jsonb_build_object('before', v_before, 'after', v_after));
  end if;
  return core.claim_staff_view(p_ref, p_at);
end $$;

-- ---- the templates -----------------------------------------------------------------------------------------------------------------
create function core.ticket_template_json(p_id uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('id', k.id, 'title', k.title, 'body_fr', k.body_fr, 'body_ar', k.body_ar, 'body_en', k.body_en, 'active', k.active)
    from gestion.ticket_templates k where k.id = p_id
$$;

create function core.ticket_templates() returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
begin
  perform core.dispatch_actor(core.claim_handlers());
  return (select coalesce(jsonb_agg(core.ticket_template_json(k.id) order by lower(k.title)), '[]'::jsonb) from gestion.ticket_templates k);
end $$;

create function core.create_ticket_template(p_title text, p_fr text, p_ar text, p_en text, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_id uuid;
begin
  perform core.dispatch_actor(array['operations', 'customer_service', 'admin']);
  begin
    insert into gestion.ticket_templates (title, body_fr, body_ar, body_en, created_at, updated_at) values (p_title, p_fr, p_ar, p_en, p_at, p_at)
      returning id into v_id;
  exception when unique_violation then
    raise exception 'title taken' using errcode = 'object_not_in_prerequisite_state', hint = 'titleTaken';
  end;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'ticketTemplate.create', 'ticketTemplate', v_id::text,
            jsonb_build_object('before', '{}'::jsonb, 'after', core.ticket_template_json(v_id) - 'id'));
  return core.ticket_template_json(v_id);
end $$;

create function core.update_ticket_template(p_id uuid, p_changes jsonb, p_at timestamptz) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_old jsonb;
  v_before jsonb := '{}';
  v_after jsonb := '{}';
  v_key text;
begin
  perform core.dispatch_actor(array['operations', 'customer_service', 'admin']);
  perform 1 from gestion.ticket_templates k where k.id = p_id for update;
  if not found then raise exception 'template not found' using errcode = 'no_data_found'; end if;
  v_old := core.ticket_template_json(p_id);
  for v_key in select jsonb_object_keys(p_changes) loop
    if p_changes -> v_key is distinct from v_old -> v_key then
      v_before := v_before || jsonb_build_object(v_key, v_old -> v_key);
      v_after := v_after || jsonb_build_object(v_key, p_changes -> v_key);
    end if;
  end loop;
  if v_after <> '{}'::jsonb then
    begin
      update gestion.ticket_templates set
          title = coalesce(v_after ->> 'title', title),
          body_fr = coalesce(v_after ->> 'body_fr', body_fr),
          body_ar = case when v_after ? 'body_ar' then v_after ->> 'body_ar' else body_ar end,
          body_en = case when v_after ? 'body_en' then v_after ->> 'body_en' else body_en end,
          active = coalesce((v_after ->> 'active')::boolean, active),
          updated_at = p_at
        where id = p_id;
    exception when unique_violation then
      raise exception 'title taken' using errcode = 'object_not_in_prerequisite_state', hint = 'titleTaken';
    end;
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'ticketTemplate.update', 'ticketTemplate', p_id::text,
              jsonb_build_object('before', v_before, 'after', v_after));
  end if;
  return core.ticket_template_json(p_id);
end $$;

-- ---- owners and rights: the app runs the entry points only ------------------------------------------------------------------------------
revoke execute on function core.claim_reader(), core.claim_handlers(), core.claim_customer(uuid), core.claim_customer_name(uuid),
  core.claim_queue(text, text, text, timestamptz, jsonb, integer, timestamptz), core.claim_staff_view(text, timestamptz), core.claim_assignees(),
  core.claim_staff_lock(text), core.create_claim_staff(text, text, text, timestamptz),
  core.reply_claim_staff(text, text, boolean, boolean, timestamptz), core.update_claim_staff(text, jsonb, timestamptz),
  core.ticket_template_json(uuid), core.ticket_templates(), core.create_ticket_template(text, text, text, text, timestamptz),
  core.update_ticket_template(uuid, jsonb, timestamptz) from public;
grant execute on function core.claim_queue(text, text, text, timestamptz, jsonb, integer, timestamptz), core.claim_staff_view(text, timestamptz),
  core.claim_assignees(), core.create_claim_staff(text, text, text, timestamptz),
  core.reply_claim_staff(text, text, boolean, boolean, timestamptz), core.update_claim_staff(text, jsonb, timestamptz), core.ticket_templates(),
  core.create_ticket_template(text, text, text, text, timestamptz), core.update_ticket_template(uuid, jsonb, timestamptz) to fastgo_app;

grant create on schema core to fastgo_order_writer;
alter function core.claim_reader() owner to fastgo_order_writer;
alter function core.claim_handlers() owner to fastgo_order_writer;
alter function core.claim_customer(uuid) owner to fastgo_order_writer;
alter function core.claim_customer_name(uuid) owner to fastgo_order_writer;
alter function core.claim_queue(text, text, text, timestamptz, jsonb, integer, timestamptz) owner to fastgo_order_writer;
alter function core.claim_staff_view(text, timestamptz) owner to fastgo_order_writer;
alter function core.claim_assignees() owner to fastgo_order_writer;
alter function core.claim_staff_lock(text) owner to fastgo_order_writer;
alter function core.create_claim_staff(text, text, text, timestamptz) owner to fastgo_order_writer;
alter function core.reply_claim_staff(text, text, boolean, boolean, timestamptz) owner to fastgo_order_writer;
alter function core.update_claim_staff(text, jsonb, timestamptz) owner to fastgo_order_writer;
alter function core.ticket_template_json(uuid) owner to fastgo_order_writer;
alter function core.ticket_templates() owner to fastgo_order_writer;
alter function core.create_ticket_template(text, text, text, text, timestamptz) owner to fastgo_order_writer;
alter function core.update_ticket_template(uuid, jsonb, timestamptz) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;

-- ---- close_account: a claim staff opened for the person ------------------------------------------------------------------------------
-- 0076, line for line, but the open-claim check: a claim on an order the person owns blocks too, whoever opened it (B3 of 0031, PROVISIONAL,
-- G-26). Else staff would lose the name and the phone of the customer they must answer.
grant select (order_id, category) on core.tickets to fastgo_account_eraser;
create policy eraser_select_owned on core.tickets for select to fastgo_account_eraser
  using (order_id is not null and exists (select 1 from core.orders o where o.id = order_id and o.owner_account_id = core.app_user_id()));
drop function core.close_account();
create function core.close_account() returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_status text;
  v_phone text;
  v_at timestamptz := now();
  v_last_admin boolean;
begin
  if v_actor is null then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- MER6: the company's team lock BEFORE the account row (the one lock order of the team writers above).
  v_last_admin := core.team_close_lock();
  -- B1: the account row first of the person's rows, FOR UPDATE. Every writer takes it FOR SHARE before its own rows, so the order of locks is the same everywhere.
  -- No lock_timeout or statement_timeout yet (PROVISIONAL): a stuck writer holds the close. Follow-up #139.
  select a.role, a.status, a.phone_e164 into v_role, v_status, v_phone from core.accounts a where a.id = v_actor for update;
  if not found or v_role not in ('individual', 'merchant') then
    raise exception 'forbidden: not a customer account' using errcode = 'insufficient_privilege';
  end if;
  if v_status = 'closed' then return 'alreadyClosed'; end if;

  -- Q1, Q2, M1: an order the person owns, or created, that is not in a final state. The list is that of packages/domain FINAL_ORDER_STATES
  -- (as in 0012 cancel_order); the tests compare it with the domain list and with the status CHECK of 0004.
  if exists (select 1 from core.orders o
              where (o.created_by = v_actor or o.owner_account_id = v_actor)
                and o.status not in ('delivered', 'partially_delivered', 'returned', 'lost', 'canceled')) then
    return 'activeOrder';
  end if;
  -- GH-182 (R105, R605): the amount the person owes blocks the close, after the active orders and before the first write. Today the
  -- amount due is only the return balance (no invoices yet, R601 waits for the accountant); core.amount_due is the one reader (RV-15).
  if core.amount_due(v_actor) > 0 then return 'amountDue'; end if;
  -- GH-24 B3 (lead's ruling, PROVISIONAL until G-26): a claim this person opened that is not resolved blocks the close, like an active order.
  -- A resolved one does not. The messages are kept after the close (business data, G-26 "le reste gardé").
  if exists (select 1 from core.tickets t
              where t.status in ('open', 'to_complete')
                and (t.opened_by = v_actor
                     or (t.category <> 'contact' and exists (select 1 from core.orders o where o.id = t.order_id and o.owner_account_id = v_actor)))) then
    return 'openClaim';
  end if;
  -- MER6 (PRO-01, EX12): the last admin of a company that still has other members names another one or removes them first.
  if v_last_admin then return 'lastAdmin'; end if;

  -- S3: before the phone is nulled. A row the worker holds is skipped.
  if v_phone is not null then
    delete from core.outbox where id in (
      select ob.id from core.outbox ob
       where ob.topic = 'sms.code' and ob.processed_at is null and ob.payload ->> 'phone' = v_phone
         for update skip locked);
  end if;
  delete from core.idempotency_keys where account_id = v_actor::text;
  -- MER6: the answer of the invite that created this person belongs to the company's admin and leaves with its 24 h expiry (RV-18, #387).

  -- Q3: the person's own orders keep everything except the delivery instructions.
  update core.orders set delivery_instructions = '' where owner_account_id = v_actor and delivery_instructions <> '';

  -- S1: the saved rows that no order uses (also the ones "deleted" from the book, which only carry archived_at). A recipient used by an
  -- order, and an address used by an order (as its pickup address or as the address of its recipient), stay (Q1).
  update core.recipients r
     set name = null, phone_e164 = null, archived_at = coalesce(r.archived_at, v_at), erased_at = v_at
   where r.owner_account_id = v_actor and r.erased_at is null
     and not exists (select 1 from core.orders o where o.recipient_id = r.id);
  update core.addresses a
     set label = null, line = null, landmark = '', location = null, archived_at = coalesce(a.archived_at, v_at), erased_at = v_at
   where a.owner_account_id = v_actor and a.erased_at is null
     and not exists (select 1 from core.orders o where o.pickup_address_id = a.id)
     and not exists (select 1 from core.recipients r join core.orders o on o.recipient_id = r.id where r.address_id = a.id);

  update core.accounts
     set full_name = null, phone_e164 = null, email = null, google_sub = null, password_hash = null, phone_verified_at = null,
         status = 'closed', closed_at = v_at, sessions_valid_from = v_at, updated_at = v_at
   where id = v_actor;
  return 'closed';
end $$;


revoke execute on function core.close_account() from public;
grant execute on function core.close_account() to fastgo_app;
grant create on schema core to fastgo_account_eraser;
alter function core.close_account() owner to fastgo_account_eraser;
revoke create on schema core from fastgo_account_eraser;
