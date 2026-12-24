-- XA5 (GES-02, DR31, screen A28): the documents library. 0131 and 0132 belong to other open lanes.
--
-- * One list of five sources; nothing is stored twice and no existing file moves. Invoices and issued credit notes are read by the app under
--   the row security of 0063 and 0070; proof images, the papers of accepted driver applications and the uploads are definers that check the
--   STORED account (RV-19). core.documents holds the uploads only, and the app login has no right on it (RV-21).
-- * An upload is removed softly; its file goes with the retention period of its kind (PROVISIONAL: the five settings are NULL, so nothing
--   is erased). Closing a private customer's account erases that person's customer documents, in the same transaction (R105).
-- * The definers belong to fastgo_order_writer; the erasure functions to fastgo_account_eraser.

do $$
declare
  v_role text;
begin
  foreach v_role in array array['fastgo_order_writer', 'fastgo_account_eraser', 'fastgo_invoice_writer'] loop
    if not pg_has_role(current_user, v_role, 'SET') then
      raise exception 'fastgo_migrator must be allowed to switch to the role %: run the server setup (infra/servers) first', v_role;
    end if;
  end loop;
end $$;

-- ---- the table -----------------------------------------------------------------------------------------------------------------------
create table core.documents (
  id uuid primary key default gen_random_uuid(),
  kind text not null constraint documents_kind
    check (kind in ('order_document', 'customer_document', 'contract', 'driver_document', 'vehicle_document')),
  order_id uuid references core.orders (id),
  company_id uuid references core.companies (id),
  account_id uuid references core.accounts (id),
  driver_id uuid references core.accounts (id),
  file_id uuid not null unique references core.files (id),
  expires_on date,
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null,
  removed_at timestamptz,
  removed_by uuid references core.accounts (id),
  -- Exactly the link of the kind (RV-23: num_nonnulls and IS NULL only, no branch can answer NULL).
  constraint documents_link check (num_nonnulls(order_id, company_id, account_id, driver_id) = 1 and case kind
    when 'order_document' then order_id is not null
    when 'customer_document' then company_id is not null or account_id is not null
    when 'contract' then company_id is not null
    else driver_id is not null end),
  constraint documents_expiry check (expires_on is null or kind in ('contract', 'driver_document', 'vehicle_document')),
  constraint documents_removal check ((removed_at is null) = (removed_by is null))
);
create index documents_newest on core.documents (created_at desc, id desc);
create index documents_order on core.documents (order_id) where order_id is not null;
create index documents_company on core.documents (company_id) where company_id is not null;
create index documents_account on core.documents (account_id) where account_id is not null;
create index documents_driver on core.documents (driver_id) where driver_id is not null;
alter table core.documents enable row level security;
alter table core.documents force row level security;
revoke all on core.documents from public;
-- The list walks the proof images newest first.
-- `core.proof_attempts` is asked for every proof image: is its proof one the server accepted?
create index proof_attempts_proof on core.proof_attempts (proof_id) where proof_id is not null;
create index mission_photos_newest on core.mission_photos (created_at desc, id desc);

-- ---- the retention: five settings like the others (0086), in months, NULL = nothing is erased -----------------------------------------
alter table core.pricing_settings
  add column document_order_months integer,
  add column document_customer_months integer,
  add column document_contract_months integer,
  add column document_driver_months integer,
  add column document_vehicle_months integer,
  add constraint pricing_settings_document_order_months check (document_order_months is null or document_order_months between 1 and 1200),
  add constraint pricing_settings_document_customer_months check (document_customer_months is null or document_customer_months between 1 and 1200),
  add constraint pricing_settings_document_contract_months check (document_contract_months is null or document_contract_months between 1 and 1200),
  add constraint pricing_settings_document_driver_months check (document_driver_months is null or document_driver_months between 1 and 1200),
  add constraint pricing_settings_document_vehicle_months check (document_vehicle_months is null or document_vehicle_months between 1 and 1200);

