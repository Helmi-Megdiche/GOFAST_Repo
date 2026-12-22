import type { components } from "@fastgo/contract";
import { dayNumber } from "../accounting/accounting.service.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// ADM1 (R805, DR35): the audit log, read only. What a caller may see is the RLS of `gestion.audit_events` and `gestion.audit_seals`
// (management and admin); this class refuses what the input alone decides (RV-22) and shapes the result of the check.

export type AuditListOut = components["schemas"]["AuditEventList"];
export type AuditIntegrityOut = components["schemas"]["AuditIntegrity"];

export type AuditListIn = {
  from?: string;
  to?: string;
  actorId?: string;
  action?: string;
  entity?: string;
  entityId?: string;
  cursor?: string;
  limit: number;
};

/** What `gestion.audit_integrity()` answers. */
export type AuditCheck = {
  events: number;
  sealed: number;
  waiting: number;
  altered: number;
  missing: number;
  brokenLinks: number;
  firstProblem: NonNullable<AuditIntegrityOut["first_problem"]> | null;
  head: NonNullable<AuditIntegrityOut["head"]> | null;
  checkedAt: string;
};

export interface AuditPort {
  /** Newest first. `"badCursor"` when the cursor is not one this port gave. */
  list(actor: Actor, q: AuditListIn): Promise<AuditListOut | "badCursor">;
  check(actor: Actor): Promise<AuditCheck>;
}

const invalid = (name: string): ApiError =>
  new ApiError("VALIDATION_FAILED", [{ name, reason: "invalid" }]);

export class AuditService {
  constructor(private readonly d: { port: AuditPort }) {}

  async list(actor: Actor, q: AuditListIn): Promise<AuditListOut> {
    // PostgreSQL refuses NUL in a text value.
    for (const [name, value] of [
      ["action", q.action],
      ["entity", q.entity],
      ["entity_id", q.entityId],
    ] as const)
      if (value?.includes("\0")) throw invalid(name);
    if (q.entityId !== undefined && q.entity === undefined) throw invalid("entity_id");
    const from = q.from === undefined ? undefined : dayNumber(q.from);
    if (from === null) throw invalid("from");
    const to = q.to === undefined ? undefined : dayNumber(q.to);
    if (to === null || (from !== undefined && to !== undefined && to < from)) throw invalid("to");
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor") throw invalid("cursor");
    return page;
  }

  async integrity(actor: Actor): Promise<AuditIntegrityOut> {
    const c = await this.d.port.check(actor);
    return {
      status: c.altered || c.missing || c.brokenLinks ? "broken" : "intact",
      events: c.events,
      sealed: c.sealed,
      waiting: c.waiting,
      altered: c.altered,
      missing: c.missing,
      broken_links: c.brokenLinks,
      first_problem: c.firstProblem,
      head: c.head,
      checked_at: c.checkedAt,
    };
  }
}
