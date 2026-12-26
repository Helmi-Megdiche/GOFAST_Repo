import type { components } from "@fastgo/contract";
import {
  type ClaimState,
  type ClaimStatus,
  claimMessageProblem,
  claimStateOf,
  isClaimCategory,
  reopenableUntilMs,
} from "@fastgo/domain";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { jsonbRefuses } from "../http/text.ts";
import { findingFields, type Report, reportOf } from "./finding.ts";

export type TicketInput = components["schemas"]["TicketInput"];
export type TicketMessageInput = components["schemas"]["TicketMessageInput"];
export type TicketSummary = components["schemas"]["TicketSummary"];
export type TicketList = components["schemas"]["TicketList"];
export type TicketDetail = components["schemas"]["TicketDetail"];
export type TicketMessage = components["schemas"]["TicketMessage"];

/** A claim as stored (`status` is the database's word). */
export type ClaimRow = {
  ref: string;
  orderCode: string;
  category: string;
  status: "open" | "to_complete" | "resolved";
  closedAt: Date | null;
  /** S3: the FIRST closing time, never cleared: the R804 window starts here, not at the latest close. */
  firstClosedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** R801: the stated finding, YYYY-MM-DD and HH:MM in Tunis. */
  foundOn: string | null;
  foundTime: string | null;
  /** R804: the claim's own times, kept from its opening. */
  reopenDays: number;
  answerHours: number;
  /** R801: its order's own report delay. */
  reportDelayHours: number;
};
export type ClaimPage = { rows: ClaimRow[]; nextCursor: string | null };
export type ClaimMessageRow = {
  id: string;
  author: "client" | "staff";
  body: string;
  createdAt: Date;
  attachments: TicketMessage["attachments"];
};

/**
 * What the service asks of the database. Every call runs under the actor. The writes are the definers of 0031 (create_claim, reply_claim,
 * reopen_claim), which read the stored account FOR SHARE first (B2) and decide the state under the ticket lock; the service's own checks are
 * the early answer (RV-22).
 */
export interface ClaimsPort {
  readAccount(actor: Actor): Promise<{ status: string } | null>;
  create(
    actor: Actor,
    v: { orderCode: string; category: string; body: string; files: string[] },
    at: Date,
    /** A damage or a loss: what it states, judged on the order's dates in the transaction of the insert (R801). */
    report?: Report,
  ): Promise<{ outcome: "created"; ref: string } | { outcome: "orderNotFound" }>;
  /** Newest change first, one page. */
  list(actor: Actor, q: { limit: number; cursor?: string }): Promise<ClaimPage | "badCursor">;
  /** The claim and its messages for the client (never an internal note, T30); null when unknown or not the caller's. */
  get(actor: Actor, ref: string): Promise<{ row: ClaimRow; messages: ClaimMessageRow[] } | null>;
  reply(
    actor: Actor,
    ref: string,
    body: string,
    files: string[],
    at: Date,
  ): Promise<
    | { outcome: "replied"; message: ClaimMessageRow }
    | { outcome: "resolved" | "archived" | "notFound" }
  >;
  /** Audited with its author when it reopens. */
  reopen(
    actor: Actor,
    ref: string,
    at: Date,
  ): Promise<"reopened" | "notClosed" | "archived" | "notFound">;
}

const TO_DOMAIN: Record<ClaimRow["status"], ClaimStatus> = {
  open: "open",
  to_complete: "toComplete",
  resolved: "resolved",
};
const TO_CONTRACT: Record<ClaimState, TicketSummary["state"]> = {
  open: "open",
  toComplete: "to_complete",
  resolved: "resolved",
  archived: "archived",
};

const messageFields = (message: string): FieldError[] => {
  const reason = claimMessageProblem(message);
  return reason ? [{ name: "message", reason }] : [];
};
/** A reply is sent back in the answer, which is kept as `jsonb` for a retry: a text it refuses would save the reply, then save it again. */
export const replyProblem = (message: string) =>
  jsonbRefuses(message) ? ("invalid" as const) : claimMessageProblem(message);
const check = (fields: FieldError[]): void => {
  if (fields.length > 0) throw new ApiError("VALIDATION_FAILED", fields);
};

/**
 * GH-24 (ESP-06, R801-R804): the client's claims. The guard has checked the role (individual, merchant), the path and the body shape; this
 * class refuses what the contract cannot say (B4: blank, NUL, the category list), answers early for a closed account (RV-19, RV-20), and
 * derives the state with the domain rule (S1), and applies R801 to a damage or a loss (finding.ts).
 */
