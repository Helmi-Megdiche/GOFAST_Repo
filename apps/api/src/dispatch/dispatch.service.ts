import type { components } from "@fastgo/contract";
import {
  assignableLeg,
  checkLossValidation,
  checkOrderMove,
  checkOrderSlots,
  isStorableTimestamp,
  checkParcelMove,
  checkUnassign,
  exceedsWeightTolerance,
  weightToleranceG,
  type WeightToleranceRule,
  FINAL_ORDER_STATES,
  WEIGHABLE_PARCEL_STATES,
  checkStaffParcelMove,
  nextOrderOutcome,
  STAFF_PARCEL_MOVES,
  type StaffParcelMove,
} from "@fastgo/domain";
import type { EndReason, MissionStatus, OrderStatus, ParcelStatus } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import { APP_ONLY_REASONS } from "./dispatch-reads.ts";
import type { Actor } from "../http/session.ts";

export type LossDeclarationIn = components["schemas"]["LossDeclarationCreate"];
export type LossValidateIn = components["schemas"]["LossValidate"];
export type LossDeclarationOut = components["schemas"]["LossDeclaration"];
export type ParcelMoveIn = components["schemas"]["ParcelMove"];
export type ParcelReturnIn = components["schemas"]["ParcelReturn"];
export type ParcelHandBackIn = components["schemas"]["ParcelHandBack"];
export type ParcelMoveOut = components["schemas"]["ParcelMoveResult"];
export type ParcelWeighingIn = components["schemas"]["ParcelWeighing"];
export type ParcelWeightOut = components["schemas"]["ParcelWeight"];
export type WeighDecision =
  | { kind: "replay"; parcel: ParcelWeightOut }
  /** R208: `over` queues the sender's SMS. */
  | { kind: "weigh"; from: ParcelStatus; weightG: number; over: boolean };
export type PickupFeeDecisionIn = components["schemas"]["PickupFeeDecision"];
export type PickupFeeDecidedOut = components["schemas"]["PickupFeeDecided"];
export type RescheduleIn = components["schemas"]["OrderReschedule"];
export type RescheduleOut = components["schemas"]["OrderRescheduled"];
type Window = { start_at: string; end_at: string };
/** `core.lock_reschedule`: the state of the order, its service and the windows it stores (B2, R7). */
export type LockedReschedule = {
  orderStatus: OrderStatus;
  service: string;
  pickupSlot: Window | null;
  deliverySlot: Window | null;
};
export type RescheduleDecision =
  | { kind: "replay"; result: RescheduleOut }
  | {
      kind: "reschedule";
      from: OrderStatus;
      start: string;
      end: string;
      /** B2 (R3): the staff member's reason, the note of the event; null when none. */
      reasonNote: string | null;
    };
export type AssignmentIn = components["schemas"]["AssignmentCreate"];
export type AssignmentOut = components["schemas"]["Assignment"];
export type AssignmentEndOut = components["schemas"]["AssignmentEnd"];
export type UnassignQuery = {
  mission_id: string;
  from: "proposed" | "accepted" | "arrived";
  /** B2 (R3): the staff member's optional reason, the note of the events. */
  reason?: string;
};

