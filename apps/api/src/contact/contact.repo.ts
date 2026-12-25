import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { ContactPort, ContactRow } from "./contact.service.ts";

/**
 * GH-27: the one write of the contact form, core.create_contact_request (0164), a definer owned by fastgo_claim_writer. The app login
 * writes none of the tables (RV-21) and reads none of them back: the definer returns the reference. No actor (a public route).
 */
export class ContactRepo implements ContactPort {
  constructor(private readonly db: Db) {}

  create(row: ContactRow, at: Date): Promise<{ ref: string; receivedAt: Date }> {
    return this.db.withNoActor(async (tx) => {
      const r = (
        await tx.execute(
          sql`select o_ref, o_received_at from core.create_contact_request(
                ${row.type}, ${row.name}, ${row.phone}, ${row.email}, ${row.trackingCode}, ${row.body},
                ${row.file?.key ?? null}, ${row.file?.mimeType ?? null}, ${row.file?.size ?? null}::integer, ${row.file?.sha256 ?? null},
                ${at.toISOString()}::timestamptz, ${row.locale}, ${row.receipt}::boolean)`,
        )
      ).rows[0] as { o_ref: string; o_received_at: string };
      return { ref: r.o_ref, receivedAt: new Date(r.o_received_at) };
    });
  }
}
