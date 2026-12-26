/**
 * Order, parcel and mission states (ADR-1, regles.md "États"). The tables, the refusals and the
 * cascades are rules, so they live here and the web and the API both use them. These functions
 * read nothing and write nothing: the caller passes the current states and does the storage.
 * "Le serveur refuse tout autre changement d'état."
 */

export type OrderStatus =
  | "received"
  | "confirmed"
  | "assigned"
  | "pickup_failed"
  | "picked_up"
  | "in_transit"
  | "delivered"
  | "partially_delivered"
  | "returned"
  | "lost"
  | "canceled";

export type ParcelStatus =
  | "to_collect"
  | "taken"
  | "at_depot"
  | "in_transit"
  | "delivery_failed"
  | "returning"
  | "handed_over"
  | "returned"
  | "lost"
  | "canceled";

export type MissionStatus =
  "proposed" | "accepted" | "refused" | "expired" | "arrived" | "finished";

/**
 * `withdrawn` (R4): staff took back a `proposed` pickup mission before the driver answered. The order did not move, so it is neither
 * `driverRemoved` (an order change) nor a cancel. Like the others it is internal: a public call never sets it.
 */
export type EndReason = null | "driverRemoved" | "pickupFailed" | "orderCanceled" | "withdrawn";

export type DerivedOutcome =
  "picked_up" | "in_transit" | "delivered" | "partially_delivered" | "returned" | "lost";

/**
 * The tables are shared rules: frozen, so a caller (the API, a test helper) cannot change them by
 * accident. `Object.freeze` is shallow, so each list is frozen too.
 */
function freezeTable<K extends string, V>(
  table: Record<K, readonly V[]>,
): Readonly<Record<K, readonly V[]>> {
  for (const list of Object.values<readonly V[]>(table)) Object.freeze(list);
  return Object.freeze(table);
}

export const ORDER_NEXT: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = freezeTable({
  received: ["confirmed", "canceled"],
  confirmed: ["assigned", "canceled"],
  assigned: ["picked_up", "pickup_failed", "canceled", "confirmed"],
  pickup_failed: ["confirmed", "canceled"],
  // `lost` only by derivation (a parcel lost right after the scan, ruling of 5 Nov 2026): a direct order
  // transition to it is refused with derivedState, and it never passes through in_transit.
  picked_up: ["in_transit", "lost"],
  in_transit: ["delivered", "partially_delivered", "returned", "lost"],
  delivered: [],
  partially_delivered: [],
  returned: [],
  lost: [],
  canceled: [],
});

export const PARCEL_NEXT: Readonly<Record<ParcelStatus, readonly ParcelStatus[]>> = freezeTable({
  to_collect: ["taken", "canceled"],
  taken: ["at_depot", "in_transit", "lost"],
  at_depot: ["in_transit", "returning", "lost"],
  in_transit: ["handed_over", "delivery_failed", "lost"],
  delivery_failed: ["at_depot", "in_transit", "returning", "lost"],
  returning: ["returned", "lost"],
  handed_over: [],
  returned: [],
  lost: ["at_depot"],
  canceled: [],
});

/**
 * PRO-06 BO-08: the states in which staff can still print a parcel's label: every parcel on its way to the recipient. Not `returning`: the
 * label names the recipient, so it would send the parcel back to them. A merchant prints `to_collect` only (the API). PROVISIONAL: the cahier
 * says nothing. A new state must be decided here.
 */
export const LABEL_PRINTABLE: Readonly<Record<ParcelStatus, boolean>> = Object.freeze({
  to_collect: true,
  taken: true,
  at_depot: true,
  in_transit: true,
  delivery_failed: true,
  returning: false,
  handed_over: false,
  returned: false,
  lost: false,
  canceled: false,
});