/** `core.lock_assign`: what assigning needs, under the lock (R4, B1). */
export type LockedAssign = {
  orderStatus: OrderStatus;
  driverEligible: boolean;
  /** R302: why this driver cannot take this order now (contract `DispatchDriverReason` codes, in the contract's order); empty when none. */
  driverReasons: string[];
  /** The active mission of the order, pickup or delivery (proposed, accepted or arrived, not ended), if any. */
  activeMission: { id: string; status: MissionStatus } | null;
  /** The parcels of the order, for the leg (assignableLeg). */
  parcels: { status: ParcelStatus; attempts: number; toRecover: boolean }[];
  /** R501: the order's own maximum. */
  attemptsMax: number;
};
/** `core.lock_mission`: the mission and the state of its order, under the lock. */
export type LockedMission = {
  orderId: string;
  orderStatus: OrderStatus;
  mission: {
    id: string;
    kind: "pickup" | "delivery";
    status: MissionStatus;
    endReason: EndReason;
    driverId: string | null;
  };
};
export type AssignDecision = {
  kind: "assign";
  orderStatus: OrderStatus;
  /** BO-07: `app` offers the mission, `phone` creates it accepted and moves the order to `assigned`. */
  via: "app" | "phone";
  /** The staff member's optional reason, the note of the events; null when none. */
  reasonNote: string | null;
  /** R304, D8: the logistics manager's approval of this mission over the cash ceiling; absent when none was sent. */
  cashApproval?: { reason: string; totalMillimes: number };
};
export type UnassignMissionDecision =
  | { kind: "replay"; result: AssignmentEndOut }
  | {
      kind: "unassign";
      from: MissionStatus;
      endReason: "withdrawn" | "driverRemoved";
      orderFrom: OrderStatus;
      orderTo: OrderStatus;
      /** B2 (R3): the staff member's reason, the note of the events; null when none. */
      reasonNote: string | null;
    };

/** What `core.lock_parcel` says, under the lock: all the API needs to decide a move on one parcel (RV-22). */
export type LockedParcel = {
  orderId: string;
  orderStatus: OrderStatus;
  parcelStatus: ParcelStatus;
  attempts: number;
  /** R501: the order's own maximum. */
  attemptsMax: number;
  /** WA5: a driver who disappeared still has it. */
  toRecover: boolean;
  /** Every parcel of the order, by id, to derive the order outcome (nextOrderOutcome). */
  parcels: { id: string; status: ParcelStatus }[];
  /** An accepted or arrived pickup mission: the driver still has the parcels. */
  pickupOpen: boolean;
  /** R208, grams. */
  weightDeclaredG: number;
  weightMeasuredG: number | null;
  /** The open (not validated) declaration of this parcel, if any. */
  openDeclaration: LossDeclarationOut | null;
};
/** `core.lock_loss`: the same, for the parcel of a declaration, plus the declaration. */
export type LockedLoss = LockedParcel & { declaration: LossDeclarationOut };

export type DeclareDecision =
  | { kind: "replay"; declaration: LossDeclarationOut }
  | { kind: "declare"; expectedStatus: ParcelStatus; reason: string };
export type ValidateDecision =
  | { kind: "replay"; declaration: LossDeclarationOut }
  | {
      kind: "validate";
      expectedParcel: ParcelStatus;
      orderFrom: OrderStatus;
      orderTo: OrderStatus;
    };

export type ParcelMoveDecision =
  | { kind: "replay"; parcel: ParcelMoveOut }
  /** WA5: a parcel on its way back that a disappeared driver had: it only stops being to recover. */
  | { kind: "recover" }
  | {
      kind: "move";
      from: ParcelStatus;
      to: ParcelStatus;
      orderFrom: OrderStatus;
      orderTo: OrderStatus;
      /** The note of the event (R3): required for a return, null for a retry and a found. */
      reasonNote: string | null;
    }
  | {
      /** INV4 (R501, R606): `returning` -> `returned`, with who was at fault; the database writes the return charge. */
      kind: "handBack";
      from: ParcelStatus;
      orderFrom: OrderStatus;
      orderTo: OrderStatus;
      fault: ParcelHandBackIn["fault"];
      /** The note of the event: the reason (required when GOFAST is at fault), else the optional note. */
      reasonNote: string | null;
    };

/** LIV-07: what an agent sends and reads when validating a delivery by phone. */
export type DeliveryValidationIn = components["schemas"]["DeliveryValidation"];
export type StaffAgentValidationOut = components["schemas"]["StaffAgentValidation"];

