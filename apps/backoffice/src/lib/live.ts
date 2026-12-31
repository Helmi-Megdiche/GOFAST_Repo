import type { components } from "@fastgo/contract";
import type { BackofficeRole } from "@fastgo/domain";
import { canOpen } from "./nav";

/**
 * The client side of /v1/live (packages/contract/live.md), the parts that need no browser: the address, the reconnect delay, what a frame
 * must look like, and the ids already seen. The socket itself is in components/live.tsx.
 */

type Schemas = components["schemas"];
export type StaffAlertKind = Schemas["StaffAlertKind"];
export type LiveAlert = Schemas["LiveAlertCreated"];

/** The events this app reads (LIVE2). A name it does not know is ignored (LIVE3 adds the driver's). */
export const LIVE_EVENTS = [
  "order.status",
  "parcel.status",
  "mission.status",
  "alert.created",
  "alert.updated",
  "driver.position",
  "dispatch.pause",
  "claim.changed",
] as const;
export type LiveEventName = (typeof LIVE_EVENTS)[number];

/** Every kind of the contract: a record, so a kind added there does not compile here until it is listed. */
const KINDS: Record<StaffAlertKind, true> = {
  missionRefusals: true,
  ceilingWarn: true,
  cashCeiling: true,
  cashNotRemitted: true,
  cashGap: true,
  cashCollectionGap: true,
  cashEscalated: true,
  proofFar: true,
  proofCodeRepeated: true,
  proofRejected: true,
  proofTampered: true,
  proofStateChanged: true,
  proofMissing: true,
  driverAlertsRepeated: true,
  ttnDown: true,
  ttnRejected: true,
  ttnCreditNoteRejected: true,
  ttnDuplicate: true,
  ttnLookupRefused: true,
  confirmationWaiting: true,
  attemptsExhausted: true,
  agentValidationRequested: true,
  weightPriceWaiting: true,
  noDriverFound: true,
  claimAnswerLate: true,
  vehiclePaperEnding: true,
  driverUnavailable: true,
  parcelsToRecover: true,
  pickupToCheck: true,
  emailsHeld: true,
  smsHeld: true,
  accountCodesHeld: true,
};
export const ALERT_KINDS = Object.keys(KINDS) as readonly StaffAlertKind[];

/** The alerts about cash (R701): the only ones that make the cash screen (A22) read again. */
export const CASH_ALERT_KINDS: readonly StaffAlertKind[] = [
  "ceilingWarn",
  "cashCeiling",
  "cashNotRemitted",
  "cashGap",
  "cashCollectionGap",
  "cashEscalated",
];

/** The cash alerts that are settled on the cash screen (a count, a gap, a late hand-over); the ceiling ones are about the driver. */
const CASH_COUNT_KINDS: readonly StaffAlertKind[] = [
  "cashNotRemitted",
  "cashGap",
  "cashCollectionGap",
  "cashEscalated",
];

/** The alerts about one invoice or credit note. */
const DOCUMENT_KINDS: readonly StaffAlertKind[] = [
  "ttnRejected",
  "ttnCreditNoteRejected",
  "ttnDuplicate",
  "ttnLookupRefused",
];

/** The alerts about one document or about TTN itself (R604): without an order they lead to the invoices. */
const TTN_KINDS: readonly StaffAlertKind[] = ["ttnDown", ...DOCUMENT_KINDS];

/** The close code of an ended session: sign in again, never retry with the same session. */
export const SESSION_ENDED = 4401;
export const BACKOFF_FIRST_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;
export const SEEN_CAP = 500;
export const ALERTS_SHOWN = 5;

/** Whether an id in an event's data is this one: ids are uuids, so the case does not count. */
export const sameId = (value: unknown, id: string): boolean =>
  typeof value === "string" && value.toLowerCase() === id.toLowerCase();

