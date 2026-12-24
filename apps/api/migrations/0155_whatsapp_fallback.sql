-- XC6 (SUI-07): a tracking notice goes by WhatsApp first, by SMS when WhatsApp did not deliver it.
--
-- * One WhatsApp try per outbox row. NULL = not tried; 'waiting' = handed over, no SMS before `whatsapp_until`; 'failed' = the SMS job's.
-- * `whatsapp_check_at`: when the worker next asks the provider for the report of a waiting row.

alter table core.outbox
  add column whatsapp_state text constraint outbox_whatsapp_state check (whatsapp_state in ('waiting', 'failed')),
  add column whatsapp_until timestamptz,
  add column whatsapp_check_at timestamptz,
  add constraint outbox_whatsapp_waiting
    check (whatsapp_state is distinct from 'waiting' or (whatsapp_until is not null and whatsapp_check_at is not null));
grant update (whatsapp_state, whatsapp_until, whatsapp_check_at) on core.outbox to fastgo_worker;
