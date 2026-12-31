-- Faults of the web test of 31 Dec (fix46).

-- ---- CMD-06: the sender's confirmation SMS -------------------------------------------------------------------------------------------------
-- The phone and the language of the account, read when the SMS leaves (R105). Null (nothing to send) when the account is closed or has no
-- phone, the order is canceled, or the order is neither the account's nor its company's.
create function core.sms_order_payload(p_order uuid, p_account uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('phone', a.phone_e164, 'locale', a.locale, 'tracking_number', o.tracking_number)
    from core.orders o join core.accounts a on a.id = p_account
   where o.id = p_order and o.status <> 'canceled'
     and a.status <> 'closed' and a.phone_e164 is not null
     and (o.owner_account_id = a.id
          or exists (select 1 from core.company_members m
                      where m.account_id = a.id and m.company_id = o.owner_company_id and m.removed_at is null))
$$;

revoke execute on function core.sms_order_payload(uuid, uuid) from public;
grant execute on function core.sms_order_payload(uuid, uuid) to fastgo_worker;
grant create on schema core to fastgo_order_writer;
alter function core.sms_order_payload(uuid, uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;

-- ---- R209, BO-05: every cause that keeps an order waiting (packages/domain `HOLD_REASONS`) -------------------------------------------------
alter table core.orders drop constraint orders_hold_reasons;
alter table core.orders add constraint orders_hold_reasons check (hold_reasons <@ array['latePayment', 'repeatedRefusals', 'phoneUnverified',
  'addressUnpinned', 'amountAboveLimit', 'autoConfirmOff', 'priceMissing']::text[]);
