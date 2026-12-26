import type { CookieSerializeOptions } from "@fastify/cookie";
import { sql } from "drizzle-orm";
import { PROVISIONAL } from "../provisional.ts";
import type { Db } from "../db/index.ts";
import { type Actor, type Credentials, SessionResolver } from "../http/session.ts";
import type { Role } from "../http/spec.ts";
import { newSessionId, sessionKeyOf } from "./crypto.ts";
import type { Redis } from "./redis.ts";

const HOUR = 3_600_000;
const CUSTOMER_MS = PROVISIONAL.customerSessionDays * 24 * HOUR;
const STAFF_MS = PROVISIONAL.staffSessionHours * HOUR;
const DRIVER_MS = PROVISIONAL.driverSessionHours * HOUR;

/** A customer session dies this long after sign-in even if it is used every hour. */
const CAP_MS = PROVISIONAL.customerSessionMaxDays * 24 * HOUR;

type Stored = {
  accountId: string;
  createdAt: number;
  lastRefresh: number;
  fixed: boolean;
  validFrom: string;
  /** LIV-01: the `validFrom` this session is about to have (a PIN change announces it before its commit). */
  validFromNext?: string;
  /** GH-205: the phone of a driver session (`driver_devices.id`). */
  deviceId?: string;
  /**
   * GH-205, APP-01: issued for `Authorization: Bearer` (an Android app); such a session is never accepted as a cookie, nor the
   * reverse. With a `deviceId` it is a driver's, without one a private customer's.
   */
  bearer?: boolean;
};
export type Session = {
  accountId: string;
  fixed: boolean;
  validFrom: string;
  validFromNext?: string;
  deviceId?: string;
  bearer?: boolean;
};
/** GH-205: a driver session, bound to the phone that signed in. Fixed, like a staff session, with its own length. */
export type DriverBinding = { deviceId: string; bearer: boolean };
/** APP-01: the client app's session: the customer's 30 day sliding life and cap, sent as a bearer. */
export type CustomerBearer = { bearer: true; deviceId?: never };

/**
 * Sessions in Redis. The browser holds a random id; Redis holds `sess:<sha256(id)>` with the account
 * id and three facts, nothing else (no role: RV-19, no phone: RV-18). A customer session slides (renewed
 * at most once an hour) up to an absolute cap; a staff session is fixed. `validFrom` is the account's
 * `sessions_valid_from` as read together with the password hash at sign-in: a reset changes it, so a
 * reset kills every older session whatever Redis still holds, and no clock is compared.
 */
export class SessionStore {
  constructor(
    private readonly redis: Redis,
    private readonly now: () => number = Date.now,
  ) {}

  /** `validFrom` comes from the same read as the password hash, so a sign-in that raced a reset carries the old value. */
  async create(
    accountId: string,
    staff: boolean,
    validFrom: string,
    binding?: DriverBinding | CustomerBearer,
  ): Promise<string> {
    const driver = binding?.deviceId === undefined ? undefined : binding;
    const id = newSessionId();
    const ttl = driver ? DRIVER_MS : staff ? STAFF_MS : CUSTOMER_MS;
    const key = sessionKeyOf(id);
    const value: Stored = {
      accountId,
      createdAt: this.now(),
      lastRefresh: this.now(),
      fixed: staff || driver !== undefined,
      validFrom,
      ...(binding ? { deviceId: binding.deviceId, bearer: binding.bearer } : {}),
    };
    await this.redis
      .multi()
      .set(key, JSON.stringify(value), "PX", ttl)
      .sadd(indexKey(accountId), key)
      .pexpire(indexKey(accountId), CAP_MS)
      .exec();
    return id;
  }

  async get(id: string): Promise<Session | null> {
    const key = sessionKeyOf(id);
    const raw = await this.redis.get(key);
    if (!raw) return null;
    let s: Stored;
    try {
      s = JSON.parse(raw) as Stored;
    } catch {
      return null;
    }
    const now = this.now();
    if (!s.fixed && now - s.createdAt >= CAP_MS) {
      await this.destroy(id);
      return null;
    }
    if (!s.fixed && now - s.lastRefresh >= HOUR) {
      s.lastRefresh = now;
      const ttl = Math.min(CUSTOMER_MS, CAP_MS - (now - s.createdAt));
      // XX: a session destroyed while this request ran stays destroyed.
      const done = await this.redis.set(key, JSON.stringify(s), "PX", ttl, "XX");
      if (done !== "OK") return null;
      await this.redis.pexpire(indexKey(s.accountId), CAP_MS);
    }
    return {
      accountId: s.accountId,
      fixed: s.fixed,
      validFrom: s.validFrom,
      ...(s.validFromNext ? { validFromNext: s.validFromNext } : {}),
      ...(s.deviceId ? { deviceId: s.deviceId } : {}),
      ...(s.deviceId || s.bearer ? { bearer: s.bearer === true } : {}),
    };
  }