/** `finished` from `proposed` or `accepted` is an early end: reachable only through the order cascades (H1). */
export const MISSION_NEXT: Readonly<Record<MissionStatus, readonly MissionStatus[]>> = freezeTable({
  proposed: ["accepted", "refused", "expired", "finished"],
  accepted: ["arrived", "finished"],
  refused: [],
  expired: [],
  arrived: ["finished"],
  finished: [],
});

/** Reached only through parcel changes, never by a direct order transition. */
export const DERIVED_ORDER_STATES: readonly OrderStatus[] = Object.freeze([
  "picked_up",
  "in_transit",
  "delivered",
  "partially_delivered",
  "returned",
  "lost",
] as const);

export const FINAL_ORDER_STATES: readonly OrderStatus[] = Object.freeze([
  "delivered",
  "partially_delivered",
  "returned",
  "lost",
  "canceled",
] as const);

export const FINAL_PARCEL_STATES: readonly ParcelStatus[] = Object.freeze([
  "handed_over",
  "returned",
  "lost",
  "canceled",
] as const);

/** A mission that is still running: the early end of the order cascades applies to it. */
export const MISSION_ACTIVE: readonly MissionStatus[] = Object.freeze([
  "proposed",
  "accepted",
  "arrived",
] as const);

/** Order states in which a parcel scan (`to_collect → taken`) is accepted. */
export const SCAN_ALLOWED: readonly OrderStatus[] = Object.freeze([
  "assigned",
  ...DERIVED_ORDER_STATES,
] as const);

export type Refusal =
  | "attemptsExhausted"
  | "toRecover"
  | "notReturning"
  | "illegalTransition"
  | "derivedState"
  | "orderNotAssigned"
  | "noParcelTaken"
  | "endReasonInternal"
  | "sameActor"
  | "noActor"
  | "notFound";

export type MoveResult = { ok: true } | { refused: Refusal; from?: string; to?: string };

const OK: MoveResult = { ok: true };
const illegal = (from: string, to: string): MoveResult => ({
  refused: "illegalTransition",
  from,
  to,
});

/**
 * Pure: the order outcome from its parcels' states. Canceled parcels are ignored (H3). The set that
 * counts is never empty after pickup; an empty set is a bug and throws. A derived state never moves
 * backward: once the order is `in_transit` (`current`), it stays there until a final state.
 */
export function deriveOrderOutcome(
  parcels: readonly ParcelStatus[],
  current?: OrderStatus,
): DerivedOutcome {
  const counted = parcels.filter((s) => s !== "canceled");
  if (counted.length === 0) throw new Error("deriveOrderOutcome: no counted parcel");
  const allFinal = counted.every((s) => FINAL_PARCEL_STATES.includes(s));
  // `to_collect` and `lost` do not count as "moved on": while every other parcel is still taken, the
  // order stays picked_up, so a loss never shows a delivery that did not happen (ruling of 5 Nov:
  // picked_up -> lost directly). `to_collect` parcels are canceled at the normal finish.
  if (!allFinal) {
    if (current === "in_transit") return "in_transit";
    return counted.every((s) => s === "taken" || s === "to_collect" || s === "lost")
      ? "picked_up"
      : "in_transit";
  }
  const handed = counted.filter((s) => s === "handed_over").length;
  if (handed === counted.length) return "delivered";
  if (handed > 0) return "partially_delivered";
  if (counted.includes("returned")) return "returned";
  return "lost";
}

/**
 * A public call (a driver, an agent, a client) can never set an `endReason`: the three reasons are
 * the result of an order change (assigned → confirmed, assigned → pickup_failed, → canceled), set by
 * the cascades only. A mission ended alone would leave an `assigned` order with no active mission.
 * Whoever receives a public move calls this FIRST, for an order, a parcel or a mission, before
 * reading anything: the refusal does not depend on what exists.
 */
export function checkPublicEndReason(endReason: EndReason | undefined): MoveResult {
  return endReason != null ? { refused: "endReasonInternal" } : OK;
}

