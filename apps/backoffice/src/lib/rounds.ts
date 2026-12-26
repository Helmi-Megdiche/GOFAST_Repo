import type { components } from "@fastgo/contract";
import { suggestStopOrder, tunisTimeToUtc } from "@fastgo/domain";
import { failureOf, readOne, type Failure, type OneAnswer } from "./answers";
import type { ApiClient } from "./api";
import { zoneOf, type DriverReason, type QueueItem } from "./dispatch";
import type { DispatchZone, MapRide } from "./dispatch-map";
import { dayNumber, todayTunis } from "./dates";

// BO-15 A07 (DR07, DR08): the calls of the rounds screen and what it works out from their answers.

export type Round = components["schemas"]["Round"];
export type RoundSummary = components["schemas"]["RoundSummary"];
export type RoundStop = components["schemas"]["RoundStop"];
export type RoundStopState = components["schemas"]["RoundStopState"];
export type RoundStatus = components["schemas"]["RoundStatus"];
export type RoundList = components["schemas"]["RoundList"];
export type RoundDriver = components["schemas"]["RoundDriver"];
export type RoundWrite = components["schemas"]["RoundWrite"];
type Leg = components["schemas"]["MissionKind"];
type Point = { lat: number; lng: number };
type Window = { start_at: string; end_at: string };

/** `RoundWrite.stops.maxItems` and `RoundName.maxLength` of the contract (a test reads them there; RV-07). */
export const STOPS_MAX = 50;
export const NAME_MAX = 60;

export const STATUS_TONE: Record<RoundStatus, "warning" | "neutral" | "info" | "success"> = {
  unassigned: "warning",
  planned: "neutral",
  inProgress: "info",
  done: "success",
};

// ---- Address ----------------------------------------------------------------------------------------------------------------------

export type RoundsView = { day: string; round: string | null };

export function parseRoundsView(params: URLSearchParams, today = todayTunis()): RoundsView {
  const day = params.get("jour");
  return {
    day: day !== null && dayNumber(day) !== null ? day : today,
    round: params.get("tournee"),
  };
}

export function roundsSearch(view: RoundsView, today = todayTunis()): string {
  const search = new URLSearchParams();
  if (view.day !== today) search.set("jour", view.day);
  if (view.round) search.set("tournee", view.round);
  return search.toString();
}

export const shiftDay = (day: string, by: number): string =>
  new Date((dayNumber(day)! + by) * 86_400_000).toISOString().slice(0, 10);

export const tunisDay = (instant: string): string => todayTunis(new Date(instant));
export const tunisClock = (instant: string): string =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Tunis",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(instant));
/** A day and a time of Tunis as a UTC instant. */
export const startInstant = (day: string, time: string): string =>
  new Date(tunisTimeToUtc(Date.parse(`${day}T12:00:00Z`), 0, time)).toISOString();

// ---- Stops ------------------------------------------------------------------------------------------------------------------------

const ENDED: Record<RoundStopState, boolean> = {
  waiting: false,
  accepted: false,
  arrived: false,
  done: true,
  failed: true,
  gone: true,
};
/** The first stop still to do, or -1. */
export const currentStop = (stops: readonly { state: RoundStopState }[]): number =>
  stops.findIndex((s) => !ENDED[s.state]);

/** The place of stop `index` as the driver counts it, from 1: the stops `gone` are not counted. */
export const positionOf = (stops: readonly { state: RoundStopState | "new" }[], index: number) =>
  stops.slice(0, index).filter((s) => s.state !== "gone").length + 1;

/** A stop in the editor: one that was in the round, or one being added (`new`). */
export type EditorStop = {
  order_id: string;
  leg: Leg;
  tracking_number: string;
  zone: string | null;
  contact: string | null;
  window: Window | null;
  point: Point | null;
  state: RoundStopState | "new";
};
export const stopKey = (s: { order_id: string; leg: Leg }): string => `${s.order_id}:${s.leg}`;
/** `arrived`, `done` and `failed` stops stay in the round (contract, PUT). */
export const isStarted = (state: EditorStop["state"]): boolean =>
  state === "arrived" || state === "done" || state === "failed";

