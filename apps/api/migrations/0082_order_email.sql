-- CLX1 (CMD-06): the confirmation e-mail of an order. The outbox row holds ids only; the worker asks for the address when it sends.
do $$
begin
  if not pg_has_role(current_user, 'fastgo_order_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_order_writer: run the server setup (infra/servers) first';
  end if;
end $$;

grant select (email, notify_email, locale) on core.accounts to fastgo_order_writer;

-- A removed member is hidden by the policy of 0076 (fastgo_order_writer sees live memberships only).
-- R904: the account's language. Null (nothing to send) when the account is missing or not active (R105), has no e-mail, refused these
-- e-mails, or the order is neither its own nor its company's.
create function core.email_order_payload(p_order uuid, p_account uuid) returns jsonb
  language sql stable security definer set search_path = pg_catalog, core, pg_temp as $$
  select jsonb_build_object('email', a.email, 'locale', a.locale, 'tracking_number', o.tracking_number)
    from core.orders o join core.accounts a on a.id = p_account
   where o.id = p_order
     and a.status = 'active' and a.email is not null and a.notify_email
     and (o.owner_account_id = a.id
          or exists (select 1 from core.company_members m
                      where m.account_id = a.id and m.company_id = o.owner_company_id))
$$;

revoke execute on function core.email_order_payload(uuid, uuid) from public;
grant execute on function core.email_order_payload(uuid, uuid) to fastgo_worker;
grant create on schema core to fastgo_order_writer;
alter function core.email_order_payload(uuid, uuid) owner to fastgo_order_writer;
revoke create on schema core from fastgo_order_writer;
