-- GH-413 (ESP-06, BO-12, DR21, EX10, T30): attachments on the messages of a claim. 0108 and 0109 belong to other open lanes.
--
-- * Upload first, then send: a scanned and stored file waits in core.claim_uploads until a message takes it (createTicket,
--   createTicketMessage), within 24 hours; the worker erases the others. A row there means "not sent": sending deletes it.
-- * PROVISIONAL (no figure in the cahier): a file that is on a claim is kept as long as the claim; 20 unsent uploads an account.
-- * The app login has no right on the new table or the new columns: every read and write is a definer (RV-21) that checks the STORED
--   account (RV-19). The definers belong to fastgo_order_writer; the two expiry functions to fastgo_account_eraser.
-- * The four writers of 0031 and 0088 take `p_files` last, with a default: the API of the previous version keeps working during the
--   deploy. Their bodies are line for line but the attach call.
-- * The file of a contact request (no message) has no verdict until a handler opens it (core.contact_file_verdict). A refused one keeps
--   its core.files row (`refused_at`); its object is queued for erasure.
-- * Locks: a send deletes the upload row, the expiry deletes it too; the one that comes second waits and finds it gone, so no file of a
--   claim is ever queued for erasure.

do $$
declare
  v_role text;
begin
  foreach v_role in array array['fastgo_order_writer', 'fastgo_claim_writer', 'fastgo_account_eraser'] loop
    if not pg_has_role(current_user, v_role, 'SET') then
      raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', v_role;
    end if;
  end loop;
end $$;

-- ---- the schema ----------------------------------------------------------------------------------------------------------------------
-- RV-23: both new columns may be NULL. `file_name` is NULL for a contact form's file (the check then passes, as wanted).
alter table core.files
  add column file_name text constraint files_file_name check (file_name is null or char_length(file_name) between 1 and 100),
  add column refused_at timestamptz,
  add constraint files_one_verdict check (scanned_at is null or refused_at is null);

create table core.claim_uploads (
  file_id uuid primary key references core.files (id),
  account_id uuid not null references core.accounts (id),
  created_at timestamptz not null
);
create index claim_uploads_account on core.claim_uploads (account_id);
create index claim_uploads_created on core.claim_uploads (created_at);
alter table core.claim_uploads enable row level security;
alter table core.claim_uploads force row level security;
revoke all on core.claim_uploads from public;

-- Both NULL for a contact form's file, both set for a message's (the first CHECK). The composite key: the message is one of the SAME
-- claim. At most 5 a message (CLAIM_ATTACHMENT_MAX_FILES of packages/domain): positions 1 to 5, each once.
alter table core.ticket_messages add constraint ticket_messages_id_ticket unique (id, ticket_id);
alter table core.ticket_files
  add column message_id uuid,
  add column position smallint,
  add constraint ticket_files_message_pair check ((message_id is null) = (position is null)),
  add constraint ticket_files_position check (position is null or position between 1 and 5),
  add constraint ticket_files_message_position unique (message_id, position),
  add constraint ticket_files_message foreign key (message_id, ticket_id) references core.ticket_messages (id, ticket_id);
-- The contact writer (0032) writes the form's file only.
alter policy contact_writer_insert on core.ticket_files with check (message_id is null);

-- ---- fastgo_order_writer -------------------------------------------------------------------------------------------------------------
grant insert (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at, file_name),
  select (size_bytes, file_name, refused_at), update (scanned_at, refused_at) on core.files to fastgo_order_writer;
create policy order_writer_claim_select on core.files for select to fastgo_order_writer
  using (exists (select 1 from core.ticket_files t where t.file_id = files.id));
create policy order_writer_claim_insert on core.files for insert to fastgo_order_writer
  with check (scanned_at is not null and refused_at is null and storage_key like 'claim/%');
-- The verdict of a contact form's file.
create policy order_writer_claim_update on core.files for update to fastgo_order_writer
  using (exists (select 1 from core.ticket_files t where t.file_id = files.id and t.message_id is null))
  with check (exists (select 1 from core.ticket_files t where t.file_id = files.id and t.message_id is null));

grant select (file_id, message_id, position), insert (ticket_id, file_id, message_id, position) on core.ticket_files to fastgo_order_writer;
create policy order_writer_insert on core.ticket_files for insert to fastgo_order_writer with check (message_id is not null);

grant select (file_id, account_id, created_at), insert (file_id, account_id, created_at), delete on core.claim_uploads
  to fastgo_order_writer;
