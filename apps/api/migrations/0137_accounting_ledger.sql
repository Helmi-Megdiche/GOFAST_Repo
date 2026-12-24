-- XA9 (GES-05, DR02): the accounting journals and the general ledger of A24.
--
-- Nothing is stored: every entry is worked out from a record the platform already keeps and does not change (R602, R603, R608), on the day of that
-- record in Africa/Tunis. So the journal cannot drift from the invoices and the cash, and the posting rules can follow the chart of accounts of the
-- expert-comptable without a data migration. One record does change: a driver may correct the cash of an open session (0054), and its entry follows
-- until the count. The month closing (XA10) must refuse that write too.
--
-- PROVISIONAL (GES-05 is one line of the cahier; A24: "Plan comptable à valider avec l'expert-comptable"): the accounts, the journals `cash` and
-- `misc`, and the posting rules below. The numbers of the accounts are in packages/domain (LEDGER_ACCOUNT_CODES), never here.

-- What the definers below read and 0063 to 0124 did not give their owner.
grant select (counted_millimes, expected_at_count_millimes) on gestion.cash_sessions to fastgo_invoice_writer;
grant select (session_id, party, number) on gestion.cash_receipts to fastgo_invoice_writer;
create policy invoice_writer_select on gestion.cash_receipts for select to fastgo_invoice_writer using (true);

-- The lines of every entry from `p_from` to `p_to`, both included (`-infinity` for all the past). Each branch gives one record as one entry whose
-- debits equal its credits; a line of 0 is left out. `seq` orders the entries of a day (microseconds of the record's instant).
create function gestion.accounting_lines(p_from date, p_to date)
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
    -- A payment, then its cancel as an entry of its own on the day of the cancel (R608). Cash of a driver was already collected (below) and only
    -- leaves the cash to allocate; a COD offset pays the invoice with what GOFAST owes the merchant (0075).
    select x.kind, p.id, x.on_day, x.at,
           case when p.source <> 'manual' then 'misc' when p.method = 'cash' then 'cash' else 'bank' end,
           p.reference, i.number, i.buyer_name, i.id,
           array[case p.source when 'cashSession' then 'cashToAllocate' when 'codPayout' then 'merchantCod'
                   else case p.method when 'cash' then 'cashDesk' else 'bank' end end, 'customers'],
           array[x.sign * p.amount_millimes, -x.sign * p.amount_millimes]
      from gestion.payments p join gestion.invoices i on i.id = p.invoice_id
      cross join bounds b
      cross join lateral (values ('payment', p.paid_on, p.entered_at, 1), ('paymentCancel', null, p.canceled_at, -1)) x (kind, on_day, at, sign)
     where ((x.kind = 'payment' and p.paid_on between p_from and p_to)
         or (x.kind = 'paymentCancel' and p.canceled_at >= b.t_from and p.canceled_at < b.t_to))
       -- A driver's corrected cash (0067, 0123: canceled by no one) restates the collection on its own day, so the payment it replaces is left out with
       -- its cancel: the customer would be credited twice until the day of the correction. The same when the accountant had canceled that payment
       -- before the correction: the entry then has a later payment.
       and not (p.source = 'cashSession' and p.canceled_at is not null
                and (p.canceled_by is null or exists (select 1 from gestion.payments n
                                                       where n.cash_entry_id = p.cash_entry_id and n.id <> p.id and n.entered_at >= p.canceled_at)))
    union all
    -- Money given back on a credit note (R606).
    select 'refund', r.id, r.refunded_on, r.entered_at, case r.method when 'cash' then 'cash' else 'bank' end, r.reference, c.number, i.buyer_name, i.id,
           array['customers', case r.method when 'cash' then 'cashDesk' else 'bank' end], array[r.amount_millimes, -r.amount_millimes]
      from gestion.refunds r join gestion.credit_notes c on c.id = r.credit_note_id join gestion.invoices i on i.id = r.invoice_id
     where r.refunded_on between p_from and p_to
    union all
    -- Cash a driver collected: freight waits for its invoice, COD is owed to the merchant (R701 to R704).
    select case e.kind when 'cod' then 'codCollected' else 'freightCollected' end, e.id, null, e.collected_at, 'cash', o.tracking_number, null, null, null,
           array['driverCash', case e.kind when 'cod' then 'merchantCod' else 'cashToAllocate' end],
           array[e.collected_millimes, -e.collected_millimes]
      from gestion.cash_entries e join core.orders o on o.id = e.order_id, bounds b
     where e.collected_at >= b.t_from and e.collected_at < b.t_to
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

-- The stored role of the caller, one of the four of DR02, or 42501.
create function gestion.ledger_reader() returns text
  language plpgsql stable set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text;
begin
  -- A NULL user matches no account (RV-23).
  select a.role into v_role from core.accounts a
   where a.id = core.app_user_id() and a.status = 'active' and a.role in ('management', 'operations', 'accountant', 'admin');
  if v_role is null then
    raise exception 'forbidden: not a reader of the ledger' using errcode = 'insufficient_privilege';
  end if;
  return v_role;
end $$;

-- DR02 gives the figures, not the details: what was typed with a payment or a refund is the accountant's alone (DR26), and the receipt of a count is
-- hidden from the admin, who does not see the cash sessions (DR27).
create function gestion.ledger_reference(p_role text, p_kind text, p_reference text) returns text
  language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when p_kind in ('payment', 'paymentCancel', 'refund') and p_role is distinct from 'accountant' then null
              when p_kind = 'cashCount' and p_role is not distinct from 'admin' then null
              else p_reference end
$$;

-- One page of entries, newest first, each with all its lines, and the totals of the whole period. `p_journal` NULL is every journal; the three
-- `p_after_*` are the last entry of the page before, NULL for the first page. One entry above the limit is returned when there are more.
create function gestion.accounting_journal(p_from date, p_to date, p_journal text, p_after_day date, p_after_seq bigint, p_after_entry text,
                                           p_limit integer) returns jsonb
  language plpgsql stable security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
declare
  v_role text := gestion.ledger_reader();
  v_result jsonb;
begin
  if p_from is null or p_to is null or p_limit is null then
    raise exception 'p_from, p_to and p_limit are required' using errcode = 'invalid_parameter_value';
  end if;
  with lines as materialized (
    select l.* from gestion.accounting_lines(p_from, p_to) l where p_journal is null or l.journal = p_journal
  ), page as (
    select l.day, l.seq, l.entry_id, l.journal, l.kind, l.reference, l.document_number, l.party, l.invoice_id,
           jsonb_agg(jsonb_build_object('account', l.account, 'debit_millimes', l.debit, 'credit_millimes', l.credit) order by l.line) as lines
      from lines l
     where p_after_day is null or (l.day, l.seq, l.entry_id) < (p_after_day, p_after_seq, p_after_entry)
     group by l.day, l.seq, l.entry_id, l.journal, l.kind, l.reference, l.document_number, l.party, l.invoice_id
     order by l.day desc, l.seq desc, l.entry_id desc
     limit p_limit + 1
  )
  select jsonb_build_object(
    'totals', (select jsonb_build_object('debit_millimes', coalesce(sum(l.debit), 0), 'credit_millimes', coalesce(sum(l.credit), 0)) from lines l),
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'entry_id', p.entry_id, 'day', to_char(p.day, 'YYYY-MM-DD'), 'seq', p.seq::text, 'journal', p.journal,
        'source', jsonb_build_object('kind', p.kind, 'reference', gestion.ledger_reference(v_role, p.kind, p.reference), 'document_number', p.document_number, 'party', p.party,
                                     'invoice_id', p.invoice_id),
        'lines', p.lines) order by p.day desc, p.seq desc, p.entry_id desc) from page p), '[]'::jsonb))
    into v_result;
  return v_result;
