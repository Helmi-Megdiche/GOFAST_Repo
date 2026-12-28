import { recordJobError } from "../../errors/app-errors.ts";
import { sql } from "drizzle-orm";
import type { Db } from "../../db/index.ts";
import {
  buildCreditNoteTeif,
  buildTeif,
  type CreditNoteTeifInput,
  type TeifInput,
} from "./teif.ts";
import { Logger } from "@nestjs/common";
import {
  TtnRejectedError,
  TtnTimeoutError,
  TtnUnavailableError,
  type TtnAnswer,
  type TtnClient,
} from "./client.ts";
import type { TeifSigner } from "./signer.ts";

/** PROVISIONAL (INV8): the worker looks at the TTN outbox every 30 seconds. */
export const TTN_EVERY_MS = 30_000;

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Claimed = {
  document_id: string;
  attempts: number;
  /** How many times TTN said it already had the document and could not give it back. */
  duplicates: number;
  teif: string | null;
  payload: Raw;
};

const toInput = (p: Claimed["payload"]): TeifInput => ({
  number: p.number,
  issuedAt: p.issued_at,
  netMillimes: Number(p.net_millimes),
  vatMillimes: p.vat_millimes === null ? null : Number(p.vat_millimes),
  stampMillimes: p.stamp_millimes === null ? null : Number(p.stamp_millimes),
  totalMillimes: Number(p.total_millimes),
  buyer: { name: p.buyer.name, address: p.buyer.address, taxNumber: p.buyer.tax_number },
  lines: (p.lines as Raw[]).map((l) => ({
    trackingNumber: l.tracking_number,
    kind: l.kind,
    parcelIndex: l.parcel_index,
    service: l.service,
    netMillimes: Number(l.net_millimes),
    vatRate: l.vat_rate,
  })),
});

const toCreditNoteInput = (p: Claimed["payload"]): CreditNoteTeifInput => ({
  number: p.number,
  issuedAt: p.issued_at,
  totalMillimes: Number(p.total_millimes),
  invoiceNumber: p.invoice_number,
  buyer: { name: p.buyer.name, address: p.buyer.address, taxNumber: p.buyer.tax_number },
});

/** PROVISIONAL (INV8): one call to TTN (submit or find) is cut after 30 seconds and counts as TTN being unavailable. */
export const TTN_CALL_TIMEOUT_MS = 30_000;
/** PROVISIONAL (INV8): rows claimed per pass. */
export const TTN_BATCH = 5;
/**
 * PROVISIONAL (INV8): the lease is computed from the batch so a pass never outlives it: every row may make three calls (find, submit, find after a duplicate), each
 * cut at `callTimeoutMs`, so a lease of `limit * 3 * timeout + margin` covers the whole batch even when TTN is slow on every call. With the
 * defaults: 5 * 3 * 30 + 60 = 510 s. (The database also refuses the answer of a worker whose lease is over, whatever happens here.)
 */
export const ttnLeaseSeconds = (limit: number, callTimeoutMs: number): number =>
  limit * 3 * Math.ceil(callTimeoutMs / 1000) + 60;

const logger = new Logger("ttn");

/** Starts a timer of `ms` and returns how to clear it. Tests inject their own and cut the call themselves. */
export type TtnTimer = (ms: number, cut: () => void) => () => void;
const realTimer: TtnTimer = (ms, cut) => {
  const t = setTimeout(cut, ms);
  return () => clearTimeout(t);
};

/**
 * One call to TTN, aborted at the deadline. It rejects with `TtnTimeoutError` even when the client ignores the signal, and when the client
 * itself fails because of the abort.
 */
async function withTimeout<T>(
  call: (signal: AbortSignal) => Promise<T>,
  ms: number,
  timer: TtnTimer,
): Promise<T> {
  const controller = new AbortController();
  let clear = () => {};
  const timeout = new Promise<never>((_, reject) => {
    clear = timer(ms, () => {
      reject(new TtnTimeoutError());
      controller.abort();
    });
  });
  try {
    return await Promise.race([call(controller.signal), timeout]);
  } catch (error) {
    throw controller.signal.aborted ? new TtnTimeoutError() : error;
  } finally {
    clear();
  }
}

