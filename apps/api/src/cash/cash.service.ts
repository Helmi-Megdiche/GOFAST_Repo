import type { components } from "@fastgo/contract";
import { checkCashMove, type CashMoveRefusal, type CashSessionStatus } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// GH-234 (C3), FIN-06: the cash session routes. Every rule is the domain's (`checkCashMove`); this class orders the checks under the lock
// and maps the refusals. The definers of 0035 are the net (compare-and-set on `from`, CHECKs), never the first check (RV-22).

export type CashSessionOut = components["schemas"]["CashSession"];
export type CashSessionDetailOut = components["schemas"]["CashSessionDetail"];
export type CashSessionListOut = components["schemas"]["CashSessionList"];
export type CashHandoverIn = components["schemas"]["CashHandoverRequest"];
export type CashCountIn = components["schemas"]["CashCountRequest"];
export type CashConfirmIn = components["schemas"]["CashConfirmRequest"];
export type CashResolveIn = components["schemas"]["CashResolveRequest"];

export type MissionCashIn = components["schemas"]["MissionCashRequest"];
export type MissionCashOut = components["schemas"]["MissionCash"];

/** What the driver's entry sends to the definer (LIV-08, AL12): amount null is "as expected"; the reason and the note are trimmed. */
export type MissionCashEntry = {
  collected: number | null;
  reason: string | null;
  note: string | null;
};

export type CashListQuery = {
  status?: CashSessionStatus[];
  driverId?: string;
  late?: boolean;
  /** Settled without the driver, who has not answered yet (GH-466). */
  settledUnanswered?: boolean;
  cursor?: string;
  limit: number;
};

/** What `gestion.lock_cash_session` read under the lock: the facts the decision needs. */
export type LockedCash = {
  id: string;
  status: CashSessionStatus;
  driverId: string;
  countedBy: string | null;
  /** The sum of the entries now (R705). */
  expectedMillimes: number;
  /** Counted minus the expected amount frozen at the count; null before the count. */
  gapMillimes: number | null;
  totalMillimes: number;
  /** Until when the driver may answer (epoch ms); null unless the session is `counted` with a gap. */
  driverAnswerDueAt: number | null;
  driverConfirmedAt: string | null;
  settledWithoutDriver: boolean;
};

export type CashWrite =
  | { action: "declare"; from: CashSessionStatus; declared: number }
  | { action: "count"; from: CashSessionStatus; counted: number; reason: string | null }
  | { action: "confirm"; from: CashSessionStatus; agree: boolean; reason: string | null }
  | {
      action: "resolve";
      from: CashSessionStatus;
      decision: "justified" | "unjustified";
      reason: string;
      withoutDriver: boolean;
    };

/** The storage of the cash routes. `move` takes the lock, calls `decide` with what it read, and writes what `decide` says (or nothing). */
export interface CashPort {
  list(actor: Actor, q: CashListQuery, now: () => Date): Promise<CashSessionListOut | "badCursor">;
  read(actor: Actor, id: string, now: () => Date): Promise<CashSessionDetailOut | null>;
  /** LIV-08: `gestion.enter_mission_cash`; the definer decides (it reads the facts under its locks) and refuses with nothing written. */
  enter(
    actor: Actor,
    mission: string,
    now: () => Date,
    entry: MissionCashEntry,
  ): Promise<MissionCashOut>;
  /** `at` is the one instant of the step, read after the lock (R406): the rule and the write see the same. */
  move(
    actor: Actor,
    id: string,
    now: () => Date,
    decide: (f: LockedCash, at: Date) => CashWrite,
  ): Promise<CashSessionOut>;
}

const FIELD_OF: Partial<Record<CashMoveRefusal, string>> = {
  notOpen: "status",
  notDeclared: "status",
  notCounted: "status",
  notPending: "status",
  awaitingDriver: "status",
  driverAnswered: "status",
  reasonRequired: "reason",
  noCash: "declared_millimes",
};

/** The contract's answers: a state that does not allow the move is 409, a missing amount or reason 422, the counter 403. */
export function refusalOf(reason: CashMoveRefusal): ApiError {
  if (reason === "countedBySelf") return new ApiError("SAME_ACTOR");
  const fields = [{ name: FIELD_OF[reason]!, reason }];
  return new ApiError(
    reason === "noCash" || reason === "reasonRequired" ? "RULE_REFUSED" : "STATE_CONFLICT",
    fields,
  );
}

/**
 * RV-22: a reason is stored as text. PostgreSQL text cannot hold a NUL character (22021, a 500) and the contract's `string` allows it: 400
 * before any lock or write. Trimmed; blank is null (the domain then says `reasonRequired`).
 */
function reasonOf(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (value.includes("\u0000"))
    throw new ApiError("VALIDATION_FAILED", [{ name: "reason", reason: "invalid" }]);
  const t = value.trim();
  return t === "" ? null : t;
}

/** S3: an amount is stored as bigint millimes; a JSON number beyond 2^53 (or a fraction, or a negative) is refused before any lock or write. */
function amountOf(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new ApiError("VALIDATION_FAILED", [{ name, reason: "invalid" }]);
  return value;
}

