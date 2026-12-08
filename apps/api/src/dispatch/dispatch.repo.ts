import { sql } from "drizzle-orm";
import type { ParcelStatus, OrderStatus } from "@fastgo/domain";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  DeclareDecision,
  DispatchPort,
  LockedLoss,
  LockedParcel,
  LossDeclarationOut,
  ParcelMoveDecision,
  ParcelMoveOut,
  ValidateDecision,
} from "./dispatch.service.ts";

type Json = Record<string, unknown>;

/** What a definer or a constraint of 0017 raises, as the API's own error. The other refusals are `definerErrorOf`'s. */
export const dispatchErrorOf = (error: unknown): ApiError | undefined => {
  const e = error as {
    code?: string;
    constraint?: string;
    cause?: { code?: string; constraint?: string };
  };
  const code = e.cause?.code ?? e.code;
  const constraint = e.cause?.constraint ?? e.constraint;
  if (code === "23505" && constraint === "loss_declarations_one_open")
    return new ApiError("STATE_CONFLICT", [{ name: "parcel", reason: "alreadyDeclared" }]);
  // R1: the table refuses a self-validation for any writer; the service answers first, this is the net.
  if (code === "23514" && constraint === "loss_declarations_other_validator")
    return new ApiError("SAME_ACTOR");
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
const declarationOf = (j: Json): LossDeclarationOut => ({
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
  parcels: j.parcels as LockedParcel["parcels"],
  openDeclaration: j.open_declaration ? declarationOf(j.open_declaration as Json) : null,
});
const first = async (tx: Tx, query: ReturnType<typeof sql>): Promise<Json> =>
  ((await tx.execute(query)).rows as { r: Json }[])[0]!.r;

/** The writes of 26a. Every call runs under the actor; the locks and the rights are the definers' (0017), the decisions the service's. */
export class DispatchRepo implements DispatchPort {
  constructor(private readonly db: Db) {}

  private async definer<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      throw dispatchErrorOf(error) ?? error;
    }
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
        sql`select core.move_parcel(${parcelId}::uuid, ${decision.from}, ${decision.to}, ${decision.orderFrom}, ${decision.orderTo}, ${decision.reasonNote}, ${now().toISOString()}::timestamptz) as r`,
      );
      return {
        id: done.id as string,
        order_id: done.order_id as string,
        status: done.status as ParcelMoveOut["status"],
        attempts: Number(done.attempts),
      };
    });
  }
}
