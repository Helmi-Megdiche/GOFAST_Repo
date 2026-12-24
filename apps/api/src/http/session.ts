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

/** GH-205: how the request carries its session. `bearer` only on operations that list `driverBearer`. */
export type Credentials = { cookies: Record<string, string | undefined>; bearer: string | null };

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
 * XA3 (PRO-07, EX13): reads the actor of a partner request from its `Authorization` header. Null: no working key (401). May throw
 * the 429 of the wrong keys or of the requests of one company.
 */
export abstract class PartnerKeys {
  abstract resolve(authorization: string | undefined, ip: string): Promise<Actor | null>;
}