/** `ws://` or `wss://`, the same host as the page, `/v1/live`. The session cookie goes with it; nothing is put in the address. */
export function liveUrl(location: { protocol: string; host: string }): string {
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/v1/live`;
}

/**
 * The wait before reconnect number `attempt` (0 is the first): 1 s doubling, never above 30 s, with jitter (half to all of it, so a crowd
 * does not come back at the same instant). `random` is injectable for the test.
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(0, Math.floor(attempt)), BACKOFF_MAX_MS);
  return Math.round(base * (0.5 + 0.5 * random()));
}

export type LiveFrame =
  | { type: "ready"; heartbeatSeconds: number }
  | { type: "heartbeat" }
  | { type: "resync" }
  | { type: "event"; id: string; name: string; data: Record<string, unknown> };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** One text frame, or null when it is not a frame of the protocol (not JSON, wrong shape, binary): the caller drops it. */
export function parseFrame(raw: unknown): LiveFrame | null {
  if (typeof raw !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(value) || !isText(value.at)) return null;
  switch (value.type) {
    case "ready":
      return typeof value.heartbeat_seconds === "number" &&
        Number.isInteger(value.heartbeat_seconds) &&
        value.heartbeat_seconds >= 1
        ? { type: "ready", heartbeatSeconds: value.heartbeat_seconds }
        : null;
    case "heartbeat":
      return { type: "heartbeat" };
    case "resync":
      return { type: "resync" };
    case "event":
      return isText(value.id) && isText(value.name) && isObject(value.data)
        ? { type: "event", id: value.id, name: value.name, data: value.data }
        : null;
    default:
      return null;
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOrNull = (v: unknown) => v === null || (typeof v === "string" && uuid.test(v));

/** The `vehicle_paper` of a `vehiclePaperEnding` alert (GES-03). */
const isVehiclePaper = (v: unknown): boolean =>
  isObject(v) &&
  typeof v.vehicle_id === "string" &&
  uuid.test(v.vehicle_id) &&
  (v.plate === null || typeof v.plate === "string") &&
  (v.paper === "insurance" || v.paper === "inspection") &&
  typeof v.until === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(v.until);

/** The `data` of `alert.created`, or null when a field is missing or of the wrong kind (the notice is then not shown). */
export function parseAlert(data: Record<string, unknown>): LiveAlert | null {
  if (!isText(data.alert_id) || !ALERT_KINDS.includes(data.kind as StaffAlertKind)) return null;
  if (!idOrNull(data.order_id) || !idOrNull(data.driver_id)) return null;
  if (data.tracking_number !== null && typeof data.tracking_number !== "string") return null;
  if (data.document_number != null && typeof data.document_number !== "string") return null;
  if (data.ticket_ref != null && typeof data.ticket_ref !== "string") return null;
  if (data.vehicle_paper != null && !isVehiclePaper(data.vehicle_paper)) return null;
  if (typeof data.rule !== "string" || typeof data.recipient_role !== "string") return null;
  if (!isText(data.created_at) || Number.isNaN(Date.parse(data.created_at))) return null;
  return data as unknown as LiveAlert;
}

/** What the sentence of an alert names: the claim (R804), the document of a TTN alert (a monthly invoice has no order), else the order. */
export function alertNumber(alert: {
  kind: StaffAlertKind;
  tracking_number: string | null;
  document_number?: string | null;
  ticket_ref?: string | null;
  vehicle_paper?: { plate: string | null } | null;
}): string {
  if (alert.kind === "claimAnswerLate") return alert.ticket_ref ?? "–";
  if (alert.kind === "vehiclePaperEnding") return alert.vehicle_paper?.plate ?? "–";
  const document = DOCUMENT_KINDS.includes(alert.kind) ? alert.document_number : null;
  return document ?? alert.tracking_number ?? "–";
}

/** The `data` of `alert.updated` (RA7), or null when a field is missing or of the wrong kind. */
export function parseAlertUpdate(
  data: Record<string, unknown>,
): { alert_id: string; state: Schemas["StaffAlertState"] } | null {
  if (!isText(data.alert_id) || (data.state !== "open" && data.state !== "handled")) return null;
  return { alert_id: data.alert_id, state: data.state };
}

/**
 * Where a notice leads: the vehicle of an ending paper, the claim of a late answer, else the order first, else the cash screen for a count or a gap, else the driver, else the invoices for TTN, else
 * nowhere (a path of this app, without the locale). Only a page the role may open (nav rows).
 * A driver waiting for a validation by phone (R401) is in the queue of the parcels screen.
 */
export function alertTarget(
  alert: Pick<LiveAlert, "kind" | "order_id" | "driver_id" | "ticket_ref" | "vehicle_paper">,
  role: BackofficeRole,
): {
  kind: "claim" | "order" | "driver" | "vehicle" | "parcels" | "recover" | "cash" | "invoices";
  path: string;
} | null {
  // GES-03: a paper of a vehicle is renewed on the vehicle, not on its driver.
  if (alert.kind === "vehiclePaperEnding" && alert.vehicle_paper && canOpen(role, "flotte"))
    return { kind: "vehicle", path: `/flotte/${alert.vehicle_paper.vehicle_id}` };
  if (alert.kind === "claimAnswerLate" && alert.ticket_ref && canOpen(role, "reclamations"))
    return { kind: "claim", path: `/reclamations/${alert.ticket_ref}` };
  // WA5: the parcels are listed in their own tab; a role that cannot open it goes to the driver, below.
  if (alert.kind === "parcelsToRecover" && canOpen(role, "colis"))
    return { kind: "recover", path: "/colis?file=to_recover" };
  if (alert.kind === "agentValidationRequested" && canOpen(role, "colis"))
    return { kind: "parcels", path: "/colis?file=agent_validation" };
  if (alert.order_id && canOpen(role, "commandes"))
    return { kind: "order", path: `/commandes/${alert.order_id}` };
  if (CASH_COUNT_KINDS.includes(alert.kind) && canOpen(role, "caisses"))
    return { kind: "cash", path: "/caisses" };
  if (alert.driver_id && canOpen(role, "livreurs"))
    return { kind: "driver", path: `/livreurs/${alert.driver_id}` };
  if (CASH_ALERT_KINDS.includes(alert.kind) && canOpen(role, "caisses"))
    return { kind: "cash", path: "/caisses" };
  if (TTN_KINDS.includes(alert.kind) && canOpen(role, "factures"))
    return { kind: "invoices", path: "/factures" };
  return null;
}

/** The ids of events already handled (events are at least once). Oldest forgotten first once `cap` is reached. */
export function createSeen(cap: number = SEEN_CAP) {
  const ids = new Set<string>();
  return {
    /** True the first time an id is given, false for a repeat. */
    add(id: string): boolean {
      if (ids.has(id)) return false;
      ids.add(id);
      if (ids.size > cap) ids.delete(ids.values().next().value as string);
      return true;
    },
    get size() {
      return ids.size;
    },
  };
}

/** The tray: newest first, at most `ALERTS_SHOWN`; an alert already in it (same id) is not added twice. */
export function addAlert(list: readonly LiveAlert[], alert: LiveAlert): LiveAlert[] {
  if (list.some((a) => a.alert_id === alert.alert_id)) return [...list];
  return [alert, ...list].slice(0, ALERTS_SHOWN);
}

/**
 * The name of each notice of the tray, for its button and link, never the same twice (#342). `nameOf` says what an alert is and when;
 * where two still read alike (a daily job writes several in one minute), the later ones get a rank, counted from the oldest.
 * `alerts` is as the tray holds them, newest arrival first: it breaks a tie of the very same instant.
 */
export function alertNames<T extends Pick<LiveAlert, "alert_id" | "created_at">>(
  alerts: readonly T[],
  nameOf: (alert: T) => string,
  ranked: (name: string, rank: number) => string,
): Map<string, string> {
  const oldestFirst = [...alerts]
    .reverse()
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const count = new Map<string, number>();
  return new Map(
    oldestFirst.map((alert) => {
      const name = nameOf(alert);
      const rank = (count.get(name) ?? 0) + 1;
      count.set(name, rank);
      return [alert.alert_id, rank === 1 ? name : ranked(name, rank)];
    }),
  );
}