  async destroy(id: string): Promise<void> {
    const key = sessionKeyOf(id);
    const raw = await this.redis.get(key);
    const deleted = await this.redis.del(key);
    if (deleted > 0) await this.announceEnded([key]);
    if (raw) {
      try {
        await this.redis.srem(indexKey((JSON.parse(raw) as Stored).accountId), key);
      } catch {
        /* a broken value is already deleted */
      }
    }
  }

  /** Every session of the account, at once (reset, password change). Returns how many were open. */
  async destroyAll(accountId: string): Promise<number> {
    const index = indexKey(accountId);
    const keys = await this.redis.smembers(index);
    if (keys.length > 0) await this.redis.del(...keys);
    await this.redis.del(index);
    await this.announceEnded(keys);
    return keys.length;
  }

  /**
   * LIV-01: the account's `sessions_valid_from` is about to move from `from` to `to`, and this session alone follows it. Call it before
   * the commit: until then it matches `from`, from then on `to`, so it is never refused. Its life is unchanged. False when it is gone,
   * or does not stand at `from` (another change ended it already: it is not brought back).
   */
  async expectNext(id: string, from: string, to: string): Promise<boolean> {
    const key = sessionKeyOf(id);
    const raw = await this.redis.get(key);
    if (!raw) return false;
    let s: Stored;
    try {
      s = JSON.parse(raw) as Stored;
    } catch {
      return false;
    }
    if (s.validFrom !== from && s.validFromNext !== from) return false;
    const value: Stored = { ...s, validFrom: from, validFromNext: to };
    // XX: a session destroyed meanwhile stays destroyed.
    return (await this.redis.set(key, JSON.stringify(value), "KEEPTTL", "XX")) === "OK";
  }

  /**
   * The other sessions of the account (a PIN change), for `end` once the change is committed. Listed before the commit, so a sign-in
   * with the new PIN that comes right after it is not among them.
   */
  async others(accountId: string, id: string): Promise<string[]> {
    const own = sessionKeyOf(id);
    return (await this.redis.smembers(indexKey(accountId))).filter((k) => k !== own);
  }

  /** Ends the sessions `others` listed. */
  async end(accountId: string, keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.redis.del(...keys);
    await this.redis.srem(indexKey(accountId), ...keys);
    await this.announceEnded(keys);
  }

  /** LIVE1: tells the `ws` process which sessions are gone, so it closes their sockets at once. Best effort: the heartbeat check is the net. */
  private async announceEnded(keys: string[]): Promise<void> {
    for (const key of keys) {
      try {
        await this.redis.publish("fastgo:live:ended", key);
      } catch {
        /* best effort */
      }
    }
  }
}

const indexKey = (accountId: string) => `sess-by:${accountId}`;

/** `__Host-session` in production (a cookie that no sub-domain can set), `session` in development. */
export function cookieNameFor(nodeEnv: string): string {
  return nodeEnv === "production" ? `__Host-${PROVISIONAL.cookieName}` : PROVISIONAL.cookieName;
}

/**
 * GH-205: the cookie of a driver session (the iPhone PWA): SameSite=Strict, as the contract says, and the driver session length.
 */
export function driverCookieOptions(): CookieSerializeOptions {
  return { ...sessionCookieOptions(true), sameSite: "strict", maxAge: DRIVER_MS / 1000 };
}

/** Secure always: browsers accept it on localhost. No Domain: the `__Host-` prefix forbids it. */
export function sessionCookieOptions(staff: boolean): CookieSerializeOptions {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    // Set once at sign-in, so it is the longest the session can live; the server enforces the idle
    // window (sliding) and the cap.
    maxAge: (staff ? STAFF_MS : CAP_MS) / 1000,
  };
}