/**
 * R1 (technique-api.md:65, 403 SAME_ACTOR): a loss is validated by someone other than the person who declared it. Compared on the ids of
 * the accounts, exactly. The caller answers 403 SAME_ACTOR before any write; the table also refuses it (CHECK of 0028).
 */
export function checkLossValidation(declaredBy: string, validatedBy: string): MoveResult {
  if (validatedBy === "") return { refused: "noActor" };
  return declaredBy === validatedBy ? { refused: "sameActor" } : OK;
}

/**
 * R2, DR10: the moves staff make on a parcel, with the state each starts from and the one it ends in. Under the decision of Q1 (no delivery
 * mission in 26) a parcel that is `in_transit` has a driver; so a retry goes back to the depot (`at_depot`), never to `in_transit`: the next
 * delivery leaves with a driver (#49, #50).
 */
export const STAFF_PARCEL_MOVES = Object.freeze({
  // BO-08 (BOR6): a picked up parcel arrives at the depot.
  receive: Object.freeze({ from: Object.freeze(["taken"] as const), to: "at_depot" as const }),
  retry: Object.freeze({
    from: Object.freeze(["delivery_failed"] as const),
    to: "at_depot" as const,
  }),
  return: Object.freeze({
    from: Object.freeze(["at_depot", "delivery_failed"] as const),
    to: "returning" as const,
  }),
  found: Object.freeze({ from: Object.freeze(["lost"] as const), to: "at_depot" as const }),
  // INV4 (R501, R606): the parcel on its way back is given back to the sender.
  handBack: Object.freeze({
    from: Object.freeze(["returning"] as const),
    to: "returned" as const,
  }),
});
export type StaffParcelMove = keyof typeof STAFF_PARCEL_MOVES;

/**
 * A staff move on a parcel: the state must be one the move starts from, and a retry needs an attempt left (R501: the order's maximum).
 * A return is allowed at any count (Q8, with a reason the route requires).
 * WA5: a parcel to recover from a driver who disappeared must reach the depot first, whatever its tries; one that is `returning` is recovered
 * without a move (the caller's case).
 */
export function checkStaffParcelMove(
  kind: StaffParcelMove,
  parcel: { status: ParcelStatus; attempts: number; toRecover?: boolean },
  attemptsMax: number,
): MoveResult {
  const move = STAFF_PARCEL_MOVES[kind];
  if (parcel.toRecover) {
    if (kind === "retry" || kind === "return") return { refused: "toRecover" };
    if (kind === "receive")
      return PARCEL_NEXT[parcel.status].includes(move.to) ? OK : illegal(parcel.status, move.to);
  }
  if (!(move.from as readonly ParcelStatus[]).includes(parcel.status))
    return kind === "handBack" ? { refused: "notReturning" } : illegal(parcel.status, move.to);
  if (kind === "retry" && parcel.attempts >= attemptsMax) return { refused: "attemptsExhausted" };
  return PARCEL_NEXT[parcel.status].includes(move.to) ? OK : illegal(parcel.status, move.to);
}

/**
 * R301, R501, R503: what staff can give a driver for this order, or null. The pickup of a `confirmed` order; the delivery of a picked up
 * order with a parcel that can leave: `taken` (its delivery offer was refused), or `at_depot` with an attempt left. A final order stays
 * final (H4). Whether a mission of that leg is already active is the caller's check.
 */
export function assignableLeg(
  orderStatus: OrderStatus,
  parcels: readonly { status: ParcelStatus; attempts: number; toRecover?: boolean }[],
  attemptsMax: number,
): "pickup" | "delivery" | null {
  if (orderStatus === "confirmed") return "pickup";
  if (orderStatus !== "picked_up" && orderStatus !== "in_transit") return null;
  const ready = parcels.some(
    (p) =>
      (p.status === "taken" && !p.toRecover) ||
      (p.status === "at_depot" && p.attempts < attemptsMax),
  );
  return ready ? "delivery" : null;
}