create policy order_writer_select on core.claim_uploads for select to fastgo_order_writer using (account_id = core.app_user_id());
create policy order_writer_insert on core.claim_uploads for insert to fastgo_order_writer with check (account_id = core.app_user_id());
create policy order_writer_delete on core.claim_uploads for delete to fastgo_order_writer using (account_id = core.app_user_id());
grant select (removed_at) on core.company_members to fastgo_order_writer;

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- POST /v1/ticket-attachments. A dry run (every file value NULL) lets the API answer before it scans or stores anything; the write
-- checks again under the lock on the account, so two uploads cannot both take the last place.
create function core.create_claim_upload(p_key text, p_mime text, p_size integer, p_sha text, p_name text, p_at timestamptz)
  returns table (o_verdict text, o_file uuid)
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_file uuid := gen_random_uuid();
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if (p_key is null) <> (p_mime is null) or (p_key is null) <> (p_size is null) or (p_key is null) <> (p_sha is null)
     or (p_key is null) <> (p_name is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from core.accounts a
    where a.id = v_actor and a.status = 'active'
      and a.role in ('individual', 'merchant', 'operations', 'agent', 'customer_service', 'admin')
      for no key update;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  -- PROVISIONAL: what one account can store without sending anything. An expired one no longer counts while it waits for the daily pass.
  if (select count(*) from core.claim_uploads u where u.account_id = v_actor and u.created_at > p_at - interval '24 hours') >= 20 then
    raise exception 'too many unsent uploads' using errcode = '55000', hint = 'tooManyUnsent';
  end if;
  if p_key is null then
    return query select 'open'::text, null::uuid;
    return;
  end if;
  insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at, file_name)
    values (v_file, p_key, p_mime, p_size, p_sha, p_at, p_at, p_name);
  insert into core.claim_uploads (file_id, account_id, created_at) values (v_file, v_actor, p_at);
  return query select 'stored'::text, v_file;
end $$;

