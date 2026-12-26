-- FIN-02 (R207, R602; 0199 is taken by another lane): the invoice says its surcharges by name.
--
-- * The order keeps them by name and amount (`core.orders.surcharges`, 0092); its invoice had the freight line only. The column below keeps
--   the names and amounts on that line as they were when it was issued: the order can be read differently later, the invoice never (R602).
-- * Filled here, as `discount_millimes` (0131), not by `issue_invoice` or the monthly issue: any writer of a freight line gets it, and no writer
--   gives its own.
-- * Only when the amounts add up to the `surcharge` line of the order, so a name never says an amount the price did not have. Else null.
-- * No backfill: an invoice already issued stays as issued (null).
-- * The amounts are inside `net_millimes`, so no total, export or TTN payload changes.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_invoice_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_invoice_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- NULL passes a CHECK: `jsonb_typeof` first, and the CASE keeps `jsonb_array_length` from a value that is not an array.
alter table gestion.invoice_lines add column surcharges jsonb,
  add constraint invoice_lines_surcharges check (surcharges is null or (kind = 'freight'
    and case when jsonb_typeof(surcharges) = 'array' then jsonb_array_length(surcharges) > 0 else false end));

-- Invoker's rights: the writers of invoice lines read the order.
create function gestion.invoice_lines_surcharges() returns trigger
  language plpgsql set search_path = pg_catalog, core, pg_temp as $$
begin
  new.surcharges := null;
  if new.kind = 'freight' then
    select n.names into new.surcharges
      from core.orders o
     cross join lateral (
       select jsonb_agg(jsonb_build_object('code', s -> 'code', 'millimes', s -> 'millimes') order by at) as names,
              sum((s ->> 'millimes')::bigint) as millimes
         from jsonb_array_elements(o.surcharges) with ordinality as x (s, at)) n
     where o.id = new.order_id and n.millimes > 0
       and n.millimes = (select sum((l ->> 'millimes')::bigint) from jsonb_array_elements(coalesce(o.lines, '[]'::jsonb)) l
                          where l ->> 'kind' = 'surcharge');
  end if;
  return new;
end $$;
create trigger invoice_lines_surcharges before insert on gestion.invoice_lines
  for each row execute function gestion.invoice_lines_surcharges();

grant select (surcharges) on core.orders to fastgo_invoice_writer;
revoke execute on function gestion.invoice_lines_surcharges() from public;