export type ParcelNextAction =
  | "validateLoss"
  | "recover"
  | "awaitRecipient"
  | "awaitMerchant"
  | "newAttempt"
  | "decideReturn"
  | "handBack";

/**
 * BO-08 (A08): what staff do next with a parcel, and when the parcel leaves this step. The order of the cases is the contract's
 * `ParcelNextAction`. `slotStart` is the window the recipient picked after the latest failure; the hours and the attempts are the order's own (R501, R503, D2). The API's
 * queue computes the same in SQL (`core.parcel_next_step`); an int test keeps the two equal. Pure: no clock.
 */
export function parcelNextStep(
  parcel: {
    status: ParcelStatus;
    attempts: number;
    lossOpen: boolean;
    failedAt: string | null;
    slotStart: string | null;
    orderStatus: OrderStatus;
    /** R208 (RA9): the order's open price: waiting for the merchant, refused by them, or none. */
    price: "pending" | "refused" | null;
    /** WA5: a driver who disappeared still has it. */
    toRecover: boolean;
  },
  settings: { answerHours: number; keepHours: number; attemptsMax: number },
): { action: ParcelNextAction | null; deadlineAt: string | null } {
  const after = (hours: number) =>
    parcel.failedAt === null
      ? null
      : new Date(Date.parse(parcel.failedAt) + hours * 3_600_000).toISOString();
  const of = (action: ParcelNextAction | null, deadlineAt: string | null = null) => ({
    action,
    deadlineAt,
  });
  if (parcel.lossOpen) return of("validateLoss");
  if (parcel.toRecover) return of("recover");
  if (parcel.status === "returning") return of("handBack");
  // R208 (RA9): a parcel that could leave waits for the merchant; refused, staff decide. Due when the depot stops keeping it (D2).
  const held = () =>
    of(parcel.price === "pending" ? "awaitMerchant" : "decideReturn", after(settings.keepHours));
  if (parcel.status === "taken" && parcel.price !== null) return held();
  if (parcel.status !== "delivery_failed" && parcel.status !== "at_depot") return of(null);
  // H4: a parcel found after its order ended has no new attempt.
  const final = parcel.status === "at_depot" && FINAL_ORDER_STATES.includes(parcel.orderStatus);
  if (final || parcel.attempts >= settings.attemptsMax)
    return of("decideReturn", after(settings.keepHours));
  if (parcel.slotStart === null && parcel.status === "delivery_failed")
    return of("awaitRecipient", after(settings.answerHours));
  if (parcel.price !== null) return held();
  return parcel.slotStart !== null
    ? of("newAttempt", new Date(parcel.slotStart).toISOString())
    : of("newAttempt", after(settings.keepHours));
}

/**
 * R4, DR08: staff take back a proposal. Only a pickup mission that is `proposed` and has not ended; it finishes `withdrawn`.
 * An `accepted` or `arrived` mission is not a proposal: it goes through the order change (checkUnassign).
 */
export function checkWithdrawProposal(mission: {
  kind: "pickup" | "delivery";
  status: MissionStatus;
  endReason: EndReason;
}): MoveResult {
  if (mission.kind !== "pickup" || mission.status !== "proposed" || mission.endReason !== null)
    return illegal(mission.status, "finished");
  return checkMissionMove(mission, "finished", "withdrawn", [], "cascade");
}

const refuse = (from: string, to: string): UnassignDecision => ({
  refused: "illegalTransition",
  from,
  to,
});

export type UnassignDecision =
  | {
      ok: true;
      endReason: "withdrawn" | "driverRemoved";
      orderFrom: OrderStatus;
      orderTo: OrderStatus;
    }
  | { refused: Refusal; from?: string; to?: string };

