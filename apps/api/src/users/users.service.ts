import { BRAND } from "@fastgo/i18n/brand";
import { randomToken } from "../auth/random-token.ts";
import type { components } from "@fastgo/contract";
import { passwordProblem } from "@fastgo/domain/password";
import {
  base32Encode,
  decryptSecret,
  encryptSecret,
  newSecret,
  otpauthUri,
  verifyTotp,
} from "../auth/totp.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { bad, check } from "../me/me.service.ts";
import { PROVISIONAL } from "../provisional.ts";

// ADM5 (DR33, DR34, CC3, T60): the staff accounts, their roles and the invitation. Who may do what, what waits for management and the audit
// log are decided by the definers of migration 0089; this class refuses what the input alone decides (RV-22), makes the secrets and ends the
// sessions after the commit.

export type StaffUser = components["schemas"]["StaffUser"];
export type StaffUserPage = components["schemas"]["StaffUserPage"];
export type StaffRole = components["schemas"]["StaffRole"];
export type StaffUserStatus = components["schemas"]["StaffUserStatus"];
export type RoleChange = components["schemas"]["RoleChange"];
export type RoleChangePage = components["schemas"]["RoleChangePage"];
export type RoleChangeStatus = components["schemas"]["RoleChangeStatus"];
export type InvitationSetup = components["schemas"]["StaffInvitationSetup"];
// The generated types make the defaulted fields required; a body that omits them reaches the service as is.
export type StaffUserCreate = Omit<components["schemas"]["StaffUserCreate"], "locale"> & {
  locale?: "fr" | "ar" | "en";
};
export type StaffUserUpdate = components["schemas"]["StaffUserUpdate"];

export type UserListQuery = {
  role?: StaffRole[];
  status?: StaffUserStatus[];
  cursor?: string;
  limit: number;
};
export type ChangeListQuery = { status?: RoleChangeStatus[]; cursor?: string; limit: number };

/** A new link: its secret, and when it stops working. Used only when the call sends an invitation. */
export type Link = { token: string; expiresAt: Date; at: Date };
export type LiveInvitation = {
  accountId: string;
  name: string | null;
  email: string;
  role: StaffRole;
  expiresAt: Date;
  secretEnc: Buffer | null;
};

export interface UsersPort {
  list(actor: Actor, q: UserListQuery): Promise<StaffUserPage | "badCursor">;
  create(actor: Actor, body: Required<StaffUserCreate>, link: Link): Promise<StaffUser>;
  /** `onInvite` runs inside the transaction when the call sends an invitation: a throw rolls the whole call back. */
  update(
    actor: Actor,
    id: string,
    body: StaffUserUpdate,
    link: Link,
    onInvite: () => Promise<void>,
  ): Promise<StaffUser>;
  resend(actor: Actor, id: string, link: Link): Promise<StaffUser>;
  approve(actor: Actor, id: string, link: Link): Promise<RoleChange>;
  refuse(actor: Actor, id: string, at: Date): Promise<RoleChange>;
  listChanges(actor: Actor, q: ChangeListQuery): Promise<RoleChangePage | "badCursor">;
  invitation(token: string, at: Date): Promise<LiveInvitation | null>;
  /** The stored secret (the first one wins); null when the invitation is not live. */
  setSecret(token: string, secretEnc: Buffer, at: Date): Promise<Buffer | null>;
  /** False when the invitation is no longer live: nothing is written. */
  accept(
    token: string,
    passwordHash: string,
    secretEnc: Buffer,
    step: number,
    at: Date,
  ): Promise<boolean>;
}

type Limit = { allowed: boolean; retryAfterMs: number };

