import { sql } from "drizzle-orm";
import type { WeightToleranceRule, ParcelStatus, OrderStatus } from "@fastgo/domain";
import type { Keys } from "../auth/crypto.ts";
import type { Db, Tx } from "../db/index.ts";
import { makeDeliveryCodeEntries } from "../driver/delivery-code-maker.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { agentValidationOf } from "./agent-validation.ts";
import type { PricingService } from "../pricing/pricing.service.ts";
import { deliveryRunning, repriceForWeight, toleranceRuleOf } from "./weight-price.ts";
import type {
  AssignDecision,
  AssignmentEndOut,
  AssignmentOut,
  DeclareDecision,
  DispatchPort,
  LockedAssign,
  LockedLoss,
  LockedMission,
  LockedParcel,
  LockedReschedule,
  LossDeclarationOut,
  ParcelMoveDecision,
  ParcelMoveOut,
  PickupFeeDecidedOut,
  StaffAgentValidationOut,
  PickupFeeDecisionIn,
  RescheduleDecision,
  RescheduleOut,
  UnassignMissionDecision,
  WeighDecision,
  ParcelWeightOut,
  ValidateDecision,
} from "./dispatch.service.ts";

type Json = Record<string, unknown>;

/** What a definer or a constraint of 0028 raises, as the API's own error. The other refusals are `definerErrorOf`'s. */
export const dispatchErrorOf = (error: unknown): ApiError | undefined => {
  const e = error as {
    code?: string;
    constraint?: string;
    hint?: string;
    cause?: { code?: string; constraint?: string; hint?: string };
  };
  const code = e.cause?.code ?? e.code;
  const constraint = e.cause?.constraint ?? e.constraint;
  if (code === "23505" && constraint === "loss_declarations_one_open")
    return new ApiError("STATE_CONFLICT", [{ name: "parcel", reason: "alreadyDeclared" }]);
  // R1: the table refuses a self-validation for any writer; the service answers first, this is the net.
  if (code === "23514" && constraint === "loss_declarations_other_validator")
    return new ApiError("SAME_ACTOR");
  // B1: the unique index is the net under the check made under lock_order; a race answers 409, never a 500 (RV-22).
  if (
    code === "23505" &&
    (constraint === "missions_one_active_pickup" || constraint === "missions_one_active_delivery")
  )
    return new ApiError("STATE_CONFLICT", [{ name: "order", reason: "alreadyAssigned" }]);
  // GH-290: assign_mission checks the rules of the driver again under the lock (DR302: R302, DR304: R304); the first reason is the hint.
  const hint = e.cause?.hint ?? e.hint;
  // BOR5: decide_pickup_fee refuses with 55000 and the reason as the hint (another decision stands, or nothing to bill).
  if (code === "55000" && (hint === "alreadyDecided" || hint === "notBillable"))
    return new ApiError("STATE_CONFLICT", [{ name: "decision", reason: hint }]);
  // D8: the total is now above the one the manager approved (0117): the refusal is on the approval, not on the driver.
  if (code === "DR304" && hint === "cashApprovalOutdated")
    return new ApiError("RULE_REFUSED", [{ name: "cash_approval", reason: hint }]);
  if ((code === "DR302" || code === "DR304") && typeof hint === "string")
    return new ApiError("RULE_REFUSED", [{ name: "driver_id", reason: hint }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
export const declarationOf = (j: Json): LossDeclarationOut => ({
  id: j.id as string,
  parcel_id: j.parcel_id as string,
  order_id: j.order_id as string,
  declared_by: j.declared_by as string,
  declared_at: iso(j.declared_at)!,
  reason: j.reason as string,
  validated_by: (j.validated_by as string | null) ?? null,
  validated_at: iso(j.validated_at),
});
const lockedOf = (j: Json): LockedParcel => ({
  orderId: j.order_id as string,
  orderStatus: j.order_status as OrderStatus,
  parcelStatus: j.parcel_status as ParcelStatus,
  attempts: Number(j.attempts),
  attemptsMax: Number(j.attempts_max),
  toRecover: j.to_recover === true,
  pickupOpen: j.pickup_open === true,
  weightDeclaredG: Number(j.weight_declared_g),
  weightMeasuredG: j.weight_measured_g == null ? null : Number(j.weight_measured_g),
  parcels: j.parcels as LockedParcel["parcels"],
  openDeclaration: j.open_declaration ? declarationOf(j.open_declaration as Json) : null,
});
const lockedAssignOf = (j: Json): LockedAssign => ({
  orderStatus: j.status as OrderStatus,
  driverEligible: j.driver_eligible === true,
  driverReasons: (j.driver_reasons as string[] | undefined) ?? [],
  activeMission: j.active_mission ? (j.active_mission as LockedAssign["activeMission"]) : null,
  parcels: (j.parcels as Json[]).map((p) => ({
    status: p.status as LockedAssign["parcels"][number]["status"],
    attempts: Number(p.attempts),
    toRecover: p.to_recover === true,
  })),
  attemptsMax: Number(j.attempts_max),
});
const lockedMissionOf = (j: Json): LockedMission => {
  const m = j.mission as Json;
  return {
    orderId: j.order_id as string,
    orderStatus: j.status as OrderStatus,
    mission: {
      id: m.id as string,
      kind: m.kind as "pickup" | "delivery",
      status: m.status as LockedMission["mission"]["status"],
      endReason: (m.end_reason as LockedMission["mission"]["endReason"]) ?? null,
      driverId: (m.driver_id as string | null) ?? null,
    },
  };
};
const windowOf = (start: unknown, end: unknown) =>
  start == null || end == null ? null : { start_at: iso(start)!, end_at: iso(end)! };
const first = async (tx: Tx, query: ReturnType<typeof sql>): Promise<Json> =>
  ((await tx.execute(query)).rows as { r: Json }[])[0]!.r;

/** The writes of 26a. Every call runs under the actor; the locks and the rights are the definers' (0028), the decisions the service's. */
/**
 * One assignment on an open transaction: lock, decide, write, and the codes of a delivery. The one path of a single assignment and of a
 * round (BO-15, A07).
 */
export async function assignInTx(
  tx: Tx,
  keys: Keys,
  a: {
    orderId: string;
    driverId: string;
    decide: (f: LockedAssign) => AssignDecision;
    at: Date;
  },
): Promise<AssignmentOut> {
  const at = a.at.toISOString();
  const decision = a.decide(
    lockedAssignOf(
      await first(
        tx,
        sql`select core.lock_assign(${a.orderId}::uuid, ${a.driverId}::uuid, ${at}::timestamptz) as r`,
      ),
    ),
  );
  const done = await first(
    tx,
    sql`select core.assign_mission(${a.orderId}::uuid, ${a.driverId}::uuid, ${decision.orderStatus}, ${decision.via}, ${decision.reasonNote}, ${at}::timestamptz, ${decision.cashApproval?.reason ?? null}::text, ${decision.cashApproval?.totalMillimes ?? null}::bigint) as r`,
  );
  // A delivery taken on the phone has left: its codes are made now, in the same transaction (LIV-07). Never logged.
  if (done.kind === "delivery" && done.status === "accepted")
    await makeCodes(tx, keys, done.mission_id as string, a.at);
  return {
    mission_id: done.mission_id as string,
    order_id: done.order_id as string,
    driver_id: done.driver_id as string,
    kind: done.kind as AssignmentOut["kind"],
    status: done.status as AssignmentOut["status"],
    via: done.via as "app" | "phone",
    expires_at: done.expires_at == null ? null : new Date(done.expires_at as string).toISOString(),
    ...(done.cash_approved === true ? { cash_approved: true } : {}),
  };
}

async function makeCodes(tx: Tx, keys: Keys, missionId: string, at: Date): Promise<void> {
  const targets = (
    await tx.execute(sql`select core.staff_delivery_code_targets(${missionId}::uuid) as id`)
  ).rows.map((r) => (r as { id: string }).id);
  if (targets.length === 0) return;
  const made = await makeDeliveryCodeEntries(keys, targets, at);
  await tx.execute(
    sql`select core.staff_make_delivery_codes(${missionId}::uuid, ${JSON.stringify(made.entries)}::jsonb, ${made.expiresAt.toISOString()}::timestamptz)`,
  );
}

export class DispatchRepo implements DispatchPort {
  constructor(
    private readonly db: Db,
    private readonly keys: Keys,
    /** R208 (RA9): the weight line of a merchant's order, priced on the transaction of the weighing. */
    private readonly priceService: Pick<PricingService, "inTx">,
  ) {}

  private async definer<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      throw dispatchErrorOf(error) ?? error;
    }
  }

  decidePickupFee(
    actor: Actor,
    missionId: string,
    decision: PickupFeeDecisionIn["decision"],
    now: () => Date,
  ): Promise<PickupFeeDecidedOut> {
    return this.definer(actor, async (tx) => {
      const done = await first(
        tx,
        sql`select core.decide_pickup_fee(${missionId}::uuid, ${decision}, ${now().toISOString()}::timestamptz) as r`,
      );
      return {
        id: done.id as string,
        order_id: done.order_id as string,
        fee: done.fee as PickupFeeDecidedOut["fee"],
        fee_millimes: Number(done.fee_millimes),
      };
    });
  }

  declareLoss(
    actor: Actor,
    parcelId: string,
    decide: (f: LockedParcel) => DeclareDecision,
    now: () => Date,
  ): Promise<{ declaration: LossDeclarationOut; created: boolean }> {
    return this.definer(actor, async (tx) => {
      const decision = decide(
        lockedOf(await first(tx, sql`select core.lock_parcel(${parcelId}::uuid, 'lost') as r`)),
      );
      if (decision.kind === "replay") return { declaration: decision.declaration, created: false };
      const made = await first(
        tx,
        // the clock is read after the lock (R406)
        sql`select core.declare_loss(${parcelId}::uuid, ${decision.expectedStatus}, ${decision.reason}, ${now().toISOString()}::timestamptz) as r`,
      );
      return { declaration: declarationOf(made), created: true };
    });
  }

  validateLoss(
    actor: Actor,
    declarationId: string,
    decide: (f: LockedLoss) => ValidateDecision,
    now: () => Date,
  ): Promise<LossDeclarationOut> {
    return this.definer(actor, async (tx) => {
      const j = await first(tx, sql`select core.lock_loss(${declarationId}::uuid) as r`);
      const decision = decide({
        ...lockedOf(j),
        declaration: declarationOf(j.declaration as Json),
      });
      if (decision.kind === "replay") return decision.declaration;
      const done = await first(
        tx,
        sql`select core.validate_loss(${declarationId}::uuid, ${decision.expectedParcel}, ${decision.orderFrom}, ${decision.orderTo}, ${now().toISOString()}::timestamptz) as r`,
      );
      return declarationOf(done);
    });
  }

  weighParcel(
    actor: Actor,
    parcelId: string,
    decide: (f: LockedParcel & { tolerance: WeightToleranceRule }) => WeighDecision,
    now: () => Date,
  ): Promise<ParcelWeightOut> {
    return this.definer(actor, async (tx) => {
      const locked = lockedOf(
        await first(tx, sql`select core.lock_parcel(${parcelId}::uuid, 'incident') as r`),
      );
      // R208: the gap is judged by the rule of the order, never the settings of today
      const rules = await tx.execute(
        sql`select weight_tolerance_flat_g, weight_tolerance_flat_up_to_g, weight_tolerance_percent from core.orders where id = ${locked.orderId}::uuid`,
      );
      const decision = decide({ ...locked, tolerance: toleranceRuleOf(rules.rows[0] as Json) });
      if (decision.kind === "replay") return decision.parcel;
      if (await deliveryRunning(tx, locked.orderId))
        throw new ApiError("STATE_CONFLICT", [{ name: "from", reason: "deliveryRunning" }]);
      const at = now();
      const done = await first(
        tx,
        sql`select core.weigh_parcel(${parcelId}::uuid, ${decision.from}, ${decision.weightG}, ${decision.over}, ${at.toISOString()}::timestamptz) as r`,
      );
      const orderId = done.order_id as string;
      await repriceForWeight(tx, this.priceService.inTx(tx as never, orderId), parcelId, at);
      return {
        id: done.id as string,
        order_id: done.order_id as string,
        weight_declared_g: Number(done.weight_declared_g),
        weight_measured_g: Number(done.weight_measured_g),
        over_tolerance: decision.over,
      };
    });
  }

  /** `core.validate_delivery` answers the contract's StaffAgentValidation; its times are the database's JSON, sent as UTC instants. */
  validateDelivery(
    actor: Actor,
    parcelId: string,
    requestId: string,
    now: () => Date,
  ): Promise<StaffAgentValidationOut> {
    return this.definer(actor, async (tx) => {
      try {
        return agentValidationOf(
          await first(
            tx,
            sql`select core.validate_delivery(${parcelId}::uuid, ${requestId}::uuid, ${now().toISOString()}::timestamptz) as r`,
          ),
        );
      } catch (error) {
        if (pgCode(error) === "55000" && pgHint(error) === "requestOver")
          throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "requestOver" }]);
        throw error;
      }
    });
  }

  moveParcel(
    actor: Actor,
    parcelId: string,
    decide: (f: LockedParcel) => ParcelMoveDecision,
    now: () => Date,
  ): Promise<ParcelMoveOut> {
    return this.definer(actor, async (tx) => {
      const decision = decide(
        lockedOf(await first(tx, sql`select core.lock_parcel(${parcelId}::uuid, 'incident') as r`)),
      );
      if (decision.kind === "replay") return decision.parcel;
      const done = await first(
        tx,
        decision.kind === "recover"
          ? sql`select core.recover_returning_parcel(${parcelId}::uuid, ${now().toISOString()}::timestamptz) as r`
          : decision.kind === "handBack"
            ? sql`select core.hand_back_parcel(${parcelId}::uuid, ${decision.from}, ${decision.orderFrom}, ${decision.orderTo}, ${decision.fault}, ${decision.reasonNote}, ${now().toISOString()}::timestamptz) as r`
            : sql`select core.move_parcel(${parcelId}::uuid, ${decision.from}, ${decision.to}, ${decision.orderFrom}, ${decision.orderTo}, ${decision.reasonNote}, ${now().toISOString()}::timestamptz) as r`,
      );
      return {
        id: done.id as string,
        order_id: done.order_id as string,
        status: done.status as ParcelMoveOut["status"],
        attempts: Number(done.attempts),
      };
    });
  }

  assignMission(
    actor: Actor,
    orderId: string,
    driverId: string,
    decide: (f: LockedAssign) => AssignDecision,
    now: () => Date,
  ): Promise<AssignmentOut> {
    // One reading of the clock for the presence window, the dates of the papers and the event time (R406).
    return this.definer(actor, (tx) =>
      assignInTx(tx, this.keys, { orderId, driverId, decide, at: now() }),
    );
  }

  unassignMission(
    actor: Actor,
    missionId: string,
    decide: (f: LockedMission) => UnassignMissionDecision,
    now: () => Date,
  ): Promise<AssignmentEndOut> {
    return this.definer(actor, async (tx) => {
      const decision = decide(
        lockedMissionOf(await first(tx, sql`select core.lock_mission(${missionId}::uuid) as r`)),
      );
      if (decision.kind === "replay") return decision.result;
      const done = await first(
        tx,
        sql`select core.unassign_mission(${missionId}::uuid, ${decision.from}, ${decision.orderFrom}, ${decision.orderTo}, ${decision.endReason}, ${decision.reasonNote}, ${now().toISOString()}::timestamptz) as r`,
      );
      return {
        mission_id: done.mission_id as string,
        order_id: done.order_id as string,
        status: "finished",
        end_reason: done.end_reason as AssignmentEndOut["end_reason"],
        order_status: done.order_status as AssignmentEndOut["order_status"],
      };
    });
  }

  rescheduleOrder(
    actor: Actor,
    orderId: string,
    decide: (f: LockedReschedule) => RescheduleDecision,
    now: () => Date,
  ): Promise<RescheduleOut> {
    return this.definer(actor, async (tx) => {
      const j = await first(tx, sql`select core.lock_reschedule(${orderId}::uuid) as r`);
      const decision = decide({
        orderStatus: j.status as OrderStatus,
        service: j.service as string,
        pickupSlot: windowOf(j.pickup_slot_start, j.pickup_slot_end),
        deliverySlot: windowOf(j.delivery_slot_start, j.delivery_slot_end),
      });
      if (decision.kind === "replay") return decision.result;
      const done = await first(
        tx,
        sql`select core.reschedule_order(${orderId}::uuid, ${decision.from}, ${decision.start}::timestamptz, ${decision.end}::timestamptz, ${decision.reasonNote}, ${now().toISOString()}::timestamptz) as r`,
      );
      return {
        id: done.id as string,
        status: "confirmed",
        pickup_slot: { start_at: iso(done.pickup_slot_start)!, end_at: iso(done.pickup_slot_end)! },
      };
    });
  }
}