/**
 * R4, DR08: what unassigning a mission does. #443: a `proposed` delivery mission is withdrawn and the order (`picked_up`, `in_transit`) keeps
 * its state; once accepted its parcels are on the road and there is no move back. For a pickup: a `proposed` mission is withdrawn and the order (`confirmed`) stays as it is. An `accepted` or
 * `arrived` one ends `driverRemoved` through the order change `assigned → confirmed` (checkOrderMove, cascadesOf). Anything else is refused.
 */
export function checkUnassign(
  mission: { kind: "pickup" | "delivery"; status: MissionStatus; endReason: EndReason },
  orderStatus: OrderStatus,
): UnassignDecision {
  if (mission.endReason !== null) return refuse(mission.status, "finished");
  if (mission.kind === "delivery") {
    if (mission.status !== "proposed") return refuse(mission.status, "finished");
    if (orderStatus !== "picked_up" && orderStatus !== "in_transit")
      return refuse(orderStatus, orderStatus);
    return { ok: true, endReason: "withdrawn", orderFrom: orderStatus, orderTo: orderStatus };
  }
  if (mission.status === "proposed") {
    if (orderStatus !== "confirmed") return refuse(orderStatus, orderStatus);
    const verdict = checkWithdrawProposal(mission);
    return "ok" in verdict
      ? { ok: true, endReason: "withdrawn", orderFrom: "confirmed", orderTo: "confirmed" }
      : refuse(mission.status, "finished");
  }
  if (mission.status === "accepted" || mission.status === "arrived") {
    const verdict = checkOrderMove(orderStatus, "confirmed");
    if (!("ok" in verdict) || orderStatus !== "assigned") return refuse(orderStatus, "confirmed");
    const reason = cascadesOf({
      type: "order",
      from: orderStatus,
      to: "confirmed",
    }).endPickupMission;
    if (reason !== "driverRemoved")
      throw new Error("checkUnassign: the cascade of assigned -> confirmed changed");
    return { ok: true, endReason: reason, orderFrom: "assigned", orderTo: "confirmed" };
  }
  return refuse(mission.status, "finished");
}

/** A direct order change (a client, an agent): derived states are never set by hand. */
export function checkOrderMove(from: OrderStatus, to: OrderStatus): MoveResult {
  if (DERIVED_ORDER_STATES.includes(to)) return { refused: "derivedState", from, to };
  if (!ORDER_NEXT[from]?.includes(to)) return illegal(from, to);
  return OK;
}

/**
 * A parcel change. A scan (`to_collect → taken`) reads the order first (ADR-1): `orderStatus` is the
 * state of the parcel's order, null when it is unknown (refused as `orderNotAssigned`).
 */
export function checkParcelMove(
  from: ParcelStatus,
  to: ParcelStatus,
  orderStatus: OrderStatus | null,
): MoveResult {
  if (to === "taken" && (orderStatus == null || !SCAN_ALLOWED.includes(orderStatus)))
    return { refused: "orderNotAssigned" };
  if (!PARCEL_NEXT[from]?.includes(to)) return illegal(from, to);
  return OK;
}

/**
 * A mission change. `origin` says who asks: a `"public"` call (a driver, an agent) can never set an
 * `endReason`, which is refused first, before anything else is looked at; only the order cascades
 * (`"cascade"`) end a mission early. A normal finish (no endReason) needs `arrived` and, for a
 * pickup, at least one parcel scanned (not `to_collect`, not `canceled`): `parcelStatuses` are the
 * order's parcels. They are read only for that finish: for any other move the caller may pass `[]`
 * and need not query the parcels (accept, arrive...).
 */
