import { sql } from "drizzle-orm";
import type { Db } from "../../db/index.ts";
import { buildTeif, type TeifInput } from "./teif.ts";
import { TtnRejectedError, type TtnAnswer, type TtnClient } from "./client.ts";
import type { TeifSigner } from "./signer.ts";

/** PROVISIONAL (INV8): the worker looks at the TTN outbox every 30 seconds. */
export const TTN_EVERY_MS = 30_000;

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Claimed = { invoice_id: string; attempts: number; payload: Raw };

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

export type TtnRun = { claimed: number; accepted: number; rejected: number; unavailable: number };

/**
 * FIN-03, R604, T23: one pass of the worker (login `fastgo_worker`, which may only execute the three `gestion.ttn_*` definers). The rows are
 * claimed in ONE transaction; TTN is called OUTSIDE it, row by row (a slow TTN never holds a database transaction). A row claimed again
 * (`attempts > 1`: the first try may have reached TTN, its answer lost, or the worker died) is looked up with `find` BEFORE any new send, so
 * an invoice is never sent twice. An error that is not a TTN refusal counts as `unavailable`; only its NAME is stored (no message).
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
    leaseSeconds?: number;
  },
): Promise<TtnRun> {
  const now = opts.now ?? (() => new Date());
  const claimed = await db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select invoice_id, attempts, payload from gestion.ttn_claim(${now().toISOString()}::timestamptz,
            ${opts.sendFrom.toISOString()}::timestamptz, ${opts.limit ?? 20}::int, ${opts.leaseSeconds ?? 300}::int)`,
    );
    return r.rows as Claimed[];
  });
  const run: TtnRun = { claimed: claimed.length, accepted: 0, rejected: 0, unavailable: 0 };
  const accept = (id: string, teif: string, a: TtnAnswer) =>
    db.withWorker((tx) =>
      tx.execute(
        sql`select gestion.ttn_accepted(${id}::uuid, ${teif}, ${a.reference}, ${a.qr}, ${now().toISOString()}::timestamptz)`,
      ),
    );
  const fail = (id: string, kind: "unavailable" | "rejected", code: string, teif: string | null) =>
    db.withWorker((tx) =>
      tx.execute(
        sql`select gestion.ttn_failed(${id}::uuid, ${kind}, ${code}, ${teif}, ${now().toISOString()}::timestamptz)`,
      ),
    );

  for (const row of claimed) {
    const input = toInput(row.payload);
    let teif: string | null = null;
    try {
      if (row.attempts > 1) {
        const found = await client.find(input.number);
        if (found) {
          teif = await signer.sign(buildTeif(input, { taxId: opts.sellerTaxId }));
          await accept(row.invoice_id, teif, found);
          run.accepted += 1;
          continue;
        }
      }
      teif = await signer.sign(buildTeif(input, { taxId: opts.sellerTaxId }));
      const answer = await client.submit(teif, {
        number: input.number,
        sellerTaxId: opts.sellerTaxId,
      });
      await accept(row.invoice_id, teif, answer);
      run.accepted += 1;
    } catch (error) {
      if (error instanceof TtnRejectedError) {
        await fail(row.invoice_id, "rejected", error.code, teif);
        run.rejected += 1;
      } else {
        await fail(
          row.invoice_id,
          "unavailable",
          error instanceof Error ? error.name : "Error",
          null,
        );
        run.unavailable += 1;
      }
    }
  }
  return run;
}
