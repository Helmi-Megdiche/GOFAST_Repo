import type { components } from "@fastgo/contract";
import { rightOf, type BackofficeRole } from "@fastgo/domain";
import type { ApiClient } from "./api";
import type { CashQuery } from "./cash-filters";

// GH-234 C4 FIN-06: the reads and the two steps of A22, mapped to what the screen does with them. A cut or a timeout is `unavailable`
// (the screen says the service does not answer and offers a retry); a 401 asks the session to read again; a 403 on the list is the
// no-access page. On a step, a refusal is named (`CashRefusal`) so the screen shows its own translated message, never the server's text.

export type CashSession = components["schemas"]["CashSession"];
export type CashStatus = components["schemas"]["CashSessionStatus"];
export type CashDecision = components["schemas"]["CashResolveRequest"]["decision"];

export type Failure = { status: "unauthorized" | "forbidden" | "unavailable" };
/** `rejected` is a 400: the query was refused (a stale or bad cursor), so a retry must not send the same cursor. */
export type CashListAnswer =
  | { status: "ok"; items: CashSession[]; nextCursor: string | null }
  | { status: "rejected" }
  | Failure;

/** Why a step was refused: a key of `backoffice.cash.errors`. */
export type CashRefusal =
  | "sameActor"
  | "forbidden"
  | "notPending"
  | "notDeclared"
  | "awaitingDriver"
  | "driverAnswered"
  | "reasonRequired"
  | "keyReused"
  | "busy"
  | "notFound"
  | "invalid";
export type CashStepAnswer =
  | { status: "ok"; session: CashSession }
  | { status: "refused"; refusal: CashRefusal }
  | { status: "unauthorized" | "unavailable" };

const failure = (code: number): Failure["status"] =>
  code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable";

/** GET /v1/cash-sessions. */
export async function fetchCashSessions(
  client: ApiClient,
  query: CashQuery,
): Promise<CashListAnswer> {
  try {
    const { data, response } = await client.GET("/v1/cash-sessions", {
      params: { query },
      querySerializer: { array: { style: "form", explode: true } },
    });
    if (response.ok && data)
      return { status: "ok", items: data.items, nextCursor: data.next_cursor };
    if (response.status === 400) return { status: "rejected" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

type ErrorBody = { error?: { code?: string; fields?: { name?: string; reason?: string }[] } };

/** The refusal of a failed step, from the status, the code and the reason of the answer (never from its text). */
export function refusalOf(status: number, body: unknown): CashRefusal | null {
  const error = (body as ErrorBody | undefined)?.error;
  const reasons = (error?.fields ?? []).map((f) => f.reason);
  if (status === 403) return error?.code === "SAME_ACTOR" ? "sameActor" : "forbidden";
  if (status === 404) return "notFound";
  if (status === 409) {
    if (error?.code === "KEY_REUSED") return "keyReused";
    if (reasons.includes("busy")) return "busy";
    if (reasons.includes("notPending")) return "notPending";
    if (reasons.includes("notDeclared")) return "notDeclared";
    if (reasons.includes("awaitingDriver")) return "awaitingDriver";
    if (reasons.includes("driverAnswered")) return "driverAnswered";
    return "notPending";
  }
  if (status === 422 && reasons.includes("reasonRequired")) return "reasonRequired";
  if (status === 400 || status === 422) return "invalid";
  return null;
}

function stepAnswer(
  response: Response,
  data: CashSession | undefined,
  error: unknown,
): CashStepAnswer {
  if (response.ok && data) return { status: "ok", session: data };
  if (response.status === 401) return { status: "unauthorized" };
  const refusal = refusalOf(response.status, error);
  return refusal ? { status: "refused", refusal } : { status: "unavailable" };
}

/** POST /v1/cash-sessions/{id}/resolve (R704, R705). The same key and content replay the same answer (R202). */
export async function resolveCashGap(
  client: ApiClient,
  id: string,
  body: { decision: CashDecision; reason: string; without_driver_answer?: true },
  key: string,
): Promise<CashStepAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/cash-sessions/{id}/resolve", {
      params: { path: { id }, header: { "Idempotency-Key": key } },
      body,
    });
    return stepAnswer(response, data, error);
  } catch {
    return { status: "unavailable" };
  }
}

/** POST /v1/cash-sessions/{id}/count (R705): what was counted, and a reason; never the expected amount. */
export async function countCashSession(
  client: ApiClient,
  id: string,
  body: { counted_millimes: number; reason?: string },
  key: string,
): Promise<CashStepAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/cash-sessions/{id}/count", {
      params: { path: { id }, header: { "Idempotency-Key": key } },
      body,
    });
    return stepAnswer(response, data, error);
  } catch {
    return { status: "unavailable" };
  }
}

// ---- What the screen shows --------------------------------------------------------------------------------------------------------

export type CashSummary = {
  count: number;
  expected: number;
  /** The sum of the counts, and how many sessions were counted. */
  counted: number;
  countedCount: number;
  /** The sum of the ABSOLUTE gaps still to handle (`gapPending`, `escalated`, an unanswered count past its delay: -5000 and +5000 give 10000, they never cancel), how many sessions, and their drivers. */
  gap: number;
  gapCount: number;
  gapDrivers: string[];
  closed: number;
};