/** The storage of the loss moves. Each call takes the locks, calls `decide` with what it read, and writes what `decide` says (or nothing). */
export interface DispatchPort {
  /** BOR5 (R505): charge or waive one failed pickup; the definer decides, replays and refuses. */
  decidePickupFee(
    actor: Actor,
    missionId: string,
    decision: PickupFeeDecisionIn["decision"],
    now: () => Date,
  ): Promise<PickupFeeDecidedOut>;
  declareLoss(
    actor: Actor,
    parcelId: string,
    decide: (f: LockedParcel) => DeclareDecision,
    now: () => Date,
  ): Promise<{ declaration: LossDeclarationOut; created: boolean }>;
  validateLoss(
    actor: Actor,
    declarationId: string,
    decide: (f: LockedLoss) => ValidateDecision,
    now: () => Date,
  ): Promise<LossDeclarationOut>;
  /** R4, R501: lock the order, decide, write one mission of the leg that waits. */
  assignMission(
    actor: Actor,
    orderId: string,
    driverId: string,
    decide: (f: LockedAssign) => AssignDecision,
    now: () => Date,
  ): Promise<AssignmentOut>;
  /** R4: lock the order of a mission, decide, end the mission (and move the order back to `confirmed` when it was `assigned`). */
  unassignMission(
    actor: Actor,
    missionId: string,
    decide: (f: LockedMission) => UnassignMissionDecision,
    now: () => Date,
  ): Promise<AssignmentEndOut>;
  /** B2: lock the order, decide, give a `pickup_failed` order its new pickup window and put it back to `confirmed`. */
  rescheduleOrder(
    actor: Actor,
    orderId: string,
    decide: (f: LockedReschedule) => RescheduleDecision,
    now: () => Date,
  ): Promise<RescheduleOut>;
  /** R208: lock, decide, store the measured weight. */
  weighParcel(
    actor: Actor,
    parcelId: string,
    decide: (f: LockedParcel & { tolerance: WeightToleranceRule }) => WeighDecision,
    now: () => Date,
  ): Promise<ParcelWeightOut>;
  /** LIV-07: the definer locks, checks the role and the state, and answers the request (validated now or before). */
  validateDelivery(
    actor: Actor,
    parcelId: string,
    requestId: string,
    now: () => Date,
  ): Promise<StaffAgentValidationOut>;
  /** A staff move on a parcel (retry, found): lock, decide, write. */
  moveParcel(
    actor: Actor,
    parcelId: string,
    decide: (f: LockedParcel) => ParcelMoveDecision,
    now: () => Date,
  ): Promise<ParcelMoveOut>;
}

const conflict = (field: string, reason: string) =>
  new ApiError("STATE_CONFLICT", [{ name: field, reason }]);

/**
 * RV-22: a staff reason is stored as a note. PostgreSQL text cannot hold a NUL character (22021, a 500), and the contract's `string` allows
 * it: 400 before any lock or write. The length (1 to 500 where the contract says so) is the contract's, checked by the validator.
 */
function noteOf(field: string, value: string | undefined): string | null {
  if (value === undefined) return null;
  if (value.includes("\u0000"))
    throw new ApiError("VALIDATION_FAILED", [{ name: field, reason: "invalid" }]);
  return value;
}

/** A parcel from which the domain allows `lost` (PARCEL_NEXT), judged with the state of its order. */
const lostable = (f: LockedParcel): boolean =>
  "ok" in checkParcelMove(f.parcelStatus, "lost", f.orderStatus);

/**
 * DR08, R4, B1, R301, R302: whether this driver gets this order, on what `core.lock_assign` read. The one rule of a single assignment and of a
 * round (BO-15, A07).
 */
