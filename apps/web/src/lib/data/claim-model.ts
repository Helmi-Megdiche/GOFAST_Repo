import type { ClaimCategory, ClaimStatus } from "@fastgo/domain";

/** Mock tables of the claims (ESP-06): `tickets` and `ticket_messages` of the cahier. */
export const TICKETS = "fg.mock.tickets";
export const TICKET_MESSAGES = "fg.mock.ticketMessages";
/** Replay by key (ADR-6): Idempotency-Key to the ticket or message it created. */
export const TICKET_KEYS = "fg.mock.ticketKeys";

/** GH-24 S1: one list for the web and the API (packages/domain/src/claims/state.ts, PROVISIONAL G-14). */
export { CLAIM_CATEGORIES, type ClaimCategory } from "@fastgo/domain";

/** The mockup's names (H13): "Ouverte", "À compléter" (the client must answer), "Résolu". Archived is derived (R804). */
export type TicketStatus = ClaimStatus;

export type Ticket = {
  /** `T-NNNN`. */
  ref: string;
  orderCode: string;
  ownerAccountId: string;
  openedBy: string;
  category: ClaimCategory;
  status: TicketStatus;
  /** The invoice contested from C05, when the claim comes from there. */
  invoiceNumber: string | null;
  /** R801: the finding stated at the opening of a damage or a loss; absent for the other subjects. */
  foundOn?: string;
  foundTime?: string | null;
  createdAt: string;
  updatedAt: string;
  /** ISO UTC; set while resolved. */
  closedAt: string | null;
  /** ISO UTC; set once the reopen window has passed. */
  archivedAt: string | null;
};

/** A file of a message: what the API says of it (`TicketAttachment`), `type` being its content type. */
export type AttachmentMeta = { id: string; name: string; sizeBytes: number; type: string };

export type TicketMessage = {
  id: string;
  ticketRef: string;
  author: "client" | "staff";
  authorId: string;
  body: string;
  at: string;
  /** T30: an internal note is never returned to the client. */
  isInternal: boolean;
  attachments: AttachmentMeta[];
};
