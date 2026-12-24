-- FE-06 (R901, R904, R202): the receipt of a contact request by e-mail, with the ticket's reference only.
--
-- * core.ticket_contacts.locale: the language of the page the form was sent from; the receipt is written in it (R904).
-- * core.create_contact_request is 0032's with two more last parameters, p_locale and p_receipt, both with a default, so the api process of
--   before still works between this migration and its restart (its requests get `fr` and no receipt). With p_receipt it writes one
--   `email.contactReceipt` outbox row holding the ticket id only, in the same transaction: no ticket, no e-mail, and a replay writes none.
-- * core.email_contact_receipt_payload (owner fastgo_order_writer, which reads the contact rows since 0088): the worker asks for the address
--   when it sends, never before.
-- * `receipt` joins the kinds of core.email_sends (0159): the public form needs no account, so its e-mails have their own, small cap.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_claim_writer', 'SET') or not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the roles fastgo_claim_writer and fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- RV-23: NOT NULL, so the CHECK is never NULL.
alter table core.ticket_contacts
  add column locale text not null default 'fr' constraint ticket_contacts_locale check (locale in ('fr', 'ar', 'en'));

alter table core.email_sends drop constraint email_sends_kind;
alter table core.email_sends add constraint email_sends_kind check (kind in ('code', 'invitation', 'notice', 'receipt'));

-- RV-21: the writer adds a receipt row and nothing else to the outbox, and reads none of it. `topic` is NOT NULL (RV-23).
grant insert (topic, payload) on core.outbox to fastgo_claim_writer;
create policy contact_writer_insert on core.outbox for insert to fastgo_claim_writer with check (topic = 'email.contactReceipt');

-- ---- the definer of the form ---------------------------------------------------------------------------------------------------------
grant create on schema core to fastgo_claim_writer;
select set_config('role', 'fastgo_claim_writer', true);

drop function core.create_contact_request(text, text, text, text, text, text, text, text, integer, text, timestamptz);
create function core.create_contact_request(
  p_type text, p_name text, p_phone text, p_email text, p_tracking_code text, p_body text,
  p_file_key text, p_file_mime text, p_file_size integer, p_file_sha256 text, p_at timestamptz,
  p_locale text default 'fr', p_receipt boolean default false,
  out o_ref text, out o_received_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_ticket uuid := gen_random_uuid();
  v_file uuid;
  v_order uuid;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  -- RV-23: a default covers a value left out, never an explicit NULL.
  if p_locale is null or p_receipt is null then
    raise exception 'p_locale and p_receipt are required' using errcode = 'null_value_not_allowed';
  end if;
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
  insert into core.ticket_contacts (ticket_id, request_type, name, phone_e164, email, tracking_code, locale)
  values (v_ticket, p_type, p_name, p_phone, p_email, p_tracking_code, p_locale);
  if p_file_key is not null then
    v_file := gen_random_uuid();
    insert into core.files (id, storage_key, mime_type, size_bytes, sha256, created_at)
    values (v_file, p_file_key, p_file_mime, p_file_size, p_file_sha256, p_at);
    insert into core.ticket_files (ticket_id, file_id) values (v_ticket, v_file);
  end if;
  insert into gestion.audit_events (at, actor_id, actor_role, action, entity, entity_id, details)
  values (p_at, null, null, 'contact.created', 'ticket', o_ref,
          jsonb_build_object('order_linked', v_order is not null, 'file', p_file_key is not null));
  if p_receipt then
    insert into core.outbox (topic, payload) values ('email.contactReceipt', jsonb_build_object('ticket_id', v_ticket));
  end if;
end $$;
revoke execute on function core.create_contact_request(text, text, text, text, text, text, text, text, integer, text, timestamptz, text, boolean)
  from public;
grant execute on function core.create_contact_request(text, text, text, text, text, text, text, text, integer, text, timestamptz, text, boolean)
  to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_claim_writer;

-- ---- what the worker reads when it sends ---------------------------------------------------------------------------------------------
grant select (locale) on core.ticket_contacts to fastgo_order_writer;

-- Null (nothing to send) unless the ticket is a contact request.
create function core.email_contact_receipt_payload(p_ticket uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('email', c.email, 'locale', c.locale, 'reference', t.ref, 'created_at', t.created_at)
    from core.tickets t join core.ticket_contacts c on c.ticket_id = t.id
   where t.id = p_ticket and t.category = 'contact'
$$;
revoke execute on function core.email_contact_receipt_payload(uuid) from public;
grant execute on function core.email_contact_receipt_payload(uuid) to fastgo_worker;
grant create on schema core to fastgo_order_writer;
alter function core.email_contact_receipt_payload(uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
