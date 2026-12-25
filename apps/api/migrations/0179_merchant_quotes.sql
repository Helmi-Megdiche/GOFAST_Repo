-- YB3 (GES-10, DR14, DR15, DR17, CC4; 0177 and 0178 belong to other lanes): the merchant quotes, from the quote request of the website (FE-11)
-- to a contract. PROVISIONAL: the cahier gives one line, "Devis commerçants"; who approves is Helmi's
-- choice (25 Dec 2026).
--
-- * A quote (`core.merchant_quotes`) is born `draft`, management approves it, never the person who prepared it, operations or admin record the
--   merchant's answer, and an accepted quote gives ONE draft contract and its draft price grid. Content never changes, nothing is deleted.
-- * `core.contract_merchant_quote` calls `core.create_contract` and `core.create_price_list`, so their checks and audit rows apply, in one
--   transaction: a refusal of either leaves nothing.
-- * A quote prices nothing by itself: the contract and the grid are approved as any other (DR16, DR17).
-- RV-21: the app reads under RLS and writes nothing; the writers are definers owned by fastgo_invoice_writer (as 0083).

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- `DV-` and at least 4 digits, set by the definer only (as core.ticket_ref of 0031). Gaps are fine: not legal numbering.
create sequence core.merchant_quote_seq;

create table core.merchant_quotes (
  id uuid primary key default gen_random_uuid(),
  number text not null unique,
  ticket_ref text references core.tickets (ref),
  company_id uuid references core.companies (id),
  shop text not null,
  phone_e164 text not null,
  email text,
  valid_until date not null,
  credit_limit_millimes bigint not null,
  payment_terms_days integer not null,
  cod_cycle text not null,
  cod_offsets_overdue boolean not null,
  -- The shapes of the contract's PriceListLines and PriceListFees, normalised by the definer; checked again by create_price_list.
  prices jsonb not null,
  fees jsonb not null,
  status text not null default 'draft',
  created_by uuid not null references core.accounts (id),
  created_at timestamptz not null default now(),
  approved_by uuid references core.accounts (id),
  approved_at timestamptz,
  -- Who recorded accepted or refused, or withdrew. Kept once contracted.
  closed_by uuid references core.accounts (id),
  closed_at timestamptz,
  contract_id uuid unique references core.contracts (id),
  price_list_id uuid unique references core.price_lists (id),
  contracted_by uuid references core.accounts (id),
  contracted_at timestamptz,
  constraint merchant_quotes_number check (number ~ '^DV-[0-9]{4,}$'),
  constraint merchant_quotes_shop check (btrim(shop) <> '' and char_length(shop) <= 120),
  constraint merchant_quotes_phone check (phone_e164 ~ '^\+216[0-9]{8}$'),
  constraint merchant_quotes_email check (email is null or char_length(email) <= 254),
  -- 2^53 - 1 is the largest amount the API holds.
  constraint merchant_quotes_terms check (credit_limit_millimes between 0 and 9007199254740991
    and payment_terms_days between 0 and 365 and cod_cycle in ('weekly')),
  constraint merchant_quotes_content check (jsonb_typeof(prices) = 'array' and jsonb_typeof(fees) = 'object'),
  constraint merchant_quotes_status check (status in ('draft', 'approved', 'accepted', 'refused', 'withdrawn', 'contracted')),
  -- NULL passes a CHECK: every optional column is tested with IS NULL or num_nonnulls on purpose (RV-23).
  constraint merchant_quotes_approval check (num_nonnulls(approved_by, approved_at) in (0, 2)
    and (status <> 'draft' or approved_at is null)
    and (status not in ('approved', 'accepted', 'refused', 'contracted') or approved_at is not null)),
  constraint merchant_quotes_close check (num_nonnulls(closed_by, closed_at)
    = case when status in ('accepted', 'refused', 'withdrawn', 'contracted') then 2 else 0 end),
  constraint merchant_quotes_contracted check (num_nonnulls(contract_id, price_list_id, contracted_by, contracted_at)
    = case when status = 'contracted' then 4 else 0 end),
  constraint merchant_quotes_company check (status <> 'contracted' or company_id is not null),
  -- CC4 in the table itself: approved by someone else than the author.
  constraint merchant_quotes_other_approver check (approved_by is null or approved_by <> created_by)
);
create index merchant_quotes_created on core.merchant_quotes (created_at desc, id desc);
create index merchant_quotes_ticket on core.merchant_quotes (ticket_ref) where ticket_ref is not null;