/**
 * R702, R704 (GH-466): the driver left a gap without an answer until the due time the server gave (`driver_answer_due_at`, only on a
 * `counted` session with a gap). The accountant or management may then settle it without the driver.
 */
/** What says whether a count settled without the driver had anything to decide. */
export type Unanswered = Pick<
  CashSession,
  "settled_without_driver" | "gap_millimes" | "resolution"
>;

/** WA8: a count with no gap the server closed because the driver never confirmed it. Nothing was decided. */
export const isUnconfirmed = (s: Unanswered): boolean =>
  s.settled_without_driver && s.gap_millimes === 0 && !s.resolution;

export const answerOverdue = (
  session: Pick<CashSession, "status" | "driver_answer_due_at">,
  now: number,
): boolean =>
  session.status === "counted" &&
  session.driver_answer_due_at !== null &&
  now >= Date.parse(session.driver_answer_due_at);

/** What a row says, on screen and in the export: late first, then an unanswered count, then the status. */
export type CashStatusKey = CashStatus | "late" | "unanswered";
export const cashStatusKey = (
  session: Pick<CashSession, "status" | "late" | "driver_answer_due_at">,
  now: number,
): CashStatusKey =>
  session.late ? "late" : answerOverdue(session, now) ? "unanswered" : session.status;

/** The four tiles, from the sessions of the page shown: the API has no totals, so nothing is guessed beyond the list. */
export function summarize(items: readonly CashSession[], now: number): CashSummary {
  const summary: CashSummary = {
    count: items.length,
    expected: 0,
    counted: 0,
    countedCount: 0,
    gap: 0,
    gapCount: 0,
    gapDrivers: [],
    closed: 0,
  };
  for (const s of items) {
    summary.expected += s.expected.total_millimes;
    if (s.counted_millimes !== null) {
      summary.counted += s.counted_millimes;
      summary.countedCount += 1;
    }
    if (hasGapToHandle(s, now) && s.gap_millimes !== null) {
      summary.gap += Math.abs(s.gap_millimes);
      summary.gapCount += 1;
      summary.gapDrivers.push(s.driver.name);
    }
    if (s.status === "closed") summary.closed += 1;
  }
  return summary;
}

/** A gap to settle: the status of R703 to R705, or a count the driver never answered (GH-466); its row is shown in the error tone. */
export const hasGapToHandle = (
  s: Pick<CashSession, "status" | "driver_answer_due_at">,
  now: number,
): boolean => s.status === "gapPending" || s.status === "escalated" || answerOverdue(s, now);

/** DR29: Dir D, Cpt D. */
export const canResolveRole = (role: BackofficeRole): boolean => rightOf(role, "DR29") === "D";
/** PROVISIONAL, the cahier is silent: the export of A22 is for who holds "D" on DR29; the V-only roles of DR27 read without a file (as A19, A29). */
export const canExportCash = (role: BackofficeRole): boolean => canResolveRole(role);
/** DR28: Cai A. */
export const canCountRole = (role: BackofficeRole): boolean => rightOf(role, "DR28") === "A";

/**
 * Whether a person is offered "Valider et clôturer" on a session: the role has DR29, the session has a gap to resolve (the accountant
 * does not decide an `escalated` one, only management does, R704; a `counted` one only once the driver is overdue, GH-466), and the person did not count it (R705; the API answers 403
 * SAME_ACTOR anyway, this only avoids offering it).
 */
export function canResolve(
  role: BackofficeRole,
  session: Pick<CashSession, "status" | "counted_by" | "driver_answer_due_at">,
  personId: string,
  now: number,
): boolean {
  if (!canResolveRole(role)) return false;
  if (session.counted_by?.id === personId) return false;
  if (session.status === "gapPending" || answerOverdue(session, now)) return true;
  return session.status === "escalated" && role === "management";
}

/** DR28: the cashier counts a session the driver declared. */
export const canCount = (role: BackofficeRole, session: Pick<CashSession, "status">): boolean =>
  canCountRole(role) && session.status === "declared";

/** The gap a count would give (counted minus expected, R705), shown before sending; the server computes the real one. */
export const gapOf = (countedMillimes: number, expectedMillimes: number): number =>
  countedMillimes - expectedMillimes;

/**
 * One Idempotency-Key per attempt (R202): a retry of the same content (a cut, a timeout) keeps the key, so the server replays the
 * first answer instead of writing twice; other content takes a new key (the same key with other content is a 409 KEY_REUSED).
 */
export function createAttemptKeys(make: () => string = () => crypto.randomUUID()) {
  let last: { fingerprint: string; key: string } | null = null;
  return {
    forAttempt(fingerprint: string): string {
      if (last === null || last.fingerprint !== fingerprint) last = { fingerprint, key: make() };
      return last.key;
    },
    /** After an answer that ends the attempt (success or a refusal): the next send is a new attempt. */
    done(): void {
      last = null;
    },
  };
}

/** The mark of a list row (R701): `reached` wins over `warn`; `null` when both segments are ok or the session carries no ceilings (not open). */
export function ceilingMark(s: Pick<CashSession, "ceilings">): "warn" | "reached" | null {
  const states = [s.ceilings?.b2b.state, s.ceilings?.b2c.state];
  if (states.includes("reached")) return "reached";
  return states.includes("warn") ? "warn" : null;
}