export const fromRoundStop = (s: RoundStop): EditorStop => ({
  order_id: s.order_id,
  leg: s.leg,
  tracking_number: s.tracking_number,
  zone: s.place.zone_name,
  contact: s.contact_name,
  window: s.window,
  point: s.place.point,
  state: s.state,
});

/** An order of the queue as a stop. The queue gives no point: the centre of the zone stands for it. */
export function fromQueueItem(item: QueueItem, zones: readonly DispatchZone[]): EditorStop {
  const zone = zoneOf(item);
  return {
    order_id: item.order_id,
    leg: item.leg,
    tracking_number: item.tracking_number,
    zone: zone.zone_name,
    contact: null,
    window: item.leg === "delivery" ? item.delivery_slot : item.pickup_slot,
    point: zones.find((z) => z.zone_id === zone.zone_id)?.center ?? null,
    state: "new",
  };
}

export function fromRide(ride: MapRide): EditorStop {
  const place = ride.kind === "pickup" ? ride.pickup : ride.delivery;
  return {
    order_id: ride.order_id,
    leg: ride.kind,
    tracking_number: ride.tracking_number,
    zone: place.zone_name,
    contact: null,
    window: null,
    point: place.point,
    state: "new",
  };
}

export function suggestOrder(stops: readonly EditorStop[]): EditorStop[] {
  return suggestStopOrder(
    stops.map((stop) => ({
      stop,
      key: stopKey(stop),
      windowStart: stop.window?.start_at ?? null,
      windowEnd: stop.window?.end_at ?? null,
      point: stop.point,
      fixed: isStarted(stop.state),
    })),
  ).map((s) => s.stop);
}

export function move<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

// ---- Calls ------------------------------------------------------------------------------------------------------------------------

