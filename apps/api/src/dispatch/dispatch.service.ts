import type { components } from "@fastgo/contract";
import { checkLossValidation, checkParcelMove, nextOrderOutcome } from "@fastgo/domain";
import type { OrderStatus, ParcelStatus } from "@fastgo/domain";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

export type LossDeclarationIn = components["schemas"]["LossDeclarationCreate"];
export type LossValidateIn = components["schemas"]["LossValidate"];
export type LossDeclarationOut = components["schemas"]["LossDeclaration"];

/** What `core.lock_parcel` says, under the lock: all the API needs to decide a move on one parcel (RV-22). */
export type LockedParcel = {
  orderId: string;
  orderStatus: OrderStatus;
  parcelStatus: ParcelStatus;
  attempts: number;
  /** Every parcel of the order, by id, to derive the order outcome (nextOrderOutcome). */
  parcels: { id: string; status: ParcelStatus }[];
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

/** The storage of the loss moves. Each call takes the locks, calls `decide` with what it read, and writes what `decide` says (or nothing). */
export interface DispatchPort {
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
}

const conflict = (field: string, reason: string) =>
  new ApiError("STATE_CONFLICT", [{ name: field, reason }]);

/** A parcel from which the domain allows `lost` (PARCEL_NEXT), judged with the state of its order. */
const lostable = (f: LockedParcel): boolean =>
  "ok" in checkParcelMove(f.parcelStatus, "lost", f.orderStatus);

/** The staff moves of the incidents (26a). Every rule is the domain's; this class orders the checks and maps the refusals. */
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
        return { kind: "declare", expectedStatus: f.parcelStatus, reason: body.reason };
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
}
