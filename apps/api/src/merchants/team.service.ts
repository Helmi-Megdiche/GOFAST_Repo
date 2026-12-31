import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { type CompanyMoneyPort, requireCompanyAdmin } from "./company-money.ts";
import { bad, check, type SessionsPort } from "../me/me.service.ts";

// MER6 (PRO-01, PRO-03, EX12): the team and the pickup points of a merchant company. Any member reads the points; only an
// admin reads the team (H5) and writes. The database decides it at request time (0076, 0173), as it does the last admin rule.

export type TeamMember = components["schemas"]["TeamMember"];
export type TeamRole = components["schemas"]["TeamRole"];
export type PickupPoint = components["schemas"]["PickupPoint"];
// The generated types make the defaulted fields required; a body that omits them reaches the service as is (the guard does not apply defaults).
export type TeamInviteIn = Omit<components["schemas"]["TeamInvite"], "email"> & {
  email?: string | null;
};
export type PickupPointIn = Omit<components["schemas"]["PickupPointInput"], "landmark"> & {
  landmark?: string;
};
/** `pin` undefined: see `newLocation` (me.repo.ts). */
export type PointValue = {
  label: string;
  text: string;
  landmark: string;
  pin?: PickupPoint["pin"];
};

/** Every call runs under the actor; `null` and `false` mean "not found". */
export interface TeamPort {
  /** Throws 403 unless the actor is an admin of the company now. */
  assertAdmin(actor: Actor): Promise<void>;
  /** The members, then the live invitations. */
  list(actor: Actor, at: Date): Promise<TeamMember[]>;
  /** `maySend` is asked once a new invitation is written: the SMS leaves only when it says yes. */
  invite(
    actor: Actor,
    v: { name: string; phone: string; email: string | null; role: TeamRole },
    at: Date,
    expiresAt: Date,
    maySend: () => Promise<boolean>,
  ): Promise<TeamMember>;
  /** `accountId`: a member's account or an invitation, here and in `remove`. */
  setRole(actor: Actor, accountId: string, role: TeamRole, at: Date): Promise<TeamMember>;
  remove(actor: Actor, accountId: string, at: Date): Promise<void>;
  listPoints(actor: Actor): Promise<PickupPoint[]>;
  createPoint(actor: Actor, v: PointValue, at: Date): Promise<PickupPoint>;
  updatePoint(actor: Actor, id: string, v: PointValue): Promise<PickupPoint | null>;
  setDefaultPoint(actor: Actor, id: string): Promise<boolean>;
  archivePoint(actor: Actor, id: string, at: Date): Promise<boolean>;
}

export class TeamService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      port: TeamPort;
      admins: CompanyMoneyPort;
      sessions: SessionsPort;
      /** The hourly cap of invites of the actor's company (absent in unit tests that do not test it). */
      inviteLimit?: (actor: Actor, at: Date) => Promise<{ allowed: boolean; retryAfterMs: number }>;
      /** SEC2: whether this phone may get one more invitation SMS; it counts it. */
      smsLimit: (phone: string, at: Date) => Promise<boolean>;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor): Promise<TeamMember[]> {
    await requireCompanyAdmin(this.d.admins, actor);
    return this.d.port.list(actor, this.now());
  }

  /**
   * Counted after the 400s and only for an admin (a `user` must not use up the company's cap). A keyed replay is answered before this,
   * so it is not counted (R202). SEC2: an invitation, never an account; nothing answers whether the phone or the e-mail has one.
   */
  async invite(actor: Actor, body: TeamInviteIn): Promise<TeamMember> {
    check([...bad("name", body.name, true), ...bad("email", body.email ?? undefined, false)]);
    const at = this.now();
    if (this.d.inviteLimit) {
      await this.d.port.assertAdmin(actor);
      const r = await this.d.inviteLimit(actor, at);
      if (!r.allowed)
        throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
    }
    return this.d.port.invite(
      actor,
      {
        name: body.name.trim(),
        phone: body.phone,
        email: body.email ?? null,
        role: body.role,
      },
      at,
      new Date(at.getTime() + PROVISIONAL.teamInvitationDays * 24 * 3_600_000),
      () => this.d.smsLimit(body.phone, at),
    );
  }

  setRole(actor: Actor, accountId: string, role: TeamRole): Promise<TeamMember> {
    return this.d.port.setRole(actor, accountId, role, this.now());
  }

  /**
   * The membership ends first (the person's next request then has no company), the sessions after the commit (RV-22). A replay ends them
   * again, so a failed Redis call is healed by asking again.
   */
  async remove(actor: Actor, accountId: string): Promise<void> {
    await this.d.port.remove(actor, accountId, this.now());
    await this.d.sessions.destroyAll(accountId);
  }

  listPoints(actor: Actor): Promise<PickupPoint[]> {
    return this.d.port.listPoints(actor);
  }

  private pointOf(body: PickupPointIn): PointValue {
    check([
      ...bad("label", body.label, true),
      ...bad("text", body.text, true),
      ...bad("landmark", body.landmark, false),
    ]);
    return {
      label: body.label.trim(),
      text: body.text.trim(),
      landmark: (body.landmark ?? "").trim(),
      pin: body.pin,
    };
  }

  createPoint(actor: Actor, body: PickupPointIn): Promise<PickupPoint> {
    return this.d.port.createPoint(actor, this.pointOf(body), this.now());
  }

  async updatePoint(actor: Actor, id: string, body: PickupPointIn): Promise<PickupPoint> {
    const row = await this.d.port.updatePoint(actor, id, this.pointOf(body));
    if (!row) throw new ApiError("NOT_FOUND");
    return row;
  }

  async setDefaultPoint(actor: Actor, id: string): Promise<void> {
    if (!(await this.d.port.setDefaultPoint(actor, id))) throw new ApiError("NOT_FOUND");
  }

  async deletePoint(actor: Actor, id: string): Promise<void> {
    if (!(await this.d.port.archivePoint(actor, id, this.now()))) throw new ApiError("NOT_FOUND");
  }
}
