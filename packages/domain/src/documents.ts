// GES-02 (DR31, screen A28): the documents library. Who reads, adds and removes each kind of document, as data for the screens. The server
// enforces the same table again. A role with a DR31 letter sees a kind only when it sees the thing the document is linked to (DR03, DR12,
// DR14, DR19, DR25, DR36), and adds or removes when its DR31 letter is A or G.
import { EXPENSE_READERS } from "./fleet";
import { PURCHASE_READERS } from "./purchases";
import { BACKOFFICE_ROLES, type BackofficeRole } from "./rights";

/** The back-office roles and `hr` (ADM5: the documents are its first screen). */
export type DocumentRole = BackofficeRole | "hr";
export const DOCUMENT_ROLES: readonly DocumentRole[] = [...BACKOFFICE_ROLES, "hr"];

export const DOCUMENT_KINDS = [
  "invoice",
  "credit_note",
  "delivery_proof",
  "order_document",
  "customer_document",
  "contract",
  "driver_document",
  "vehicle_document",
  "expense_receipt",
  "staff_document",
  "purchase_document",
  "claim_file",
  "payment_proof",
  "cod_statement",
] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** The kinds a person adds as a file. */
export const DOCUMENT_UPLOAD_KINDS = [
  "order_document",
  "customer_document",
  "contract",
  "driver_document",
  "vehicle_document",
  "expense_receipt",
  "staff_document",
  "purchase_document",
] as const satisfies readonly DocumentKind[];
export type DocumentUploadKind = (typeof DOCUMENT_UPLOAD_KINDS)[number];

/** What a document is linked to. `customer` is a customer record: a merchant company or a private account. `staff` is an HR file. */
export type DocumentLinkType =
  "order" | "customer" | "driver" | "vehicle" | "expense" | "staff" | "purchase" | "claim";

export type DocumentRule = {
  link: DocumentLinkType;
  readers: readonly DocumentRole[];
  /** May add the kind, and remove the uploads of it they added. */
  adders: readonly DocumentRole[];
  /** The adders who remove any upload of the kind. */
  managers: readonly DocumentRole[];
  /** PROVISIONAL: an expiry date can be given with the upload. */
  hasExpiry: boolean;
};

const BILLING_READERS = [
  "management",
  "operations",
  "customer_service",
  "accountant",
  "admin",
] as const;

export const DOCUMENTS: Readonly<Record<DocumentKind, DocumentRule>> = {
  invoice: {
    link: "customer",
    readers: BILLING_READERS,
    adders: [],
    managers: [],
    hasExpiry: false,
  },
  credit_note: {
    link: "customer",
    readers: BILLING_READERS,
    adders: [],
    managers: [],
    hasExpiry: false,
  },
  delivery_proof: {
    link: "order",
    // As the proofs of a claim (`getTicketProofs`): not logistics.
    readers: ["operations", "agent", "customer_service", "admin"],
    adders: [],
    managers: [],
    hasExpiry: false,
  },
  order_document: {
    link: "order",
    readers: ["operations", "agent", "logistics", "customer_service", "admin"],
    adders: ["agent", "logistics", "customer_service", "admin"],
    managers: ["admin"],
    hasExpiry: false,
  },
  customer_document: {
    link: "customer",
    readers: ["management", "operations", "agent", "customer_service", "accountant", "admin"],
    adders: ["agent", "customer_service", "accountant", "admin"],
    managers: ["admin"],
    hasExpiry: false,
  },
  // A merchant company only.
  contract: {
    link: "customer",
    readers: ["management", "operations", "accountant", "admin"],
    adders: ["accountant", "admin"],
    managers: ["admin"],
    hasExpiry: true,
  },
  driver_document: {
    link: "driver",
    readers: ["management", "operations", "logistics", "admin", "hr"],
    adders: ["logistics", "admin", "hr"],
    managers: ["admin", "hr"],
    hasExpiry: true,
  },
  vehicle_document: {
    link: "vehicle",
    readers: ["management", "operations", "logistics", "admin"],
    adders: ["logistics", "admin"],
    managers: ["admin"],
    hasExpiry: true,
  },
  // GES-07: the receipt of a fleet expense. PROVISIONAL: who adds it; an accounting piece, kept as an invoice (R105).
  expense_receipt: {
    link: "expense",
    readers: EXPENSE_READERS,
    adders: ["logistics", "accountant", "admin"],
    managers: ["admin"],
    hasExpiry: false,
  },
  // GES-06 DR36: the papers of an HR file. Not admin, not operations.
  staff_document: {
    link: "staff",
    readers: ["management", "hr"],
    adders: ["hr"],
    managers: ["hr"],
    hasExpiry: true,
  },
  // GES-10: the supplier's invoice, a scan. PROVISIONAL: DR31 says who adds it, so admin too, though the accountant alone enters a purchase.
  purchase_document: {
    link: "purchase",
    readers: PURCHASE_READERS,
    adders: ["accountant", "admin"],
    managers: ["admin"],
    hasExpiry: false,
  },
  // The three below are read here by the staff who read them on their own route, and by nobody else.
  // DR21, `getTicketAttachment`. Not the file of a contact request: it is linked to no order.
  claim_file: {
    link: "claim",
    readers: [
      "management",
      "operations",
      "agent",
      "logistics",
      "customer_service",
      "accountant",
      "admin",
    ],
    adders: [],
    managers: [],
    hasExpiry: false,
  },
  // DR26, `getPaymentProof`.
  payment_proof: {
    link: "customer",
    readers: ["accountant"],
    adders: [],
    managers: [],
    hasExpiry: false,
  },
  // DR30, `getCodPayoutPdf`.
  cod_statement: {
    link: "customer",
    readers: ["management", "operations", "accountant", "admin"],
    adders: [],
    managers: [],
    hasExpiry: false,
  },
};

/**
 * DR19: who reads the `driver_document` and `vehicle_document` that are papers of an accepted driver application. Narrower than the readers
 * of the uploads of the same kinds: hr is not in it. Such a paper is never added or removed in the library.
 */
export const APPLICATION_PAPER_READERS: readonly DocumentRole[] = [
  "management",
  "operations",
  "logistics",
  "admin",
];

/** The kinds of which the role reads at least the uploads, or the documents of their own source. */
export const readableKinds = (role: DocumentRole): DocumentKind[] =>
  DOCUMENT_KINDS.filter((kind) => DOCUMENTS[kind].readers.includes(role));

export const addableKinds = (role: DocumentRole): DocumentUploadKind[] =>
  DOCUMENT_UPLOAD_KINDS.filter((kind) => DOCUMENTS[kind].adders.includes(role));

/** Of an upload. `isOwn`: the role's account added it. A document of another source is never removed. */
export const canRemove = (role: DocumentRole, kind: DocumentKind, isOwn: boolean): boolean =>
  DOCUMENTS[kind].managers.includes(role) || (isOwn && DOCUMENTS[kind].adders.includes(role));