export class ClaimsService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      port: ClaimsPort;
      /** GH-239: the hourly cap of claims of the caller (absent in unit tests that do not test it). */
      createLimit?: (actor: Actor, at: Date) => Promise<{ allowed: boolean; retryAfterMs: number }>;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  private stateOf(r: ClaimRow, at: Date): ClaimState {
    // S3: the domain rule reads the window start as `closedAt`; the API gives it the first closing time (Helmi, 14 Dec 2026).
    return claimStateOf(
      {
        status: TO_DOMAIN[r.status],
        closedAt: r.firstClosedAt?.toISOString() ?? null,
        reopenDays: r.reopenDays,
      },
      at.getTime(),
    );
  }

  private summary(r: ClaimRow, at: Date): TicketSummary {
    return {
      ref: r.ref,
      order_code: r.orderCode,
      category: r.category,
      state: TO_CONTRACT[this.stateOf(r, at)],
      created_at: r.createdAt.toISOString(),
      updated_at: r.updatedAt.toISOString(),
    };
  }

  private messageOut(m: ClaimMessageRow): TicketMessage {
    return {
      id: m.id,
      author: m.author,
      body: m.body,
      created_at: m.createdAt.toISOString(),
      attachments: m.attachments,
    };
  }

  /** The stored status decides, not the session (RV-19). The definer checks again under the account lock (B2). */
  private async writable(actor: Actor): Promise<void> {
    const account = await this.d.port.readAccount(actor);
    if (!account || account.status !== "active") throw new ApiError("ACCESS_DENIED");
  }

  async create(actor: Actor, body: TicketInput): Promise<{ ref: string }> {
    check([
      ...(isClaimCategory(body.category) ? [] : [{ name: "category", reason: "categoryInvalid" }]),
      ...messageFields(body.message),
      ...(isClaimCategory(body.category) ? findingFields(body) : []),
      // Only staff take a late claim.
      ...(body.late_reason === undefined ? [] : [{ name: "late_reason", reason: "staffOnly" }]),
    ]);
    await this.writable(actor);
    const at = this.now();
    // GH-239: counted after the 400s; a keyed replay is answered before this, so it is not counted (R202).
    const cap = await this.d.createLimit?.(actor, at);
    if (cap && !cap.allowed)
      throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(cap.retryAfterMs / 1000)));
    const r = await this.d.port.create(
      actor,
      {
        orderCode: body.order_code,
        category: body.category,
        body: body.message.trim(),
        files: body.attachment_ids ?? [],
      },
      at,
      reportOf(body, null, at),
    );
    if (r.outcome === "orderNotFound")
      throw new ApiError("RULE_REFUSED", [{ name: "order_code", reason: "orderNotFound" }]);
    return { ref: r.ref };
  }

  async list(actor: Actor, q: { limit: number; cursor?: string }): Promise<TicketList> {
    const at = this.now();
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return { items: page.rows.map((r) => this.summary(r, at)), next_cursor: page.nextCursor };
  }

  async get(actor: Actor, ref: string): Promise<TicketDetail> {
    const found = await this.d.port.get(actor, ref);
    if (!found) throw new ApiError("NOT_FOUND");
    const at = this.now();
    const state = this.stateOf(found.row, at);
    const until =
      state === "resolved"
        ? reopenableUntilMs({
            status: "resolved",
            closedAt: found.row.firstClosedAt?.toISOString() ?? null,
            reopenDays: found.row.reopenDays,
          })
        : null;
    return {
      ...this.summary(found.row, at),
      found_on: found.row.foundOn,
      found_time: found.row.foundTime,
      messages: found.messages.map((m) => this.messageOut(m)),
      reopenable_until: until === null ? null : new Date(until).toISOString(),
      report_delay_hours: found.row.reportDelayHours,
      answer_hours: found.row.answerHours,
    };
  }

  async reply(actor: Actor, ref: string, body: TicketMessageInput): Promise<TicketMessage> {
    // BO-12: the two staff fields are refused from a customer, whatever their value, before anything else.
    check(
      (["internal", "awaits_client"] as const)
        .filter((name) => body[name] !== undefined)
        .map((name) => ({ name, reason: "staffOnly" })),
    );
    const reason = replyProblem(body.message);
    check(reason ? [{ name: "message", reason }] : []);
    await this.writable(actor);
    const r = await this.d.port.reply(
      actor,
      ref,
      body.message.trim(),
      body.attachment_ids ?? [],
      this.now(),
    );
    if (r.outcome === "notFound") throw new ApiError("NOT_FOUND");
    // R804: reopen first, or read only. 409 STATE_CONFLICT as the reopen route (supervisor's ruling, round 1); the keyed route's own
    // KEY_REUSED is the other 409 (the contract says both).
    if (r.outcome !== "replied")
      throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: r.outcome }]);
    return this.messageOut(r.message);
  }

  /** R804. Replay by state: a claim that is not resolved is answered as it is. */
  async reopen(actor: Actor, ref: string): Promise<TicketSummary> {
    await this.writable(actor);
    const outcome = await this.d.port.reopen(actor, ref, this.now());
    if (outcome === "notFound") throw new ApiError("NOT_FOUND");
    if (outcome === "archived")
      throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "archived" }]);
    const found = await this.d.port.get(actor, ref);
    if (!found) throw new ApiError("NOT_FOUND");
    return this.summary(found.row, this.now());
  }
}
