import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type { PaymentRow } from "./documents/model.ts";
import type { InvoiceDocumentsPort } from "./documents.service.ts";
import { elFatooraOf } from "./invoices.repo.ts";

type Raw = Record<string, unknown>;

/** INV7: reads under the actor. The RLS of 0070 shows the payments and the issued credit notes of the invoices the actor may read. */
export class InvoiceDocumentsRepo implements InvoiceDocumentsPort {
  constructor(private readonly db: Db) {}

  async payments(actor: Actor, invoiceId: string): Promise<PaymentRow[]> {
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select to_char(paid_on, 'YYYY-MM-DD') as paid_on, method, reference, amount_millimes, canceled_at
                from gestion.payments where invoice_id = ${invoiceId}::uuid and canceled_at is null
               order by paid_on, entered_at, id`,
        )
      ).rows as Raw[];
      return found.map((r) => ({
        paid_on: r.paid_on as string,
        method: r.method as PaymentRow["method"],
        reference: (r.reference as string | null) ?? null,
        amount_millimes: Number(r.amount_millimes),
        canceled_at: (r.canceled_at as string | null) ?? null,
      }));
    });
  }

  async issuedCreditNotesOf(actor: Actor, invoiceId: string) {
    const r = await this.db.withActor(actor, (tx) =>
      tx.execute(
        sql`select number, issued_at, total_millimes from gestion.credit_notes
             where invoice_id = ${invoiceId}::uuid and status = 'issued' order by issued_at, number`,
      ),
    );
    return (r.rows as Record<string, unknown>[]).map((n) => ({
      number: n.number as string,
      issued_at: new Date(n.issued_at as string).toISOString(),
      total_millimes: Number(n.total_millimes),
    }));
  }

  async issuedCreditNote(actor: Actor, id: string) {
    return this.db.withActor(actor, async (tx) => {
      const r = (
        await tx.execute(
          // `status` is written here too: the finance staff's RLS also shows the proposed and approved ones, which are not documents.
          sql`select number, issued_at, total_millimes, invoice_id from gestion.credit_notes where id = ${id}::uuid and status = 'issued'`,
        )
      ).rows[0] as Raw | undefined;
      if (!r) return null;
      const t = (
        await tx.execute(
          sql`select status, ttn_reference, qr_payload, accepted_at from gestion.ttn_submissions where credit_note_id = ${id}::uuid`,
        )
      ).rows[0] as Raw | undefined;
      return {
        el_fatoora: elFatooraOf(t),
        number: r.number as string,
        issued_at: new Date(r.issued_at as string).toISOString(),
        total_millimes: Number(r.total_millimes),
        invoice_id: r.invoice_id as string,
      };
    });
  }
}
