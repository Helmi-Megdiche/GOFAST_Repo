import { FIXTURE_CONTRACT, FIXTURE_TAX_NUMBER } from "./fixtures/company";
import type { Session } from "./session";

/** PRO-01: what the company page shows. Read only: staff change these (DR13). */
export type CompanyProfile = {
  legalName: string;
  /** Matricule fiscal; null when the merchant gave none. */
  taxNumber: string | null;
  createdAt: string;
};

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
  return {
    legalName: "Boutique Exemple",
    taxNumber: session.contract === "validated" ? FIXTURE_TAX_NUMBER : null,
    createdAt: "2026-01-01T09:00:00Z",
  };
}

export function mockContract(session: Session): CompanyContract {
  if (session.contract === "validated") return { state: "approved", ...FIXTURE_CONTRACT };
  return { state: session.contract === "pending" ? "pending" : "none" };
}
