import {
  FINAL_ORDER_STATES,
  LABEL_PRINTABLE,
  PARCEL_NEXT,
  hasAccess,
  rightOf,
  toLatinDigits,
  type BackofficeRole,
  type ParcelStatus,
} from "@fastgo/domain";
import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import { returnProposed, returnReason, type FailedParcel } from "./incidents";
import type { LabelFormat } from "./label-format";

// BOR6 BO-08 BO-09 DR09 DR10 DR11 R208: A08, the parcels and returns screen and the parcel page. The tab is in the address (`?file=`).

export type ParcelDetail = components["schemas"]["ParcelDetail"];
export type ParcelRow = FailedParcel;
export type ParcelQueue = components["schemas"]["ParcelQueueName"];
export type QueueCounts = components["schemas"]["ParcelQueueCounts"];
export type ReturnFault = components["schemas"]["ReturnFault"];
export type DispatchOffer = components["schemas"]["DispatchOffer"];

export const QUEUES = [
  "undelivered",
  "returning",
  "at_depot",
  "lost_damaged",
  "agent_validation",
  "price_answer",
  "to_recover",
] as const;

/** An unknown or missing `?file=` opens the first tab. */
export function queueTab(params: URLSearchParams): ParcelQueue {
  return QUEUES.find((q) => q === params.get("file")) ?? "undelivered";
}

const tunisDay = (at: number): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(at);

export type Deadline = "past" | "today" | "tomorrow" | "later";

/** Where a deadline stands, by the Tunis calendar. */
export function deadlineOf(at: string | null | undefined, now: number): Deadline | null {
  if (!at) return null;
  const time = Date.parse(at);
  if (time <= now) return "past";
  const day = tunisDay(time);
  if (day === tunisDay(now)) return "today";
  return day === tunisDay(now + 86_400_000) ? "tomorrow" : "later";
}

/** What a hand scanner or a person typed, as sent in `q` (1 to 40 characters). Null: nothing to ask. */
export function scanQuery(text: string): string | null {
  const q = toLatinDigits(text).trim();
  return q.length >= 1 && q.length <= 40 ? q : null;
}

// ---- Who may do what, and on which parcel --------------------------------------------------------------------------------------

export const openDeclaration = (parcel: ParcelDetail) =>
  parcel.loss_declaration && parcel.loss_declaration.validated_by === null
    ? parcel.loss_declaration
    : null;

export type ParcelActions = {
  receive: boolean;
  retry: boolean;
  returnIt: boolean;
  handBack: boolean;
  found: boolean;
  removeOffer: boolean;
  weigh: boolean;
  declareLoss: boolean;
  /** `sameActor`: an open declaration this person made, so someone else must validate it. Null: nothing to validate for them. */
  validate: "allowed" | "sameActor" | null;
};

const WEIGHABLE: readonly ParcelStatus[] = ["taken", "at_depot", "delivery_failed"];

/** The buttons of the parcel page for this person: DR10 (depot work), DR11 (loss), DR08 (offers). The API checks each again. */
export function parcelActions(
  parcel: ParcelDetail,
  role: BackofficeRole,
  userId: string,
): ParcelActions {
  const act = hasAccess(role, ["DR10"]);
  const { status } = parcel;
  const open = openDeclaration(parcel);
  const lostable = PARCEL_NEXT[status].includes("lost");
  // WA5: a driver who disappeared still has it: it comes back to the depot first (or is declared lost).
  const away = Boolean(parcel.recover_from);
  return {
    receive:
      act &&
      (status === "taken" || (away && (status === "delivery_failed" || status === "returning"))),
    retry: act && !away && status === "delivery_failed" && !returnProposed(parcel),
    returnIt: act && !away && (status === "delivery_failed" || status === "at_depot"),
    handBack: act && !away && status === "returning",
    found: act && status === "lost",
    removeOffer: hasAccess(role, ["DR08"]) && parcel.delivery_mission?.status === "proposed",
    weigh:
      act &&
      !away &&
      WEIGHABLE.includes(status) &&
      !FINAL_ORDER_STATES.includes(parcel.order_status),
    declareLoss: rightOf(role, "DR11") !== "–" && lostable && open === null,
    validate:
      rightOf(role, "DR11") === "D" && lostable && open
        ? open.declared_by === userId
          ? "sameActor"
          : "allowed"
        : null,
  };
}