create function core.merchant_quotes_guard() returns trigger
  language plpgsql set search_path = pg_catalog as $$
begin
  if tg_op in ('DELETE', 'TRUNCATE') then
    raise exception 'GES-10: a merchant quote is never deleted' using errcode = 'restrict_violation';
  end if;
  if tg_op = 'INSERT' then
    if new.status <> 'draft'
       or num_nonnulls(new.approved_by, new.approved_at, new.closed_by, new.closed_at, new.contract_id, new.price_list_id,
                       new.contracted_by, new.contracted_at) > 0 then
      raise exception 'GES-10: a merchant quote is born draft' using errcode = 'restrict_violation';
    end if;
    return new;
  end if;
  if (new.id, new.number, new.ticket_ref, new.shop, new.phone_e164, new.email, new.valid_until, new.credit_limit_millimes,
      new.payment_terms_days, new.cod_cycle, new.cod_offsets_overdue, new.prices, new.fees, new.created_by, new.created_at)
     is distinct from
     (old.id, old.number, old.ticket_ref, old.shop, old.phone_e164, old.email, old.valid_until, old.credit_limit_millimes,
      old.payment_terms_days, old.cod_cycle, old.cod_offsets_overdue, old.prices, old.fees, old.created_by, old.created_at)
     or not ((old.status = 'draft' and new.status in ('approved', 'withdrawn'))
             or (old.status = 'approved' and new.status in ('accepted', 'refused', 'withdrawn'))
             or (old.status = 'accepted' and new.status in ('contracted', 'withdrawn')))
     -- What a step has written stays.
     or (old.approved_at is not null and (new.approved_by, new.approved_at) is distinct from (old.approved_by, old.approved_at))
     or (new.status <> 'approved' and old.approved_at is null and new.approved_at is not null)
     -- An accepted quote taken back says who took it back; the audit log keeps who recorded the answer.
     or (old.closed_at is not null and new.status <> 'withdrawn' and (new.closed_by, new.closed_at) is distinct from (old.closed_by, old.closed_at))
     -- The company is set by the contract step only, when the quote named none.
     or (new.company_id is distinct from old.company_id and not (old.company_id is null and new.status = 'contracted')) then
    raise exception 'GES-10: this change of a merchant quote is not allowed' using errcode = 'restrict_violation';
  end if;
  return new;
end $$;
create trigger merchant_quotes_guard before insert or update or delete on core.merchant_quotes
  for each row execute function core.merchant_quotes_guard();
create trigger merchant_quotes_no_truncate before truncate on core.merchant_quotes
  for each statement execute function core.merchant_quotes_guard();

-- ---- the steps ---------------------------------------------------------------------------------------------------------------------
-- Errors the API maps (apps/api/src/merchants/quotes/quotes.repo.ts): P0002 unknown (quote or company), 42501 wrong role, CN001 + hint
-- preparedBySelf, 55000 + hint notDraft / notApproved / alreadyClosed / expired / notAccepted / alreadyContracted, 22023 + hint pastDate /
-- unknownZone (detail: the line) / duplicate / invalid / notQuoteRequest / unknownCompany / otherCompany.

-- The audit row (R805): no name, phone or e-mail in it.
create function core.merchant_quote_audit(p_id uuid, p_actor uuid, p_action text) returns void
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
  select p_actor, (select a.role from core.accounts a where a.id = p_actor), p_action, 'merchantQuote', q.id::text,
         jsonb_build_object('number', q.number, 'status', q.status, 'ticket_ref', q.ticket_ref, 'company_id', q.company_id,
           'valid_until', q.valid_until,
           'terms', jsonb_build_object('credit_limit_millimes', q.credit_limit_millimes, 'payment_terms_days', q.payment_terms_days,
                                       'cod_cycle', q.cod_cycle, 'cod_offsets_overdue', q.cod_offsets_overdue),
           'prices', q.prices, 'fees', q.fees, 'contract_id', q.contract_id, 'price_list_id', q.price_list_id)
    from core.merchant_quotes q where q.id = p_id;
