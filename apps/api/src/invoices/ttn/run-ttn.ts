import { sql } from "drizzle-orm";
import type { Db } from "../../db/index.ts";
import { buildTeif, type TeifInput } from "./teif.ts";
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
type Claimed = { invoice_id: string; attempts: number; teif: string | null; payload: Raw };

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

/** PROVISIONAL (INV8): one call to TTN (submit or find) is cut after 30 seconds and counts as TTN being unavailable. */
export const TTN_CALL_TIMEOUT_MS = 30_000;
/** PROVISIONAL (INV8): rows claimed per pass. */
export const TTN_BATCH = 5;
/**
 * PROVISIONAL (INV8): the lease is computed from the batch so a pass never outlives it: every row may make two calls (find, then submit), each
 * cut at `callTimeoutMs`, so a lease of `limit * 2 * timeout + margin` covers the whole batch even when TTN is slow on every call. With the
 * defaults: 5 * 2 * 30 + 60 = 360 s. (The database also refuses the answer of a worker whose lease is over, whatever happens here.)
 */
export const ttnLeaseSeconds = (limit: number, callTimeoutMs: number): number =>
  limit * 2 * Math.ceil(callTimeoutMs / 1000) + 60;

const logger = new Logger("ttn");

function withTimeout<T>(call: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TtnTimeoutError()), ms);
  });
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
}

export type TtnRun = {
  claimed: number;
  accepted: number;
  rejected: number;
  unavailable: number;
  /** Our own error (TEIF build, signer): retried, no ttnDown alert. */
  local: number;
  /** The row was claimed again (or the lease ended) while this worker was busy: its answer was dropped. */
  stale: number;
};

/**
 * FIN-03, R604, T23: one pass of the worker (login `fastgo_worker`, which may only execute the `gestion.ttn_*` definers). The rows are
 * claimed in ONE transaction; TTN is called OUTSIDE it, row by row, each call with a timeout. Every answer is recorded with the claimed
 * `attempts` number: if the lease ended and another worker claimed the row, the database refuses it (counted as `stale`).
 * The TEIF is built and signed once and stored before the first submit; a retry sends the stored file. A row claimed again (`attempts > 1`)
 * is looked up with `find` BEFORE any new send. A TTN `duplicate` is never a rejection: TTN already has the invoice, so it is looked up and
 * recorded as accepted (or retried when `find` does not know it). Only TTN being down or too slow raises ttnDown; any other error is `local`:
 * retried with the backoff, one log line (invoice id and error name only), no alert.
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
    log?: (line: string) => void;
  },
): Promise<TtnRun> {
  const now = opts.now ?? (() => new Date());
  const limit = opts.limit ?? TTN_BATCH;
  const callTimeoutMs = opts.callTimeoutMs ?? TTN_CALL_TIMEOUT_MS;
  const log = opts.log ?? ((line: string) => logger.warn(line));
  const claimed = await db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select invoice_id, attempts, teif, payload from gestion.ttn_claim(${now().toISOString()}::timestamptz,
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
      sql`select gestion.ttn_accepted(${row.invoice_id}::uuid, ${row.attempts}::int, ${a.reference}, ${a.qr}, ${now().toISOString()}::timestamptz)`,
    );
  const fail = (row: Claimed, kind: "unavailable" | "local" | "rejected", code: string) =>
    acted(
      sql`select gestion.ttn_failed(${row.invoice_id}::uuid, ${row.attempts}::int, ${kind}, ${code}, ${now().toISOString()}::timestamptz)`,
    );
  // A stale claim's answer is dropped; one line with the invoice id says so (no personal data).
  const stale = (invoiceId: string) => {
    run.stale += 1;
    log(`ttn: invoice ${invoiceId} stale claim, answer dropped`);
  };
  const settle = (
    ok: boolean,
    counter: "accepted" | "rejected" | "unavailable" | "local",
    invoiceId: string,
  ) => {
    if (ok) run[counter] += 1;
    else stale(invoiceId);
  };

  for (const row of claimed) {
    const input = toInput(row.payload);
    let stage: "local" | "ttn" = "local";
    try {
      let teif = row.teif;
      if (teif === null) {
        teif = await signer.sign(buildTeif(input, { taxId: opts.sellerTaxId }));
        // Stored BEFORE the first submit: the file stored is the file sent. Refused = this claim is stale.
        const stored = await acted(
          sql`select gestion.ttn_prepared(${row.invoice_id}::uuid, ${row.attempts}::int, ${teif})`,
        );
        if (!stored) {
          stale(row.invoice_id);
          continue;
        }
      }
      stage = "ttn";
      const meta = { number: input.number, sellerTaxId: opts.sellerTaxId };
      if (row.attempts > 1) {
        const found = await withTimeout(client.find(input.number), callTimeoutMs);
        if (found) {
          settle(await accept(row, found), "accepted", row.invoice_id);
          continue;
        }
      }
      let answer: TtnAnswer;
      try {
        answer = await withTimeout(client.submit(teif, meta), callTimeoutMs);
      } catch (error) {
        if (!(error instanceof TtnRejectedError && error.code === "duplicate")) throw error;
        // TTN already has this number: never a real rejection. Take its answer, or retry later.
        const found = await withTimeout(client.find(input.number), callTimeoutMs);
        if (!found) {
          settle(await fail(row, "local", "duplicate"), "local", row.invoice_id);
          log(`ttn: invoice ${row.invoice_id} duplicate, not found yet`);
          continue;
        }
        answer = found;
      }
      settle(await accept(row, answer), "accepted", row.invoice_id);
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      if (stage === "ttn" && error instanceof TtnRejectedError) {
        settle(await fail(row, "rejected", error.code), "rejected", row.invoice_id);
      } else if (stage === "ttn" && error instanceof TtnUnavailableError) {
        settle(await fail(row, "unavailable", name), "unavailable", row.invoice_id);
      } else {
        // Not from TTN (TEIF build, signer, the client's own bug): not a TTN outage.
        const ok = await fail(row, "local", name);
        settle(ok, "local", row.invoice_id);
        log(`ttn: invoice ${row.invoice_id} local error ${name}`);
      }
    }
  }
  return run;
}