// PRO-06 BO-08: the labels, A6 or thermal, a PDF the API makes (GET /v1/parcel-labels).

/** The DR10 roles: the ones the API lets print any order's labels. */
export const canPrintLabels = (role: BackofficeRole) => hasAccess(role, ["DR10"]);

/** A parcel stored without a barcode has no label. */
export const isLabelPrintable = (parcel: { status: ParcelStatus; barcode: string }) =>
  parcel.barcode !== "" && LABEL_PRINTABLE[parcel.status];

/** The labels of an order, or of one of its parcels. */
export const labelsHref = (
  orderId: string,
  lang: Locale,
  format: LabelFormat,
  parcelId?: string,
): string =>
  `/v1/parcel-labels?order_id=${orderId}${parcelId ? `&parcel_id=${parcelId}` : ""}&lang=${lang}&format=${format}`;

// LIV-07 R401: the validation of a delivery by phone.

/** R209 "un agent", the roles of DR05: who may validate after calling the recipient. */
export const canValidateDelivery = (role: BackofficeRole) => hasAccess(role, ["DR05"]);

/**
 * Where the driver's request stands. `over`: closed without a validation. `lapsed`: validated, but the delivery ended before the
 * driver used it, so no signature will come.
 */
export type ValidationState = "waiting" | "validated" | "used" | "lapsed" | "over";

export function agentValidationState(
  parcel: Pick<ParcelDetail, "status" | "agent_validation" | "delivery_mission">,
): ValidationState | null {
  const request = parcel.agent_validation;
  if (!request) return null;
  if (request.used_at) return "used";
  if (request.validated_at)
    return parcel.status === "in_transit" && parcel.delivery_mission?.status === "arrived"
      ? "validated"
      : "lapsed";
  return request.open ? "waiting" : "over";
}

type Step = Pick<ParcelRow, "next_action" | "attempts" | "attempts_max">;

/** The name of the next step: a parcel at the depot that never failed waits for its first delivery, not for a new try. */
export const nextLabel = (row: Step): ParcelStep | null =>
  row.next_action === "newAttempt" && row.attempts === 0
    ? "firstDelivery"
    : (row.next_action ?? null);
export type ParcelStep = NonNullable<ParcelRow["next_action"]> | "firstDelivery";

export type PriceRefusal = "priceRefused" | "priceRefusedTaken" | "priceRefusedOther";
/**
 * R208: what a refused price means for this parcel. The API names it `decideReturn` only for the parcels the price was asked for; the others of
 * the order wait. Null once no try is left: the return is proposed whatever the price.
 */
export function priceRefusal(
  parcel: Step & { status: ParcelStatus } & Partial<Pick<ParcelDetail, "weight_price">>,
): PriceRefusal | null {
  if (parcel.weight_price?.status !== "refused" || returnProposed(parcel)) return null;
  if (parcel.next_action === "awaitMerchant") return "priceRefusedOther";
  if (parcel.next_action !== "decideReturn") return null;
  return parcel.status === "taken" ? "priceRefusedTaken" : "priceRefused";
}

/** The sentence of the next step (`backoffice.parcels.action.explain`). H4: a parcel found after its order ended had no last failed try. */
export function explainKey(
  parcel: Step & { status: ParcelStatus } & Partial<
      Pick<ParcelDetail, "agent_validation" | "delivery_mission" | "weight_price">
    >,
): ParcelStep | "receive" | "found" | "orderOver" | PriceRefusal | "awaitValidation" | "none" {
  const refusal = priceRefusal(parcel);
  if (refusal) return refusal;
  if (parcel.next_action === "decideReturn" && !returnProposed(parcel)) return "orderOver";
  const step = nextLabel(parcel);
  if (step) return step;
  // LIV-07: the card above asks for the call, so this one does not say there is nothing to do.
  const { agent_validation = null, delivery_mission = null, status } = parcel;
  if (agentValidationState({ status, agent_validation, delivery_mission }) === "waiting")
    return "awaitValidation";
  if (parcel.status === "taken") return "receive";
  return parcel.status === "lost" ? "found" : "none";
}

