-- R801, T48 (ESP-06): a claim `damage` or `loss` states when it was found, and is taken until 48 hours after the latest of that finding,
-- the last delivery and, for a loss, its validation by GOFAST. 0127 belongs to another open lane.
--
-- * The rule is packages/domain (claims/report-delay.ts); the API applies it. The database stores the statement and gives the dates.
-- * The three new columns may be NULL (another category, an older claim, a day with no hour).
-- * `late_reason` is why staff took a late claim: the customer never reads it. The app login's SELECT on core.tickets becomes a list of
--   columns without it; the staff read it through core.claim_staff_view only.
-- * core.claim_report_facts is the read of the dates, on the STORED account (RV-19). It belongs to fastgo_order_writer, which already
--   reads every table it needs (0011, 0028, 0088, 0110): no new grant for it.
-- * The two writers take the new values last, with a default: the API of the previous version keeps working during the deploy. Their
--   bodies are those of 0110, line for line but the columns of the insert.

do $$
declare
  v_role text;
begin
  foreach v_role in array array['fastgo_order_writer', 'fastgo_claim_writer'] loop
    if not pg_has_role(current_user, v_role, 'SET') then
      raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', v_role;
    end if;
  end loop;
end $$;

-- ---- the schema ----------------------------------------------------------------------------------------------------------------------
-- RV-23: an hour needs its day (NULL hour: the check passes); a late reason is NULL or 1 to 500 characters with one that is not blank.
alter table core.tickets
  add column found_on date,
  add column found_time time,
  add column late_reason text,
  add constraint tickets_found_time check (found_time is null or found_on is not null),
  add constraint tickets_late_reason check (late_reason is null or (char_length(late_reason) <= 500 and late_reason ~ '\S'));

-- The app login: every column but `late_reason` (a later column is added here by its migration, on purpose).
revoke select on core.tickets from fastgo_app;
grant select (id, ref, order_id, opened_by, category, status, closed_at, first_closed_at, archived_at, created_at, updated_at, priority,
              assignee_id, waiting_since, found_on, found_time) on core.tickets to fastgo_app;

-- ---- fastgo_order_writer -------------------------------------------------------------------------------------------------------------
grant select (found_on, found_time, late_reason), insert (found_on, found_time, late_reason) on core.tickets to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- The dates R801 counts from, for an order the caller may claim on: a customer their own, a merchant their company's while a member,
-- a claim handler any. No row otherwise. Picked up: the EARLIEST of the order reaching `picked_up` and a parcel `taken` (a parcel can be
-- taken then lost without the order reaching `picked_up`). Delivered: as core.claim_staff_view.
create function core.claim_report_facts(p_order_code text)
  returns table (o_ordered_at timestamptz, o_picked_up_at timestamptz, o_delivered_at timestamptz, o_loss_validated_at timestamptz)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  if not found then raise exception 'forbidden: no active account' using errcode = 'insufficient_privilege'; end if;
  return query
    select o.created_at,
           (select min(e.occurred_at) from core.status_events e
             where e.order_id = o.id and ((e.subject_type = 'order' and e.to_status = 'picked_up')
                                       or (e.subject_type = 'parcel' and e.to_status = 'taken'))),
           (select max(e.occurred_at) from core.status_events e
             where e.order_id = o.id and e.subject_type = 'parcel' and e.to_status = 'delivered'),
           (select max(d.validated_at) from core.loss_declarations d where d.order_id = o.id)
      from core.orders o
     where o.tracking_number = p_order_code
       and case
             when v_role = 'individual' then o.owner_account_id = v_actor
             when v_role = 'merchant' then o.owner_company_id = core.app_company_id() and exists (
               select 1 from core.company_members c
                where c.account_id = v_actor and c.company_id = o.owner_company_id and c.removed_at is null)
             else v_role = any (core.claim_handlers()) end;
end $$;

-- ---- the staff writer and view (0110) ------------------------------------------------------------------------------------------------
drop function core.create_claim_staff(text, text, text, timestamptz, uuid[]);
create function core.create_claim_staff(p_order_code text, p_category text, p_body text, p_at timestamptz,
                                        p_files uuid[] default null, p_found_on date default null,
                                        p_found_time time default null, p_late_reason text default null) returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_order uuid;
  v_ticket uuid;
  v_message uuid;
  v_ref text;