export class CashService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: CashPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor, q: CashListQuery): Promise<CashSessionListOut> {
    // EX17: a driver sees their own sessions only, whatever `driver_id` says (the RLS and the definers say it too).
    const query = actor.role === "driver" ? { ...q, driverId: undefined } : q;
    const page = await this.d.port.list(actor, query, this.now);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  /** Another driver's session, like an unknown one, is 404 (EX17). */
  async get(actor: Actor, id: string): Promise<CashSessionDetailOut> {
    const s = await this.d.port.read(actor, id, this.now);
    if (!s) throw new ApiError("NOT_FOUND");
    return s;
  }

  /** D8: the driver says how much they hand over. */
  async declare(actor: Actor, id: string, body: CashHandoverIn): Promise<CashSessionOut> {
    const declared = amountOf("declared_millimes", body.declared_millimes);
    return this.d.port.move(actor, id, this.now, (f) => {
      const move = checkCashMove(f.status, { action: "declare", totalMillimes: f.totalMillimes });
      if (!move.ok) throw refusalOf(move.reason);
      return { action: "declare", from: f.status, declared };
    });
  }

  /** R705, DR28: the gap is the counted amount minus the entries' sum read under the lock; the body has no expected amount. */
  async count(actor: Actor, id: string, body: CashCountIn): Promise<CashSessionOut> {
    const counted = amountOf("counted_millimes", body.counted_millimes);
    const reason = reasonOf(body.reason);
    return this.d.port.move(actor, id, this.now, (f) => {
      const move = checkCashMove(f.status, {
        action: "count",
        gapMillimes: counted - f.expectedMillimes,
        reason: reason ?? undefined,
      });
      if (!move.ok) throw refusalOf(move.reason);
      return { action: "count", from: f.status, counted, reason };
    });
  }

  /** R702: the driver answers the count (also late, once settled without them); both receipts are issued by the definer (T27). */
  async confirm(actor: Actor, id: string, body: CashConfirmIn): Promise<CashSessionOut> {
    const reason = reasonOf(body.reason);
    return this.d.port.move(actor, id, this.now, (f) => {
      const move = checkCashMove(f.status, {
        action: "confirm",
        agree: body.agree,
        gapMillimes: f.gapMillimes as number,
        reason: reason ?? undefined,
        lateAnswerAllowed: f.settledWithoutDriver && f.driverConfirmedAt === null,
      });
      if (!move.ok) throw refusalOf(move.reason);
      return { action: "confirm", from: f.status, agree: body.agree, reason };
    });
  }

  /** R704, R705, CC2: never the person who counted. 403 SAME_ACTOR comes first (as validateLoss), before the state, and before any write. */
  async resolve(actor: Actor, id: string, body: CashResolveIn): Promise<CashSessionOut> {
    const reason = reasonOf(body.reason);
    const withoutDriver = body.without_driver_answer === true;
    return this.d.port.move(actor, id, this.now, (f, at) => {
      if (f.countedBy !== null && f.countedBy === actor.userId) throw refusalOf("countedBySelf");
      const move = checkCashMove(f.status, {
        action: "resolve",
        decision: body.decision,
        resolverRole: actor.role as "accountant" | "management",
        resolverId: actor.userId,
        counterId: f.countedBy ?? "",
        reason: reason ?? undefined,
        withoutDriver,
        gapMillimes: f.gapMillimes as number,
        answerDueAt: f.driverAnswerDueAt,
        at: at.getTime(),
      });
      if (!move.ok) throw refusalOf(move.reason);
      return {
        action: "resolve",
        from: f.status,
        decision: body.decision,
        reason: reason as string,
        withoutDriver,
      };
    });
  }

  /**
   * LIV-08, R703, AL12 (T27): the driver says how much cash they received on a finished mission. The facts (finished, cash recorded, entered,
   * session open, the expected total) are the definer's, read under its locks; this checks only what the body alone can say. An amount is a
   * safe integer of millimes; a text is without NUL (400 before any write); the reason `other` needs a note (400 `required` on `reason_note`,
   * only when the amount differs: a reason sent with the expected amount is ignored, which only the definer knows).
   */
  async enterMissionCash(
    actor: Actor,
    mission: string,
    body: MissionCashIn,
  ): Promise<MissionCashOut> {
    // null is "as expected"; an amount is at least 1 (a 0 would zero every line and leave a session that can never be declared)
    const collected =
      body.collected_millimes === null
        ? null
        : amountOf("collected_millimes", body.collected_millimes);
    if (collected !== null && collected < 1)
      throw new ApiError("VALIDATION_FAILED", [{ name: "collected_millimes", reason: "invalid" }]);
    if (body.reason_note?.includes("\u0000"))
      throw new ApiError("VALIDATION_FAILED", [{ name: "reason_note", reason: "invalid" }]);
    const note = body.reason_note?.trim() || null;
    return this.d.port.enter(actor, mission, this.now, {
      collected,
      reason: body.reason ?? null,
      note,
    });
  }
}
