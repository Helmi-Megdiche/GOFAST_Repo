import { sql } from "drizzle-orm";
import { CODE_LENGTH, CODE_VALIDITY_MS, normalizePhone } from "@fastgo/domain";
import { passwordProblem } from "@fastgo/domain/password";
import type { components } from "@fastgo/contract";
import { type Db, pgCode, type Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import { check } from "../me/me.service.ts";
import { identityErrors, oneLine } from "../merchants/company-identity.ts";
import { PROVISIONAL } from "../provisional.ts";
import type { Door } from "../http/door.ts";
import type { Actor } from "../http/session.ts";
import type { Role } from "../http/spec.ts";
import { type Keys, sixDigitCode } from "./crypto.ts";
import { ipKey } from "./ip.ts";
import {
  type GoogleIdentity,
  GoogleTokenInvalid,
  GoogleUnavailable,
  type GoogleVerifier,
} from "./google.ts";
import { EMAIL_CODE_TOPIC } from "./email-code.ts";
import { SMS_TOPIC } from "./outbox-worker.ts";
import type { Passwords } from "./password.ts";
import { codeRefused } from "./code-refused.ts";
import type { PhoneChecks, Purpose } from "./phone-check.ts";
import type { RateLimiter } from "./rate-limit.ts";
import { BACKOFFICE_ROLES, STAFF_ROLES, type SessionStore, toActor } from "./sessions.ts";
import { decryptSecret, verifyTotp, totpStep } from "./totp.ts";

export type Me = components["schemas"]["Me"];
type TeamInvitation = components["schemas"]["TeamInvitation"];
export type SignedIn = { me: Me; sessionId: string; staff: boolean };

const MIN = 60_000;
/** PROVISIONAL (not in the cahier): the limits below, each one per IP unless said otherwise. */
export const LIMITS = {
  /** The back-office (T60) and the driver sign-in (GH-205). */
  signInPerIdentifier: { limit: 5, windowMs: 15 * MIN },
  /**
   * SEC4 (R101), PROVISIONAL, security pass 31 Dec 2026, cahier silent: the wrong passwords of one customer or merchant account, whichever
   * of its phone and its e-mail is typed. From one address, then from all of them.
   */
  signInPerAccountAddress: { limit: 5, windowMs: 15 * MIN },
  signInPerAccountDay: { limit: 20, windowMs: 24 * 60 * MIN },
  signInPerIp: { limit: 20, windowMs: 15 * MIN },
  signUpPerIp: { limit: 5, windowMs: 60 * MIN },
  resetPerIp: { limit: 10, windowMs: 60 * MIN },
  codeSendPerIp: { limit: 10, windowMs: 15 * MIN },
  codeVerifyPerIp: { limit: 30, windowMs: 15 * MIN },
  /** PROVISIONAL (#213): e-mail codes of one person, and to one address whoever asks. */
  emailCodePerPerson: { limit: 10, windowMs: 15 * MIN },
  /** PROVISIONAL (CLX4): the e-mails of a day are limited, and one person must not use them up. */
  emailCodePerPersonDay: { limit: 15, windowMs: 24 * 60 * MIN },
  emailCodePerAddress: { limit: 10, windowMs: 15 * MIN },
  /** ADM5: the two public routes of a staff invitation, together. */
  invitationPerIp: { limit: 30, windowMs: 15 * MIN },
  /** SEC2, security pass 31 Dec 2026, cahier silent: the two public routes of a team invitation, together. */
  teamJoinPerIp: { limit: 30, windowMs: 15 * MIN },
} as const;

type LoginRow = {
  id: string;
  role: Role;
  password_hash: string | null;
  locale: string;
  status: string;
  company_id: string | null;
  valid_from: string;
  email: string | null;
};

/** One counted try on the password of an account (SEC4). */
type Try = { address: { key: string; count: number }; day: { key: string } };

export type Deps = {
  db: Db;
  keys: Keys;
  passwords: Passwords;
  sessions: SessionStore;
  checks: PhoneChecks;
  limiter: RateLimiter;
  /** The key of the second-factor secrets (T60): 32 bytes. */
  totpKey: Buffer;
  /** GH-212: the check of Google ID tokens. Absent: the Google route answers 503 (no client ID configured). */
  google?: GoogleVerifier;
  now?: () => Date;
};

/** Used when there is no real secret to check, so the work (and the time) is the same for every refusal. */
const DUMMY_SECRET = Buffer.alloc(20, 1);
const NO_ACCOUNT = "00000000-0000-0000-0000-000000000000";

export type Ctx = {
  ip: string;
  requestId: string;
  locale?: string;
  previousSession?: string;
  /** T60: how the request came in, for the audit of a staff sign-in. */
  door?: Door;
};

const normalizeEmail = (raw: string): string => raw.trim().toLowerCase();
const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const iso = (ms: number) => new Date(ms).toISOString();

export class AuthService {
  private readonly now: () => Date;
  constructor(private readonly d: Deps) {
    this.now = d.now ?? (() => new Date());
  }

  private async limit(
    scope: string,
    subject: string,
    cfg: { limit: number; windowMs: number },
  ): Promise<{ key: string; count: number; retryAfterMs: number; allowed: boolean }> {
    const key = this.limitKey(scope, subject);
    return { key, ...(await this.d.limiter.hit(key, cfg.limit, cfg.windowMs)) };
  }

  private limitKey(scope: string, subject: string): string {
    return `rl:${scope}:${this.d.keys.mac(scope, subject)}`;
  }

  private tooMany(retryAfterMs: number): ApiError {
    return new ApiError("TOO_MANY_ATTEMPTS", [], secs(retryAfterMs));
  }

  /** No code, password, session id or raw phone goes in `details`. `actor`: only a person who has just proved who they are. */
  private async audit(
    ctx: Ctx,
    action: string,
    entityId: string | null,
    details: Record<string, string | number | boolean> = {},
    actor: Actor | null = null,
  ): Promise<void> {
    const write = (tx: Tx) =>
      tx.execute(
        sql`insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details, request_id)
            values (${actor?.userId ?? null}::uuid, ${actor?.role ?? null}, ${action}, 'account', ${entityId}, ${JSON.stringify(details)}::jsonb, ${ctx.requestId})`,
      );
    await (actor ? this.d.db.withActor(actor, write) : this.d.db.withNoActor(write));
  }

  // ---- phone checks (R101, R102) -------------------------------------------------------------

  async sendCode(
    body: { phone: string; purpose: Purpose },
    ctx: Ctx,
  ): Promise<{ expires_at: string; resend_at: string }> {
    const ip = await this.limit("code-ip", ipKey(ctx.ip), LIMITS.codeSendPerIp);
    if (!ip.allowed) throw this.tooMany(ip.retryAfterMs);
    const phone = this.phoneOf(body.phone);
    // Q1: a reset code goes to a phone that has an account to reset, and to no other. The lookup and
    // the outbox row are the same work in both cases (and the limits are counted before it), so the
    // answer, the limits and the time do not tell which phones have an account; for an unknown phone
    // the row carries `skip` and no phone and no code, and the worker closes it without sending.
    const skip = body.purpose === "reset" && !(await this.canReset(phone));
    const code = sixDigitCode(CODE_LENGTH);
    const sent = await this.d.checks.send(phone, body.purpose, code);
    if (!sent.ok) throw this.tooMany(sent.retryAfterMs);
    // The SMS goes through the outbox; the worker sends it and then empties the payload.
    const payload = skip
      ? { kind: "code", purpose: body.purpose, skip: true }
      : { kind: "code", purpose: body.purpose, phone, code, locale: ctx.locale ?? "fr" };
    await this.d.db.withNoActor((tx) =>
      tx.execute(
        sql`insert into core.outbox (topic, payload) values (${SMS_TOPIC}, ${JSON.stringify(payload)}::jsonb)`,
      ),
    );
    return { expires_at: iso(sent.expiresAt), resend_at: iso(sent.resendAt) };
  }

  private async canReset(phone: string): Promise<boolean> {
    const row = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(sql`select core.can_reset_password(${phone}) as ok`),
      )
    ).rows[0] as { ok: boolean } | undefined;
    return row?.ok === true;
  }

  async verifyCode(
    body: { phone: string; purpose: Purpose; code: string },
    ctx: Ctx,
  ): Promise<{ phone_check_id: string; valid_until: string }> {
    const ip = await this.limit("verify-ip", ipKey(ctx.ip), LIMITS.codeVerifyPerIp);
    if (!ip.allowed) throw this.tooMany(ip.retryAfterMs);
    const r = await this.d.checks.verify(this.phoneOf(body.phone), body.purpose, body.code);
    if (r.ok) return { phone_check_id: r.checkId, valid_until: iso(r.validUntil) };
    throw codeRefused(r, "code");
  }

  private phoneOf(raw: string): string {
    const phone = normalizePhone(raw);
    if (!phone) throw new ApiError("VALIDATION_FAILED", [{ name: "phone", reason: "format" }]);
    return phone;
  }

  // ---- the e-mail of the account (ESP-01, R101, R103, #213) --------------------------------------

  /**
   * A code for the address the person wants on their account. It is bound to this person and this address. No account is looked up:
   * the answer is the same whether or not another one has the address.
   */
  async sendEmailCode(
    actor: Actor,
    body: { email: string },
    ctx: Ctx,
  ): Promise<{ expires_at: string; resend_at: string }> {
    const email = normalizeEmail(body.email);
    const undo: string[] = [];
    for (const [scope, subject, cfg] of [
      ["code-ip", ipKey(ctx.ip), LIMITS.codeSendPerIp],
      ["email-code-person", actor.userId, LIMITS.emailCodePerPerson],
      ["email-code-person-day", actor.userId, LIMITS.emailCodePerPersonDay],
      ["email-code-address", email, LIMITS.emailCodePerAddress],
    ] as const) {
      const hit = await this.limit(scope, subject, cfg);
      if (!hit.allowed) {
        for (const key of undo) await this.d.limiter.undo(key);
        throw this.tooMany(hit.retryAfterMs);
      }
      if (scope === "email-code-person-day" || scope === "email-code-address") undo.push(hit.key);
    }
    const code = sixDigitCode(CODE_LENGTH);
    const sent = await this.d.checks.send(email, "emailConfirm", code, actor.userId);
    if (!sent.ok) {
      // Only a code really sent counts against the address and the person's day: one person cannot use up the owner's sends with
      // refused ones, nor lose their day to early resends.
      for (const key of undo) await this.d.limiter.undo(key);
      throw this.tooMany(sent.retryAfterMs);
    }
    // The e-mail goes through the outbox, in the account's language (R904); the worker sends it and then empties the payload.
    await this.d.db.withActor(actor, async (tx) => {
      const account = (
        await tx.execute(sql`select locale from core.accounts where id = ${actor.userId}::uuid`)
      ).rows[0] as { locale: string } | undefined;
      const payload = {
        account_id: actor.userId,
        email,
        code,
        locale: account?.locale ?? "fr",
        expires_at: iso(sent.expiresAt),
      };
      await tx.execute(
        sql`insert into core.outbox (topic, payload) values (${EMAIL_CODE_TOPIC}, ${JSON.stringify(payload)}::jsonb)`,
      );
    });
    return { expires_at: iso(sent.expiresAt), resend_at: iso(sent.resendAt) };
  }

  /** The right code stores the e-mail as proved; an account that only typed it gives it up (`core.set_verified_email`). */
  async setEmail(actor: Actor, body: { email: string; code: string }, ctx: Ctx): Promise<Me> {
    const ip = await this.limit("verify-ip", ipKey(ctx.ip), LIMITS.codeVerifyPerIp);
    if (!ip.allowed) throw this.tooMany(ip.retryAfterMs);
    const email = normalizeEmail(body.email);
    const r = await this.d.checks.verify(email, "emailConfirm", body.code, actor.userId);
    if (!r.ok) throw codeRefused(r, "code");
    // The verify left a one-time proof in Redis; it is not needed (the change happens now), so it is burnt.
    await this.d.checks.consume(r.checkId, email, "emailConfirm", actor.userId);
    try {
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select core.set_verified_email(${email}, ${this.now().toISOString()}::timestamptz)`,
        ),
      );
    } catch (error) {
      if (pgCode(error) === "42501") throw new ApiError("ACCESS_DENIED");
      throw this.duplicate(error);
    }
    return this.me(actor);
  }

  // ---- sign-up (R101) ------------------------------------------------------------------------

  async signUp(body: components["schemas"]["SignUpRequest"], ctx: Ctx): Promise<SignedIn> {
    const ip = await this.limit("signup-ip", ipKey(ctx.ip), LIMITS.signUpPerIp);
    if (!ip.allowed) throw this.tooMany(ip.retryAfterMs);
    const phone = this.phoneOf(body.phone);
    // A refused password comes before the proof is spent: the person can fix it and retry.
    this.checkPassword(body.password, "password", { phone, email: body.email });
    // PRO-01, FIN-01: so is a wrong company field; a customer has none.
    const taxNumber = body.tax_number ?? null;
    const billingAddress = body.billing_address ?? null;
    if (body.kind !== "merchant") {
      const sent = { tax_number: taxNumber, billing_address: billingAddress };
      check(
        Object.entries(sent).flatMap(([name, value]) =>
          value === null ? [] : [{ name, reason: "invalid" }],
        ),
      );
    }
    check(identityErrors({ tax_number: taxNumber, billing_address: billingAddress }));
    // The check is used up first: a refused sign-up cannot be retried with the same proof.
    if (!(await this.d.checks.consume(body.phone_check_id, phone, "signUp"))) {
      throw new ApiError("RULE_REFUSED", [{ name: "phone_check_id", reason: "invalid" }]);
    }
    const hash = await this.d.passwords.hash(body.password);
    const role = body.kind === "merchant" ? "merchant" : "individual";
    // #181: the phone of a light account (made by a guest order) becomes this account, with its orders: the person has just
    // proved the phone again. Its old sessions end. A merchant sign-up never takes it (it would need a company): phoneTaken.
    if (role === "individual") {
      let claimed: string | null;
      try {
        claimed = (
          (
            await this.d.db.withNoActor((tx) =>
              tx.execute(
                sql`select core.claim_light_account(${phone}, ${body.name}, ${body.email ?? null}, ${hash}, ${body.locale}, ${this.now()}) as id`,
              ),
            )
          ).rows[0] as { id: string | null }
        ).id;
      } catch (error) {
        throw this.duplicate(error);
      }
      if (claimed) {
        await this.d.sessions.destroyAll(claimed);
        await this.audit(ctx, "account.claimLight", claimed, {});
        return this.open(claimed, role);
      }
    }
    let accountId: string;
    try {
      const rows = (
        await this.d.db.withNoActor((tx) =>
          tx.execute(
            sql`select new_account_id from core.create_account(${role}, ${body.name}, ${phone},
                ${body.email ?? null}, ${hash}, ${body.locale},
                ${body.kind === "merchant" ? body.name : null},
                ${oneLine(taxNumber)}, ${oneLine(billingAddress)})`,
          ),
        )
      ).rows as { new_account_id: string }[];
      accountId = rows[0]?.new_account_id as string;
    } catch (error) {
      throw this.duplicate(error);
    }
    // R105, GH-214: the phone is proved and the terms accepted, both stored.
    await this.d.db.withNoActor((tx) =>
      tx.execute(sql`select core.mark_signed_up(${accountId}::uuid, ${this.now()})`),
    );
    return this.open(accountId, role);
  }

  // ---- joining a company (SEC2, PRO-01, R101) ------------------------------------------------------

  /** What both routes check first: the limit, the proof (looked at, not spent), then that the phone has no account. */
  private async teamJoinPhone(
    body: { phone: string; phone_check_id: string },
    ctx: Ctx,
  ): Promise<string> {
    const ip = await this.limit("team-join-ip", ipKey(ctx.ip), LIMITS.teamJoinPerIp);
    if (!ip.allowed) throw this.tooMany(ip.retryAfterMs);
    const phone = this.phoneOf(body.phone);
    if (!(await this.d.checks.peek(body.phone_check_id, phone, "teamJoin")))
      throw new ApiError("RULE_REFUSED", [{ name: "phone_check_id", reason: "invalid" }]);
    const taken = await this.d.db.withNoActor((tx) =>
      tx.execute(sql`select 1 from core.login_account(${phone}, null)`),
    );
    if (taken.rows.length > 0)
      throw new ApiError("RULE_REFUSED", [{ name: "phone", reason: "phoneTaken" }]);
    return phone;
  }

  private async liveTeamInvitations(phone: string): Promise<TeamInvitation[]> {
    const rows = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`select id, company_name, role, expires_at
                from core.phone_team_invitations(${phone}, ${this.now().toISOString()}::timestamptz)`,
        ),
      )
    ).rows as (Omit<TeamInvitation, "expires_at"> & { expires_at: string | Date })[];
    return rows.map((r) => ({ ...r, expires_at: new Date(r.expires_at).toISOString() }));
  }

  async openTeamInvitations(
    body: components["schemas"]["TeamInvitationsOpen"],
    ctx: Ctx,
  ): Promise<TeamInvitation[]> {
    return this.liveTeamInvitations(await this.teamJoinPhone(body, ctx));
  }

  /**
   * The person's own yes: only here is the account made, in the company and with the role of the invitation. The password is compared with
   * the e-mail of the invitation once the account carries it, in the same transaction (SEC4): a refusal leaves no account. The proof lives in
   * Redis, so it is spent after the commit (RV-22): whatever refuses the write, it still serves.
   */
  async acceptTeamInvitation(
    body: components["schemas"]["TeamInvitationAccept"],
    ctx: Ctx,
  ): Promise<SignedIn> {
    this.checkPassword(body.password, "password", { phone: this.phoneOf(body.phone) });
    const phone = await this.teamJoinPhone(body, ctx);
    const live = await this.liveTeamInvitations(phone);
    if (!live.some((i) => i.id === body.invitation_id)) throw new ApiError("NOT_FOUND");
    const hash = await this.d.passwords.hash(body.password);
    let accountId: string | null;
    try {
      accountId = await this.d.db.withNoActor(async (tx) => {
        const { id } = (
          await tx.execute(
            sql`select core.accept_team_invitation(${body.invitation_id}::uuid, ${phone}, ${hash}, ${body.locale},
                  ${this.now().toISOString()}::timestamptz) as id`,
          )
        ).rows[0] as { id: string | null };
        if (!id) return null;
        const { email } = (
          await tx.execute(sql`select email from core.login_account(${phone}, null)`)
        ).rows[0] as { email: string | null };
        this.checkPassword(body.password, "password", { email });
        return id;
      });
    } catch (error) {
      throw this.duplicate(error);
    }
    // canceled between the read and the write
    if (!accountId) throw new ApiError("NOT_FOUND");
    // Its answer changes nothing: the phone was proved above, and one phone makes one account (R101), so a second use finds it taken.
    await this.d.checks.consume(body.phone_check_id, phone, "teamJoin");
    await this.audit(ctx, "team.member_joined", accountId);
    return this.open(accountId, "merchant");
  }

  // ---- the client app's sign-in (APP-01) ---------------------------------------------------------

  /**
   * The phone proof (purpose `appSignIn`) is the only credential. As the Google sign-up: the proof is looked at, then an account that
   * may not use the app is refused (so nothing is said about an account without a proof, and the refusal costs no new SMS), then the
   * proof is spent, once, then one definer signs the account in or makes a light one (0158).
   */
  async appSignIn(
    body: components["schemas"]["AppSignInRequest"],
    ctx: Ctx,
  ): Promise<components["schemas"]["AppSignedIn"]> {
    const byIp = await this.limit("app-signin-ip", ipKey(ctx.ip), LIMITS.signInPerIp);
    if (!byIp.allowed) throw this.tooMany(byIp.retryAfterMs);
    const phone = this.phoneOf(body.phone);
    const invalid = () =>
      new ApiError("RULE_REFUSED", [{ name: "phone_check_id", reason: "invalid" }]);
    const notCustomer = () =>
      new ApiError("RULE_REFUSED", [{ name: "phone", reason: "notCustomer" }]);
    if (!(await this.d.checks.peek(body.phone_check_id, phone, "appSignIn"))) throw invalid();
    const found = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(sql`select role, status from core.login_account(${phone}, null)`),
      )
    ).rows[0] as { role: Role; status: string } | undefined;
    if (found && (found.role !== "individual" || found.status !== "active")) throw notCustomer();
    if (!(await this.d.checks.consume(body.phone_check_id, phone, "appSignIn"))) throw invalid();
    const account = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`select id, state from core.app_customer_account(${phone}, ${body.locale}, ${this.now().toISOString()}::timestamptz)`,
        ),
      )
    ).rows[0] as { id: string | null; state: "ok" | "created" | "notCustomer" };
    if (account.state === "notCustomer" || !account.id) throw notCustomer();
    const { actor, validFrom } = await this.actorOf(account.id, "phone");
    const token = await this.d.sessions.create(account.id, false, validFrom, { bearer: true });
    await this.d.limiter.undo(byIp.key);
    await this.audit(
      ctx,
      account.state === "created" ? "account.app.created" : "signin.app",
      account.id,
    );
    return { session_token: token, me: await this.me(actor) };
  }

  // ---- Google sign-in (R103, T07, GH-212) ------------------------------------------------------

  /**
   * The order of the plan (#212 v2): the per-IP limit, the token (401, or 503 when Google's keys cannot be read), then the account the
   * identity points to. A known `sub` signs in; a known e-mail joins after the SMS code to its phone; a new person needs the terms, a
   * phone check of `phone` (googlePhone) and a free phone. Staff and drivers are refused (403), a closed account is 401. Every refusal
   * comes before any write; the phone check is looked at first (peek), then the taken phone, and spent only just before the create.
   */
  async googleSignIn(
    body: components["schemas"]["GoogleSignInRequest"],
    ctx: Ctx,
  ): Promise<SignedIn> {
    const byIp = await this.limit("google-ip", ipKey(ctx.ip), LIMITS.signInPerIp);
    if (!byIp.allowed) throw this.tooMany(byIp.retryAfterMs);
    if (!this.d.google) throw new ApiError("PROVIDER_UNAVAILABLE");
    let who: GoogleIdentity;
    try {
      who = await this.d.google.verify(body.credential);
    } catch (error) {
      if (error instanceof GoogleUnavailable) throw new ApiError("PROVIDER_UNAVAILABLE");
      if (error instanceof GoogleTokenInvalid) throw this.badGoogleToken();
      throw error;
    }
    // SEC4: a token that opened a session is a bad token from then on, before anything is looked up or sent.
    const token = this.googleTokenKey(body.credential);
    if ((await this.d.limiter.peek(token)).count > 0) throw this.badGoogleToken();
    const spend = () => this.spendGoogleToken(token, who.expiresAt);
    const row = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`select id, role, status, phone_e164, locale, google_sub, matched from core.google_account(${who.sub}, ${who.email})`,
        ),
      )
    ).rows[0] as
      | {
          id: string;
          role: Role;
          status: string;
          phone_e164: string | null;
          locale: string;
          google_sub: string | null;
          matched: "sub" | "email";
        }
      | undefined;

    if (row) {
      // R103: the cahier lists Particulier and Commerçant only; staff and drivers sign in elsewhere.
      if (row.role !== "individual" && row.role !== "merchant") throw new ApiError("ACCESS_DENIED");
      // Defence only: a closed customer or merchant has no e-mail nor Google identity left (R105); a closed staff account keeps its
      // e-mail (ADM5) and was refused just above.
      if (row.status !== "active") throw new ApiError("AUTH_REQUIRED");
      // MER6 (PRO-01): a removed member is refused here, before a code is sent or an identity joined.
      if (row.role === "merchant") await this.actorOf(row.id);
      // The e-mail's account is already joined to another Google identity: refused before any SMS (review B1). A join does not
      // replace an identity; whether it should is a question for the supervisor (#212).
      if (row.matched === "email" && row.google_sub !== null)
        throw new ApiError("RULE_REFUSED", [{ name: "credential", reason: "otherGoogleAccount" }]);
      if (row.matched === "email") await this.joinGoogle(row, who, body.link_code ?? null, spend);
      else await spend();
      await this.d.limiter.undo(byIp.key);
      await this.audit(
        ctx,
        row.matched === "email" ? "account.google.joined" : "signin.google",
        row.id,
      );
      if (ctx.previousSession) await this.d.sessions.destroy(ctx.previousSession);
      return this.open(row.id, row.role);
    }

    // A new person (R103): phone first (Ala, 13 Dec), the terms (Helmi, 13 Dec), always an individual account (#189).
    if (!body.phone_check_id)
      throw new ApiError("RULE_REFUSED", [{ name: "phone_check_id", reason: "phoneRequired" }]);
    if (!body.phone)
      throw new ApiError("VALIDATION_FAILED", [{ name: "phone", reason: "required" }]);
    const phone = this.phoneOf(body.phone);
    if (body.terms_accepted !== true)
      throw new ApiError("RULE_REFUSED", [{ name: "terms_accepted", reason: "termsRequired" }]);
    // Peek, then refuse, then spend (RV-22 and review B1). The proof is looked at first, without spending it, so the answer for a
    // taken phone is never given to a caller who does not hold a proof of that phone (no phone lookup); the taken phone is refused
    // while the proof is still unspent; the proof is spent just before the create.
    if (!(await this.d.checks.peek(body.phone_check_id, phone, "googlePhone")))
      throw new ApiError("RULE_REFUSED", [{ name: "phone_check_id", reason: "invalid" }]);
    const taken = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(sql`select 1 from core.login_account(${phone}, null)`),
      )
    ).rows.length;
    // R101, #181: the phone of a light account (made by a guest order) is not taken: the person has just proved it by SMS, so the
    // account becomes theirs, with its orders. Any other account on the phone (full, merchant, staff, driver) stays phoneTaken.
    const light =
      taken > 0 &&
      (
        (
          await this.d.db.withNoActor((tx) =>
            tx.execute(sql`select state from core.order_phone_account(${phone})`),
          )
        ).rows[0] as { state: string } | undefined
      )?.state === "light";
    if (taken > 0 && !light)
      throw new ApiError("RULE_REFUSED", [{ name: "phone", reason: "phoneTaken" }]);
    await spend();
    // A lost race on the proof (two calls with the same id) is still `invalid` for the one that loses.
    if (!(await this.d.checks.consume(body.phone_check_id, phone, "googlePhone")))
      throw new ApiError("RULE_REFUSED", [{ name: "phone_check_id", reason: "invalid" }]);
    const locale = body.locale ?? ctx.locale ?? "fr";
    const at = this.now().toISOString();
    let accountId: string | null;
    let claimed = false;
    try {
      if (light) {
        accountId = (
          (
            await this.d.db.withNoActor((tx) =>
              tx.execute(
                sql`select core.claim_light_account_google(${phone}, ${who.name}, ${who.email}, ${who.sub}, ${locale},
                    ${at}::timestamptz) as id`,
              ),
            )
          ).rows[0] as { id: string | null }
        ).id;
        claimed = accountId !== null;
        // The light account was claimed by someone else between the read and the write: the phone is taken now.
        if (!claimed) throw new ApiError("RULE_REFUSED", [{ name: "phone", reason: "phoneTaken" }]);
      } else {
        accountId = (
          (
            await this.d.db.withNoActor((tx) =>
              tx.execute(
                sql`select core.create_google_account(${who.name}, ${phone}, ${who.email}, ${who.sub}, ${locale},
                    ${at}::timestamptz) as id`,
              ),
            )
          ).rows[0] as { id: string }
        ).id;
      }
    } catch (error) {
      throw this.duplicate(error);
    }
    if (claimed && accountId) await this.d.sessions.destroyAll(accountId);
    await this.d.limiter.undo(byIp.key);
    await this.audit(
      ctx,
      claimed ? "account.google.claimed" : "account.google.created",
      accountId as string,
    );
    if (ctx.previousSession) await this.d.sessions.destroy(ctx.previousSession);
    return this.open(accountId as string, "individual");
  }

  private badGoogleToken(): ApiError {
    return new ApiError("AUTH_REQUIRED", [{ name: "credential", reason: "invalidCredentials" }]);
  }

  /** What Google signed, without the signature: the same token with its signature written another way is the same token. */
  private googleTokenKey(credential: string): string {
    return this.limitKey("google-token", credential.split(".").slice(0, 2).join("."));
  }

  /**
   * SEC4 (R103): a token opens one session. The mark is kept in Redis until the token expires. Set after the last refusal, so the calls
   * that ask for the phone, the terms or the join code can use the same token.
   */
  private async spendGoogleToken(key: string, expiresAt: number): Promise<void> {
    const ttl = Math.max(1000, expiresAt - this.now().getTime());
    if (!(await this.d.limiter.hit(key, 1, ttl)).allowed) throw this.badGoogleToken();
  }

  /**
   * R103: a known e-mail joins its account after a code sent by SMS to the phone stored on that account (purpose `googleLink`, kept
   * in Redis as an HMAC like every code). Without `link_code` the code is sent and the answer is 422 `linkCodeRequired`.
   */
  private async joinGoogle(
    row: { id: string; phone_e164: string | null; locale: string },
    who: { sub: string; email: string },
    linkCode: string | null,
    spend: () => Promise<void>,
  ): Promise<void> {
    // R101: every active customer account has a phone; none here is a broken row, not a user error.
    if (!row.phone_e164) throw new Error("google join: the account has no phone");
    if (linkCode === null) {
      const code = sixDigitCode(CODE_LENGTH);
      const sent = await this.d.checks.send(
        row.phone_e164,
        "googleLink",
        code,
        this.linkScope(who.sub),
      );
      if (!sent.ok) throw this.tooMany(sent.retryAfterMs);
      const payload = {
        kind: "code",
        purpose: "googleLink",
        phone: row.phone_e164,
        code,
        locale: row.locale,
      };
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`insert into core.outbox (topic, payload) values (${SMS_TOPIC}, ${JSON.stringify(payload)}::jsonb)`,
        ),
      );
      throw new ApiError("RULE_REFUSED", [{ name: "credential", reason: "linkCodeRequired" }]);
    }
    const r = await this.d.checks.verify(
      row.phone_e164,
      "googleLink",
      linkCode,
      this.linkScope(who.sub),
    );
    if (!r.ok) throw codeRefused(r, "link_code");
    // The verify left a one-time proof in Redis; it is not needed (the join happens now), so it is burnt.
    await this.d.checks.consume(r.checkId, row.phone_e164, "googleLink", this.linkScope(who.sub));
    await spend();
    try {
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`select core.link_google(${row.id}::uuid, ${row.phone_e164}, ${who.sub}, ${who.email}, ${this.now().toISOString()}::timestamptz)`,
        ),
      );
    } catch (error) {
      // A join raced with another one (the row changed after the read): the account is no longer free to join.
      const code =
        (error as { code?: string; cause?: { code?: string } }).cause?.code ??
        (error as { code?: string }).code;
      if (code === "23514")
        throw new ApiError("RULE_REFUSED", [{ name: "credential", reason: "otherGoogleAccount" }]);
      throw this.duplicate(error);
    }
  }

  /** The join code is bound to the Google identity that asked for it (review S2): a code sent for one `sub` joins no other. */
  private linkScope(sub: string): string {
    return this.d.keys.mac("google-link", sub);
  }

  /** R101: a taken phone or e-mail is a refusal of the rule, with the field that is taken. */
  private duplicate(error: unknown): unknown {
    const e = error as {
      code?: string;
      cause?: { code?: string; constraint?: string; detail?: string };
    };
    const code = e.cause?.code ?? e.code;
    if (code !== "23505") return error;
    const where = `${e.cause?.constraint ?? ""} ${e.cause?.detail ?? ""}`;
    // GH-212 (review N1): the same Google identity created or joined twice at once: it belongs to another account now.
    if (/google_sub/i.test(where))
      return new ApiError("RULE_REFUSED", [{ name: "credential", reason: "otherGoogleAccount" }]);
    const email = /email/i.test(where);
    return new ApiError("RULE_REFUSED", [
      { name: email ? "email" : "phone", reason: email ? "emailTaken" : "phoneTaken" },
    ]);
  }

  /** SEC4: the rule of a new password (packages/domain), the one the forms show. */
  private checkPassword(
    password: string,
    name: string,
    own: Parameters<typeof passwordProblem>[1],
  ): void {
    const reason = passwordProblem(password, own);
    if (reason) throw new ApiError("RULE_REFUSED", [{ name, reason }]);
  }

  // ---- sign-in -------------------------------------------------------------------------------

  /** What was typed, as a phone or an e-mail. */
  private identify(raw: string): { subject: string; isEmail: boolean; phone: string | null } {
    const identifier = raw.trim();
    const isEmail = identifier.includes("@");
    const phone = isEmail ? null : normalizePhone(identifier);
    return { subject: isEmail ? identifier.toLowerCase() : (phone ?? identifier), isEmail, phone };
  }

  /** One audit row per window and subject, not one per refused call (a flood would fill the table). */
  private async auditLimited(
    ctx: Ctx,
    scope: "ip" | "identifier" | "day",
    subject: string,
    windowMs: number,
  ): Promise<void> {
    const first = await this.limit(`audit-${scope}`, subject, { limit: 1, windowMs });
    if (first.allowed) await this.audit(ctx, "signin.limited", null, { scope });
  }

  /**
   * SEC4 (R101): counts one try on the password of an account, BEFORE anything is compared: 5 from one address, then 20 a day from all of
   * them. `subject` is the account (`accountSubject`), so its phone and its e-mail share the tries, or the identifier as typed when it has
   * no account: the limits and the answers do not tell which exist. A try refused by the first limit does not count in the second, so one
   * address cannot use up the day of an account. `audited` false: the caller holds a transaction, and the audit needs a connection.
   */
  private async countTry(subject: string, ctx: Ctx, audited = true): Promise<Try> {
    const cfg = LIMITS.signInPerAccountAddress;
    const at = `${subject}|${ipKey(ctx.ip)}`;
    const address = await this.limit("login-address", at, cfg);
    if (!address.allowed) {
      if (audited) await this.auditLimited(ctx, "identifier", at, cfg.windowMs);
      throw this.tooMany(address.retryAfterMs);
    }
    const day = await this.limit("login-day", subject, LIMITS.signInPerAccountDay);
    if (!day.allowed) {
      await this.d.limiter.undo(address.key);
      if (audited)
        await this.auditLimited(ctx, "day", subject, LIMITS.signInPerAccountDay.windowMs);
      throw this.tooMany(day.retryAfterMs);
    }
    return { address, day };
  }

  /** The 5th wrong one closes the address for the whole time, counted from it and not from the first. */
  private async tryFailed(t: Try): Promise<void> {
    const { limit, windowMs } = LIMITS.signInPerAccountAddress;
    if (t.address.count >= limit) await this.d.limiter.restart(t.address.key, windowMs);
  }

  /** A right password is no wrong try. The day's wrong ones stay: only a reset clears them. */
  private async tryPassed(t: Try): Promise<void> {
    await this.d.limiter.reset(t.address.key);
    await this.d.limiter.undo(t.day.key);
  }

  /** A password reset moves `valid_from`, so it starts both counts again, from every address. */
  private accountSubject(row: { id: string; valid_from: string }): string {
    return `account|${row.id}|${row.valid_from}`;
  }

  /**
   * T60: the limits of the back-office sign-in, per identifier and per IP. Counted BEFORE anything is compared, and for an identifier that
   * has no account as well as for one that has: the limit and the answer do not tell which exist.
   */
  private async throttle(
    body: { identifier: string },
    ctx: Ctx,
  ): Promise<{
    subject: string;
    isEmail: boolean;
    phone: string | null;
    byId: { key: string };
    byIp: { key: string };
  }> {
    const { subject, isEmail, phone } = this.identify(body.identifier);
    const byId = await this.limit("login-id", subject, LIMITS.signInPerIdentifier);
    const byIp = await this.limit("login-ip", ipKey(ctx.ip), LIMITS.signInPerIp);
    if (!byId.allowed || !byIp.allowed) {
      const { windowMs } = LIMITS.signInPerIdentifier;
      if (byId.allowed) await this.auditLimited(ctx, "ip", ipKey(ctx.ip), windowMs);
      else await this.auditLimited(ctx, "identifier", subject, windowMs);
      throw this.tooMany(
        Math.max(byId.allowed ? 0 : byId.retryAfterMs, byIp.allowed ? 0 : byIp.retryAfterMs),
      );
    }
    return { subject, isEmail, phone, byId, byIp };
  }

  private async loginRow(t: {
    subject: string;
    isEmail: boolean;
    phone: string | null;
  }): Promise<LoginRow | undefined> {
    if (!t.isEmail && !t.phone) return undefined;
    // Postgres refuses a NUL character in text (22021, a 500): no account can have one, so it is an unknown identifier.
    if (t.subject.includes("\u0000")) return undefined;
    return (
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`select id, role, password_hash, locale, status, company_id, valid_from, email
                from core.login_account(${t.isEmail ? null : t.phone}, ${t.isEmail ? t.subject : null})`,
        ),
      )
    ).rows[0] as LoginRow | undefined;
  }

  async signIn(body: { identifier: string; password: string }, ctx: Ctx): Promise<SignedIn> {
    const byIp = await this.limit("login-ip", ipKey(ctx.ip), LIMITS.signInPerIp);
    if (!byIp.allowed) {
      await this.auditLimited(ctx, "ip", ipKey(ctx.ip), LIMITS.signInPerIp.windowMs);
      throw this.tooMany(byIp.retryAfterMs);
    }
    const typed = this.identify(body.identifier);
    const row = await this.loginRow(typed);
    const counted = await this.countTry(
      row ? this.accountSubject(row) : `none|${typed.subject}`,
      ctx,
    );
    // T60: a staff account never signs in here, whatever its password: it uses POST /v1/staff/sessions, with a second factor.
    const usable =
      row !== undefined &&
      row.password_hash !== null &&
      row.status === "active" &&
      !STAFF_ROLES.has(row.role) &&
      toActor(row.id, row.role, row.company_id) !== null;
    // The same work for every refusal, so the time does not tell either.
    const ok =
      usable && row?.password_hash
        ? await this.d.passwords.verify(row.password_hash, body.password)
        : await this.d.passwords.verifyDummy(body.password);
    if (!ok || !row?.password_hash) {
      await this.tryFailed(counted);
      throw new ApiError("AUTH_REQUIRED", [{ name: "identifier", reason: "invalidCredentials" }]);
    }

    await this.tryPassed(counted);
    await this.d.limiter.undo(byIp.key);
    if (this.d.passwords.needsRehash(row.password_hash)) {
      const fresh = await this.d.passwords.hash(body.password);
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`select core.rehash_password(${row.id}::uuid, ${row.password_hash}, ${fresh})`,
        ),
      );
    }
    // The session of the cookie the browser sent is closed: signing in again does not leave it open.
    if (ctx.previousSession) await this.d.sessions.destroy(ctx.previousSession);
    // MER6: removed while the password was checked: the same refusal as above, by the same field.
    return this.open(row.id, row.role, row.valid_from, "identifier");
  }

  /**
   * T60, cahier p.54: the back-office sign-in, with a second factor (TOTP). The password is checked with the same work as the customer
   * route; then the role (a customer, a merchant or a driver is the same 401), then the code over the window of steps, then the
   * compare-and-set that makes a code usable once. Every refusal is the SAME 401 `invalidCredentials`; the audit keeps the reason
   * (never the identifier, the code or the secret). The staff session lasts 12 h and does not slide (sessions.ts).
   */
  async staffSignIn(
    body: { identifier: string; password: string; code: string },
    ctx: Ctx,
  ): Promise<SignedIn> {
    const t = await this.throttle(body, ctx);
    const { byId, byIp } = t;
    const row = await this.loginRow(t);
    // T60: each staff.signin* event says which door was used, when Caddy named one.
    const via: Record<string, string> = ctx.door ? { door: ctx.door } : {};
    const staff =
      row !== undefined &&
      row.password_hash !== null &&
      row.status === "active" &&
      BACKOFFICE_ROLES.has(row.role);
    const passwordOk =
      staff && row?.password_hash
        ? await this.d.passwords.verify(row.password_hash, body.password)
        : await this.d.passwords.verifyDummy(body.password);

    // The secret and the code are always worked on, for a real account or not, so the time does not tell which refusal it was.
    // One call, whatever the refusal: it also says whether the account is locked (B1).
    const found = await this.d.db.withNoActor(async (tx) => {
      const r = await tx.execute(
        sql`select secret_enc, locked from core.staff_totp_secret(${staff && row ? row.id : NO_ACCOUNT}::uuid)`,
      );
      return r.rows[0] as { secret_enc: Buffer; locked: boolean } | undefined;
    });
    const stored = found?.secret_enc ?? null;
    const locked = found?.locked === true;
    let secret: Buffer | null = null;
    let unreadable = false;
    if (stored && staff && row) {
      try {
        secret = decryptSecret(Buffer.from(stored), this.d.totpKey, row.id);
      } catch {
        unreadable = true; // the key changed or the bytes were altered: nobody signs in, and the audit says why
      }
    }
    const nowMs = this.now().getTime();
    const step = verifyTotp(secret ?? DUMMY_SECRET, body.code, nowMs);
    const codeOk = secret !== null && step !== null;

    // The step is spent only when the password was right too, so a wrong password cannot burn a good code. A locked account
    // spends nothing (the definer refuses it as well).
    let fresh = false;
    if (passwordOk && codeOk && !locked && row && step !== null) {
      fresh = (
        (
          await this.d.db.withNoActor((tx) =>
            tx.execute(sql`select core.staff_totp_use(${row.id}::uuid, ${step}::bigint) as ok`),
          )
        ).rows[0] as { ok: boolean }
      ).ok;
    }

    if (!(passwordOk && codeOk && fresh) || !row) {
      const reason = !staff
        ? "account"
        : !passwordOk
          ? "password"
          : stored === null
            ? "no_enrolment"
            : locked
              ? "locked"
              : unreadable
                ? "secret"
                : !codeOk
                  ? "code"
                  : "replay";
      // B1: a wrong code after the RIGHT password, of an enrolled and not yet locked account, counts against that account (not
      // against the identifier text, which has two spellings). At the limit the account is locked until an admin resets it.
      // S5: the call is made on EVERY refusal, once, so a right password does not cost one more round trip than a wrong one; every
      // refusal but "code" names NO_ACCOUNT, which matches no row (it counts nothing and writes nothing).
      const counted = reason === "code" && row ? row.id : NO_ACCOUNT;
      const nowLocked = (
        (
          await this.d.db.withNoActor((tx) =>
            tx.execute(
              sql`select core.staff_totp_failed(${counted}::uuid, ${PROVISIONAL.staffCodeFailuresBeforeLock}::integer) as locked`,
            ),
          )
        ).rows[0] as { locked: boolean }
      ).locked;
      if (nowLocked && row)
        await this.audit(ctx, "staff.signin.locked", row.id, {
          after: PROVISIONAL.staffCodeFailuresBeforeLock,
          ...via,
        });
      await this.audit(ctx, "staff.signin.refused", staff && row ? row.id : null, {
        reason,
        step: totpStep(nowMs),
        ...via,
      });
      throw new ApiError("AUTH_REQUIRED", [{ name: "identifier", reason: "invalidCredentials" }]);
    }

    await this.d.limiter.reset(byId.key);
    await this.d.limiter.undo(byIp.key);
    if (row.password_hash && this.d.passwords.needsRehash(row.password_hash)) {
      const hash = row.password_hash;
      const fresh2 = await this.d.passwords.hash(body.password);
      await this.d.db.withNoActor((tx) =>
        tx.execute(sql`select core.rehash_password(${row.id}::uuid, ${hash}, ${fresh2})`),
      );
    }
    if (ctx.previousSession) await this.d.sessions.destroy(ctx.previousSession);
    // M1: the audit first. If it fails, no session exists yet (a session without its audit row would live 12 h).
    // R805: the password and the code are right, so the entry names the person. A refusal proves nobody: it keeps no actor.
    await this.audit(
      ctx,
      "staff.signin",
      row.id,
      { role: row.role, ...via },
      { userId: row.id, accountId: row.id, role: row.role },
    );
    // ADM5 (screen A31): the last back-office sign-in.
    await this.d.db.withNoActor((tx) =>
      tx.execute(
        sql`select core.staff_signed_in(${row.id}::uuid, ${this.now().toISOString()}::timestamptz)`,
      ),
    );
    return this.open(row.id, row.role, row.valid_from);
  }

  /** A fresh session id every time (no fixation), and the profile that goes with it. */
  private async open(
    accountId: string,
    role: Role,
    validFrom?: string,
    /** The field a refusal names (MER6): what the person signed in with. */
    field = "credential",
  ): Promise<SignedIn> {
    const staff = STAFF_ROLES.has(role);
    const { actor, validFrom: current } = await this.actorOf(accountId, field);
    // Sign-in passes the value read with the hash; a new account has no earlier read, so it takes the current one.
    const sessionId = await this.d.sessions.create(accountId, staff, validFrom ?? current);
    return { me: await this.me(actor), sessionId, staff };
  }

  private async actorOf(
    accountId: string,
    field = "credential",
  ): Promise<{ actor: Actor; validFrom: string }> {
    const row = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`select role, company_id, valid_from from core.session_account(${accountId}::uuid)`,
        ),
      )
    ).rows[0] as { role: Role; company_id: string | null; valid_from: string } | undefined;
    const actor = row ? toActor(accountId, row.role, row.company_id) : null;
    // MER6: a merchant removed from their company has none left (a Google sign-in still finds the account).
    if (row?.role === "merchant" && !actor)
      throw new ApiError("AUTH_REQUIRED", [{ name: field, reason: "invalidCredentials" }]);
    if (!actor || !row) throw new ApiError("INTERNAL_ERROR");
    return { actor, validFrom: row.valid_from };
  }

  async signOut(sessionId: string): Promise<void> {
    await this.d.sessions.destroy(sessionId);
  }

  // ---- reset (R102) --------------------------------------------------------------------------

  async resetPassword(
    body: { phone: string; phone_check_id: string; new_password: string },
    ctx: Ctx,
  ): Promise<void> {
    const ip = await this.limit("reset-ip", ipKey(ctx.ip), LIMITS.resetPerIp);
    if (!ip.allowed) throw this.tooMany(ip.retryAfterMs);
    const phone = this.phoneOf(body.phone);
    // A refused password comes before the proof is spent: the person can fix it and retry.
    this.checkPassword(body.new_password, "new_password", { phone });
    // The account's e-mail is compared for the holder of the proof only: the answer would tell that the phone has an account.
    if (await this.d.checks.peek(body.phone_check_id, phone, "reset")) {
      const account = await this.loginRow({ subject: phone, isEmail: false, phone });
      this.checkPassword(body.new_password, "new_password", { email: account?.email });
    }
    if (!(await this.d.checks.consume(body.phone_check_id, phone, "reset"))) {
      throw new ApiError("RULE_REFUSED", [{ name: "phone_check_id", reason: "invalid" }]);
    }
    // Hashed whether or not the phone has an account: the same answer and the same time.
    const hash = await this.d.passwords.hash(body.new_password);
    const id = (
      (
        await this.d.db.withNoActor((tx) =>
          tx.execute(sql`select core.set_password(${phone}, ${hash}, ${this.now()}) as id`),
        )
      ).rows[0] as { id: string | null } | undefined
    )?.id;
    if (id) {
      const closed = await this.d.sessions.destroyAll(id);
      // The reset code just proved the phone: an invited person (MER6) has no other proof of it.
      await this.d.db.withNoActor((tx) =>
        tx.execute(sql`select core.mark_phone_verified(${id}::uuid, ${this.now()})`),
      );
      await this.audit(ctx, "password.reset", id, { sessions_closed: closed });
    }
  }

  // ---- closing the account (ESP-02, R105, SEC4) ------------------------------------------------

  /** PROVISIONAL, security pass 31 Dec 2026, cahier silent: closing asks for the password, or for an SMS code when the account has none. */
  private async ownSignIn(
    actor: Actor,
  ): Promise<{ phone: string; subject: string; hash: string | null; locale: string }> {
    const row = (
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select a.phone_e164, l.id, l.password_hash, l.valid_from, l.locale
                from core.accounts a cross join lateral core.login_account(a.phone_e164, null) l
               where a.id = ${actor.userId}::uuid and a.status = 'active' and a.phone_e164 is not null`,
        ),
      )
    ).rows[0] as (LoginRow & { phone_e164: string }) | undefined;
    if (!row) throw new ApiError("AUTH_REQUIRED");
    const { phone_e164: phone, password_hash: hash, locale } = row;
    return { phone, subject: this.accountSubject(row), hash, locale };
  }

  async sendClosingCode(
    actor: Actor,
    ctx: Ctx,
  ): Promise<{ expires_at: string; resend_at: string }> {
    const ip = await this.limit("code-ip", ipKey(ctx.ip), LIMITS.codeSendPerIp);
    if (!ip.allowed) throw this.tooMany(ip.retryAfterMs);
    const own = await this.ownSignIn(actor);
    if (own.hash !== null)
      throw new ApiError("RULE_REFUSED", [{ name: "password", reason: "required" }]);
    const code = sixDigitCode(CODE_LENGTH);
    const sent = await this.d.checks.send(own.phone, "accountClose", code, actor.userId);
    if (!sent.ok) throw this.tooMany(sent.retryAfterMs);
    const payload = {
      kind: "code",
      purpose: "accountClose",
      phone: own.phone,
      code,
      locale: own.locale,
    };
    await this.d.db.withNoActor((tx) =>
      tx.execute(
        sql`insert into core.outbox (topic, payload) values (${SMS_TOPIC}, ${JSON.stringify(payload)}::jsonb)`,
      ),
    );
    return { expires_at: iso(sent.expiresAt), resend_at: iso(sent.resendAt) };
  }

  /**
   * The check that `MeService.closeMe` runs last, inside the transaction of the close (RV-22): a close that something else holds back uses
   * up neither a try nor a code. So it reads the account now, and the check itself takes no database connection. A second run (the
   * transaction is run again after a deadlock) gives the first answer. A wrong password counts with those of the sign-in; the SMS code has
   * its own limits only, so a password sign-in that is closed does not hold back an account that has no password.
   * The code lives in Redis and is spent by the check itself, just before the commit: spent after it, one code could close twice, and a
   * commit that fails here (the database is lost) costs a new code, nothing else.
   */
  async closingProof(
    actor: Actor,
    body: components["schemas"]["AccountClosing"],
    ctx: Ctx,
  ): Promise<() => Promise<void>> {
    const own = await this.ownSignIn(actor);
    const wanted = own.hash === null ? "phone_code" : "password";
    const given = body[wanted];
    if (given === undefined)
      throw new ApiError("RULE_REFUSED", [{ name: wanted, reason: "required" }]);
    const check = async () => {
      if (own.hash !== null) {
        const counted = await this.countTry(own.subject, ctx, false);
        if (!(await this.d.passwords.verify(own.hash, given))) {
          await this.tryFailed(counted);
          throw new ApiError("RULE_REFUSED", [{ name: "password", reason: "wrong" }]);
        }
        return this.tryPassed(counted);
      }
      const r = await this.d.checks.verify(own.phone, "accountClose", given, actor.userId);
      if (!r.ok) throw codeRefused(r, "phone_code");
      // The verify left a one-time proof in Redis; it is not needed (the close happens now), so it is burnt.
      await this.d.checks.consume(r.checkId, own.phone, "accountClose", actor.userId);
    };
    let done: Promise<void> | undefined;
    return () => (done ??= check());
  }

  // ---- the profile (ESP-02, R902) ------------------------------------------------------------

  async me(actor: Actor, tx?: Tx): Promise<Me> {
    const read = (t: Tx) =>
      t.execute(
        sql`select a.kind, a.role, a.full_name, a.phone_e164, a.phone_verified_at, a.email, a.email_verified_at,
                   (a.google_sub is not null) as google, core.has_password() as password_set, a.locale,
                   a.notify_sms, a.notify_email, a.notify_offers, m.role as member_role,
                   -- BO-10: a merchant's company is what staff suspend, never the member's own row. Never the reason.
                   case a.kind when 'merchant' then c.suspended_at is not null
                               when 'customer' then a.suspended_at is not null
                               else false end as suspended,
                   -- R104: the approved contract (at most one per company) of an active company, as in core.credit_balance; the RLS shows the own company's only.
                   c.status = 'active' and exists (select 1 from core.contracts k where k.company_id = c.id and k.status = 'approved') as contract_approved
              from core.accounts a
              left join core.company_members m
                     on m.account_id = a.id and m.company_id = ${actor.role === "merchant" ? actor.accountId : null}::uuid
              left join core.companies c on c.id = m.company_id
             where a.id = ${actor.userId}::uuid`,
      );
    const r = (await (tx ? read(tx) : this.d.db.withActor(actor, read))).rows[0] as
      | {
          kind: Me["kind"];
          role: string;
          full_name: string | null;
          phone_e164: string | null;
          phone_verified_at: Date | null;
          email: string | null;
          email_verified_at: Date | null;
          google: boolean;
          password_set: boolean;
          locale: Me["locale"];
          notify_sms: boolean;
          notify_email: boolean;
          notify_offers: boolean;
          member_role: string | null;
          suspended: boolean;
          contract_approved: boolean;
        }
      | undefined;
    if (!r) throw new ApiError("AUTH_REQUIRED");
    return {
      account_id: actor.accountId,
      user_id: actor.userId,
      kind: r.kind,
      role:
        r.kind === "customer" ? null : r.kind === "merchant" ? (r.member_role ?? "user") : r.role,
      contract: r.kind === "merchant" ? (r.contract_approved ? "validated" : "pending") : null,
      phone_verified: r.phone_verified_at !== null,
      name: r.full_name,
      phone: r.phone_e164,
      email: r.email,
      email_verified: r.email_verified_at !== null,
      google: r.google,
      password_set: r.password_set,
      locale: r.locale,
      notifications: { sms: r.notify_sms, email: r.notify_email, offers: r.notify_offers },
      suspended: r.suspended,
    } as Me;
  }

  async updateMe(actor: Actor, change: components["schemas"]["MeChange"]): Promise<Me> {
    // GH-161 N2: the name is trimmed and may not end up empty (the web form says "required" for the same case). 400, like the contract's
    // other field errors on this route (updateMe declares no 422).
    const name = change.name?.trim();
    if (name === "")
      throw new ApiError("VALIDATION_FAILED", [{ name: "name", reason: "required" }]);
    return this.d.db.withActor(actor, async (tx) => {
      const set = [sql`updated_at = now()`];
      if (name !== undefined) set.push(sql`full_name = ${name}`);
      if (change.locale !== undefined) set.push(sql`locale = ${change.locale}`);
      // BO-18: only the flags given. An offers agreement withdrawn by a campaign's link is never written back by an older page.
      const { sms, email, offers } = change.notifications ?? {};
      if (sms !== undefined) set.push(sql`notify_sms = ${sms}`);
      if (email !== undefined) set.push(sql`notify_email = ${email}`);
      if (offers !== undefined) {
        set.push(sql`notify_offers = ${offers}`);
        // BO-18: where the choice was made, for the dated row of 0195
        await tx.execute(sql`select set_config('app.offers_source', 'profile', true)`);
      }
      // B1 (GH-23): one UPDATE with the status in its WHERE. If a close commits first the row is closed and nothing changes; if it comes
      // later it waits for this transaction. Without it a closed account could get a name back (and the CHECK would answer 500).
      const done = await tx.execute(
        sql`update core.accounts set ${sql.join(set, sql`, `)} where id = ${actor.userId}::uuid and status = 'active' returning id`,
      );
      if (done.rows.length === 0) throw new ApiError("ACCESS_DENIED");
      return this.me(actor, tx);
    });
  }
}

export { CODE_VALIDITY_MS };
