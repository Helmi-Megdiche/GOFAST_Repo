import {
  CASH_CEILING_B2B_MILLIMES,
  CASH_CEILING_B2C_MILLIMES,
  CASH_HANDOVER_CUTOFF_HOUR_TUNIS,
  CASH_WARN_PERCENT,
  cashGap,
  cashTotals,
  ceilingState,
  handoverDueAt,
} from "@fastgo/domain";
import { now } from "../../clock";
import { readItem } from "../../storage";
import type {
  CashCeiling,
  CashEntry,
  CashPort,
  CashRefusal,
  CashResult,
  CashSession,
  CashSessionStatus,
  DriverAuthPort,
  MissionCashReason,
  MissionCashRecord,
} from "../ports";
import { MISSION_CASH_REASONS } from "../ports";
import { CASH_KEY, OFFLINE_KEY, readTable, writeTable } from "./tables";

/**
 * The mock "server" of the cash (FIN-06, LIV-08, LIV-09), in localStorage. It answers like the contract (`cash-sessions*.yaml`,
 * `mission-cash.yaml`): the finish of a cash mission adds its lines to the driver's `open` session (collected as expected, like 0052 on the
 * API); the driver may then enter another amount; the handover is declared, a cashier counts (dev tool), the driver answers and two receipts
 * come. Ceilings, the warning level and the due hour are the domain's provisional constants. Replay by Idempotency-Key.
 */
