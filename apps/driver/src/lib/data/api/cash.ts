import type { components } from "@fastgo/contract";
import type {
  CashCeiling,
  CashEntry,
  CashPort,
  CashRefusal,
  CashResult,
  CashSession,
  CashSessionStatus,
  DriverAuthPort,
  MissionCashRecord,
} from "../ports";
import { createApiClient, type ApiClientOptions } from "./client";
import { NetworkError, asErrorBody } from "./errors";

type WireSession = components["schemas"]["CashSession"];
type WireDetail = components["schemas"]["CashSessionDetail"];
type WireEntry = components["schemas"]["CashEntry"];
type WireCeiling = components["schemas"]["CashCeilingState"];

const MAX_PAGES = 10;

const toEntry = (e: WireEntry): CashEntry => ({
  id: e.id,
  missionId: e.mission_id,
  trackingCode: e.tracking_number,
  parcelId: e.parcel_id,
  segment: e.segment,
  kind: e.kind,
  expectedMillimes: e.expected_millimes,
  collectedMillimes: e.collected_millimes,
  reason: e.reason,
  collectedAt: e.collected_at,
});

const toCeiling = (c: WireCeiling): CashCeiling => ({
  heldMillimes: c.held_millimes,
  ceilingMillimes: c.ceiling_millimes,
  state: c.state,
});

/** Contract `CashSession` or `CashSessionDetail` to the screens' session (`entries` is empty for a list item). */
export function toSession(s: WireSession | WireDetail): CashSession {
  return {
    id: s.id,
    status: s.status,
    openedAt: s.opened_at,
    handoverDueAt: s.handover_due_at,
    late: s.late,
    expected: {
      total: s.expected.total_millimes,
      b2b: s.expected.b2b_millimes,
      b2c: s.expected.b2c_millimes,
      cod: s.expected.cod_millimes,
      freight: s.expected.freight_millimes,
    },
    ceilings:
      s.ceilings === null
        ? null
        : { b2b: toCeiling(s.ceilings.b2b), b2c: toCeiling(s.ceilings.b2c) },
    declaredMillimes: s.declared_millimes,
    declaredAt: s.declared_at,
    countedMillimes: s.counted_millimes,
    countedAt: s.counted_at,
    countedBy: s.counted_by === null ? null : { id: s.counted_by.id, name: s.counted_by.name },
    countReason: s.count_reason,
    gapMillimes: s.gap_millimes,
    driverConfirmedAt: s.driver_confirmed_at,
    driverAgreed: s.driver_agreed,
    driverReason: s.driver_reason,
    driverAnswerDueAt: s.driver_answer_due_at,
    settledWithoutDriver: s.settled_without_driver,
    receipts: s.receipts.map((r) => ({ number: r.number, party: r.party, issuedAt: r.issued_at })),
    entries: "entries" in s ? s.entries.map(toEntry) : [],
  };
}

const isSession = (v: unknown): v is WireSession =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as WireSession).id === "string" &&
  typeof (v as WireSession).status === "string" &&
  typeof (v as WireSession).expected === "object" &&
  Array.isArray((v as WireSession).receipts);

const isMissionCash = (v: unknown): v is components["schemas"]["MissionCash"] =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { mission_id?: unknown }).mission_id === "string" &&
  typeof (v as { collected_millimes?: unknown }).collected_millimes === "number" &&
  typeof (v as { expected_millimes?: unknown }).expected_millimes === "number";

type Field = { name: string; reason: string } | undefined;

/**
 * The refusals the three writes share. A 409 or 422 maps from its `reason`; the key reused and any other 400 are final (`invalidRequest`);
 * `busy` (the first call is still running), 401 and the rest are `unavailable`: send again with the same key.
 */
function refusal(status: number, error: unknown): CashRefusal {
  const body = asErrorBody(error);
  const field: Field = body?.error.fields[0];
  switch (status) {
    case 400:
      return field?.name === "reason_note" && field.reason === "required"
        ? "reasonRequired"
        : "invalidRequest";
    case 404:
      return "notFound";
    case 409:
      if (body?.error.code === "KEY_REUSED") return "invalidRequest";
      if (field?.reason === "notFinished") return "notFinished";
      if (field?.reason === "notOpen") return "notOpen";
      if (field?.reason === "alreadyEntered") return "alreadyEntered";
      if (field?.reason === "notCounted") return "notCounted";
      return "unavailable";
    case 422:
      if (field?.reason === "noCash") return "noCash";
      if (field?.reason === "reasonRequired") return "reasonRequired";
      return "unavailable";
    default:
      return "unavailable";
  }
}