export const assignDecision =
  (
    via: "app" | "phone",
    reasonNote: string | null,
    cashApproval?: AssignDecision["cashApproval"],
  ) =>
  (f: LockedAssign): AssignDecision => {
    if (f.activeMission) throw conflict("order", "alreadyAssigned");
    // R301, R501, R503: a pickup to make, or a delivery that waits (the database decides the same leg again under the locks).
    if (!assignableLeg(f.orderStatus, f.parcels, f.attemptsMax))
      throw conflict("order", "notAssignable");
    if (!f.driverEligible)
      throw new ApiError("RULE_REFUSED", [{ name: "driver_id", reason: "notADriver" }]);
    // R305: `positionLost` and `callOnly` refuse the app only; a phone assignment (the dispatcher calls the driver) goes past them.
    const blocked = f.driverReasons.find((r) => via === "app" || !APP_ONLY_REASONS.includes(r));
    if (blocked) throw new ApiError("RULE_REFUSED", [{ name: "driver_id", reason: blocked }]);
    return {
      kind: "assign",
      orderStatus: f.orderStatus,
      via,
      reasonNote,
      ...(cashApproval ? { cashApproval } : {}),
    };
  };

/** The staff moves of the incidents (26a). Every rule is the domain's; this class orders the checks and maps the refusals. */
/** R505: why the domain's rule refused a new pickup window, for the back office to say. */
function pickupRefusal(slot: { start_at: string; end_at: string }, at: number) {
  const start = Date.parse(slot.start_at);
  const end = Date.parse(slot.end_at);
  if (!isStorableTimestamp(slot.start_at) || !isStorableTimestamp(slot.end_at) || end <= start)
    return "slotEndBeforeStart";
  return end <= at ? "slotPast" : "slotAfterDelivery";
}

