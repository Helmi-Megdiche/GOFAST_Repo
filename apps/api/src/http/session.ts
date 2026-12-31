import type { Role } from "./spec.ts";
import type { Operation } from "./tokens.ts";

export type Actor = {
  accountId: string;
  userId: string;
  role: Role;
  /** GH-205: a driver session is bound to the phone that signed in (`driver_devices.id`). Absent for every other session. */
  deviceId?: string;
  /** XA3 (PRO-07): set when the request came with an API key: `test` never makes a real order. */
  apiKeyMode?: "live" | "test";
};

/** APP-01: the sessions that may come as `Authorization: Bearer`: the driver app's and the client app's (`individual` only). */
export type BearerKind = "driver" | "customer";

/** GH-205: how the request carries its session. `bearer` only where `accepts` (what the operation lists) is not empty. */
export type Credentials = {
  cookies: Record<string, string | undefined>;
  bearer: string | null;
  accepts: readonly BearerKind[];
};

/**
 * GH-205: `Authorization: Bearer <session id>`. Anything else (another scheme, a malformed value) is no session, so the request
 * is 401 like one without credentials; the cookie is not tried instead. One exception, in the guard: `Basic` is the staging wall's.
 */
export function bearerOf(header: string | undefined): string | null {
  if (header === undefined) return null;
  const m = /^Bearer ([A-Za-z0-9_-]{1,100})$/.exec(header);
  return m ? m[1]! : "";
}

/**
 * Reads the actor of a request. PR 4a (#9) binds the Redis session. It must read the role and the
 * account from the stored session, never from the cookie itself (RV-19: a role change or a closed
 * account applies at once). Until then nobody is signed in.
 */
export abstract class SessionResolver {
  abstract resolve(credentials: Credentials): Promise<Actor | null>;
}

export class NoSessions extends SessionResolver {
  override async resolve(): Promise<Actor | null> {
    return null;
  }
}

/**
 * "Own only" routes (a customer reads their own orders): after the role check the guard asks
 * whether this actor may see this resource, and answers 404 NOT_FOUND when not, so a resource of
 * someone else is not revealed. PR 4b (#22) binds the real check (order owner, merchant account).
 */
export abstract class OwnerCheck {
  abstract allows(
    actor: Actor,
    operation: Operation,
    params: Record<string, unknown>,
  ): Promise<boolean>;
}

export class AnyOwner extends OwnerCheck {
  override async allows(): Promise<boolean> {
    return true;
  }
}

/**
 * XC8 (PRO-08): reads the shop of a request of the page inside the Shopify admin from its `Authorization` header (an App Bridge ID
 * token). Null: no good token (401). May throw the 429 of one shop, or 503 when the app is not set up.
 */
export abstract class ShopifyTokens {
  abstract resolve(authorization: string | undefined): Promise<{ shop: string } | null>;
}

/**
 * XA3 (PRO-07, EX13): reads the actor of a partner request from its `Authorization` header. Null: no working key (401). May throw
 * the 429 of the wrong keys or of the requests of one company.
 */
export abstract class PartnerKeys {
  abstract resolve(authorization: string | undefined, ip: string): Promise<Actor | null>;
}