type KeyedStep<T> = { key: string; content: T };
type EntryRow = {
  key: string;
  content: string;
  record: MissionCashRecord;
};
export type MockSession = CashSession & {
  driverId: string;
  declare?: KeyedStep<number>;
  confirm?: KeyedStep<string>;
  entered: Record<string, EntryRow>;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isSession = (v: unknown): v is MockSession =>
  isObject(v) &&
  typeof v.id === "string" &&
  typeof v.driverId === "string" &&
  typeof v.status === "string" &&
  Array.isArray(v.entries) &&
  isObject(v.expected) &&
  isObject(v.entered);

const loadSessions = () => readTable(CASH_KEY, isSession);
const mockOffline = () => readItem(OFFLINE_KEY) === "1";
const iso = (at: number) => new Date(at).toISOString();

const UNCOUNTED: CashSessionStatus[] = ["open", "declared"];

/** The session as the server sends it: totals from the entries, the held cash of all the driver's uncounted sessions, `late` read now. */
function present(row: MockSession, all: Map<string, MockSession>, at: number): CashSession {
  const {
    driverId: _driver,
    declare: _declare,
    confirm: _confirm,
    entered: _entered,
    ...session
  } = row;
  void [_driver, _declare, _confirm, _entered];
  const totals = cashTotals(
    row.entries.map((e) => ({
      segment: e.segment,
      kind: e.kind,
      collectedMillimes: e.collectedMillimes,
    })),
  );
  const held = { b2b: 0, b2c: 0 };
  for (const other of all.values())
    if (other.driverId === row.driverId && UNCOUNTED.includes(other.status))
      for (const e of other.entries) held[e.segment] += e.collectedMillimes;
  const ceiling = (segment: "b2b" | "b2c", max: number): CashCeiling => ({
    heldMillimes: held[segment],
    ceilingMillimes: max,
    state: ceilingState(held[segment], max, CASH_WARN_PERCENT),
  });
  const due =
    row.entries.length === 0
      ? null
      : handoverDueAt(
          Math.min(...row.entries.map((e) => Date.parse(e.collectedAt))),
          CASH_HANDOVER_CUTOFF_HOUR_TUNIS,
        );
  return {
    ...session,
    handoverDueAt: due === null ? null : iso(due),
    late: UNCOUNTED.includes(row.status) && due !== null && at >= due,
    expected: {
      total: totals.total,
      b2b: totals.b2b,
      b2c: totals.b2c,
      cod: totals.cod,
      freight: totals.freight,
    },
    ceilings:
      row.status === "open"
        ? {
            b2b: ceiling("b2b", CASH_CEILING_B2B_MILLIMES),
            b2c: ceiling("b2c", CASH_CEILING_B2C_MILLIMES),
          }
        : null,
  };
}

export type FinishedCash = {
  driverId: string;
  missionId: string;
  trackingCode: string;
  kind: "pickup" | "delivery";
  cashMillimes: number;
  /** The parcel of a `cod` line (delivery). */
  parcelId: string | null;
};

/**
 * Called by the missions mock when a mission finishes with cash (proofs handed over, or the pickup of a cash order): one line on the driver's
 * `open` session, collected as expected. Once per mission. A delivery collects the COD of a merchant order (b2b); a pickup collects
 * the freight of a private customer (b2c). Returns false when the table could not be written.
 */
export function recordMissionCash(finished: FinishedCash): boolean {
  const sessions = loadSessions();
  let session = [...sessions.values()].find(
    (s) => s.driverId === finished.driverId && s.status === "open",
  );
  if (
    [...sessions.values()].some(
      (s) =>
        s.driverId === finished.driverId &&
        s.entries.some((e) => e.missionId === finished.missionId),
    )
  )
    return true;
  const at = now();
  const entry: CashEntry = {
    id: crypto.randomUUID(),
    missionId: finished.missionId,
    trackingCode: finished.trackingCode,
    parcelId: finished.kind === "delivery" ? finished.parcelId : null,
    segment: finished.kind === "delivery" ? "b2b" : "b2c",
    kind: finished.kind === "delivery" ? "cod" : "freight",
    expectedMillimes: finished.cashMillimes,
    collectedMillimes: finished.cashMillimes,
    reason: null,
    collectedAt: iso(at),
  };
  session = session ?? emptySession(finished.driverId, at);
  const next: MockSession = { ...session, entries: [...session.entries, entry] };
  return writeTable(CASH_KEY, new Map(sessions).set(next.id, next));
}

function emptySession(driverId: string, at: number): MockSession {
  return {
    id: crypto.randomUUID(),
    driverId,
    status: "open",
    openedAt: iso(at),
    handoverDueAt: null,
    late: false,
    expected: { total: 0, b2b: 0, b2c: 0, cod: 0, freight: 0 },
    ceilings: null,
    declaredMillimes: null,
    declaredAt: null,
    countedMillimes: null,
    countedAt: null,
    countedBy: null,
    countReason: null,
    gapMillimes: null,
    driverConfirmedAt: null,
    driverAgreed: null,
    driverReason: null,
    driverAnswerDueAt: null,
    settledWithoutDriver: false,
    receipts: [],
    entries: [],
    entered: {},
  };
}

/** Dev only (the dev screen): a cashier's count, and a line for the ceiling tests. See `dev-cash.ts`. */
export const devCashStore = {
  loadSessions,
  writeSessions: (m: Map<string, MockSession>) => writeTable(CASH_KEY, m),
  emptySession,
};

const fail = <T>(reason: CashRefusal): CashResult<T> => ({ ok: false, reason });

export function createMockCashPort(auth: Pick<DriverAuthPort, "currentSession">): CashPort {
  const signedIn = () => auth.currentSession()?.driverId ?? null;
  const own = (sessionId: string) => {
    const driverId = signedIn();
    const sessions = loadSessions();
    const row = sessions.get(sessionId);
    return driverId === null || row === undefined || row.driverId !== driverId
      ? null
      : { driverId, sessions, row };
  };

  return {
    async sessions(statuses = []) {
      const driverId = signedIn();
      if (driverId === null) throw new Error("not signed in");
      const all = loadSessions();
      const at = now();
      return [...all.values()]
        .filter((s) => s.driverId === driverId)
        .filter((s) => statuses.length === 0 || statuses.includes(s.status))
        .sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt))
        .map((s) => ({ ...present(s, all, at), entries: [] }));
    },

    async settledUnanswered() {
      return (await this.sessions()).filter(
        (s) => s.settledWithoutDriver && s.driverConfirmedAt === null,
      );
    },

    async session(sessionId) {
      const found = own(sessionId);
      return found === null ? null : present(found.row, found.sessions, now());
    },

    async declare(sessionId, declaredMillimes, key) {
      if (mockOffline()) return fail("offline");
      const found = own(sessionId);
      if (found === null) return fail("notFound");
      const { sessions, row } = found;
      if (row.declare !== undefined) {
        if (row.declare.key === key && row.declare.content === declaredMillimes)
          return { ok: true, value: present(row, sessions, now()) };
        if (row.declare.key === key) return fail("invalidRequest");
      }
      if (row.status !== "open") return fail("notOpen");
      if (row.entries.reduce((sum, e) => sum + e.collectedMillimes, 0) === 0) return fail("noCash");
      const next: MockSession = {
        ...row,
        status: "declared",
        declaredMillimes,
        declaredAt: iso(now()),
        declare: { key, content: declaredMillimes },
      };
      const written = new Map(sessions).set(next.id, next);
      if (!writeTable(CASH_KEY, written)) return fail("unavailable");
      return { ok: true, value: present(next, written, now()) };
    },

    async confirm(sessionId, answer, key) {
      if (mockOffline()) return fail("offline");
      const found = own(sessionId);
      if (found === null) return fail("notFound");
      const { sessions, row } = found;
      const content = JSON.stringify([answer.agree, (answer.reason ?? "").trim()]);
      if (row.confirm !== undefined && row.confirm.key === key)
        return row.confirm.content === content
          ? { ok: true, value: present(row, sessions, now()) }
          : fail("invalidRequest");
      // A late answer (GH-466): the gap was settled without them; it is kept and changes no decision.
      const late = row.settledWithoutDriver && row.driverConfirmedAt === null;
      if (row.status !== "counted" && !late) return fail("notCounted");
      const reason = (answer.reason ?? "").trim();
      if (!answer.agree && reason === "") return fail("reasonRequired");
      const at = now();
      const closed = answer.agree && row.gapMillimes === 0;
      const number = (party: string) => `RC-${party}-${row.id.slice(0, 6).toUpperCase()}`;
      const next: MockSession = {
        ...row,
        status: late ? row.status : closed ? "closed" : "gapPending",
        driverAnswerDueAt: null,
        driverConfirmedAt: iso(at),
        driverAgreed: answer.agree,
        driverReason: answer.agree ? null : reason,
        receipts: [
          { number: number("D"), party: "driver", issuedAt: iso(at) },
          { number: number("C"), party: "cashier", issuedAt: iso(at) },
        ],
        confirm: { key, content },
      };
      const written = new Map(sessions).set(next.id, next);
      if (!writeTable(CASH_KEY, written)) return fail("unavailable");
      return { ok: true, value: present(next, written, at) };
    },

    async enterMissionCash(missionId, entry, key) {
      if (mockOffline()) return fail("offline");
      const driverId = signedIn();
      if (driverId === null) return fail("notFound");
      const sessions = loadSessions();
      const holder = [...sessions.values()].find(
        (s) => s.driverId === driverId && s.entries.some((e) => e.missionId === missionId),
      );
      const content = JSON.stringify([
        entry.collectedMillimes,
        entry.reason ?? null,
        (entry.reasonNote ?? "").trim() || null,
      ]);
      // Replay by key, before any state check.
      const replay = [...sessions.values()]
        .filter((s) => s.driverId === driverId)
        .flatMap((s) => Object.values(s.entered))
        .find((e) => e.key === key);
      if (replay !== undefined)
        return replay.content === content
          ? { ok: true, value: replay.record }
          : fail("invalidRequest");
      // Another driver's mission and an unknown one look the same; a mission with no cash line is `noCash` only if it is finished (the mock
      // has no mission here: no line means no cash recorded).
      if (holder === undefined) return fail("noCash");
      if (holder.status !== "open")
        return fail(missionId in holder.entered ? "alreadyEntered" : "notOpen");
      if (missionId in holder.entered) return fail("alreadyEntered");
      const lines = holder.entries.filter((e) => e.missionId === missionId);
      const expected = lines.reduce((sum, e) => sum + e.expectedMillimes, 0);
      const same = entry.collectedMillimes === null || entry.collectedMillimes === expected;
      const note = (entry.reasonNote ?? "").trim();
      if (!same) {
        if (entry.reason === undefined || !MISSION_CASH_REASONS.includes(entry.reason))
          return fail("reasonRequired");
        if (entry.reason === "other" && note === "") return fail("reasonRequired");
      }
      const collected = same ? expected : (entry.collectedMillimes as number);
      const reason: MissionCashReason | null = same ? null : (entry.reason as MissionCashReason);
      // The spread: each line up to its expected amount in order, what is left on the last line.
      let left = collected;
      const spread = lines.map((line, i) => {
        const part = i === lines.length - 1 ? left : Math.min(line.expectedMillimes, left);
        left -= part;
        return { ...line, collectedMillimes: part };
      });
      const label = reason === null ? null : reason === "other" ? `other: ${note}` : reason;
      const entries = holder.entries.map((e) => {
        const changed = spread.find((s) => s.id === e.id);
        return changed === undefined
          ? e
          : {
              ...changed,
              reason: changed.collectedMillimes === changed.expectedMillimes ? null : label,
            };
      });
      const record: MissionCashRecord = {
        missionId,
        sessionId: holder.id,
        expectedMillimes: expected,
        collectedMillimes: collected,
        reason,
        reasonNote: reason === "other" ? note : null,
        enteredAt: iso(now()),
      };
      const next: MockSession = {
        ...holder,
        entries,
        entered: { ...holder.entered, [missionId]: { key, content, record } },
      };
      if (!writeTable(CASH_KEY, new Map(sessions).set(next.id, next))) return fail("unavailable");
      return { ok: true, value: record };
    },
  };
}

/** R705, the cashier's gap: counted minus expected. Used by the dev tool. */
export const gapOf = cashGap;