-- 0132, line for line, with the five new settings.
create or replace function gestion.setting_rule(p_setting text) returns table (unit text, nullable boolean, minimum bigint, maximum bigint)
  language sql immutable set search_path = pg_catalog as $$
  select r.unit, r.nullable, r.minimum, r.maximum
    from (values
      ('cash_ceiling_b2b_millimes',   'millimes', false, 0::bigint, 9007199254740991::bigint),
      ('cash_ceiling_b2c_millimes',   'millimes', false, 0,  9007199254740991),
      ('cash_warn_percent',           'percent',  false, 1,  100),
      ('cash_handover_cutoff_hour',   'hour',     false, 0,  23),
      ('cash_answer_hours',           'hours',    false, 1,  720),
      ('auto_confirm_max_millimes',   'millimes', false, 0,  9007199254740991),
      ('auto_confirm_refusals_count', 'count',    true,  1,  1000),
      ('auto_confirm_refusals_days',  'days',     false, 1,  365),
      ('mission_offer_seconds',       'seconds',  true,  1,  86400),
      ('mission_refusals_alert',      'count',    true,  1,  1000),
      ('driver_presence_seconds',     'seconds',  false, 1,  86400),
      ('proof_distance_alert_m',      'meters',   true,  1,  100000),
      ('driver_alerts_escalate_count', 'count',   true,  1,  1000),
      ('driver_alerts_window_hours',  'hours',    true,  1,  8760),
      ('promise_express_hours',       'hours',    false, 1,  720),
      ('promise_standard_days',       'days',     false, 1,  30),
      ('confirm_alert_express_minutes',  'minutes', false, 1,  10080),
      ('confirm_alert_standard_minutes', 'minutes', false, 1,  10080),
      ('cancel_fee_millimes',         'millimes', false, 0,  100000000),
      ('retry_fee_millimes',          'millimes', false, 0,  100000000),
      ('return_fee_millimes',         'millimes', false, 0,  100000000),
      ('travel_fee_millimes',         'millimes', false, 0,  100000000),
      ('auto_dispatch_lead_minutes',  'minutes',  true,  0,  1440),
      ('document_order_months',       'months',   true,  1,  1200),
      ('document_customer_months',    'months',   true,  1,  1200),
      ('document_contract_months',    'months',   true,  1,  1200),
      ('document_driver_months',      'months',   true,  1,  1200),
      ('document_vehicle_months',     'months',   true,  1,  1200),
      ('night_surcharge_millimes',    'millimes', false, 1,  100000000),
      ('night_ceiling_millimes',      'millimes', false, 1,  100000000),
      ('night_start_hour',            'hour',     false, 0,  23),
      ('night_end_hour',              'hour',     false, 0,  23),
      ('rain_surcharge_millimes',     'millimes', false, 1,  100000000),
      ('rain_ceiling_millimes',       'millimes', false, 1,  100000000),
      ('demand_surcharge_millimes',   'millimes', false, 1,  100000000),
      ('demand_ceiling_millimes',     'millimes', false, 1,  100000000),
      ('credit_limit_millimes',       'millimes', false, 0,  9007199254740991)
    ) r(setting, unit, nullable, minimum, maximum)
   where r.setting = p_setting
$$;

alter table gestion.setting_changes drop constraint setting_changes_setting;
alter table gestion.setting_changes add constraint setting_changes_setting check (setting in (
  'cash_ceiling_b2b_millimes', 'cash_ceiling_b2c_millimes', 'cash_warn_percent', 'cash_handover_cutoff_hour', 'cash_answer_hours', 'auto_confirm_max_millimes',
  'auto_confirm_refusals_count', 'auto_confirm_refusals_days',
  'mission_offer_seconds', 'mission_refusals_alert', 'driver_presence_seconds', 'proof_distance_alert_m', 'driver_alerts_escalate_count',
  'driver_alerts_window_hours', 'promise_express_hours', 'promise_standard_days', 'confirm_alert_express_minutes',
  'confirm_alert_standard_minutes', 'cancel_fee_millimes', 'retry_fee_millimes', 'return_fee_millimes', 'travel_fee_millimes', 'auto_dispatch_lead_minutes',
  'document_order_months', 'document_customer_months', 'document_contract_months', 'document_driver_months', 'document_vehicle_months',
  'night_surcharge_millimes', 'night_ceiling_millimes',
  'night_start_hour', 'night_end_hour', 'rain_surcharge_millimes', 'rain_ceiling_millimes', 'demand_surcharge_millimes',
  'demand_ceiling_millimes', 'credit_limit_millimes'));

grant select (document_order_months, document_customer_months, document_contract_months, document_driver_months, document_vehicle_months),
      update (document_order_months, document_customer_months, document_contract_months, document_driver_months, document_vehicle_months)
  on core.pricing_settings to fastgo_invoice_writer;
grant select (document_order_months, document_customer_months, document_contract_months, document_driver_months, document_vehicle_months)
  on core.pricing_settings to fastgo_order_writer, fastgo_account_eraser;

