-- GH-27 (FE-06): the public contact form opens a ticket. Decisions: lead plan 7664723737, supervisor 7675323764, plan v2 7675669722.
-- Numbered 0024 at first, renumbered 0032 when the PR opened (rule of 14 Dec: above the highest on main and the open PRs: #182
-- 0029, #212 0035, #24 0031). Built on 0031 (#24): runs after it.
--
-- One ticket queue (supervisor answer 2): a contact request is a core.tickets row of category `contact`, its text the first message,
-- the person's contact fields in core.ticket_contacts, the file (at most one) in core.files, linked by core.ticket_files.
-- RV-21: the app login writes none of these tables and reads none of the new ones (the staff list comes with #44). The one writer is
--   core.create_contact_request, owned by the NOLOGIN fastgo_claim_writer of 0031 (no new role), which writes the four tables and the
--   audit event in one transaction. It never reads a ticket back (no SELECT on contact rows): it makes the id and the reference itself.
-- Files: stored with scanned_at NULL and served to nobody until the virus scan (ClamAV, #215) says clean; no reader exists yet.
-- A tracking code links the order when it matches one (core.contact_order_id, owned by fastgo_public_reader, which already reads the
--   tracking numbers for the public tracking); otherwise the ticket has no order and the code is kept as written.
-- A contact ticket is never a client's claim: the claim policies (app and writer) leave category `contact` out, so the owner of an order
--   named in a contact request neither sees nor answers it.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_claim_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_claim_writer: run the server setup (infra/servers) first';
  end if;
  if not pg_has_role(current_user, 'fastgo_public_reader', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_public_reader: run the server setup (infra/servers) first';
  end if;
end $$;

-- ---- core.tickets: who may be missing, and only for a contact request (RV-23) -------------------------------------------------
alter table core.tickets alter column opened_by drop not null;
alter table core.tickets
  -- `category` is NOT NULL and `IS NOT NULL` is never NULL, so this CHECK is never NULL: a ticket other than `contact` has both.
  add constraint tickets_party check (category = 'contact' or (opened_by is not null and order_id is not null)),
  -- A contact request comes from the public route, which reads no session: no account opened it. Never NULL (same reason).
  add constraint tickets_contact_anonymous check (category <> 'contact' or opened_by is null);

-- ---- core.ticket_messages: the request text has no account behind it ---------------------------------------------------------
alter table core.ticket_messages alter column author_id drop not null;
alter table core.ticket_messages drop constraint ticket_messages_author_kind;
alter table core.ticket_messages
  add constraint ticket_messages_author_kind check (author_kind in ('client', 'staff', 'contact')),
  -- author_kind is NOT NULL and `IS NULL` is never NULL: exactly the `contact` messages have no author account.
  add constraint ticket_messages_contact_author check ((author_kind = 'contact') = (author_id is null));

-- ---- the new tables ----------------------------------------------------------------------------------------------------------
create table core.files (
  id uuid primary key default gen_random_uuid(),
  -- `<prefix>/<random uuid>`: never built from a file name.
  storage_key text not null unique
    check (storage_key ~ '^[a-z]+/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  -- The type read from the first bytes: ATTACHMENT_TYPES of packages/domain (the test compares the lists).
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  -- MAX_ATTACHMENT_BYTES of packages/domain, 5 MB (FE-06; the test compares the values). An empty file has no type, so never 0.
  size_bytes integer not null check (size_bytes between 1 and 5242880),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  -- NULL: not scanned yet, and then served to nobody (#215 adds the scan and its result).
  scanned_at timestamptz,
  created_at timestamptz not null default now()
);
alter table core.files enable row level security;
alter table core.files force row level security;
revoke all on core.files from public;

create table core.ticket_files (
  ticket_id uuid not null references core.tickets (id),
  file_id uuid not null unique references core.files (id),
  primary key (ticket_id, file_id)
);
alter table core.ticket_files enable row level security;
alter table core.ticket_files force row level security;
revoke all on core.ticket_files from public;

-- The service has checked every value before (RV-22); these CHECKs are the last line. RV-23: tracking_code is the only nullable column
-- and its CHECK says what NULL does.
create table core.ticket_contacts (
  ticket_id uuid primary key references core.tickets (id),
  request_type text not null check (request_type in ('question', 'quote', 'claim')),
  -- CONTACT_NAME_MAX_CHARS (100) and CONTACT_EMAIL_MAX_CHARS (254) of packages/domain; char_length counts code points as the contract does.
  name text not null check (char_length(name) between 1 and 100),
  phone_e164 text not null check (phone_e164 ~ '^\+216[0-9]{8}$'),
  email text not null check (char_length(email) between 3 and 254 and email like '%_@_%'),
  tracking_code text check (tracking_code is null or tracking_code ~ '^FG-[A-Z0-9]{4}-[A-Z0-9]{4}$')
);
alter table core.ticket_contacts enable row level security;
alter table core.ticket_contacts force row level security;
revoke all on core.ticket_contacts from public;

-- ---- who reads a contact ticket (app login) ------------------------------------------------------------------------------------
-- Review S4: a contact request is free text from the public (names, phones, addresses, complaints), and it is no claim: it follows the
-- route table (technique-api.md, /v1/tickets: Service client, Agent, Opérations, Admin = core.staff_handles_tickets()), not
-- staff_reads_customers() (which adds Logistique, Comptable, Direction). The client never meets one (it has no account). The arm
-- for every other category is 0031's, unchanged (DR21 gives Dir, Log and Cpt a view on claims; #54 checks it). `category` is NOT NULL, so
-- neither arm can be NULL (RV-23).
drop policy tickets_select on core.tickets;
create policy tickets_select on core.tickets for select to fastgo_app
  using ((category = 'contact' and core.staff_handles_tickets())
         or (category <> 'contact'
             and (core.staff_reads_customers()
                  or (order_id is not null and exists (select 1 from core.orders o where o.id = order_id))
                  or (order_id is null and opened_by = core.app_user_id()))));

-- The messages follow their ticket: a message is read only if the caller reads its ticket (the subquery runs under the ticket policy
-- above, so a contact ticket's messages are read by the same four roles and by no one else, whatever the message's author_kind, also a
-- staff answer written later by #44). For every other ticket the caller sees, this is 0004's rule: staff read all (internal notes too),
-- anyone else reads what is not internal (T30). The ticket exists for every message (foreign key), so for staff on a claim the result is unchanged.
drop policy ticket_messages_select on core.ticket_messages;
create policy ticket_messages_select on core.ticket_messages for select to fastgo_app
  using ((core.staff_reads_customers() or not is_internal)
         and exists (select 1 from core.tickets t where t.id = ticket_id));

-- ---- fastgo_claim_writer: the claim policies leave `contact` out, the contact policies allow only an anonymous contact ------------
drop policy claim_writer_select on core.tickets;
create policy claim_writer_select on core.tickets for select to fastgo_claim_writer
  using (category <> 'contact' and order_id is not null and exists (select 1 from core.orders o where o.id = order_id));
drop policy claim_writer_insert on core.tickets;
create policy claim_writer_insert on core.tickets for insert to fastgo_claim_writer
  with check (category <> 'contact' and opened_by = core.app_user_id() and status = 'open' and closed_at is null
              and order_id is not null and exists (select 1 from core.orders o where o.id = order_id));
drop policy claim_writer_update on core.tickets;
create policy claim_writer_update on core.tickets for update to fastgo_claim_writer
  using (category <> 'contact' and order_id is not null and exists (select 1 from core.orders o where o.id = order_id))
  with check (category <> 'contact' and order_id is not null and exists (select 1 from core.orders o where o.id = order_id));

-- The id and the reference are made by the definer (it reads no contact ticket back).
grant insert (id, ref) on core.tickets to fastgo_claim_writer;
create policy contact_writer_insert on core.tickets for insert to fastgo_claim_writer
  with check (category = 'contact' and opened_by is null and status = 'open' and closed_at is null and archived_at is null);

-- author_kind: the claim policy of 0031 forces `client` for the caller's own messages, this one `contact` with no author. Neither lets the
-- writer write `staff` or an internal note (S5 of #24). This grant replaces the line of the 0031 header that says the writer never has
-- `author_kind` (RV-11). Known limit (review, 13 Dec): this policy does not check that the ticket is a contact ticket, because the writer
-- cannot read contact tickets back; the writer is NOLOGIN and only `create_contact_request` uses it, with the ticket it has just made.
grant insert (author_kind) on core.ticket_messages to fastgo_claim_writer;
create policy contact_writer_insert on core.ticket_messages for insert to fastgo_claim_writer
  with check (author_kind = 'contact' and author_id is null and not is_internal);

-- Insert only (no SELECT, UPDATE or DELETE): reached only inside core.create_contact_request.
grant insert on core.ticket_contacts, core.files, core.ticket_files to fastgo_claim_writer;
create policy contact_writer_insert on core.ticket_contacts for insert to fastgo_claim_writer with check (true);
create policy contact_writer_insert on core.files for insert to fastgo_claim_writer with check (scanned_at is null);
create policy contact_writer_insert on core.ticket_files for insert to fastgo_claim_writer with check (true);

-- The audit event of a contact request: no actor, and nothing personal in it (RV-18).
grant usage on schema gestion to fastgo_claim_writer;
grant insert on gestion.audit_events to fastgo_claim_writer;
create policy contact_writer_insert on gestion.audit_events for insert to fastgo_claim_writer
  with check (actor_id is null and actor_role is null and action = 'contact.created' and entity = 'ticket');

-- ---- the order a tracking code names --------------------------------------------------------------------------------------------
-- Owned by fastgo_public_reader (it reads core.orders(id, tracking_number) for the public tracking already, 0005): the writer gets
-- the id of the one order whose number matches, never a list. Only the writer may call it.
create function core.contact_order_id(p_code text) returns uuid
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select o.id from core.orders o where o.tracking_number = p_code
$$;
revoke execute on function core.contact_order_id(text) from public;
grant execute on function core.contact_order_id(text) to fastgo_claim_writer;
grant create on schema core to fastgo_public_reader;
alter function core.contact_order_id(text) owner to fastgo_public_reader;
revoke create on schema core from fastgo_public_reader;

-- ---- the definer ----------------------------------------------------------------------------------------------------------------
-- POST /v1/contact-requests. Everything in one transaction: the ticket, the request text as its first message, the contact row, the
-- file row and its link when a file was stored, and the audit event. The service has already checked every value and stored the
-- file; when this raises, the service deletes the object. The time is the API clock (`p_at`, RV-08).
create function core.create_contact_request(
  p_type text, p_name text, p_phone text, p_email text, p_tracking_code text, p_body text,
  p_file_key text, p_file_mime text, p_file_size integer, p_file_sha256 text, p_at timestamptz,
  out o_ref text, out o_received_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_ticket uuid := gen_random_uuid();
  v_file uuid;
  v_order uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  -- The four file values come together or not at all.
  if (p_file_key is null) <> (p_file_mime is null) or (p_file_key is null) <> (p_file_size is null)
     or (p_file_key is null) <> (p_file_sha256 is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  if p_tracking_code is not null then v_order := core.contact_order_id(p_tracking_code); end if;
  o_ref := core.ticket_ref(nextval('core.ticket_ref_seq'));
  o_received_at := p_at;
  insert into core.tickets (id, ref, order_id, opened_by, category, created_at, updated_at)
  values (v_ticket, o_ref, v_order, null, 'contact', p_at, p_at);
  insert into core.ticket_messages (ticket_id, author_id, author_kind, body, created_at)
  values (v_ticket, null, 'contact', p_body, p_at);
  insert into core.ticket_contacts (ticket_id, request_type, name, phone_e164, email, tracking_code)
  values (v_ticket, p_type, p_name, p_phone, p_email, p_tracking_code);
  if p_file_key is not null then
    v_file := gen_random_uuid();
    insert into core.files (id, storage_key, mime_type, size_bytes, sha256, created_at)
    values (v_file, p_file_key, p_file_mime, p_file_size, p_file_sha256, p_at);
    insert into core.ticket_files (ticket_id, file_id) values (v_ticket, v_file);
  end if;
  insert into gestion.audit_events (at, actor_id, actor_role, action, entity, entity_id, details)
  values (p_at, null, null, 'contact.created', 'ticket', o_ref,
          jsonb_build_object('order_linked', v_order is not null, 'file', p_file_key is not null));
end $$;
revoke execute on function core.create_contact_request(text, text, text, text, text, text, text, text, integer, text, timestamptz)
  from public;
grant execute on function core.create_contact_request(text, text, text, text, text, text, text, text, integer, text, timestamptz)
  to fastgo_app;
grant create on schema core to fastgo_claim_writer;
alter function core.create_contact_request(text, text, text, text, text, text, text, text, integer, text, timestamptz)
  owner to fastgo_claim_writer;
revoke create on schema core from fastgo_claim_writer;