-- Internal: the writers of a message call it, in their transaction. The caller's own uploads of the last 24 hours only; one answer for
-- an unknown, foreign, sent or expired id, and the whole message is rolled back.
create function core.attach_claim_files(p_ticket uuid, p_message uuid, p_files uuid[], p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_count integer;
begin
  if p_files is null or cardinality(p_files) = 0 then return; end if;
  if cardinality(p_files) <= 5 and array_position(p_files, null) is null
     and (select count(distinct f) from unnest(p_files) f) = cardinality(p_files) then
    delete from core.claim_uploads u
     where u.file_id = any (p_files) and u.account_id = core.app_user_id() and u.created_at > p_at - interval '24 hours';
    get diagnostics v_count = row_count;
    if v_count = cardinality(p_files) then
      insert into core.ticket_files (ticket_id, file_id, message_id, position)
        select p_ticket, f.id, p_message, f.n from unnest(p_files) with ordinality as f(id, n);
      return;
    end if;
  end if;
  raise exception 'attachment not found' using errcode = '22023', hint = 'attachmentNotFound';
end $$;

create function core.claim_file_name(p_ref text, p_mime text) returns text
  language sql immutable set search_path = pg_catalog as $$
  select p_ref || '.' || case p_mime when 'image/jpeg' then 'jpg' when 'image/png' then 'png' when 'image/webp' then 'webp' else 'pdf' end
$$;

create function core.claim_file_state(p_scanned timestamptz, p_refused timestamptz) returns text
  language sql immutable set search_path = pg_catalog as $$
  select case when p_refused is not null then 'infected' when p_scanned is not null then 'clean' else 'unscanned' end
$$;

-- The files of the messages a customer reads: their own claim (a merchant: the company's, while a member), never of an internal note (T30).
create function core.claim_attachments(p_ref text)
  returns table (o_message uuid, o_id uuid, o_name text, o_mime text, o_size integer)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  return query
    select m.id, x.id, x.file_name, x.mime_type, x.size_bytes
      from core.tickets t
      join core.orders o on o.id = t.order_id
      join core.ticket_messages m on m.ticket_id = t.id and not m.is_internal
      join core.ticket_files f on f.message_id = m.id
      join core.files x on x.id = f.file_id
     where t.ref = p_ref and t.category <> 'contact'
       and case v_role
             when 'individual' then o.owner_account_id = v_actor
             when 'merchant' then o.owner_company_id = core.app_company_id() and exists (
               select 1 from core.company_members c
                where c.account_id = v_actor and c.company_id = o.owner_company_id and c.removed_at is null)
             else false end
     order by m.id, f.position;
end $$;

-- GET /v1/tickets/{id}/attachments/{attachment_id}: the stored role picks the arm. Everything else is "not found", an unsent upload and a
-- file of another claim included. A NULL role (unknown or inactive account) takes the last arm (RV-23).
create function core.claim_attachment_file(p_ref text, p_file uuid)
  returns table (o_key text, o_mime text, o_name text, o_state text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  return query
    select x.storage_key, x.mime_type, coalesce(x.file_name, core.claim_file_name(t.ref, x.mime_type)),
           core.claim_file_state(x.scanned_at, x.refused_at)
      from core.tickets t
      join core.ticket_files f on f.ticket_id = t.id and f.file_id = p_file
      join core.files x on x.id = f.file_id
     where t.ref = p_ref
       and case
             when v_role in ('management', 'operations', 'agent', 'logistics', 'customer_service', 'accountant', 'admin')
               then t.category <> 'contact' or v_role = any (core.claim_handlers())
             when v_role in ('individual', 'merchant') then t.category <> 'contact'
               and exists (select 1 from core.ticket_messages m where m.id = f.message_id and not m.is_internal)
               and exists (select 1 from core.orders o where o.id = t.order_id and case v_role
                     when 'individual' then o.owner_account_id = v_actor
                     else o.owner_company_id = core.app_company_id() and exists (
                       select 1 from core.company_members c
                        where c.account_id = v_actor and c.company_id = o.owner_company_id and c.removed_at is null) end)
             else false end;
  if not found then raise exception 'attachment not found' using errcode = 'no_data_found'; end if;
end $$;

-- The verdict on a contact form's file, given when a handler opens it while it has none. An infected verdict always wins: it replaces a
-- `clean` one (two openings scanning at once), and is queued and audited once. `clean` never replaces a refusal. Returns what is kept.
create function core.contact_file_verdict(p_ref text, p_file uuid, p_verdict text, p_at timestamptz) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_key text;
  v_state text;
begin
  perform core.dispatch_actor(core.claim_handlers());
  if p_at is null or p_verdict is null or p_verdict not in ('clean', 'infected') then
    raise exception 'a verdict and its time are required' using errcode = 'invalid_parameter_value';
  end if;
  select x.storage_key, core.claim_file_state(x.scanned_at, x.refused_at) into v_key, v_state
    from core.tickets t
    join core.ticket_files f on f.ticket_id = t.id and f.file_id = p_file and f.message_id is null
    join core.files x on x.id = f.file_id
   where t.ref = p_ref
     for update of x;
  if not found then raise exception 'attachment not found' using errcode = 'no_data_found'; end if;
  if v_state = 'infected' or (v_state = 'clean' and p_verdict = 'clean') then return v_state; end if;
  if p_verdict = 'clean' then
    update core.files set scanned_at = p_at where id = p_file;
  else
    update core.files set scanned_at = null, refused_at = p_at where id = p_file;
    insert into core.outbox (topic, payload) values ('file.erase', jsonb_build_object('storage_key', v_key));
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'contact.fileRefused', 'ticket', p_ref, '{}');
  end if;
  return p_verdict;
end $$;

-- ---- the staff writers and view (0088) -----------------------------------------------------------------------------------------------
drop function core.create_claim_staff(text, text, text, timestamptz);
drop function core.reply_claim_staff(text, text, boolean, boolean, timestamptz);
create function core.create_claim_staff(p_order_code text, p_category text, p_body text, p_at timestamptz,
                                        p_files uuid[] default null) returns text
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
  insert into core.tickets (order_id, opened_by, category, created_at, updated_at) values (v_order, v_actor, p_category, p_at, p_at)
    returning id, ref into v_ticket, v_ref;
  insert into core.ticket_messages (ticket_id, author_id, body, is_internal, author_kind, created_at)
    values (v_ticket, v_actor, p_body, false, 'staff', p_at) returning id into v_message;
  perform core.attach_claim_files(v_ticket, v_message, p_files, p_at);
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'claim.opened', 'ticket', v_ref,
            jsonb_build_object('category', p_category));
  return v_ref;
end $$;
create function core.reply_claim_staff(p_ref text, p_body text, p_internal boolean, p_awaits_client boolean, p_at timestamptz, p_files uuid[] default null,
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
  perform core.attach_claim_files(v_t.id, o_message, p_files, p_at);
  if not p_internal then
    update core.tickets set status = case when p_awaits_client then 'to_complete' else 'open' end, waiting_since = null,
           updated_at = greatest(updated_at, p_at) where id = v_t.id;
  end if;
  o_outcome := 'replied';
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

revoke execute on function core.create_claim_upload(text, text, integer, text, text, timestamptz),
  core.attach_claim_files(uuid, uuid, uuid[], timestamptz), core.claim_file_name(text, text),
  core.claim_file_state(timestamptz, timestamptz), core.claim_attachments(text), core.claim_attachment_file(text, uuid),
  core.contact_file_verdict(text, uuid, text, timestamptz), core.create_claim_staff(text, text, text, timestamptz, uuid[]),
  core.reply_claim_staff(text, text, boolean, boolean, timestamptz, uuid[]) from public;
grant execute on function core.create_claim_upload(text, text, integer, text, text, timestamptz), core.claim_attachments(text),
  core.claim_attachment_file(text, uuid), core.contact_file_verdict(text, uuid, text, timestamptz),
  core.create_claim_staff(text, text, text, timestamptz, uuid[]),
  core.reply_claim_staff(text, text, boolean, boolean, timestamptz, uuid[]) to fastgo_app;
grant execute on function core.attach_claim_files(uuid, uuid, uuid[], timestamptz) to fastgo_claim_writer;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the client writers (0031, 0088) -------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_claim_writer;
select set_config('role', 'fastgo_claim_writer', true);

drop function core.create_claim(text, text, text, timestamptz);
drop function core.reply_claim(text, text, timestamptz);
create function core.create_claim(p_order_code text, p_category text, p_body text, p_at timestamptz,
                                  p_files uuid[] default null) returns text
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
  insert into core.tickets (order_id, opened_by, category, created_at, updated_at)
  values (v_order, v_actor, p_category, p_at, p_at)
  returning id, ref into v_ticket, v_ref;
  insert into core.ticket_messages (ticket_id, author_id, body, author_kind, created_at) values (v_ticket, v_actor, p_body, 'client', p_at) returning id into v_message;
  perform core.attach_claim_files(v_ticket, v_message, p_files, p_at);
  return v_ref;
end $$;

create function core.reply_claim(p_ref text, p_body text, p_at timestamptz, p_files uuid[] default null,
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
  perform core.attach_claim_files(v_ticket, o_message, p_files, p_at);
  -- A second message before any answer does not push the deadline back.
  update core.tickets set status = 'open', updated_at = greatest(updated_at, p_at), waiting_since = coalesce(waiting_since, p_at)
   where id = v_ticket;
  o_outcome := 'replied';
end $$;

revoke execute on function core.create_claim(text, text, text, timestamptz, uuid[]),
  core.reply_claim(text, text, timestamptz, uuid[]) from public;
grant execute on function core.create_claim(text, text, text, timestamptz, uuid[]),
  core.reply_claim(text, text, timestamptz, uuid[]) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_claim_writer;

-- ---- the expiry of the unsent uploads ------------------------------------------------------------------------------------------------
grant select (file_id, created_at), delete on core.claim_uploads to fastgo_account_eraser;
create policy eraser_select on core.claim_uploads for select to fastgo_account_eraser using (true);
create policy eraser_delete on core.claim_uploads for delete to fastgo_account_eraser using (true);
-- 0104's policy, and a file still waiting to be sent is not deleted either.
alter policy eraser_proof_delete on core.files using (
  not exists (select 1 from core.proofs p where p.file_id = files.id::text)
  and not exists (select 1 from core.mission_photos m where m.file_id = files.id)
  and not exists (select 1 from core.ticket_files t where t.file_id = files.id)
  and not exists (select 1 from core.claim_uploads u where u.file_id = files.id));

grant create on schema core to fastgo_account_eraser;
select set_config('role', 'fastgo_account_eraser', true);

-- Removes up to p_limit uploads older than 24 hours, oldest first, and queues their objects. Returns how many: the caller calls again
-- until 0. A row a send is taking is waited for, then found gone and left out.
create function core.expire_claim_uploads(p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_file uuid;
  v_key text;
  v_done integer := 0;
begin
  if p_limit is null or p_limit < 1 then
    raise exception 'p_limit must be at least 1' using errcode = 'invalid_parameter_value';
  end if;
  for v_file in
    delete from core.claim_uploads
     where file_id in (select u.file_id from core.claim_uploads u
                        where u.created_at < now() - interval '24 hours'
                        order by u.created_at, u.file_id limit p_limit)
    returning file_id
  loop
    v_key := null;
    delete from core.files where id = v_file returning storage_key into v_key;
    if v_key is not null then
      insert into core.outbox (topic, payload) values ('file.erase', jsonb_build_object('storage_key', v_key));
    end if;
    v_done := v_done + 1;
  end loop;
  return v_done;
end $$;

-- 0104, line for line, but the audit entry is for a proof only.
create or replace function core.finish_file_erasure(p_outbox uuid) returns boolean
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_payload jsonb;
begin
  select o.payload into v_payload from core.outbox o
   where o.id = p_outbox and o.topic = 'file.erase' and o.processed_at is null for update;
  if not found then return false; end if;
  update core.outbox set processed_at = now(), payload = '{}' where id = p_outbox;
  -- GH-413: only the image of a proof is audited; the other queued files (claim uploads, refused contact files) are not.
  if v_payload ? 'proof_id' then
    insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
      values (null, null, 'proof.fileErased', 'parcel', v_payload ->> 'parcel_id',
              jsonb_build_object('proof_id', v_payload -> 'proof_id', 'kind', v_payload -> 'kind', 'captured_at', v_payload -> 'captured_at'));
  end if;
  return true;
end $$;

revoke execute on function core.expire_claim_uploads(integer) from public;
grant execute on function core.expire_claim_uploads(integer) to fastgo_worker;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_eraser;
