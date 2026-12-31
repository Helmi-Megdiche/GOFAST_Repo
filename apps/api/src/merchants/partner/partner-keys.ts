import { createHash } from "node:crypto";
import type { Keys } from "../../auth/crypto.ts";
import { ipKey } from "../../auth/ip.ts";
import type { RateLimiter } from "../../auth/rate-limit.ts";
import { ApiError } from "../../http/errors.ts";
import { type Actor, PartnerKeys } from "../../http/session.ts";
import { PROVISIONAL } from "../../provisional.ts";

/** The only form of a key; the scheme name has no case (RFC 9110). Anything else in the header is a wrong key. */
const AUTHORIZATION = /^bearer +(fg_(?:live|test)_[0-9a-f]{64})$/i;

/** What the database keeps of a key: a key of 256 random bits needs no salt and no slow hash. */
export const apiKeyHash = (key: string): string => createHash("sha256").update(key).digest("hex");

export type KeyHolder = { companyId: string; accountId: string; mode: "live" | "test" };
export type PartnerKeyPort = {
  /** `core.partner_key_actor`: null for an unknown or revoked key, or one whose creator may no longer use it. */
  holderOf(hash: string, at: Date): Promise<KeyHolder | null>;
  /** R104: the company of this merchant holds an approved contract. */
  contractApproved(actor: Actor): Promise<boolean>;
};
/** SEC3 (R104, PRO-07): nothing of the live environment before the contract is approved. */
export const liveRefused = () =>
  new ApiError("RULE_REFUSED", [{ name: "account", reason: "contractRequired" }]);

/** The environment of the key of a partner request. */
export function keyModeOf(actor: Actor): "live" | "test" {
  if (actor.apiKeyMode !== "live" && actor.apiKeyMode !== "test")
    throw new ApiError("ACCESS_DENIED");
  return actor.apiKeyMode;
}

const tooMany = (retryAfterMs: number) =>
  new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(retryAfterMs / 1000)));

/**
 * XA3 (PRO-07, EX13): the actor of a partner request, from its key alone, read in the database at every call (a revoked key stops at
 * once). The plain key never leaves this function: only its hash is asked, and nothing of it is logged or counted.
 */
export class ApiKeyResolver extends PartnerKeys {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      port: PartnerKeyPort;
      limiter: Pick<RateLimiter, "hit">;
      keys: Pick<Keys, "mac">;
      now?: () => Date;
    },
  ) {
    super();
    this.now = d.now ?? (() => new Date());
  }

  override async resolve(authorization: string | undefined, ip: string): Promise<Actor | null> {
    // No header at all guesses nothing: a plain 401, not counted.
    if (authorization === undefined) return null;
    const key = AUTHORIZATION.exec(authorization)?.[1];
    const holder = key ? await this.d.port.holderOf(apiKeyHash(key), this.now()) : null;
    if (!holder) {
      // Only wrong keys are counted and refused: shops behind one address must not block each other's working keys.
      const { limit, windowMs } = PROVISIONAL.partnerMisses;
      const miss = await this.d.limiter.hit(
        `rl:partner-miss:${this.d.keys.mac("partner-miss", ipKey(ip))}`,
        limit,
        windowMs,
      );
      if (!miss.allowed) throw tooMany(miss.retryAfterMs);
      return null;
    }
    const requests = PROVISIONAL.partnerRequests;
    const r = await this.d.limiter.hit(
      `rl:partner:${holder.companyId}:${holder.mode}`,
      requests.limit,
      requests.windowMs,
    );
    if (!r.allowed) throw tooMany(r.retryAfterMs);
    const actor: Actor = {
      userId: holder.accountId,
      accountId: holder.companyId,
      role: "merchant",
      apiKeyMode: holder.mode,
    };
    if (holder.mode === "live" && !(await this.d.port.contractApproved(actor))) throw liveRefused();
    return actor;
  }
}
