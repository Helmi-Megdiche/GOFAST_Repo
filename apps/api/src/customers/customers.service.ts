import type { components } from "@fastgo/contract";
import { CODE_LENGTH, normalizePhone } from "@fastgo/domain";
import { codeRefused } from "../auth/code-refused.ts";
import { type Keys, sixDigitCode } from "../auth/crypto.ts";
import type { PhoneChecks } from "../auth/phone-check.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";

export type CustomerLookupOut = components["schemas"]["CustomerLookup"];
type Schemas = components["schemas"];

/** What a phone is, for the code of a new caller. `notCustomer`: a staff or driver account holds it. */
export type CallerPhoneState = "none" | "unverified" | "verified" | "notCustomer";

/** The outbox row of the SMS, the shape the public phone checks write. */
export type CodeSms = {
  kind: "code";
  purpose: "customerPhone";
  phone: string;
  code: string;
  locale: string;
};

/**
 * What the service needs from the database. One transaction: the definer checks the stored role, finds the one active customer or
 * merchant account with this phone, and writes the lookup to `gestion.audit_events`. `null` is "no such account": unknown, closed
 * (R105), staff and driver accounts are all the same answer.
 */
export interface CustomersPort {
  find(actor: Actor, phone: string): Promise<CustomerLookupOut | null>;
  phoneState(actor: Actor, phone: string): Promise<CallerPhoneState>;
  /** After the right code: the account of the phone, verified, or a new one. `null`: a staff or driver account holds the phone. */
  findOrMake(actor: Actor, phone: string, locale: string): Promise<CustomerLookupOut | null>;
  enqueueCode(sms: CodeSms): Promise<void>;
}

type Deps = {
  port: CustomersPort;
  keys: Keys;
  limiter: RateLimiter;
  checks: Pick<PhoneChecks, "send" | "verify" | "consume">;
};

const PURPOSE = "customerPhone";
const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const iso = (ms: number) => new Date(ms).toISOString();

/** BO-04, DR12 (GH-221): the phone order's lookup of a customer account. The guard has checked the roles (Agent, Operations, Admin). */
export class CustomersService {
  constructor(private readonly d: Deps) {}

  async find(actor: Actor, phone: string): Promise<CustomerLookupOut> {
    // Counted before the lookup, found or not: the limit is on asking, so the route cannot be used to walk through the numbers.
    await this.limit("customer-lookup", actor, PROVISIONAL.customerLookupsPerStaff);
    const customer = await this.d.port.find(actor, phone);
    if (!customer) throw new ApiError("NOT_FOUND");
    return customer;
  }

  /** QH1 (BO-04, R101, R102): a code for the caller of a phone order, sent only to a phone that still has to be proved. */
  async sendPhoneCode(
    actor: Actor,
    body: Schemas["CustomerPhoneCodeRequest"],
  ): Promise<Schemas["PhoneCheckSent"]> {
    await this.limit("customer-phone-code", actor, PROVISIONAL.customerPhoneCodesPerStaff);
    const phone = this.phoneOf(body.phone);
    // Read before the send, so a refusal costs the phone nothing.
    const state = await this.d.port.phoneState(actor, phone);
    if (state === "verified") throw refusedPhone("phoneVerified");
    if (state === "notCustomer") throw refusedPhone("phoneTaken");
    const code = sixDigitCode(CODE_LENGTH);
    const sent = await this.d.checks.send(phone, PURPOSE, code);
    if (!sent.ok) throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(sent.retryAfterMs));
    await this.d.port.enqueueCode({
      kind: "code",
      purpose: PURPOSE,
      phone,
      code,
      locale: body.locale,
    });
    return { expires_at: iso(sent.expiresAt), resend_at: iso(sent.resendAt) };
  }

  /** The code the caller read to the agent: spent here, so it gives no proof that could be used anywhere else. */
  async verifyPhoneCode(
    actor: Actor,
    body: Schemas["CustomerPhoneCodeVerify"],
  ): Promise<CustomerLookupOut> {
    await this.limit("customer-phone-try", actor, PROVISIONAL.customerPhoneTriesPerStaff);
    const phone = this.phoneOf(body.phone);
    const r = await this.d.checks.verify(phone, PURPOSE, body.code);
    if (!r.ok) throw codeRefused(r, "code");
    if (!(await this.d.checks.consume(r.checkId, phone, PURPOSE)))
      throw codeRefused({ ok: false, reason: "noCode", attemptsLeft: 0 }, "code");
    const customer = await this.d.port.findOrMake(actor, phone, body.locale);
    if (!customer) throw refusedPhone("phoneTaken");
    return customer;
  }

  private async limit(
    scope: string,
    actor: Actor,
    cfg: { limit: number; windowMs: number },
  ): Promise<void> {
    const key = `rl:${scope}:${this.d.keys.mac(scope, actor.userId)}`;
    const hit = await this.d.limiter.hit(key, cfg.limit, cfg.windowMs);
    if (!hit.allowed) throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(hit.retryAfterMs));
  }

  private phoneOf(raw: string): string {
    const phone = normalizePhone(raw);
    if (!phone) throw new ApiError("VALIDATION_FAILED", [{ name: "phone", reason: "format" }]);
    return phone;
  }
}

function refusedPhone(reason: "phoneVerified" | "phoneTaken"): ApiError {
  return new ApiError("RULE_REFUSED", [{ name: "phone", reason }]);
}