-- ---- who reads, adds and removes (packages/domain documents.ts; an integration test calls every cell both ways) ----------------------
-- `application_paper`: the papers of an accepted driver application (DR19), narrower than the uploads of the same kinds.
create function core.document_readers(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind
    when 'invoice' then array['management', 'operations', 'customer_service', 'accountant', 'admin']
    when 'credit_note' then array['management', 'operations', 'customer_service', 'accountant', 'admin']
    when 'delivery_proof' then array['operations', 'agent', 'customer_service', 'admin']
    when 'application_paper' then array['management', 'operations', 'logistics', 'admin']
    when 'order_document' then array['operations', 'agent', 'logistics', 'customer_service', 'admin']
    when 'customer_document' then array['management', 'operations', 'agent', 'customer_service', 'accountant', 'admin']
    when 'contract' then array['management', 'operations', 'accountant', 'admin']
    when 'driver_document' then array['management', 'operations', 'logistics', 'admin', 'hr']
    when 'vehicle_document' then array['management', 'operations', 'logistics', 'admin']
    else array[]::text[] end
$$;
create function core.document_adders(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind
    when 'order_document' then array['agent', 'logistics', 'customer_service', 'admin']
    when 'customer_document' then array['agent', 'customer_service', 'accountant', 'admin']
    when 'contract' then array['accountant', 'admin']
    when 'driver_document' then array['logistics', 'admin', 'hr']
    when 'vehicle_document' then array['logistics', 'admin']
    else array[]::text[] end
$$;
-- The adders who remove any upload of the kind; the others remove their own.
create function core.document_managers(p_kind text) returns text[]
  language sql immutable parallel safe as $$
  select case p_kind when 'driver_document' then array['admin', 'hr'] else array['admin'] end
$$;

create function core.document_extension(p_mime text) returns text
  language sql immutable parallel safe as $$
  select case p_mime when 'image/jpeg' then 'jpg' when 'image/png' then 'png' when 'image/webp' then 'webp' else 'pdf' end
$$;

-- The ONE filter of the list, written for every source (RV-15). No SET clause: it is inlined. The text is found by position(), so it has
-- no wildcard. p_q NULL: no text filter (p_match_kinds is then ignored).
create function core.document_matches(p_kind text, p_name text, p_label text, p_kinds text[], p_q text, p_match_kinds text[]) returns boolean
  language sql immutable parallel safe as $$
  select (p_kinds is null or p_kind = any (p_kinds))
     and (p_q is null or position(lower(p_q) in lower(p_name)) > 0 or position(lower(p_q) in lower(p_label)) > 0
          or coalesce(p_kind = any (p_match_kinds), false))
$$;

revoke execute on function core.document_readers(text), core.document_adders(text), core.document_managers(text),
  core.document_extension(text),
  core.document_matches(text, text, text, text[], text, text[]) from public;
grant execute on function core.document_readers(text), core.document_adders(text), core.document_managers(text),
  core.document_extension(text),
  core.document_matches(text, text, text, text[], text, text[])
  to fastgo_order_writer;
-- The invoices and credit notes are read by the app itself.
grant execute on function core.document_readers(text),
  core.document_matches(text, text, text, text[], text, text[])
  to fastgo_app;

select set_config('role', 'fastgo_account_eraser', true);
grant execute on function core.proof_file_keep() to fastgo_order_writer;
select set_config('role', 'none', true);

-- ---- what fastgo_order_writer may read and write -------------------------------------------------------------------------------------
grant select (id, kind, order_id, company_id, account_id, driver_id, file_id, expires_on, created_by, created_at, removed_at),
  insert (id, kind, order_id, company_id, account_id, driver_id, file_id, expires_on, created_by, created_at),
  update (removed_at, removed_by) on core.documents to fastgo_order_writer;
create policy order_writer_select on core.documents for select to fastgo_order_writer using (true);
create policy order_writer_insert on core.documents for insert to fastgo_order_writer with check (removed_at is null);
create policy order_writer_update on core.documents for update to fastgo_order_writer
  using (removed_at is null) with check (removed_at is not null);

grant select (id, file_id, created_at) on core.mission_photos to fastgo_order_writer;
-- Every row, three columns: `core.document_proofs` keeps the images of accepted proofs. The same test here would read all proofs each time.
create policy order_writer_select on core.mission_photos for select to fastgo_order_writer using (true);

grant select (id, status, reference, driver_id) on core.driver_applications to fastgo_order_writer;
create policy order_writer_select on core.driver_applications for select to fastgo_order_writer using (status = 'accepted');
grant select (application_id, kind, file_id, created_at) on core.driver_application_files to fastgo_order_writer;
create policy order_writer_select on core.driver_application_files for select to fastgo_order_writer
  using (exists (select 1 from core.driver_applications a where a.id = application_id));

grant select (status) on core.companies to fastgo_order_writer;
grant select (created_at) on core.files to fastgo_order_writer;
create policy order_writer_document_select on core.files for select to fastgo_order_writer
  using (exists (select 1 from core.documents d where d.file_id = files.id)
         or exists (select 1 from core.driver_application_files f where f.file_id = files.id));
create policy order_writer_document_insert on core.files for insert to fastgo_order_writer
  with check (scanned_at is not null and refused_at is null and storage_key like 'document/%');

-- The same rule as 0063 and 0065, asked once a statement and not once a row: the library searches these tables whole.
alter policy invoices_select on gestion.invoices
  using ((select core.staff_reads_finance())
         or (company_id is not null and company_id = (select core.app_company_id()))
         or (company_id is null and customer_id = (select core.app_user_id())));
alter policy credit_notes_select on gestion.credit_notes using ((select core.staff_reads_finance()));

grant create on schema core to fastgo_order_writer;
select set_config('role', 'fastgo_order_writer', true);

-- ---- the three sources read by a definer: the list, and one document (p_only) --------------------------------------------------------
-- A role that reads nothing gets no row (RV-23: a NULL role matches no `= any`). `force_custom_plan`: an absent filter is dropped from the
-- plan and a given one picks its index, so one order's documents never cost a walk through all of them. JIT costs more than it gives here.
create function core.document_uploads(p_kinds text[], p_q text, p_match_kinds text[], p_link_type text, p_link_id uuid,
  p_after_at timestamptz, p_after_id uuid, p_limit integer, p_only uuid default null)
  returns table (source text, id uuid, kind text, name text, content_type text, link_type text, link_id uuid, label text,
                 added_at timestamptz, keep_months integer, expires_on date, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan set jit = off as $$
#variable_conflict use_column
begin
  return query
    select 'upload'::text, d.id, d.kind, f.file_name, f.mime_type, l.type, l.id, l.label, d.created_at,
           case d.kind when 'order_document' then s.document_order_months when 'customer_document' then s.document_customer_months
                       when 'contract' then s.document_contract_months when 'driver_document' then s.document_driver_months
                       else s.document_vehicle_months end,
           d.expires_on,
           me.role = any (core.document_managers(d.kind))
             or (d.created_by = me.id and me.role = any (core.document_adders(d.kind)))
      from (select a.id, a.role from core.accounts a where a.id = core.app_user_id() and a.status = 'active') me
     cross join core.pricing_settings s
      join core.documents d on d.removed_at is null and me.role = any (core.document_readers(d.kind))
      join core.files f on f.id = d.file_id and f.scanned_at is not null
      left join core.orders o on o.id = d.order_id
      left join core.companies c on c.id = d.company_id
      left join core.accounts p on p.id = coalesce(d.account_id, d.driver_id)
     cross join lateral (select case when d.order_id is not null then 'order' when d.driver_id is not null then 'driver' else 'customer' end,
                                coalesce(d.order_id, d.company_id, d.account_id, d.driver_id),
                                coalesce(o.tracking_number, c.legal_name, p.full_name, '')) l(type, id, label)
     where (p_only is null or d.id = p_only)
       and (p_link_id is null
            or (p_link_type = 'order' and d.order_id = p_link_id)
            or (p_link_type = 'driver' and d.driver_id = p_link_id)
            or (p_link_type = 'customer' and (d.company_id = p_link_id or d.account_id = p_link_id)))
       and (p_after_id is null or (d.created_at, d.id) < (p_after_at, p_after_id))
       and core.document_matches(d.kind, f.file_name, l.label, p_kinds, p_q, p_match_kinds)
     order by d.created_at desc, d.id desc
     limit p_limit;
end $$;

-- An image of a proof of delivery, once however many proofs share it; its id is that of core.mission_photos. Never a failure photo, nor an
-- image of a proof the server refused: the rule of core.order_proof_rows (0091), a verified proof or the signature sent with its photo.
create function core.document_proofs(p_kinds text[], p_q text, p_match_kinds text[], p_link_type text, p_link_id uuid,
  p_after_at timestamptz, p_after_id uuid, p_limit integer, p_only uuid default null)
  returns table (source text, id uuid, kind text, name text, content_type text, link_type text, link_id uuid, label text,
                 added_at timestamptz, keep_months integer, expires_on date, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan set jit = off as $$
#variable_conflict use_column
declare
  -- NULL: every image, newest first.
  v_images uuid[];
  v_orders uuid[];
begin
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                  and a.role = any (core.document_readers('delivery_proof')))
     or (p_kinds is not null and not 'delivery_proof' = any (p_kinds))
     or (p_link_id is not null and p_link_type is distinct from 'order') then
    return;
  end if;
  if p_only is not null then
    v_images := array[p_only];
  else
    if p_link_id is not null then
      v_orders := array[p_link_id];
    elsif p_q is not null and not coalesce('delivery_proof' = any (p_match_kinds), false) then
      -- The text can only be in the tracking number or the end of the name. Few orders match: start from them. Many match: a page is
      -- found quickly newest first.
      select coalesce(array_agg(c.id), '{}') into v_orders from (
        select o.id from core.orders o
         where position(lower(p_q) in lower(concat_ws(E'\n', o.tracking_number || '-photo.jpg', o.tracking_number || '-photo.png',
                 o.tracking_number || '-photo.webp', o.tracking_number || '-photo.pdf', o.tracking_number || '-signature.jpg',
                 o.tracking_number || '-signature.png', o.tracking_number || '-signature.webp', o.tracking_number || '-signature.pdf'))) > 0
         limit 20001) c;
      if cardinality(v_orders) > 20000 then v_orders := null; end if;
    end if;
    if v_orders is not null then
      select coalesce(array_agg(distinct i.id), '{}') into v_images
        from core.parcels pa
        join core.proofs pr on pr.parcel_id = pa.id and pr.file_id is not null
        join core.mission_photos i on i.file_id = pr.file_id::uuid
       where pa.order_id = any (v_orders);
    end if;
  end if;
  return query
    select 'proof'::text, m.id, 'delivery_proof'::text, n.name, f.mime_type, 'order'::text, o.id, o.tracking_number, m.created_at,
           (extract(year from core.proof_file_keep()) * 12 + extract(month from core.proof_file_keep()))::integer, null::date, false
      from core.mission_photos m
      join core.files f on f.id = m.file_id and f.scanned_at is not null
     cross join lateral (select pr.kind, pa.order_id from core.proofs pr join core.parcels pa on pa.id = pr.parcel_id
                          where pr.file_id = m.file_id::text and pr.kind in ('photo', 'signature')
                            and exists (select 1 from core.proof_attempts t join core.proofs v on v.id = t.proof_id
                                         where t.verdict = 'verified' and v.parcel_id = pr.parcel_id
                                           and (v.id = pr.id
                                                or (v.kind = 'photo' and pr.kind = 'signature' and pr.created_at = v.created_at)))
                          order by pr.kind, pr.created_at, pr.id limit 1) x
      join core.orders o on o.id = x.order_id
     cross join lateral (select o.tracking_number || '-' || x.kind || '.' || core.document_extension(f.mime_type)) n(name)
     where (v_images is null or m.id = any (v_images))
       and (p_after_id is null or (m.created_at, m.id) < (p_after_at, p_after_id))
       and core.document_matches('delivery_proof', n.name, o.tracking_number, p_kinds, p_q, p_match_kinds)
     order by m.created_at desc, m.id desc
     limit p_limit;
end $$;

-- The papers of the ACCEPTED driver applications (DR19). The id is the file's.
create function core.document_papers(p_kinds text[], p_q text, p_match_kinds text[], p_link_type text, p_link_id uuid,
  p_after_at timestamptz, p_after_id uuid, p_limit integer, p_only uuid default null)
  returns table (source text, id uuid, kind text, name text, content_type text, link_type text, link_id uuid, label text,
                 added_at timestamptz, keep_months integer, expires_on date, can_remove boolean)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp set plan_cache_mode = force_custom_plan set jit = off as $$
#variable_conflict use_column
begin
  return query
    select 'driver_application'::text, x.id, k.kind, n.name, x.mime_type, 'driver'::text, a.driver_id, n.label, f.created_at,
           null::integer, null::date, false
      from core.driver_applications a
      join core.driver_application_files f on f.application_id = a.id
      join core.files x on x.id = f.file_id and x.scanned_at is not null
      left join core.accounts w on w.id = a.driver_id
     cross join lateral (select case when f.kind in ('cin', 'licence', 'bank_details') then 'driver_document' else 'vehicle_document' end) k(kind)
     cross join lateral (select a.reference || '-' || f.kind || '.' || core.document_extension(x.mime_type), coalesce(w.full_name, '')) n(name, label)
     where a.status = 'accepted' and a.driver_id is not null
       and exists (select 1 from core.accounts me where me.id = core.app_user_id() and me.status = 'active'
                    and me.role = any (core.document_readers('application_paper')))
       and (p_only is null or x.id = p_only)
       and (p_link_id is null or (p_link_type = 'driver' and a.driver_id = p_link_id))
       and (p_after_id is null or (f.created_at, x.id) < (p_after_at, p_after_id))
       and core.document_matches(k.kind, n.name, n.label, p_kinds, p_q, p_match_kinds)
     order by f.created_at desc, x.id desc
     limit p_limit;
end $$;

-- The application and the kind behind a paper the caller reads: the existing route then opens it, with its own audit entry.
create function core.document_paper_of(p_file uuid) returns table (application_id uuid, kind text)
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select f.application_id, f.kind from core.driver_application_files f
   where f.file_id = p_file
     and exists (select 1 from core.document_papers(null, null, null, null, null, null, null, 1, p_file))
$$;

-- The object of an upload the caller reads. NULL: unknown, removed or not theirs.
create function core.document_upload_key(p_id uuid) returns text
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select f.storage_key from core.documents d join core.files f on f.id = d.file_id
   where d.id = p_id and exists (select 1 from core.document_uploads(null, null, null, null, null, null, null, 1, p_id))
$$;

-- Every opening is written in the audit log (never a name: the log cannot be erased). The caller has read the source already; this checks
-- the stored role once more, and for a proof or an upload that the document is still there. An invoice and a credit note are those the
-- invoice services just read under row security.
create function core.document_opened(p_source text, p_id uuid) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_kind text;
begin
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  if p_source in ('invoice', 'credit_note') then
    if v_role = any (core.document_readers(p_source)) then v_kind := p_source; end if;
  elsif p_source = 'proof' then
    select d.kind into v_kind from core.document_proofs(null, null, null, null, null, null, null, 1, p_id) d;
  elsif p_source = 'upload' then
    select d.kind into v_kind from core.document_uploads(null, null, null, null, null, null, null, 1, p_id) d;
  end if;
  if v_kind is null or p_id is null then raise exception 'document not found' using errcode = 'no_data_found'; end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'document.read', 'document', p_id::text, jsonb_build_object('source', p_source, 'kind', v_kind));
end $$;

-- ---- adding, removing, finding what to link to ---------------------------------------------------------------------------------------
-- A dry run (every file value NULL) lets the API answer before it scans or stores anything; the write checks again. The linked account is
-- locked FOR SHARE (close_account takes it FOR UPDATE): nothing is added to an account that closed (RV-20).
create function core.create_document(p_kind text, p_link uuid, p_expires date, p_key text, p_mime text, p_size integer, p_sha text,
  p_name text, p_at timestamptz) returns uuid
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_file uuid := gen_random_uuid();
  v_order uuid;
  v_company uuid;
  v_account uuid;
  v_driver uuid;
  v_id uuid;
begin
  if p_kind is null or p_link is null or p_at is null then
    raise exception 'kind, link and time are required' using errcode = 'null_value_not_allowed';
  end if;
  if (p_key is null) <> (p_mime is null) or (p_key is null) <> (p_size is null) or (p_key is null) <> (p_sha is null)
     or (p_key is null) <> (p_name is null) then
    raise exception 'the file values come together' using errcode = 'invalid_parameter_value';
  end if;
  perform 1 from core.accounts a
    where a.id = v_actor and a.status = 'active' and a.role = any (core.document_adders(p_kind)) for share;
  if not found then raise exception 'forbidden' using errcode = 'insufficient_privilege'; end if;
  if p_kind = 'order_document' then
    select o.id into v_order from core.orders o where o.id = p_link;
  elsif p_kind in ('customer_document', 'contract') then
    -- a contract: an active merchant company only; a closed company keeps the documents of a customer
    select c.id into v_company from core.companies c where c.id = p_link and (p_kind = 'customer_document' or c.status = 'active');
    if v_company is null and p_kind = 'customer_document' then
      select a.id into v_account from core.accounts a
       where a.id = p_link and a.kind = 'customer' and a.role = 'individual' and a.status = 'active' for share;
    end if;
  else
    select a.id into v_driver from core.accounts a where a.id = p_link and a.role = 'driver' and a.status = 'active' for share;
  end if;
  if num_nonnulls(v_order, v_company, v_account, v_driver) = 0 then
    raise exception 'nothing to link to' using errcode = '22023', hint = 'linkNotFound';
  end if;
  if p_key is null then return null; end if;
  if p_key !~ '^document/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'wrong key' using errcode = 'invalid_parameter_value';
  end if;
  insert into core.files (id, storage_key, mime_type, size_bytes, sha256, scanned_at, created_at, file_name)
    values (v_file, p_key, p_mime, p_size, p_sha, p_at, p_at, p_name);
  insert into core.documents (id, kind, order_id, company_id, account_id, driver_id, file_id, expires_on, created_by, created_at)
    values (gen_random_uuid(), p_kind, v_order, v_company, v_account, v_driver, v_file, p_expires, v_actor, p_at) returning id into v_id;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, (select a.role from core.accounts a where a.id = v_actor), 'document.added', 'document', v_id::text,
            jsonb_build_object('kind', p_kind, 'link_id', p_link));
  return v_id;
end $$;

-- Soft: the row and the file stay until the retention period of the kind. Unknown or not readable is one answer (404). Sent again by someone
-- who may remove it: nothing is written, and it is no error (a lost answer).
create function core.remove_document(p_id uuid, p_at timestamptz) returns void
  language plpgsql volatile security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid := core.app_user_id();
  v_role text;
  v_kind text;
  v_owner uuid;
  v_removed timestamptz;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  select a.role into v_role from core.accounts a where a.id = v_actor and a.status = 'active';
  select d.kind, d.created_by into v_kind, v_owner from core.documents d where d.id = p_id;
  if v_kind is null or v_role is null or not v_role = any (core.document_readers(v_kind)) then
    raise exception 'document not found' using errcode = 'no_data_found';
  end if;
  if not (v_role = any (core.document_managers(v_kind)) or (v_owner = v_actor and v_role = any (core.document_adders(v_kind)))) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  -- The policy lets this update see only a row not removed yet: of two calls at once, one finds it.
  update core.documents set removed_at = p_at, removed_by = v_actor where id = p_id and removed_at is null returning removed_at into v_removed;
  if v_removed is null then return; end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (v_actor, v_role, 'document.removed', 'document', p_id::text, jsonb_build_object('kind', v_kind));
end $$;

-- What a new document of a kind can be linked to: at most 10, a name or a tracking number, never a phone.
create function core.document_links(p_kind text, p_q text) returns table (id uuid, label text)
  language plpgsql stable security definer set search_path = pg_catalog, core, pg_temp as $$
#variable_conflict use_column
declare
  v_q text := lower(p_q);
  -- a local number (8 digits) or E.164, spaces allowed
  v_phone text := case when replace(p_q, ' ', '') ~ '^[0-9]{8}$' then '+216' || replace(p_q, ' ', '') else replace(p_q, ' ', '') end;
begin
  if not exists (select 1 from core.accounts a where a.id = core.app_user_id() and a.status = 'active'
                  and a.role = any (core.document_adders(p_kind))) then
    raise exception 'forbidden' using errcode = 'insufficient_privilege';
  end if;
  if v_q is null or char_length(v_q) < 2 then return; end if;
  if p_kind = 'order_document' then
    return query select o.id, o.tracking_number from core.orders o
      where starts_with(lower(o.tracking_number), v_q) order by o.tracking_number limit 10;
  elsif p_kind in ('customer_document', 'contract') then
    return query
      select r.id, r.label from (
        select c.id, c.legal_name as label from core.companies c
         where (p_kind = 'customer_document' or c.status = 'active')
           and (position(v_q in lower(c.legal_name)) > 0
                or exists (select 1 from core.company_members m join core.accounts a on a.id = m.account_id
                            where m.company_id = c.id and m.removed_at is null and a.phone_e164 = v_phone))
        union all
        select a.id, coalesce(a.full_name, '') from core.accounts a
         where p_kind = 'customer_document' and a.kind = 'customer' and a.role = 'individual' and a.status = 'active'
           and (position(v_q in lower(coalesce(a.full_name, ''))) > 0 or a.phone_e164 = v_phone)) r
       order by r.label, r.id limit 10;
  else
    return query select a.id, a.full_name from core.accounts a
      where a.role = 'driver' and a.status = 'active' and position(v_q in lower(a.full_name)) > 0
      order by a.full_name, a.id limit 10;
  end if;
end $$;

revoke execute on function core.document_uploads(text[], text, text[], text, uuid, timestamptz, uuid, integer, uuid),
  core.document_proofs(text[], text, text[], text, uuid, timestamptz, uuid, integer, uuid),
  core.document_papers(text[], text, text[], text, uuid, timestamptz, uuid, integer, uuid), core.document_paper_of(uuid),
  core.document_upload_key(uuid), core.document_opened(text, uuid),
  core.create_document(text, uuid, date, text, text, integer, text, text, timestamptz), core.remove_document(uuid, timestamptz),
  core.document_links(text, text) from public;
grant execute on function core.document_uploads(text[], text, text[], text, uuid, timestamptz, uuid, integer, uuid),
  core.document_proofs(text[], text, text[], text, uuid, timestamptz, uuid, integer, uuid),
  core.document_papers(text[], text, text[], text, uuid, timestamptz, uuid, integer, uuid), core.document_paper_of(uuid),
  core.document_upload_key(uuid), core.document_opened(text, uuid),
  core.create_document(text, uuid, date, text, text, integer, text, text, timestamptz), core.remove_document(uuid, timestamptz),
  core.document_links(text, text) to fastgo_app;

select set_config('role', 'none', true);
revoke create on schema core from fastgo_order_writer;

-- ---- the erasure -----------------------------------------------------------------------------------------------------------------------
grant select (id, kind, account_id, file_id, expires_on, created_at), delete on core.documents to fastgo_account_eraser;
-- FOR UPDATE needs an UPDATE right; the policy's WITH CHECK refuses every actual update.
grant update (removed_at) on core.documents to fastgo_account_eraser;
create policy eraser_select on core.documents for select to fastgo_account_eraser using (true);
create policy eraser_lock on core.documents for update to fastgo_account_eraser using (true) with check (false);
create policy eraser_delete on core.documents for delete to fastgo_account_eraser using (true);
create policy audit_insert_document_erased on gestion.audit_events for insert to fastgo_account_eraser
  with check (actor_id is null and action = 'document.erased');
-- 0121's policy, and a file of the library is not deleted either.
alter policy eraser_proof_delete on core.files using (
  not exists (select 1 from core.proofs p where p.file_id = files.id::text)
  and not exists (select 1 from core.mission_photos m where m.file_id = files.id)
  and not exists (select 1 from core.ticket_files t where t.file_id = files.id)
  and not exists (select 1 from core.claim_uploads u where u.file_id = files.id)
  and not exists (select 1 from core.driver_application_files d where d.file_id = files.id)
  and not exists (select 1 from core.documents d where d.file_id = files.id));

grant create on schema core to fastgo_account_eraser;
select set_config('role', 'fastgo_account_eraser', true);

-- Internal: one upload goes, row and file, its object queued. The caller holds the row.
create function core.erase_document(p_id uuid) returns void
  language plpgsql volatile set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_kind text;
  v_file uuid;
  v_key text;
begin
  delete from core.documents d where d.id = p_id returning d.kind, d.file_id into v_kind, v_file;
  if v_file is null then return; end if;
  delete from core.files x where x.id = v_file returning x.storage_key into v_key;
  if v_key is not null then
    insert into core.outbox (topic, payload) values ('file.erase', jsonb_build_object('storage_key', v_key));
  end if;
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
    values (null, null, 'document.erased', 'document', p_id::text, jsonb_build_object('kind', v_kind));
end $$;

-- Erases up to p_limit uploads past the period of their kind, oldest first: the period starts at the upload, or at the end of the expiry
-- date (Africa/Tunis) when that is later. A removed one goes by the same period. A NULL setting erases nothing of its kind (RV-23).
create function core.expire_documents(p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_id uuid;
  v_done integer := 0;
begin
  if p_limit is null or p_limit < 1 then
    raise exception 'p_limit must be at least 1' using errcode = 'invalid_parameter_value';
  end if;
  for v_id in
    select d.id
      from core.documents d
     cross join core.pricing_settings s
     cross join lateral (select case d.kind
                           when 'order_document' then s.document_order_months when 'customer_document' then s.document_customer_months
                           when 'contract' then s.document_contract_months when 'driver_document' then s.document_driver_months
                           else s.document_vehicle_months end) k(months)
     where k.months is not null
       -- greatest() ignores the NULL of a document with no expiry date
       and greatest(d.created_at, (d.expires_on + 1)::timestamp at time zone 'Africa/Tunis') + make_interval(months => k.months) < now()
     order by d.created_at, d.id limit p_limit
       for update of d skip locked
  loop
    perform core.erase_document(v_id);
    v_done := v_done + 1;
  end loop;
  return v_done;
end $$;

-- R105: the documents of a PRIVATE customer leave with the account, in the transaction that closes it, whoever closes it. A company's
-- documents and the documents of orders stay.
create function core.erase_customer_documents() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_id uuid;
begin
  for v_id in select d.id from core.documents d where d.account_id = new.id for update loop
    perform core.erase_document(v_id);
  end loop;
  return null;
end $$;

revoke execute on function core.erase_document(uuid), core.expire_documents(integer) from public;
grant execute on function core.expire_documents(integer) to fastgo_worker;

select set_config('role', 'none', true);
create trigger accounts_erase_documents after update of status on core.accounts
  for each row when (new.status = 'closed' and old.status <> 'closed' and new.role = 'individual')
  execute function core.erase_customer_documents();
select set_config('role', 'fastgo_account_eraser', true);
revoke execute on function core.erase_customer_documents() from public;
select set_config('role', 'none', true);
revoke create on schema core from fastgo_account_eraser;