export class UsersService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      port: UsersPort;
      sessions: { destroyAll(accountId: string): Promise<unknown> };
      /** The hourly cap of one admin: each create and resend, and each update that sends an invitation. */
      inviteLimit: (actor: Actor, at: Date) => Promise<Limit>;
      /** The per-IP cap of the two routes of the invited person. */
      ipLimit: (ip: string) => Promise<Limit>;
      passwords: { hash(password: string): Promise<string> };
      totpKey: Buffer;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  private link(): Link {
    const at = this.now();
    return {
      at,
      token: randomToken(32),
      expiresAt: new Date(at.getTime() + PROVISIONAL.staffInvitationHours * 3_600_000),
    };
  }

  private tooMany(r: Limit): void {
    if (!r.allowed)
      throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(r.retryAfterMs / 1000)));
  }

  private async countInvite(actor: Actor, at: Date): Promise<void> {
    this.tooMany(await this.d.inviteLimit(actor, at));
  }

  private nameOf(name: string): string {
    check(bad("name", name, false));
    const trimmed = name.trim();
    if (!trimmed) throw new ApiError("VALIDATION_FAILED", [{ name: "name", reason: "required" }]);
    return trimmed;
  }

  async list(actor: Actor, q: UserListQuery): Promise<StaffUserPage> {
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  async create(actor: Actor, body: StaffUserCreate): Promise<StaffUser> {
    const name = this.nameOf(body.name);
    const link = this.link();
    // Counted before anything tells whether the e-mail has an account (the route cannot be used to probe many addresses).
    await this.countInvite(actor, link.at);
    return this.d.port.create(actor, { ...body, name, locale: body.locale ?? "fr" }, link);
  }

  async update(actor: Actor, id: string, body: StaffUserUpdate): Promise<StaffUser> {
    if (body.active !== undefined && body.role !== undefined)
      throw new ApiError("VALIDATION_FAILED", [{ name: "role", reason: "invalid" }]);
    const change = body.name === undefined ? body : { ...body, name: this.nameOf(body.name) };
    const link = this.link();
    const user = await this.d.port.update(actor, id, change, link, () =>
      this.countInvite(actor, link.at),
    );
    // After the commit (RV-22). A replay ends them again, so a failed Redis call is healed by asking again.
    if (body.active === false) await this.d.sessions.destroyAll(id);
    return user;
  }

  async resend(actor: Actor, id: string): Promise<StaffUser> {
    const link = this.link();
    await this.countInvite(actor, link.at);
    return this.d.port.resend(actor, id, link);
  }

  approve(actor: Actor, id: string): Promise<RoleChange> {
    return this.d.port.approve(actor, id, this.link());
  }

  refuse(actor: Actor, id: string): Promise<RoleChange> {
    return this.d.port.refuse(actor, id, this.now());
  }

  async listChanges(actor: Actor, q: ChangeListQuery): Promise<RoleChangePage> {
    const page = await this.d.port.listChanges(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  private async live(token: string): Promise<LiveInvitation> {
    // RV-22: the database cannot read a NUL byte.
    check(bad("token", token, false));
    const found = await this.d.port.invitation(token, this.now());
    if (!found) throw new ApiError("NOT_FOUND");
    return found;
  }

  async open(token: string, ip: string): Promise<InvitationSetup> {
    this.tooMany(await this.d.ipLimit(ip));
    const found = await this.live(token);
    let stored = found.secretEnc;
    if (!stored) {
      stored = await this.d.port.setSecret(
        token,
        encryptSecret(newSecret(), this.d.totpKey, found.accountId),
        this.now(),
      );
      if (!stored) throw new ApiError("NOT_FOUND");
    }
    const secret = decryptSecret(stored, this.d.totpKey, found.accountId);
    return {
      name: found.name,
      email: found.email,
      role: found.role,
      expires_at: found.expiresAt.toISOString(),
      otpauth_uri: otpauthUri({ secret, account: found.email, issuer: BRAND.short }),
      secret: base32Encode(secret),
    };
  }

  async accept(body: { token: string; password: string; code: string }, ip: string): Promise<void> {
    this.tooMany(await this.d.ipLimit(ip));
    const found = await this.live(body.token);
    // SEC4 (R101): the rule of every new password.
    const problem = passwordProblem(body.password, { email: found.email });
    if (problem) throw new ApiError("RULE_REFUSED", [{ name: "password", reason: problem }]);
    const badCode = () => new ApiError("RULE_REFUSED", [{ name: "code", reason: "invalid" }]);
    if (!found.secretEnc) throw badCode();
    const at = this.now();
    const secret = decryptSecret(found.secretEnc, this.d.totpKey, found.accountId);
    const step = verifyTotp(secret, body.code, at.getTime());
    if (step === null) throw badCode();
    const hash = await this.d.passwords.hash(body.password);
    if (!(await this.d.port.accept(body.token, hash, found.secretEnc, step, at)))
      throw new ApiError("NOT_FOUND");
  }
}