export class DispatchService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: DispatchPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  /** DR11, step 1. Replay by state: the person whose declaration is still open gets it back. */
  async declareLoss(
    actor: Actor,
    parcelId: string,
    body: LossDeclarationIn,
  ): Promise<{ declaration: LossDeclarationOut; created: boolean }> {
    const reason = noteOf("reason", body.reason)!;
    return this.d.port.declareLoss(
      actor,
      parcelId,
      (f) => {
        if (f.openDeclaration) {
          if (f.openDeclaration.declared_by === actor.userId)
            return { kind: "replay", declaration: f.openDeclaration };
          throw conflict("parcel", "alreadyDeclared");
        }
        if (body.from !== f.parcelStatus) throw conflict("from", "staleFrom");
        if (!lostable(f)) throw conflict("from", "notLostable");
        return { kind: "declare", expectedStatus: f.parcelStatus, reason };
      },
      this.now,
    );
  }

  /**
   * DR11, step 2, R1. Never the person who declared it: 403 SAME_ACTOR comes first, before the replay and the state checks, and before
   * any write. A declaration the caller already validated answers again with no new event.
   */
  async validateLoss(actor: Actor, id: string, body: LossValidateIn): Promise<LossDeclarationOut> {
    return this.d.port.validateLoss(
      actor,
      id,
      (f) => {
        if (!("ok" in checkLossValidation(f.declaration.declared_by, actor.userId)))
          throw new ApiError("SAME_ACTOR");
        if (f.declaration.validated_by !== null) {
          if (f.declaration.validated_by === actor.userId)
            return { kind: "replay", declaration: f.declaration };
          throw conflict("declaration", "alreadyValidated");
        }
        if (body.from !== f.parcelStatus) throw conflict("from", "staleFrom");
        if (!lostable(f)) throw conflict("from", "notLostable");
        // The order derives from its parcels once this one is lost (nextOrderOutcome), under the same lock.
        const after = f.parcels.map((p) => (p.id === f.declaration.parcel_id ? "lost" : p.status));
        const { status } = nextOrderOutcome(f.orderStatus, after);
        return {
          kind: "validate",
          expectedParcel: f.parcelStatus,
          orderFrom: f.orderStatus,
          orderTo: status,
        };
      },
      this.now,
    );
  }

  /** R2, R501, DR10: a failed delivery goes back to the depot, with an attempt left. */
  retry(actor: Actor, id: string, body: ParcelMoveIn): Promise<ParcelMoveOut> {
    return this.staffMove(actor, id, "retry", body, null);
  }

  /** DR10 (depot work): a parcel declared lost that turns up is back at the depot; a final order stays final (H4). */
  found(actor: Actor, id: string, body: ParcelMoveIn): Promise<ParcelMoveOut> {
    return this.staffMove(actor, id, "found", body, null);
  }

  /** BO-08, DR10: a picked up parcel arrives at the depot; a delivery offer nobody accepted is withdrawn by the database. */
  receive(actor: Actor, id: string, body: ParcelMoveIn): Promise<ParcelMoveOut> {
    return this.staffMove(actor, id, "receive", body, null);
  }

  /** BO-08, R208, DR10. Replay by state: the weight already stored answers again, with no write and no SMS. */
  weigh(actor: Actor, id: string, body: ParcelWeighingIn): Promise<ParcelWeightOut> {
    return this.d.port.weighParcel(
      actor,
      id,
      (f) => {
        const over = exceedsWeightTolerance(
          f.weightDeclaredG,
          body.weight_g,
          weightToleranceG(f.weightDeclaredG, f.tolerance),
        );
        if (f.weightMeasuredG === body.weight_g)
          return {
            kind: "replay",
            parcel: {
              id,
              order_id: f.orderId,
              weight_declared_g: f.weightDeclaredG,
              weight_measured_g: body.weight_g,
              over_tolerance: over,
            },
          };
        if (body.from !== f.parcelStatus) throw conflict("from", "staleFrom");
        if (
          !WEIGHABLE_PARCEL_STATES.includes(f.parcelStatus) ||
          FINAL_ORDER_STATES.includes(f.orderStatus)
        )
          throw conflict("from", "notWeighable");
        return { kind: "weigh", from: f.parcelStatus, weightG: body.weight_g, over };
      },
      this.now,
    );
  }

  /**
   * B2, R7, DR10. Replay by state: an order already `confirmed` with this window answers again. The window goes through the one rule of the
   * slots (checkOrderSlots, the same as create) with the delivery slot stored on the order and the API clock, before any write.
   */
  async reschedule(actor: Actor, id: string, body: RescheduleIn): Promise<RescheduleOut> {
    const reasonNote = noteOf("reason", body.reason);
    return this.d.port.rescheduleOrder(
      actor,
      id,
      (f) => {
        const same = (a: string, b: string) => Date.parse(a) === Date.parse(b);
        if (
          f.orderStatus === "confirmed" &&
          f.pickupSlot &&
          same(f.pickupSlot.start_at, body.slot.start_at) &&
          same(f.pickupSlot.end_at, body.slot.end_at)
        )
          return { kind: "replay", result: { id, status: "confirmed", pickup_slot: body.slot } };
        if (body.from !== f.orderStatus) throw conflict("from", "staleFrom");
        // The move comes from the domain (ORDER_NEXT), not a status written here. With the contract's `from` (pickup_failed
        // only) and the staleFrom check above it cannot refuse today: it keeps the one rule source if `from` ever widens.
        if (!("ok" in checkOrderMove(f.orderStatus, "confirmed")))
          throw conflict("from", "staleFrom");
        const wrong = checkOrderSlots(
          { serviceCode: f.service, serviceSlot: f.deliverySlot, pickupSlot: body.slot },
          this.now().getTime(),
        );
        // Supervisor ruling (26a round 1): a scheduled order whose stored delivery slot is over needs a new delivery slot,
        // which this route does not change (staff cancel instead): the domain's rule, on `service.slot`.
        if (wrong.some((w) => w.name === "service.slot"))
          throw new ApiError("RULE_REFUSED", [{ name: "service.slot", reason: "slotInvalid" }]);
        if (wrong.some((w) => w.name === "sender.slot"))
          throw new ApiError("RULE_REFUSED", [
            { name: "slot", reason: pickupRefusal(body.slot, this.now().getTime()) },
          ]);
        return {
          kind: "reschedule",
          from: f.orderStatus,
          start: body.slot.start_at,
          end: body.slot.end_at,
          reasonNote,
        };
      },
      this.now,
    );
  }

  /**
   * DR08, R4, B1, R301, R302. The checks in this order: an active mission, the state of the order, the person is a driver, then the rules of
   * the driver (the first blocking reason of the contract's order). The cash rules (R304) are checked by the database under the same lock.
   * Nothing is written for a refusal. `cash_approval` (D8) is the logistics manager's alone: any other role is refused before anything.
   */
  async assign(actor: Actor, body: AssignmentIn): Promise<AssignmentOut> {
    const approval = body.cash_approval;
    if (approval && actor.role !== "logistics") throw new ApiError("ACCESS_DENIED");
    if (approval && approval.reason.trim() === "")
      throw new ApiError("VALIDATION_FAILED", [
        { name: "cash_approval.reason", reason: "invalid" },
      ]);
    // RV-22: above 2^53 the amount would not fit the column
    if (approval && !Number.isSafeInteger(approval.total_millimes))
      throw new ApiError("VALIDATION_FAILED", [
        { name: "cash_approval.total_millimes", reason: "invalid" },
      ]);
    const cashApproval = approval && {
      reason: noteOf("cash_approval.reason", approval.reason)!,
      totalMillimes: approval.total_millimes,
    };
    const reasonNote = noteOf("reason", body.reason);
    const via = body.via ?? "app";
    return this.d.port.assignMission(
      actor,
      body.order_id,
      body.driver_id,
      assignDecision(via, reasonNote, cashApproval),
      this.now,
    );
  }

  /** DR08, R4. A mission already taken back is answered again (RV-25); `from` is the state the staff member saw; the rest is the domain's. */
  async unassign(actor: Actor, q: UnassignQuery): Promise<AssignmentEndOut> {
    const reasonNote = noteOf("reason", q.reason);
    return this.d.port.unassignMission(
      actor,
      q.mission_id,
      (f) => {
        const m = f.mission;
        if (
          m.status === "finished" &&
          (m.endReason === "withdrawn" ||
            (m.kind === "pickup" && m.endReason === "driverRemoved")) &&
          (m.endReason === "withdrawn") === (q.from === "proposed")
        )
          return {
            kind: "replay",
            result: {
              mission_id: m.id,
              order_id: f.orderId,
              status: "finished",
              end_reason: m.endReason,
              // a pickup answers the state the unassign left; a delivery offer keeps the order's state, so its state now
              order_status: m.kind === "pickup" ? "confirmed" : f.orderStatus,
            },
          };
        if (q.from !== m.status) throw conflict("from", "staleFrom");
        const checked = checkUnassign(m, f.orderStatus);
        if ("refused" in checked) throw conflict("mission", "notUnassignable");
        return {
          kind: "unassign",
          from: m.status,
          endReason: checked.endReason,
          orderFrom: checked.orderFrom,
          orderTo: checked.orderTo,
          reasonNote,
        };
      },
      this.now,
    );
  }

  /** R501, DR10: staff send a parcel back, with a reason, at any attempt count (Q8). */
  async returnParcel(actor: Actor, id: string, body: ParcelReturnIn): Promise<ParcelMoveOut> {
    return this.staffMove(actor, id, "return", body, noteOf("reason", body.reason));
  }

  /** BOR5 (R505, DR10). */
  decidePickupFee(
    actor: Actor,
    id: string,
    body: PickupFeeDecisionIn,
  ): Promise<PickupFeeDecidedOut> {
    return this.d.port.decidePickupFee(actor, id, body.decision, this.now);
  }

  /**
   * INV4 (R501, R606, R607, DR10): staff record that a `returning` parcel is back with the sender. `fault` says who caused the return; with
   * `gofast` the reason is required (400 before anything is read, RV-22). Replay by state: already `returned`, 200, nothing written.
   */
  async handBackParcel(actor: Actor, id: string, body: ParcelHandBackIn): Promise<ParcelMoveOut> {
    const note = noteOf("reason", body.reason);
    if (body.fault === "gofast" && (note === null || note.trim() === ""))
      throw new ApiError("VALIDATION_FAILED", [{ name: "reason", reason: "required" }]);
    const to = STAFF_PARCEL_MOVES.handBack.to;
    return this.d.port.moveParcel(
      actor,
      id,
      (f) => {
        if (f.parcelStatus === to)
          return {
            kind: "replay",
            parcel: { id, order_id: f.orderId, status: f.parcelStatus, attempts: f.attempts },
          };
        if (body.from !== f.parcelStatus) throw conflict("from", "staleFrom");
        // WA5: nobody has it, so it is not back with the sender: recovered first
        if (f.toRecover) throw conflict("from", "toRecover");
        const checked = checkStaffParcelMove(
          "handBack",
          { status: f.parcelStatus, attempts: f.attempts },
          f.attemptsMax,
        );
        if ("refused" in checked) throw conflict("from", "notReturning");
        const after = f.parcels.map((p) => (p.id === id ? to : p.status));
        return {
          kind: "handBack",
          from: f.parcelStatus,
          orderFrom: f.orderStatus,
          orderTo: nextOrderOutcome(f.orderStatus, after).status,
          fault: body.fault,
          reasonNote: note,
        };
      },
      this.now,
    );
  }

  /** LIV-07, R401: an agent validates the driver's request after calling the recipient. It moves no parcel. */
  validateDelivery(
    actor: Actor,
    parcelId: string,
    body: DeliveryValidationIn,
  ): Promise<StaffAgentValidationOut> {
    return this.d.port.validateDelivery(actor, parcelId, body.request_id, this.now);
  }

  /** Already at the target: 200, no event (RV-25). `from` must be the state the agent saw. The target is the domain's, never the caller's. */
  private staffMove(
    actor: Actor,
    id: string,
    kind: Exclude<StaffParcelMove, "handBack">,
    body: ParcelMoveIn,
    reasonNote: string | null,
  ): Promise<ParcelMoveOut> {
    const to = STAFF_PARCEL_MOVES[kind].to;
    return this.d.port.moveParcel(
      actor,
      id,
      (f) => {
        // WA5: before the replay, a parcel nobody has is neither tried again nor sent back
        if (f.toRecover && (kind === "retry" || kind === "return"))
          throw conflict("from", "toRecover");
        if (f.parcelStatus === to)
          return {
            kind: "replay",
            parcel: { id, order_id: f.orderId, status: f.parcelStatus, attempts: f.attempts },
          };
        if (body.from !== f.parcelStatus) throw conflict("from", "staleFrom");
        // WA5: a parcel on its way back is recovered without a move; sent again after a lost answer, it answers the same
        if (kind === "receive" && f.parcelStatus === "returning")
          return f.toRecover
            ? { kind: "recover" }
            : {
                kind: "replay",
                parcel: { id, order_id: f.orderId, status: f.parcelStatus, attempts: f.attempts },
              };
        if (kind === "receive" && f.pickupOpen) throw conflict("from", "pickupOpen");
        const checked = checkStaffParcelMove(
          kind,
          { status: f.parcelStatus, attempts: f.attempts, toRecover: f.toRecover },
          f.attemptsMax,
        );
        if ("refused" in checked) {
          if (checked.refused === "attemptsExhausted")
            throw new ApiError("RULE_REFUSED", [{ name: "attempts", reason: "attemptsExhausted" }]);
          throw conflict(
            "from",
            {
              receive: "notReceivable",
              retry: "notRetryable",
              found: "notLost",
              return: "notReturnable",
            }[kind],
          );
        }
        const after = f.parcels.map((p) => (p.id === id ? to : p.status));
        return {
          kind: "move",
          from: f.parcelStatus,
          to,
          orderFrom: f.orderStatus,
          orderTo: nextOrderOutcome(f.orderStatus, after).status,
          reasonNote,
        };
      },
      this.now,
    );
  }
}
