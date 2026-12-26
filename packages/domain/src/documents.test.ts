import { describe, expect, it } from "vitest";
import {
  APPLICATION_PAPER_READERS,
  DOCUMENT_KINDS,
  DOCUMENT_ROLES,
  DOCUMENT_UPLOAD_KINDS,
  DOCUMENTS,
  addableKinds,
  canRemove,
  readableKinds,
  type DocumentKind,
  type DocumentRole,
} from "./documents";

// GES-02 DR31: every cell of the table of the documents library, written out a second time on purpose.

type Cell = "-" | "R" | "A" | "M"; // none, reads, reads and adds (removes own), reads, adds and removes any

const ROLES = [
  "management",
  "operations",
  "agent",
  "logistics",
  "customer_service",
  "accountant",
  "cashier",
  "admin",
  "hr",
] as const satisfies readonly DocumentRole[];

// prettier-ignore
const CELLS: Record<DocumentKind, readonly Cell[]> = {
  //                  Dir  Ops  Agt  Log  SC   Cpt  Cai  Adm  RH
  invoice:           ["R", "R", "-", "-", "R", "R", "-", "R", "-"],
  credit_note:       ["R", "R", "-", "-", "R", "R", "-", "R", "-"],
  delivery_proof:    ["-", "R", "R", "-", "R", "-", "-", "R", "-"],
  order_document:    ["-", "R", "A", "A", "A", "-", "-", "M", "-"],
  customer_document: ["R", "R", "A", "-", "A", "A", "-", "M", "-"],
  contract:          ["R", "R", "-", "-", "-", "A", "-", "M", "-"],
  driver_document:   ["R", "R", "-", "A", "-", "-", "-", "M", "M"],
  vehicle_document:  ["R", "R", "-", "A", "-", "-", "-", "M", "-"],
  // GES-07: the receipt of a fleet expense (DR31 "Cpt A").
  expense_receipt:   ["R", "R", "-", "A", "-", "A", "-", "M", "-"],
  staff_document:    ["R", "-", "-", "-", "-", "-", "-", "-", "M"],
  // GES-10: the file of a supplier purchase (DR02 reads it, DR31 "Cpt A").
  purchase_document: ["R", "R", "-", "-", "-", "A", "-", "M", "-"],
  // Each as its own route: `getTicketAttachment` (DR21), `getPaymentProof` (DR26), `getCodPayoutPdf` (DR30).
  claim_file:        ["R", "R", "R", "R", "R", "R", "-", "R", "-"],
  payment_proof:     ["-", "-", "-", "-", "-", "R", "-", "-", "-"],
  cod_statement:     ["R", "R", "-", "-", "-", "R", "-", "R", "-"],
};

const cells = DOCUMENT_KINDS.flatMap((kind) =>
  ROLES.map((role, i) => [kind, role, CELLS[kind][i]!] as const),
);

describe("GES-02 DR31: the table of the documents library", () => {
  it("has these kinds and these roles", () => {
    expect([...DOCUMENT_KINDS]).toEqual(Object.keys(CELLS));
    expect([...DOCUMENT_ROLES]).toEqual([...ROLES]);
    expect([...DOCUMENT_UPLOAD_KINDS]).toEqual([
      "order_document",
      "customer_document",
      "contract",
      "driver_document",
      "vehicle_document",
      "expense_receipt",
      "staff_document",
      "purchase_document",
    ]);
  });

  it.each(cells)("%s, %s: %s", (kind, role, cell) => {
    expect(readableKinds(role).includes(kind)).toBe(cell !== "-");
    expect((addableKinds(role) as DocumentKind[]).includes(kind)).toBe(
      cell === "A" || cell === "M",
    );
    expect(canRemove(role, kind, true)).toBe(cell === "A" || cell === "M");
    expect(canRemove(role, kind, false)).toBe(cell === "M");
  });

  it("links each kind to one thing, and says which have an expiry date", () => {
    expect(
      Object.fromEntries(
        DOCUMENT_KINDS.map((k) => [k, [DOCUMENTS[k].link, DOCUMENTS[k].hasExpiry]]),
      ),
    ).toEqual({
      invoice: ["customer", false],
      credit_note: ["customer", false],
      delivery_proof: ["order", false],
      order_document: ["order", false],
      customer_document: ["customer", false],
      contract: ["customer", true],
      driver_document: ["driver", true],
      vehicle_document: ["vehicle", true],
      expense_receipt: ["expense", false],
      staff_document: ["staff", true],
      purchase_document: ["purchase", false],
      claim_file: ["claim", false],
      payment_proof: ["customer", false],
      cod_statement: ["customer", false],
    });
  });

  it("DR19: the papers of a driver application are not for hr", () => {
    expect([...APPLICATION_PAPER_READERS]).toEqual([
      "management",
      "operations",
      "logistics",
      "admin",
    ]);
  });
});