export type TtnRun = {
  claimed: number;
  accepted: number;
  rejected: number;
  unavailable: number;
  /** Our own error (TEIF build, signer): retried, no ttnDown alert. */
  local: number;
  /** TTN says it has the document and `find` does not know it: retried with `find` only. */
  duplicate: number;
  /** TTN refused to say whether it has the document: retried, never submitted meanwhile. */
  lookupRefused: number;
  /** The row was claimed again (or the lease ended) while this worker was busy: its answer was dropped. */
  stale: number;
};

/**
 * FIN-03, R604, T23: one pass of the worker (login `fastgo_worker`, which may only execute the `gestion.ttn_*` definers). A document is an
 * invoice or an issued credit note; the database hands out a credit note only once TTN accepted its invoice. The rows are claimed in ONE
 * transaction; TTN is called OUTSIDE it, row by row, each call with a timeout. Every answer is recorded with the claimed `attempts` number:
 * if the lease ended and another worker claimed the row, the database refuses it (counted as `stale`).
 * The TEIF is built and signed once and stored before the first submit; a retry sends the stored file. A row claimed again (`attempts > 1`)
 * is looked up with `find` BEFORE any new send. A TTN `duplicate` is never a rejection: TTN already has the document, so it is looked up and
 * recorded as accepted; when `find` does not know it, the row is counted (`duplicate`) and from then on only `find` is called for it, never
 * `submit` (the database alerts the accountant at the second time). After a `duplicate`, an error of `find` other than an outage is the
 * same as "not found": never a rejection. Before any `duplicate`, a `find` that TTN refuses (`TtnRejectedError`) says nothing about the
 * document: it waits, is never submitted meanwhile, and the database alerts the accountant at the second refusal (`lookupRefused`). A call
 * that takes too long is aborted. Only TTN being down or too slow raises ttnDown; any other error is
 * `local`: retried with the backoff, one log line (document kind, id and error name only), no alert.
 */