end $$;

create function core.create_merchant_quote(p_ticket text, p_company uuid, p_shop text, p_phone text, p_email text, p_valid_until date,
                                           p_limit bigint, p_terms integer, p_cycle text, p_offsets boolean, p_prices jsonb,
                                           p_fees jsonb, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid;
  v_id uuid;
  v_line integer;
  v_prices jsonb;
  v_fees jsonb;
  v_n bigint;
begin
  if p_at is null or p_valid_until is null then raise exception 'p_at and p_valid_until are required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('operations', 'admin');
  if p_prices is null or jsonb_typeof(p_prices) <> 'array' or jsonb_array_length(p_prices) not between 1 and 500
     or p_fees is null or jsonb_typeof(p_fees) <> 'object' or p_offsets is null
     or p_limit is null or p_limit < 0 or p_terms is null or p_terms not between 0 and 365 or p_cycle is null or p_cycle not in ('weekly')
     or exists (select 1 from jsonb_array_elements(p_prices) e
                 where e ->> 'service' is null or e ->> 'base_millimes' is null
                    or (e ->> 'base_millimes')::bigint < 0 or coalesce((e ->> 'packaging_millimes')::bigint, 0) < 0
                    or not exists (select 1 from core.services s where s.code = e ->> 'service'))
     -- The fees as core.price_lists_fees will check them, so the contract step cannot meet a fee the grid refuses.
     or coalesce((p_fees ->> 'distance_millimes')::bigint, 0) < 0 or coalesce((p_fees ->> 'weight_per_kg_millimes')::bigint, 0) < 0
     or coalesce((p_fees ->> 'fragile_millimes')::bigint, 0) < 0
     or coalesce((p_fees ->> 'weight_included_g')::integer not between 1000 and 999000
                 or (p_fees ->> 'weight_included_g')::integer % 1000 <> 0, false) then
    raise exception 'invalid merchant quote' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  if p_valid_until < (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the last day is in the past' using errcode = 'invalid_parameter_value', hint = 'pastDate';
  end if;
  select (e.n - 1)::integer into v_line from jsonb_array_elements(p_prices) with ordinality e(v, n)
   where e.v ->> 'zone_id' is not null and not exists (select 1 from core.zones z where z.id = (e.v ->> 'zone_id')::uuid)
   order by e.n limit 1;
  if found then
    raise exception 'unknown zone' using errcode = 'invalid_parameter_value', hint = 'unknownZone', detail = v_line::text;
  end if;
  if exists (select 1 from jsonb_array_elements(p_prices) e
              group by e ->> 'service', (e ->> 'zone_id')::uuid having count(*) > 1) then
    raise exception 'two lines for one service and zone' using errcode = 'invalid_parameter_value', hint = 'duplicate';
  end if;
  if p_ticket is not null and not exists (select 1 from core.tickets t join core.ticket_contacts c on c.ticket_id = t.id
                                           where t.ref = p_ticket and c.request_type = 'quote') then
    raise exception 'not a quote request' using errcode = 'invalid_parameter_value', hint = 'notQuoteRequest';
  end if;
  if p_company is not null and not exists (select 1 from core.companies c where c.id = p_company and c.status = 'active') then
    raise exception 'unknown company' using errcode = 'invalid_parameter_value', hint = 'unknownCompany';
  end if;

  -- Exactly the contract's keys.
  select jsonb_agg(jsonb_build_object('service', e.v ->> 'service', 'zone_id', (e.v ->> 'zone_id')::uuid,
                                      'base_millimes', (e.v ->> 'base_millimes')::bigint,
                                      'packaging_millimes', (e.v ->> 'packaging_millimes')::bigint) order by e.n)
    into v_prices from jsonb_array_elements(p_prices) with ordinality e(v, n);
  v_fees := jsonb_build_object('distance_millimes', (p_fees ->> 'distance_millimes')::bigint,
                               'weight_included_g', (p_fees ->> 'weight_included_g')::integer,
                               'weight_per_kg_millimes', (p_fees ->> 'weight_per_kg_millimes')::bigint,
                               'fragile_millimes', (p_fees ->> 'fragile_millimes')::bigint);
  v_n := nextval('core.merchant_quote_seq');
  insert into core.merchant_quotes (number, ticket_ref, company_id, shop, phone_e164, email, valid_until, credit_limit_millimes,
                                    payment_terms_days, cod_cycle, cod_offsets_overdue, prices, fees, created_by, created_at)
    values ('DV-' || case when v_n < 1000 then lpad(v_n::text, 4, '0') else v_n::text end, p_ticket, p_company, p_shop, p_phone, p_email,
            p_valid_until, p_limit, p_terms, p_cycle, p_offsets, v_prices, v_fees, v_actor, p_at)
    returning id into v_id;
  perform core.merchant_quote_audit(v_id, v_actor, 'merchantQuotePrepared');
  return v_id;
end $$;

create function core.approve_merchant_quote(p_id uuid, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid;
  q record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('management');
  select k.created_by into q from core.merchant_quotes k where k.id = p_id;
  if not found then raise exception 'merchant quote not found' using errcode = 'no_data_found'; end if;
  -- CC4: before the state and before anything is written.
  if q.created_by = v_actor then
    raise exception 'the person who prepared it cannot approve' using errcode = 'CN001', hint = 'preparedBySelf';
  end if;
  -- Under the row lock: a call that came first may have moved it.
  select k.status, k.valid_until into q from core.merchant_quotes k where k.id = p_id for update;
  if q.status <> 'draft' then raise exception 'the quote is not a draft' using errcode = '55000', hint = 'notDraft'; end if;
  if q.valid_until < (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the quote has expired' using errcode = '55000', hint = 'expired';
  end if;
  update core.merchant_quotes set status = 'approved', approved_by = v_actor, approved_at = p_at where id = p_id;
  perform core.merchant_quote_audit(p_id, v_actor, 'merchantQuoteApproved');
  return p_id;
end $$;

create function core.close_merchant_quote(p_id uuid, p_outcome text, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid;
  q record;
begin
  if p_at is null then raise exception 'p_at is required' using errcode = 'null_value_not_allowed'; end if;
  if p_outcome is null or p_outcome not in ('accepted', 'refused', 'withdrawn') then
    raise exception 'invalid outcome' using errcode = 'invalid_parameter_value', hint = 'invalid';
  end if;
  v_actor := core.contract_actor('operations', 'admin');
  select k.status, k.valid_until into q from core.merchant_quotes k where k.id = p_id for update;
  if not found then raise exception 'merchant quote not found' using errcode = 'no_data_found'; end if;
  -- An accepted quote can still be withdrawn, or one whose company has closed would wait for its contract for ever.
  if q.status not in ('draft', 'approved') and not (q.status = 'accepted' and p_outcome = 'withdrawn') then
    raise exception 'the quote is closed' using errcode = '55000', hint = 'alreadyClosed';
  end if;
  if p_outcome <> 'withdrawn' and q.status <> 'approved' then
    raise exception 'the quote is not approved' using errcode = '55000', hint = 'notApproved';
  end if;
  if p_outcome = 'accepted' and q.valid_until < (p_at at time zone 'Africa/Tunis')::date then
    raise exception 'the quote has expired' using errcode = '55000', hint = 'expired';
  end if;
  update core.merchant_quotes set status = p_outcome, closed_by = v_actor, closed_at = p_at where id = p_id;
  perform core.merchant_quote_audit(p_id, v_actor, 'merchantQuoteClosed');
  return p_id;
end $$;

create function core.contract_merchant_quote(p_id uuid, p_company uuid, p_effective_on date, p_at timestamptz) returns uuid
  language plpgsql security definer set search_path = pg_catalog, core, pg_temp as $$
declare
  v_actor uuid;
  q record;
  v_contract uuid;
  v_list uuid;
begin
  if p_at is null or p_effective_on is null then raise exception 'p_at and p_effective_on are required' using errcode = 'null_value_not_allowed'; end if;
  v_actor := core.contract_actor('operations', 'admin');
  -- The row lock: a second call waits, then reads `contracted`.
  select k.* into q from core.merchant_quotes k where k.id = p_id for update;
  if not found then raise exception 'merchant quote not found' using errcode = 'no_data_found'; end if;
  if not exists (select 1 from core.companies c where c.id = p_company and c.status = 'active') then
    raise exception 'company not found' using errcode = 'no_data_found';
  end if;
  if q.status = 'contracted' then raise exception 'the quote has its contract' using errcode = '55000', hint = 'alreadyContracted'; end if;
  if q.status <> 'accepted' then raise exception 'the quote is not accepted' using errcode = '55000', hint = 'notAccepted'; end if;
  if q.company_id is not null and q.company_id <> p_company then
    raise exception 'the quote names another company' using errcode = 'invalid_parameter_value', hint = 'otherCompany';
  end if;
  v_contract := core.create_contract(p_company, q.credit_limit_millimes, q.payment_terms_days, q.cod_cycle, q.cod_offsets_overdue, p_at);
  v_list := core.create_price_list(v_contract, p_effective_on, q.prices, q.fees, p_at);
  update core.merchant_quotes set status = 'contracted', company_id = p_company, contract_id = v_contract, price_list_id = v_list,
                                  contracted_by = v_actor, contracted_at = p_at
   where id = p_id;
  perform core.merchant_quote_audit(p_id, v_actor, 'merchantQuoteContracted');
  return p_id;
end $$;

-- ---- RV-21: the app reads under RLS, writes nothing ----------------------------------------------------------------------------------
select core.protect('core.merchant_quotes', 'select', false);
create policy merchant_quotes_select on core.merchant_quotes for select to fastgo_app
  using ((select core.actor_has('management', 'operations', 'accountant', 'admin')));

grant select, insert on core.merchant_quotes to fastgo_invoice_writer;
grant update (status, company_id, approved_by, approved_at, closed_by, closed_at, contract_id, price_list_id, contracted_by, contracted_at)
  on core.merchant_quotes to fastgo_invoice_writer;
create policy quote_writer_all on core.merchant_quotes for all to fastgo_invoice_writer using (true) with check (true);
grant usage on sequence core.merchant_quote_seq to fastgo_invoice_writer;
-- The quote request a quote answers: which contact tickets are quote requests, nothing of who sent them. The writer reads the tickets since 0091.
grant select (ticket_id, request_type) on core.ticket_contacts to fastgo_invoice_writer;
create policy quote_writer_select on core.ticket_contacts for select to fastgo_invoice_writer using (true);

revoke execute on function core.merchant_quote_audit(uuid, uuid, text) from public;
revoke execute on function core.create_merchant_quote(text, uuid, text, text, text, date, bigint, integer, text, boolean, jsonb, jsonb, timestamptz) from public;
revoke execute on function core.approve_merchant_quote(uuid, timestamptz) from public;
revoke execute on function core.close_merchant_quote(uuid, text, timestamptz) from public;
revoke execute on function core.contract_merchant_quote(uuid, uuid, date, timestamptz) from public;
grant execute on function core.merchant_quote_audit(uuid, uuid, text) to fastgo_invoice_writer;
grant execute on function core.create_merchant_quote(text, uuid, text, text, text, date, bigint, integer, text, boolean, jsonb, jsonb, timestamptz) to fastgo_app;
grant execute on function core.approve_merchant_quote(uuid, timestamptz) to fastgo_app;
grant execute on function core.close_merchant_quote(uuid, text, timestamptz) to fastgo_app;
grant execute on function core.contract_merchant_quote(uuid, uuid, date, timestamptz) to fastgo_app;

-- ---- ownership of the definers (at the end of the file) ----------------------------------------------------------------------------
grant create on schema core to fastgo_invoice_writer;
alter function core.merchant_quote_audit(uuid, uuid, text) owner to fastgo_invoice_writer;
alter function core.create_merchant_quote(text, uuid, text, text, text, date, bigint, integer, text, boolean, jsonb, jsonb, timestamptz) owner to fastgo_invoice_writer;
alter function core.approve_merchant_quote(uuid, timestamptz) owner to fastgo_invoice_writer;
alter function core.close_merchant_quote(uuid, text, timestamptz) owner to fastgo_invoice_writer;
alter function core.contract_merchant_quote(uuid, uuid, date, timestamptz) owner to fastgo_invoice_writer;
revoke create on schema core from fastgo_invoice_writer;