export const STAFF_ROLES: ReadonlySet<Role> = new Set([
  "agent",
  "operations",
  "logistics",
  "customer_service",
  "accountant",
  "management",
  "admin",
  "driver",
  "cashier",
  "hr",
]);

/** The roles of the back-office. A driver has a staff account but signs in to the driver app, never there (cahier p.54). */
export const BACKOFFICE_ROLES: ReadonlySet<Role> = new Set(
  [...STAFF_ROLES].filter((r) => r !== "driver"),
);

/** The actor of a request: the stored session says who, the stored account says what they are now (RV-19). */
export class RedisSessions extends SessionResolver {
  constructor(
    private readonly store: SessionStore,
    private readonly db: Db,
    private readonly cookieName: string,
    private readonly now: () => number = Date.now,
  ) {
    super();
  }

  /**
   * GH-205: `bearer` is set (maybe empty, for a malformed header) only on operations that take one; then the cookie is not read.
   * A bearer session is never accepted as a cookie, nor a cookie session as a bearer. APP-01: a bearer of a kind the operation
   * does not accept is refused too. These refusals leave the session alive: it is good where it belongs.
   */
  override async resolve({ cookies, bearer, accepts }: Credentials): Promise<Actor | null> {
    const viaBearer = bearer !== null;
    const id = viaBearer ? bearer : cookies[this.cookieName];
    if (!id || id.length > 100) return null;
    const session = await this.store.get(id);
    if (!session) return null;
    if (viaBearer !== (session.bearer === true)) return null;
    const device = session.deviceId ?? null;
    if (viaBearer && !accepts.includes(device ? "driver" : "customer")) return null;
    type Row = {
      role: Role;
      status: string;
      company_id: string | null;
      valid_from: string;
      device_active: boolean | null;
    };
    const current = (s: Session, from: string) => s.validFrom === from || s.validFromNext === from;
    /** Everything but `validFrom`, which `current` judges against the record. */
    const allowed = (row: Row | undefined): row is Row =>
      !!row &&
      row.status === "active" &&
      // Staff sign in through their own route (T60); a customer session that became staff is refused.
      !(STAFF_ROLES.has(row.role) && !session.fixed) &&
      // GH-205: a driver signs in only with a phone and a PIN, and the session lives only while that phone is enrolled to them
      // (DELETE /v1/devices/{id} ends it). A device-bound session of an account that is no longer a driver is refused too.
      (row.role === "driver") === (device !== null) &&
      // APP-01: the client app's bearer is a private customer's only.
      !(viaBearer && device === null && row.role !== "individual") &&
      (device === null || row.device_active === true);
    // One transaction: the check, then (driver sessions only, once accepted) last_seen_at of the phone. The definer writes at most
    // once a minute, and only while the phone is enrolled to this driver.
    const row = await this.db.withNoActor(async (tx) => {
      const r = (
        await tx.execute(
          sql`select role, status, company_id, valid_from,
                     case when ${device}::uuid is null then null
                          else core.driver_device_active(${device}::uuid, ${session.accountId}::uuid) end as device_active
                from core.session_account(${session.accountId}::uuid)`,
        )
      ).rows[0] as Row | undefined;
      if (device && allowed(r) && current(session, r.valid_from))
        await tx.execute(
          sql`select core.touch_driver_device(${device}::uuid, ${session.accountId}::uuid, ${new Date(this.now()).toISOString()}::timestamptz)`,
        );
      return r;
    });
    if (!allowed(row)) {
      await this.store.destroy(id);
      return null;
    }
    if (!current(session, row.valid_from)) {
      // The record was read before the account: a PIN change may have landed between the two, after announcing itself in the record.
      // One more read, when `validFrom` is all that differs.
      const again = await this.store.get(id);
      if (!again || !current(again, row.valid_from)) {
        await this.store.destroy(id);
        return null;
      }
    }
    const actor = toActor(session.accountId, row.role, row.company_id);
    return actor && device ? { ...actor, deviceId: device } : actor;
  }
}

/** A merchant acts for their company (`accountId` is the company); everyone else for themselves. */
export function toActor(accountId: string, role: Role, companyId: string | null): Actor | null {
  if (role === "merchant") {
    return companyId ? { accountId: companyId, userId: accountId, role } : null;
  }
  return { accountId, userId: accountId, role };
}