// ---- Reads ----------------------------------------------------------------------------------------------------------------------

type Failure = { status: "unauthorized" | "forbidden" | "unavailable" };
const failure = (code: number): Failure["status"] =>
  code === 401 ? "unauthorized" : code === 403 ? "forbidden" : "unavailable";

export type QueueAnswer =
  | { status: "ok"; items: ParcelRow[]; counts: QueueCounts | null; nextCursor: string | null }
  /** A 400: a stale or bad cursor, so a retry must not send the same one. */
  | { status: "rejected" }
  | Failure;

async function listParcels(
  client: ApiClient,
  query: { queue?: ParcelQueue; q?: string; cursor?: string },
): Promise<QueueAnswer> {
  try {
    const { data, response } = await client.GET("/v1/parcels", { params: { query } });
    if (response.ok && data)
      return {
        status: "ok",
        items: data.items,
        counts: data.counts ?? null,
        nextCursor: data.next_cursor,
      };
    if (response.status === 400) return { status: "rejected" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

/** GET /v1/parcels?queue= (DR09): one tab, with the counts of every tab. */
export const fetchParcelQueue = (client: ApiClient, queue: ParcelQueue, cursor?: string) =>
  listParcels(client, { queue, ...(cursor ? { cursor } : {}) });

/** GET /v1/parcels?q= (DR09): a barcode gives its parcel, a tracking number every parcel of the order. */
export const searchParcels = (client: ApiClient, q: string) => listParcels(client, { q });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ParcelAnswer =
  { status: "ok"; parcel: ParcelDetail } | { status: "notFound" } | Failure;

/** GET /v1/parcels/{id} (DR09). */
export async function fetchParcel(client: ApiClient, id: string): Promise<ParcelAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const { data, response } = await client.GET("/v1/parcels/{id}", { params: { path: { id } } });
    if (response.ok && data) return { status: "ok", parcel: data };
    // A 400 here can only be the id.
    if (response.status === 404 || response.status === 400) return { status: "notFound" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export type OffersAnswer =
  | { status: "ok"; items: DispatchOffer[]; nextCursor: string | null }
  | { status: "rejected" }
  | Failure;

/** GET /v1/dispatch/offers (DR07): the offers no driver has answered. */
export async function fetchOffers(client: ApiClient, cursor?: string): Promise<OffersAnswer> {
  try {
    const { data, response } = await client.GET("/v1/dispatch/offers", {
      params: { query: cursor ? { cursor } : {} },
    });
    if (response.ok && data)
      return { status: "ok", items: data.items, nextCursor: data.next_cursor };
    if (response.status === 400) return { status: "rejected" };
    return { status: failure(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

// ---- Actions --------------------------------------------------------------------------------------------------------------------

const REFUSALS = [
  "staleFrom",
  "notReceivable",
  "pickupOpen",
  "notWeighable",
  "deliveryRunning",
  "notReturning",
  "notLost",
  "notLostable",
  "alreadyDeclared",
  "alreadyValidated",
  "notUnassignable",
  "requestOver",
  "toRecover",
] as const;
export type Refusal = (typeof REFUSALS)[number] | "other";

export type ActionAnswer =
  | { status: "ok" }
  | { status: "refused"; reason: Refusal }
  | {
      status: "notFound" | "rejected" | "sameActor" | "keyReused" | Failure["status"];
    };

type ErrorBody = { error?: { code?: unknown; fields?: unknown } } | undefined;

/** #139: a 409 `busy` wrote nothing, so it is asked again like a 5xx or a cut. The server's message is never used. */
function answerOf(response: Response, error: unknown): ActionAnswer {
  if (response.ok) return { status: "ok" };
  const body = (error as ErrorBody)?.error;
  const fields = Array.isArray(body?.fields) ? (body.fields as { reason?: unknown }[]) : [];
  switch (response.status) {
    case 409: {
      if (body?.code === "KEY_REUSED") return { status: "keyReused" };
      if (fields.some((f) => f.reason === "busy")) return { status: "unavailable" };
      const reason = REFUSALS.find((r) => fields.some((f) => f.reason === r));
      return { status: "refused", reason: reason ?? "other" };
    }
    case 400:
    case 422:
      return { status: "rejected" };
    case 401:
      return { status: "unauthorized" };
    case 403:
      return { status: body?.code === "SAME_ACTOR" ? "sameActor" : "forbidden" };
    case 404:
      return { status: "notFound" };
    default:
      return { status: "unavailable" };
  }
}

async function send(
  id: string,
  call: () => Promise<{ response: Response; error?: unknown }>,
): Promise<ActionAnswer> {
  if (!UUID.test(id)) return { status: "notFound" };
  try {
    const { response, error } = await call();
    return answerOf(response, error);
  } catch {
    return { status: "unavailable" };
  }
}

// Depot, found, weight, hand-back, loss and the validation by phone are replayed by state: a retry after a cut sends the same body and no Idempotency-Key.

/** `from` is the state the person saw: `taken`, or for a parcel to recover (WA5) `delivery_failed` or `returning` too. */
export const receiveParcel = (client: ApiClient, id: string, from: ParcelStatus = "taken") =>
  send(id, () =>
    client.POST("/v1/parcels/{id}/depot", { params: { path: { id } }, body: { from } }),
  );

export const foundParcel = (client: ApiClient, id: string) =>
  send(id, () =>
    client.POST("/v1/parcels/{id}/found", { params: { path: { id } }, body: { from: "lost" } }),
  );

/** LIV-07 R401: the request the person saw. */
export const validateDelivery = (client: ApiClient, id: string, requestId: string) =>
  send(id, () =>
    client.POST("/v1/parcels/{id}/delivery-validation", {
      params: { path: { id } },
      body: { request_id: requestId },
    }),
  );

/** R208: the weight on the scale, in grams. */
export const weighParcel = (client: ApiClient, id: string, from: ParcelStatus, grams: number) =>
  send(id, () =>
    client.POST("/v1/parcels/{id}/weight", {
      params: { path: { id } },
      body: { from, weight_g: grams },
    }),
  );

/** R605 R606: back with the sender. A reason is required when GOFAST is at fault. */
export async function handBackParcel(
  client: ApiClient,
  id: string,
  fault: ReturnFault,
  reason: string,
): Promise<ActionAnswer> {
  const text = returnReason(reason);
  if (fault === "gofast" && text === null) return { status: "rejected" };
  return send(id, () =>
    client.POST("/v1/parcels/{id}/hand-back", {
      params: { path: { id } },
      body: {
        from: "returning",
        fault,
        ...(fault === "gofast" && text ? { reason: text } : {}),
      },
    }),
  );
}

/** DR11, first step. */
export async function declareLoss(
  client: ApiClient,
  id: string,
  from: ParcelStatus,
  reason: string,
): Promise<ActionAnswer> {
  const text = returnReason(reason);
  if (text === null) return { status: "rejected" };
  return send(id, () =>
    client.POST("/v1/parcels/{id}/loss-declarations", {
      params: { path: { id } },
      body: { from, reason: text },
    }),
  );
}

/** DR11, second step, by another person. */
export const validateLoss = (client: ApiClient, declarationId: string, from: ParcelStatus) =>
  send(declarationId, () =>
    client.POST("/v1/loss-declarations/{id}/validate", {
      params: { path: { id: declarationId } },
      body: { from },
    }),
  );

/** DR08, #443: an offer no driver answered is taken back. The route replays by key: the same one goes again after a cut. */
export const removeOffer = (client: ApiClient, key: string, missionId: string) =>
  send(missionId, () =>
    client.DELETE("/v1/dispatch/assignments", {
      params: {
        header: { "Idempotency-Key": key },
        query: { mission_id: missionId, from: "proposed" },
      },
    }),
  );