export function checkMissionMove(
  mission: { kind: "pickup" | "delivery"; status: MissionStatus },
  to: MissionStatus,
  endReason: EndReason,
  parcelStatuses: readonly ParcelStatus[],
  origin: "public" | "cascade",
): MoveResult {
  if (origin === "public") {
    const verdict = checkPublicEndReason(endReason);
    if (!("ok" in verdict)) return verdict;
  }
  const from = mission.status;
  if (!MISSION_NEXT[from]?.includes(to)) return illegal(from, to);
  // An early end is a finish: a cascade that gives a reason for another move is a bug in the caller.
  if (endReason !== null && to !== "finished") return illegal(from, to);
  if (to === "finished" && endReason === null) {
    if (from !== "arrived") return illegal(from, to);
    // Ruling: "scanned" means the parcel left to_collect and was not canceled. Testing for `taken`
    // alone refused the finish once the scanned parcel had moved on (in_transit, lost, handed_over...).
    if (
      mission.kind === "pickup" &&
      !parcelStatuses.some((s) => s !== "to_collect" && s !== "canceled")
    )
      return { refused: "noParcelTaken", from, to };
  }
  return OK;
}

/**
 * After a parcel change: the order's state and its `lossReported` flag. The order carries its own
 * state before pickup: it derives only once a parcel left `to_collect` (or it is already derived),
 * and never when it is final (H4: a lost parcel that turns up does not reopen a final order).
 * A derived move the table does not list is a bug in the derivation or a bad fixture: it throws.
 */
export function nextOrderOutcome(
  orderStatus: OrderStatus,
  parcelStatuses: readonly ParcelStatus[],
): { status: OrderStatus; lossReported: boolean } {
  const lossReported = parcelStatuses.some((s) => s === "lost");
  let status = orderStatus;
  const final = FINAL_ORDER_STATES.includes(orderStatus);
  const pickedUp =
    DERIVED_ORDER_STATES.includes(orderStatus) ||
    (orderStatus === "assigned" &&
      parcelStatuses.some((s) => s !== "to_collect" && s !== "canceled"));
  if (!final && pickedUp) status = deriveOrderOutcome(parcelStatuses, orderStatus);
  if (status !== orderStatus && !ORDER_NEXT[orderStatus].includes(status))
    throw new Error(`nextOrderOutcome: ${orderStatus} -> ${status} is not in ORDER_NEXT`);
  return { status, lossReported };
}

/** What a change that went through sets off, besides its own write. */
export type Cascades = {
  /** The active pickup mission ends early with this reason (null: it does not end). */
  endPickupMission: EndReason;
  /** Every parcel still `to_collect` is canceled (actor system). */
  cancelToCollectParcels: boolean;
  /** The recipient link expires (the order reached a final state, whichever way). */
  expireRecipientLink: boolean;
};

export type Move =
  | { type: "order"; from: OrderStatus; to: OrderStatus }
  | { type: "mission"; kind: "pickup" | "delivery"; to: MissionStatus; endReason: EndReason };

/**
 * The cascades of a change that was accepted. An order change: `assigned → confirmed` ends the
 * pickup mission (driverRemoved), `assigned → pickup_failed` (pickupFailed), `→ canceled`
 * (orderCanceled) and cancels the `to_collect` parcels; the recipient link expires on every final
 * order state, a derived one (delivered, returned...) as well as `canceled`. A mission change: a
 * normal pickup finish cancels the parcels never handed to the driver.
 */
export function cascadesOf(move: Move): Cascades {
  if (move.type === "mission") {
    return {
      endPickupMission: null,
      cancelToCollectParcels:
        move.kind === "pickup" && move.to === "finished" && move.endReason === null,
      expireRecipientLink: false,
    };
  }
  const { from, to } = move;
  let endPickupMission: EndReason = null;
  if (to === "canceled") endPickupMission = "orderCanceled";
  else if (from === "assigned" && to === "confirmed") endPickupMission = "driverRemoved";
  else if (from === "assigned" && to === "pickup_failed") endPickupMission = "pickupFailed";
  return {
    endPickupMission,
    cancelToCollectParcels: to === "canceled",
    expireRecipientLink: FINAL_ORDER_STATES.includes(to),
  };
}
