import type { components, paths } from "@fastgo/contract";
import { failureOf, sendStep, type Failure, type StepAnswerOf } from "./answers";
import type { ApiClient } from "./api";
import { dayNumber, todayTunis } from "./dates";
import { ALERT_KINDS, type StaffAlertKind } from "./live";

// RA7 (BO-01, R407): the kept list of the alerts of the person's role: its filters, its days, and the reading of /v1/alerts.

export type StaffAlert = components["schemas"]["StaffAlert"];
export type AlertsQuery = NonNullable<paths["/v1/alerts"]["get"]["parameters"]["query"]>;

export const ALERT_STATES = ["open", "handled", "all"] as const;
export type AlertStateFilter = (typeof ALERT_STATES)[number];
export type AlertFilters = { state: AlertStateFilter; kind: StaffAlertKind | "" };

/** The values of `?etat=`: French like the other addresses; the default (to handle) is not written. */
const STATE_SLUGS: Record<AlertStateFilter, string> = {
  open: "",
  handled: "traitees",
  all: "toutes",
};

export function parseAlertFilters(params: URLSearchParams): AlertFilters {
  const slug = params.get("etat");
  const kind = params.get("type") as StaffAlertKind;
  return {
    state: ALERT_STATES.find((s) => STATE_SLUGS[s] === slug) ?? "open",
    kind: ALERT_KINDS.includes(kind) ? kind : "",
  };
}

export function alertsSearch({ state, kind }: AlertFilters): string {
  const search = new URLSearchParams();
  if (STATE_SLUGS[state]) search.set("etat", STATE_SLUGS[state]);
  if (kind) search.set("type", kind);
  return search.toString();
}

export function alertsQuery({ state, kind }: AlertFilters): AlertsQuery {
  const query: AlertsQuery = {};
  if (state !== "all") query.state = state;
  if (kind) query.kind = kind;
  return query;
}

export type AlertDay = { day: string; label: "today" | "yesterday" | "date"; items: StaffAlert[] };

/** The list (newest first) cut by the day in Africa/Tunis. `today` is injectable for the test. */
export function groupByDay(items: readonly StaffAlert[], today: string = todayTunis()): AlertDay[] {
  const now = dayNumber(today)!;
  const groups: AlertDay[] = [];
  for (const item of items) {
    const day = todayTunis(new Date(item.created_at));
    const last = groups[groups.length - 1];
    if (last?.day === day) last.items.push(item);
    else {
      const age = now - dayNumber(day)!;
      const label = age === 0 ? "today" : age === 1 ? "yesterday" : "date";
      groups.push({ day, label, items: [item] });
    }
  }
  return groups;
}

export type AlertFamily =
  "delivery" | "cash" | "invoice" | "order" | "claim" | "vehicle" | "system";

const FAMILIES: Record<StaffAlertKind, AlertFamily> = {
  missionRefusals: "order",
  confirmationWaiting: "order",
  attemptsExhausted: "order",
  weightPriceWaiting: "order",
  noDriverFound: "order",
  proofFar: "delivery",
  proofCodeRepeated: "delivery",
  proofRejected: "delivery",
  proofTampered: "delivery",
  proofStateChanged: "delivery",
  proofMissing: "delivery",
  agentValidationRequested: "delivery",
  driverAlertsRepeated: "delivery",
  driverUnavailable: "delivery",
  parcelsToRecover: "delivery",
  pickupToCheck: "delivery",
  ceilingWarn: "cash",
  cashCeiling: "cash",
  cashNotRemitted: "cash",
  cashGap: "cash",
  cashCollectionGap: "cash",
  cashEscalated: "cash",
  ttnDown: "invoice",
  ttnRejected: "invoice",
  ttnCreditNoteRejected: "invoice",
  ttnDuplicate: "invoice",
  ttnLookupRefused: "invoice",
  claimAnswerLate: "claim",
  vehiclePaperEnding: "vehicle",
  emailsHeld: "system",
  smsHeld: "system",
  accountCodesHeld: "system",
};
export const alertFamily = (kind: StaffAlertKind): AlertFamily => FAMILIES[kind];

export type AlertsAnswer =
  | {
      status: "ok";
      items: StaffAlert[];
      nextCursor: string | null;
      openCount: number;
    }
  | { status: "rejected" }
  | Failure;

export async function fetchAlerts(
  client: ApiClient,
  query: AlertsQuery,
  cursor?: string,
): Promise<AlertsAnswer> {
  try {
    const { data, response } = await client.GET("/v1/alerts", {
      params: { query: cursor ? { ...query, cursor } : query },
    });
    if (response.ok && data)
      return {
        status: "ok",
        items: data.items,
        nextCursor: data.next_cursor,
        openCount: data.open_count,
      };
    if (response.status === 400) return { status: "rejected" };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** `settled`: the server closed it itself, it cannot be opened again. `gone`: no such alert for this role. */
export type AlertRefusal = "settled" | "gone" | "denied";
export type AlertStep = StepAnswerOf<StaffAlert, AlertRefusal>;

const settled = (body: unknown): boolean =>
  (
    (body as { error?: { fields?: { name: string; reason: string }[] } } | undefined)?.error
      ?.fields ?? []
  ).some((f) => f.name === "handled" && f.reason === "settled");

export function updateAlert(client: ApiClient, id: string, handled: boolean): Promise<AlertStep> {
  return sendStep<StaffAlert, AlertRefusal>(
    () => client.PATCH("/v1/alerts/{id}", { params: { path: { id } }, body: { handled } }),
    (status, body) => {
      if (status === 404) return "gone";
      if (status === 403) return "denied";
      return status === 409 && settled(body) ? "settled" : null;
    },
  );
}