/** The API adapter of the cash (LIV-08, LIV-09): own sessions, declare, confirm, and the mission cash entry. A lost answer is `offline`. */
export function createApiCash(
  auth: Pick<DriverAuthPort, "currentSession">,
  options: ApiClientOptions = {},
): CashPort {
  const client = createApiClient(options);
  const signedIn = () => auth.currentSession()?.driverId ?? null;

  async function write<T>(
    run: () => Promise<{ data?: unknown; response: Response; error?: unknown }>,
    read: (data: unknown) => T | null,
  ): Promise<CashResult<T>> {
    try {
      const { data, response, error } = await run();
      if (response.status === 200) {
        const value = read(data);
        return value === null ? { ok: false, reason: "unavailable" } : { ok: true, value };
      }
      return { ok: false, reason: refusal(response.status, error) };
    } catch (caught) {
      if (caught instanceof NetworkError) return { ok: false, reason: "offline" };
      throw caught;
    }
  }

  /** Every page of the driver's sessions that match. */
  async function readAll(filter: {
    status?: CashSessionStatus[];
    settled_unanswered?: boolean;
  }): Promise<CashSession[]> {
    if (signedIn() === null) throw new Error("not signed in");
    const out: CashSession[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { data, response } = await client.GET("/v1/cash-sessions", {
        params: { query: { ...filter, limit: 100, ...(cursor ? { cursor } : {}) } },
        querySerializer: { array: { style: "form", explode: true } },
      });
      // A failed read throws: it must not be shown as "no cash" (RV-28).
      if (response.status !== 200 || !data)
        throw new Error(`cash sessions read answered ${response.status}`);
      out.push(...data.items.map(toSession));
      if (data.next_cursor === null) return out;
      cursor = data.next_cursor;
    }
    throw new Error("cash sessions read: the cursor never ended");
  }

  return {
    sessions: (statuses = []) => readAll(statuses.length > 0 ? { status: statuses } : {}),

    settledUnanswered: () => readAll({ settled_unanswered: true }),

    async session(sessionId) {
      if (signedIn() === null) throw new Error("not signed in");
      const { data, response } = await client.GET("/v1/cash-sessions/{id}", {
        params: { path: { id: sessionId } },
      });
      if (response.status === 404) return null;
      if (response.status !== 200 || !data || !isSession(data))
        throw new Error(`cash session read answered ${response.status}`);
      return toSession(data);
    },

    declare: (sessionId, declaredMillimes, key) =>
      write(
        () =>
          client.POST("/v1/cash-sessions/{id}/handover", {
            params: { path: { id: sessionId }, header: { "Idempotency-Key": key } },
            body: { declared_millimes: declaredMillimes },
          }),
        (data) => (isSession(data) ? toSession(data) : null),
      ),

    confirm: (sessionId, answer, key) =>
      write(
        () =>
          client.POST("/v1/cash-sessions/{id}/confirm", {
            params: { path: { id: sessionId }, header: { "Idempotency-Key": key } },
            body: {
              agree: answer.agree,
              ...(answer.reason === undefined ? {} : { reason: answer.reason }),
            },
          }),
        (data) => (isSession(data) ? toSession(data) : null),
      ),

    enterMissionCash: (missionId, entry, key) =>
      write(
        () =>
          client.POST("/v1/missions/{id}/cash", {
            params: { path: { id: missionId }, header: { "Idempotency-Key": key } },
            body: {
              collected_millimes: entry.collectedMillimes,
              ...(entry.reason === undefined ? {} : { reason: entry.reason }),
              ...(entry.reasonNote === undefined ? {} : { reason_note: entry.reasonNote }),
            },
          }),
        (data): MissionCashRecord | null =>
          isMissionCash(data)
            ? {
                missionId: data.mission_id,
                sessionId: data.session_id,
                expectedMillimes: data.expected_millimes,
                collectedMillimes: data.collected_millimes,
                reason: data.reason,
                reasonNote: data.reason_note,
                enteredAt: data.entered_at,
              }
            : null,
      ),
  };
}
