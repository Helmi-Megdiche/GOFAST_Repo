import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import type { Tx } from "../db/index.ts";
import type { FieldError } from "../http/errors.ts";
import { bad } from "../me/me.service.ts";

// WA2 (PRO-01, FIN-01): the tax number and the billing address of a company, written alike by the sign-up, the company's admin and staff.
// The contract checks the characters and the lengths; the invoice copies the values at issue (R602).

export type CompanyIdentityIn = components["schemas"]["CompanyIdentityUpdate"];

/** What the contract cannot say: a blank text and NUL. */
export const identityErrors = (body: CompanyIdentityIn): FieldError[] => [
  ...(typeof body.tax_number === "string" ? bad("tax_number", body.tax_number, true) : []),
  ...(typeof body.billing_address === "string"
    ? bad("billing_address", body.billing_address, true)
    : []),
];

/** Trimmed, on one line: a line break typed in the address is a space on the invoice and in the TEIF. */
export const oneLine = (text: string | null): string | null =>
  text === null ? null : text.trim().replace(/\s+/g, " ");

/** `core.set_company_identity` (0198) checks who asks, and writes the audit line. Only the fields present in `body` are sent. */
export async function setCompanyIdentity(
  tx: Tx,
  id: string,
  body: CompanyIdentityIn,
  at: Date,
): Promise<void> {
  await tx.execute(
    sql`select core.set_company_identity(${id}::uuid,
          ${body.tax_number !== undefined}::boolean, ${oneLine(body.tax_number ?? null)},
          ${body.billing_address !== undefined}::boolean, ${oneLine(body.billing_address ?? null)},
          ${at.toISOString()}::timestamptz)`,
  );
}