begin
  perform core.dispatch_actor(core.claim_handlers());
  select o.id into v_order from core.orders o where o.tracking_number = p_order_code;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  insert into core.tickets (order_id, opened_by, category, created_at, updated_at, found_on, found_time, late_reason)
    values (v_order, v_actor, p_category, p_at, p_at, p_found_on, p_found_time, p_late_reason)
    returning id, ref into v_ticket, v_ref;
  insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind, created_at)
    values (v_ticket, v_actor, p_body, false, 'staff', p_at) returning id into v_message;
  perform core.attach_claim_files(v_ticket, v_message, p_files, p_at);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'claim.opened', 'ticket', v_ref,
            jsonb_build_object('category', p_category));
  return v_ref;
end $$;

create or replace function core.claim_staff_view(p_ref text, p_at timestamptz) returns jsonb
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
      -- R801. `loss_validated_at` is not in the answer: the API reads it to compute `report_due_at`, then drops it.
      'found_on', t.found_on, 'found_time', to_char(t.found_time, 'HH24:MI'), 'late_reason', t.late_reason,
      'loss_validated_at', (select max(d.validated_at) from core.loss_declarations d where d.order_id = o.id),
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
                         -- GH-413: the form's own file is the one with no message (a note may carry files too).
                         'has_file', exists (select 1 from core.ticket_files f where f.ticket_id = t.id and f.message_id is null),
                         'file', (select jsonb_build_object('id', x.id, 'name', core.claim_file_name(t.ref, x.mime_type),
                                                            'content_type', x.mime_type, 'size_bytes', x.size_bytes,
                                                            'state', core.claim_file_state(x.scanned_at, x.refused_at))
                                    from core.ticket_files f join core.files x on x.id = f.file_id
                                   where f.ticket_id = t.id and f.message_id is null limit 1))
                    from core.ticket_contacts c where c.ticket_id = t.id),
      'messages', (select coalesce(jsonb_agg(jsonb_build_object(
                         'id', m.id, 'author', m.author_kind,
                         'author_name', case when m.author_kind = 'contact' then core.claim_customer_name(t.id) else w.full_name end,
                         'internal', m.is_internal, 'body', m.body, 'created_at', m.created_at,
                         'attachments', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.file_name,
                                                  'content_type', x.mime_type, 'size_bytes', x.size_bytes) order by f.position), '[]'::jsonb)
                                           from core.ticket_files f join core.files x on x.id = f.file_id
                                          where f.message_id = m.id)) order by m.created_at, m.id), '[]'::jsonb)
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

revoke execute on function core.claim_report_facts(text), core.create_claim_staff(text, text, text, timestamptz, uuid[], date, time, text) from public;
grant execute on function core.claim_report_facts(text),
  core.create_claim_staff(text, text, text, timestamptz, uuid[], date, time, text) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the client writer (0110) --------------------------------------------------------------------------------------------------------
grant insert (found_on, found_time) on core.tickets to fastgo_claim_writer;
grant create on schema core to fastgo_claim_writer;
select set_config('role', 'fastgo_claim_writer', true);

drop function core.create_claim(text, text, text, timestamptz, uuid[]);
create function core.create_claim(p_order_code text, p_category text, p_body text, p_at timestamptz,
                                  p_files uuid[] default null, p_found_on date default null,
                                  p_found_time time default null) returns text
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_order uuid;
  v_ticket uuid;
  v_message uuid;
  v_ref text;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_role := core.claim_actor();
  select o.id into v_order from core.orders o
   where o.tracking_number = p_order_code
     and case v_role when 'individual' then o.owner_account_id = v_actor else o.owner_company_id = core.app_company_id() end;
  if not found then raise exception 'order not found' using errcode = 'no_data_found'; end if;
  insert into core.tickets (order_id, opened_by, category, created_at, updated_at, found_on, found_time)
  values (v_order, v_actor, p_category, p_at, p_at, p_found_on, p_found_time)
  returning id, ref into v_ticket, v_ref;
  insert into core.ticket_messages (ticket_id, author_id, body, author_kind, created_at) values (v_ticket, v_actor, p_body, 'client', p_at) returning id into v_message;
  perform core.attach_claim_files(v_ticket, v_message, p_files, p_at);
  return v_ref;
end $$;

revoke execute on function core.create_claim(text, text, text, timestamptz, uuid[], date, time) from public;
grant execute on function core.create_claim(text, text, text, timestamptz, uuid[], date, time) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_claim_writer;
