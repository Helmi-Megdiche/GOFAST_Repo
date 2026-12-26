import { FIXTURE_CONTRACT, FIXTURE_TAX_NUMBER } from "./fixtures/company";
import { readTable, writeRow } from "./mock-db";
import type { Session } from "./session";

/**
 * PRO-01: what the company page shows. Its admin edits the tax number and the billing address;
 * staff change the legal name (DR13).
 */
export type CompanyProfile = {
  legalName: string;
  /** Matricule fiscal; null when the merchant gave none. */
  taxNumber: string | null;
  /** Printed on the next invoices (FIN-01); null when the merchant gave none. */
  billingAddress: string | null;
  createdAt: string;
};

/** What the admin changes: only the fields given; null removes the value. */
export type CompanyChanges = { taxNumber?: string | null; billingAddress?: string | null };

const TABLE = "fg.mock.companies";

/** The mock server's row of one company: what was given at sign-up or changed since. */
export function saveMockCompany(accountId: string, changes: CompanyChanges): void {
  writeRow(TABLE, accountId, { ...readTable<CompanyChanges>(TABLE)[accountId], ...changes });
}

/** R104: terms exist only for an approved contract; a draft only says that one is waiting. */
export type CompanyContract =
  | {
      state: "approved";
      creditLimitMillimes: number;
      paymentTermsDays: number;
      approvedAt: string | null;
    }
  | { state: "pending" }
  | { state: "none" };

export function mockCompany(session: Session): CompanyProfile {
  const saved = readTable<CompanyChanges>(TABLE)[session.accountId];
  const fixture = session.contract === "validated" ? FIXTURE_TAX_NUMBER : null;
  return {
    legalName: "Boutique Exemple",
    taxNumber: saved?.taxNumber !== undefined ? saved.taxNumber : fixture,
    billingAddress: saved?.billingAddress ?? null,
    createdAt: "2026-01-01T09:00:00Z",
  };
}

export function mockContract(session: Session): CompanyContract {
  if (session.contract === "validated") return { state: "approved", ...FIXTURE_CONTRACT };
  return { state: session.contract === "pending" ? "pending" : "none" };
}
