-- R202 (GH-438): a keyed call is never run twice. `applied` = a transaction of the call that holds `token` has committed a write: it is set in
-- that very transaction (src/db/db.ts), so the two cannot part. When such a call keeps no answer and its lock ends, the key is not handed to a
-- new run (except for the operations that are safe to run again): the caller is told `answerLost`.
alter table core.idempotency_keys add column applied boolean not null default false;
