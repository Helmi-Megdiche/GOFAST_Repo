-- FIN-06 LIV-08 R304 R701 (T14, T27, T45): the cash is recorded when a mission finishes. 0035 wrote `gestion.record_cash_collection` for "the
-- transaction that finishes a mission" (P1c, #230) and nobody called it; this migration calls it. Numbered 0052: main's highest is 0051.
--
-- An AFTER UPDATE OF status trigger on core.missions, for the one move that matters: the mission becomes `finished` with no `end_reason`
-- (the proof of the last parcel, the pickup of a cashPickup order, a delivery failed after some parcels were handed over). A finish that
-- carries an end reason (pickup failed, withdrawn, canceled by staff) collects nothing and is not recorded.
--
-- p_amounts is null: the cash is recorded as collected as expected, at the time the mission finished (`finished_at`, the API clock of the
-- event, never now(), RV-08). A different amount surfaces as a gap at the count (R703). The driver's own amount entry is slice 15: it will pass
-- its amounts to `record_cash_collection` in the same transaction, and the entries of the trigger are then already there (a replay writes nothing).
--
-- Only the driver of the mission can record it (`record_cash_collection` refuses anyone else): a finish by another person (a staff move, a test
-- fixture, a worker) records nothing here and never fails. The R701 and R304 alerts are written by `record_cash_collection` itself.

do $$
begin
  if not pg_has_role(current_user, 'fastgo_cash_writer', 'SET') then
    raise exception 'fastgo_migrator must be allowed to switch to the role fastgo_cash_writer: run the server setup (infra/servers) first';
  end if;
end $$;

-- Owned by the cash writer (0035's rule: the cash functions are its definers), no EXECUTE for anyone: a trigger needs none at firing time.
create function gestion.cash_at_finish() returns trigger
  language plpgsql security definer set search_path = pg_catalog, core, gestion, pg_temp as $$
begin
  if core.app_user_id() is not distinct from new.driver_id and new.driver_id is not null then
    perform gestion.record_cash_collection(new.id, new.finished_at, null);
  end if;
  return null;
end $$;

create trigger missions_cash_at_finish
  after update of status on core.missions
  for each row
  when (old.status is distinct from 'finished' and new.status = 'finished' and new.end_reason is null)
  execute function gestion.cash_at_finish();

revoke execute on function gestion.cash_at_finish() from public;

-- Ownership last (as 0035 and 0048): CREATE lent to the cash writer for this statement only.
grant create on schema gestion to fastgo_cash_writer;
alter function gestion.cash_at_finish() owner to fastgo_cash_writer;
revoke create on schema gestion from fastgo_cash_writer;
