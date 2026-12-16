import type { components } from "@fastgo/contract";
import type { Keys } from "../auth/crypto.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";

export type CustomerLookupOut = components["schemas"]["CustomerLookup"];

/**
 * What the service needs from the database. One transaction: the definer checks the stored role, finds the one active customer or
 * merchant account with this phone, and writes the lookup to `gestion.audit_events`. `null` is "no such account": unknown, closed
 * (R105), staff and driver accounts are all the same answer.
 */
export interface CustomersPort {
  find(actor: Actor, phone: string): Promise<CustomerLookupOut | null>;
}

type Deps = { port: CustomersPort; keys: Keys; limiter: RateLimiter };

/** BO-04, DR12 (GH-221): the phone order's lookup of a customer account. The guard has checked the roles (Agent, Operations, Admin). */
export class CustomersService {
  constructor(private readonly d: Deps) {}

  async find(actor: Actor, phone: string): Promise<CustomerLookupOut> {
    // Counted before the lookup, found or not: the limit is on asking, so the route cannot be used to walk through the numbers.
    const cfg = PROVISIONAL.customerLookupsPerStaff;
    const hit = await this.d.limiter.hit(
      `rl:customer-lookup:${this.d.keys.mac("customer-lookup", actor.userId)}`,
      cfg.limit,
      cfg.windowMs,
    );
    if (!hit.allowed)
      throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(hit.retryAfterMs / 1000)));
    const customer = await this.d.port.find(actor, phone);
    if (!customer) throw new ApiError("NOT_FOUND");
    return customer;
  }
}