end $$;

-- One account over a period, oldest first. `opening` and each `balance` are debits less credits, so below 0 is a credit balance.
create function gestion.accounting_ledger(p_account text, p_from date, p_to date, p_after_day date, p_after_seq bigint, p_after_entry text,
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
  select coalesce(sum(l.debit - l.credit), 0)::bigint into v_opening
    from gestion.accounting_lines('-infinity', p_from - 1) l where l.account = p_account;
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

revoke execute on function gestion.accounting_lines(date, date) from public;
revoke execute on function gestion.ledger_reader() from public;
revoke execute on function gestion.ledger_reference(text, text, text) from public;
revoke execute on function gestion.accounting_journal(date, date, text, date, bigint, text, integer) from public;
revoke execute on function gestion.accounting_ledger(text, date, date, date, bigint, text, integer) from public;
grant execute on function gestion.accounting_journal(date, date, text, date, bigint, text, integer) to fastgo_app;
grant execute on function gestion.accounting_ledger(text, date, date, date, bigint, text, integer) to fastgo_app;

grant create on schema gestion to fastgo_invoice_writer;
alter function gestion.accounting_lines(date, date) owner to fastgo_invoice_writer;
alter function gestion.ledger_reader() owner to fastgo_invoice_writer;
alter function gestion.ledger_reference(text, text, text) owner to fastgo_invoice_writer;
alter function gestion.accounting_journal(date, date, text, date, bigint, text, integer) owner to fastgo_invoice_writer;
alter function gestion.accounting_ledger(text, date, date, date, bigint, text, integer) owner to fastgo_invoice_writer;
revoke create on schema gestion from fastgo_invoice_writer;