export type RoundListAnswer = { status: "ok"; list: RoundList } | Failure;
export async function fetchRounds(client: ApiClient, day: string): Promise<RoundListAnswer> {
  try {
    const { data, response } = await client.GET("/v1/rounds", { params: { query: { day } } });
    if (response.ok && data) return { status: "ok", list: data };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchRound = (client: ApiClient, id: string): Promise<OneAnswer<Round>> =>
  readOne(() => client.GET("/v1/rounds/{id}", { params: { path: { id } } }));

export type RoundDriversAnswer = OneAnswer<RoundDriver[]>;
export async function fetchRoundDrivers(
  client: ApiClient,
  id: string,
): Promise<RoundDriversAnswer> {
  const answer = await readOne(() =>
    client.GET("/v1/rounds/{id}/drivers", { params: { path: { id } } }),
  );
  return answer.status === "ok" ? { status: "ok", item: answer.item.items } : answer;
}

// ---- Writes and their refusals ----------------------------------------------------------------------------------------------------

type RuleRefusal =
  | "roundChanged"
  | "roundOver"
  | "tooEarly"
  | "nothingToGive"
  | "otherDriver"
  | "roundGiven"
  | "stopStarted"
  | "notAssignable"
  | "inAnotherRound"
  | "dayOver"
  | "tooFar"
  | "notADriver"
  | "notDue"
  | "alreadyMade"
  | "recurringDay"
  | "recurringRoundChanged"
  | "notAMerchant"
  | Exclude<DriverReason, "onDuty" | "free" | "busy" | "onLeave">;
const RULE_RECORD: Record<RuleRefusal, true> = {
  roundChanged: true,
  roundOver: true,
  tooEarly: true,
  nothingToGive: true,
  otherDriver: true,
  roundGiven: true,
  stopStarted: true,
  notAssignable: true,
  inAnotherRound: true,
  dayOver: true,
  tooFar: true,
  notADriver: true,
  notDue: true,
  alreadyMade: true,
  recurringDay: true,
  recurringRoundChanged: true,
  notAMerchant: true,
  offDuty: true,
  notAvailable: true,
  positionLost: true,
  callOnly: true,
  zoneNotCovered: true,
  noVehicle: true,
  insuranceExpired: true,
  inspectionExpired: true,
  cashCeiling: true,
  cashNotRemitted: true,
};
export const RULE_REFUSALS = Object.keys(RULE_RECORD) as RuleRefusal[];

export type RoundRefusal =
  | RuleRefusal
  | "unknown"
  | "busy"
  | "unavailable"
  | "forbidden"
  | "notFound"
  | "invalid"
  | "keyReused";

export type Written =
  | { status: "ok"; round: Round | null }
  | { status: "unauthorized" }
  /** `stop`: the place in the list of the stop the refusal names (`stops.<n>`), from 0. */
  | { status: "refused"; refusal: RoundRefusal; stop: number | null };

/** The mapping of the answer of a write, apart from the network so it is tested alone. */
export function mapWrite(status: number, body: unknown): Written {
  const refused = (refusal: RoundRefusal, stop: number | null = null): Written => ({
    status: "refused",
    refusal,
    stop,
  });
  if (status >= 200 && status < 300) return { status: "ok", round: (body as Round) ?? null };
  if (status === 401) return { status: "unauthorized" };
  if (status === 403) return refused("forbidden");
  if (status === 404) return refused("notFound");
  if (status === 400) return refused("invalid");
  if (status !== 409 && status !== 422) return refused("unavailable");
  const error = (body as { error?: { code?: unknown; fields?: unknown } } | null)?.error;
  if (error?.code === "KEY_REUSED") return refused("keyReused");
  const fields = Array.isArray(error?.fields)
    ? (error.fields as { name?: unknown; reason?: unknown }[])
    : [];
  if (fields.some((f) => f.name === "request" && f.reason === "busy")) return refused("busy");
  for (const field of fields) {
    const reason = RULE_REFUSALS.find((r) => r === field.reason);
    if (!reason) continue;
    const stop = /^stops\.(\d+)$/.exec(String(field.name));
    return refused(reason, stop ? Number(stop[1]) : null);
  }
  return refused("unknown");
}

/** RV-39: the key is dropped only on an answer that proves what the server did: done, or a refusal of the rules. */
export const dropsKey = (answer: Written): boolean =>
  answer.status === "ok" ||
  (answer.status === "refused" &&
    (answer.refusal === "unknown" || RULE_REFUSALS.some((r) => r === answer.refusal)));
/** Whether the answer ends the attempt: `busy` and a lost answer are asked again with the same request. */
export const isFinal = (answer: Written): boolean =>
  answer.status !== "refused" || (answer.refusal !== "busy" && answer.refusal !== "unavailable");

async function write(
  send: () => Promise<{ data?: unknown; error?: unknown; response: Response }>,
): Promise<Written> {
  try {
    const { data, error, response } = await send();
    return mapWrite(response.status, data ?? error);
  } catch {
    return { status: "refused", refusal: "unavailable", stop: null };
  }
}

export const createRound = (client: ApiClient, key: string, body: RoundWrite) =>
  write(() => client.POST("/v1/rounds", { params: { header: { "Idempotency-Key": key } }, body }));

export const updateRound = (client: ApiClient, id: string, body: RoundWrite, revision: number) =>
  write(() =>
    client.PUT("/v1/rounds/{id}", { params: { path: { id } }, body: { ...body, revision } }),
  );

export const cancelRound = (client: ApiClient, id: string) =>
  write(() => client.DELETE("/v1/rounds/{id}", { params: { path: { id } } }));

export const assignRound = (
  client: ApiClient,
  id: string,
  key: string,
  body: components["schemas"]["RoundAssignmentCreate"],
) =>
  write(() =>
    client.POST("/v1/rounds/{id}/driver", {
      params: { path: { id }, header: { "Idempotency-Key": key } },
      body,
    }),
  );