export async function runTtnOutbox(
  db: Db,
  client: TtnClient,
  signer: TeifSigner,
  opts: {
    sendFrom: Date;
    sellerTaxId: string;
    now?: () => Date;
    limit?: number;
    callTimeoutMs?: number;
    timer?: TtnTimer;
    log?: (line: string) => void;
  },
): Promise<TtnRun> {
  const now = opts.now ?? (() => new Date());
  const limit = opts.limit ?? TTN_BATCH;
  const callTimeoutMs = opts.callTimeoutMs ?? TTN_CALL_TIMEOUT_MS;
  const timer = opts.timer ?? realTimer;
  const call = <T>(f: (signal: AbortSignal) => Promise<T>) => withTimeout(f, callTimeoutMs, timer);
  const log = opts.log ?? ((line: string) => logger.warn(line));
  const claimed = await db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select document_id, attempts, duplicates, teif, payload from gestion.ttn_claim(${now().toISOString()}::timestamptz,
            ${opts.sendFrom.toISOString()}::timestamptz, ${limit}::int,
            ${ttnLeaseSeconds(limit, callTimeoutMs)}::int)`,
    );
    return r.rows as Claimed[];
  });
  const run: TtnRun = {
    claimed: claimed.length,
    accepted: 0,
    rejected: 0,
    unavailable: 0,
    local: 0,
    duplicate: 0,
    lookupRefused: 0,
    stale: 0,
  };
  const acted = async (q: ReturnType<typeof sql>): Promise<boolean> =>
    db.withWorker(async (tx) => {
      const r = await tx.execute(q);
      const v = Object.values((r.rows[0] ?? {}) as Raw)[0];
      return v === true || v === "t";
    });
  const accept = (row: Claimed, a: TtnAnswer) =>
    acted(
      sql`select gestion.ttn_accepted(${row.document_id}::uuid, ${row.attempts}::int, ${a.reference}, ${a.qr}, ${now().toISOString()}::timestamptz)`,
    );
  const fail = (
    row: Claimed,
    kind: "unavailable" | "local" | "rejected" | "duplicate" | "lookupRefused",
    code: string,
  ) =>
    acted(
      sql`select gestion.ttn_failed(${row.document_id}::uuid, ${row.attempts}::int, ${kind}, ${code}, ${now().toISOString()}::timestamptz)`,
    );
  /** The kind and the id only: no number, no personal data. */
  const doc = (row: Claimed) => `${row.payload.document as string} ${row.document_id}`;
  // A stale claim's answer is dropped; one line says so.
  const stale = (row: Claimed) => {
    run.stale += 1;
    log(`ttn: ${doc(row)} stale claim, answer dropped`);
  };
  const settle = (
    ok: boolean,
    counter: "accepted" | "rejected" | "unavailable" | "local" | "duplicate" | "lookupRefused",
    row: Claimed,
  ) => {
    if (ok) run[counter] += 1;
    else stale(row);
  };
  const unexplained = async (row: Claimed) => {
    settle(await fail(row, "duplicate", "duplicate"), "duplicate", row);
    log(`ttn: ${doc(row)} duplicate, not found yet`);
  };

  for (const row of claimed) {
    const number = row.payload.number as string;
    let stage: "local" | "find" | "submit" = "local";
    try {
      let teif = row.teif;
      if (teif === null) {
        const seller = { taxId: opts.sellerTaxId };
        teif = await signer.sign(
          row.payload.document === "creditNote"
            ? buildCreditNoteTeif(toCreditNoteInput(row.payload), seller)
            : buildTeif(toInput(row.payload), seller),
        );
        // Stored BEFORE the first submit: the file stored is the file sent. Refused = this claim is stale.
        const stored = await acted(
          sql`select gestion.ttn_prepared(${row.document_id}::uuid, ${row.attempts}::int, ${teif})`,
        );
        if (!stored) {
          stale(row);
          continue;
        }
      }
      stage = "find";
      const meta = { number, sellerTaxId: opts.sellerTaxId };
      if (row.attempts > 1 || row.duplicates > 0) {
        // TTN said it has this one: whatever `find` answers now is never a rejection. Only an outage is still told apart.
        const found = await call((s) => client.find(number, s)).catch((e: unknown) => {
          if (row.duplicates > 0 && !(e instanceof TtnUnavailableError)) return null;
          throw e;
        });
        if (found) {
          settle(await accept(row, found), "accepted", row);
          continue;
        }
        // TTN said it has this one: it is never submitted again.
        if (row.duplicates > 0) {
          await unexplained(row);
          continue;
        }
      }
      stage = "submit";
      let answer: TtnAnswer;
      try {
        const file = teif;
        answer = await call((s) => client.submit(file, meta, s));
      } catch (error) {
        if (!(error instanceof TtnRejectedError && error.code === "duplicate")) throw error;
        // TTN already has this number: never a real rejection. Take its answer, or look for it later. No error of this look-up may lose
        // what TTN just said: the row is counted as a duplicate, so it is never submitted again.
        const found = await call((s) => client.find(number, s)).catch(() => null);
        if (!found) {
          await unexplained(row);
          continue;
        }
        answer = found;
      }
      settle(await accept(row, answer), "accepted", row);
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      // Only a refused SUBMIT refuses the document: an error of the look-up says nothing about it, so it is retried.
      if (stage === "submit" && error instanceof TtnRejectedError) {
        settle(await fail(row, "rejected", error.code), "rejected", row);
      } else if (stage === "find" && error instanceof TtnRejectedError) {
        // Only reached with no duplicate before (a duplicate's look-up errors are "not found" above).
        settle(await fail(row, "lookupRefused", error.code), "lookupRefused", row);
        log(`ttn: ${doc(row)} look-up refused`);
      } else if (stage !== "local" && error instanceof TtnUnavailableError) {
        settle(await fail(row, "unavailable", name), "unavailable", row);
      } else {
        // Not from TTN (TEIF build, signer, the client's own bug): not a TTN outage.
        recordJobError(error, "ttn");
        const ok = await fail(row, "local", name);
        settle(ok, "local", row);
        log(`ttn: ${doc(row)} local error ${name}`);
      }
    }
  }
  return run;
}
