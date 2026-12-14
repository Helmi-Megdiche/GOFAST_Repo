import type { components } from "@fastgo/contract";
import {
  afterPinAttempt,
  INITIAL_PIN_STATE,
  isPinFormat,
  isStorableTimestamp,
  type PinState,
  pinLock,
} from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Keys } from "../auth/crypto.ts";
import { ipKey } from "../auth/ip.ts";
import type { Passwords } from "../auth/password.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { SessionStore } from "../auth/sessions.ts";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

type Schemas = components["schemas"];
const MIN = 60_000;

/**
 * GH-205: the per-device and per-IP limits of the driver sign-in and of the public device lookup. Team decision #189 (no contact with
 * GOFAST; the cahier says "per account and per IP" and gives no number). The sign-in takes the values of the customer sign-in
 * (`signInPerIdentifier`, `signInPerIp`); the lookup takes those of the code check (`codeVerifyPerIp`). The wrong-PIN count and the
 * lock per driver are the domain's (`DRIVER_PIN_*`, `afterPinAttempt`): one place (RV-07).
 */
export const DRIVER_LIMITS = {
  signInPerDevice: { limit: 5, windowMs: 15 * MIN },
  signInPerIp: { limit: 20, windowMs: 15 * MIN },
  hintPerDevice: { limit: 30, windowMs: 15 * MIN },
  hintPerIp: { limit: 30, windowMs: 15 * MIN },
} as const;

export type DriverDeps = {
  db: Db;
  redis: Redis;
  keys: Keys;
  passwords: Passwords;
  sessions: SessionStore;
  limiter: RateLimiter;
  now?: () => Date;
};

export type SignedInDriver = {
  body: Schemas["DriverSignedIn"];
  sessionId: string;
  cookie: boolean;
};

const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
const iso = (v: unknown) => new Date(v as string | Date).toISOString();

/**
 * What is hashed (Argon2id) for a PIN: its HMAC with the API's key, never the bare digits. A 4-digit PIN has 10 000 values, so a copy
 * of the database (or a backup) alone would give every PIN back in minutes; with the key it gives nothing. Changing AUTH_SECRET makes
 * every phone enrol again (its device hash depends on the key too).
 */
export function pinSecretOf(keys: Keys, pin: string): string {
  return keys.mac("driver-pin-hash", pin);
}

/** The phone's `device_id` is a secret: only this HMAC of it is stored, looked up or used in a Redis key. */
export function deviceHashOf(keys: Keys, deviceId: string): string {
  return keys.mac("driver-device", deviceId.toLowerCase());
}

/**
 * Compare-and-set of the PIN state: ARGV[1] the value read ("" = none), ARGV[2] the new one ("" = delete), ARGV[3] its time to live
 * in ms (0 = none: a count without a lock lasts until the right PIN, as the domain rule says). Returns 1 when written.
 */
const CAS_TRIES = 10;
const CAS = `local cur = redis.call('GET', KEYS[1]) or ''
if cur ~= ARGV[1] then return 0 end
if ARGV[2] == '' then redis.call('DEL', KEYS[1])
elseif ARGV[3] == '0' then redis.call('SET', KEYS[1], ARGV[2])
else redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3]) end
return 1`;

/** The Redis key of a driver's PIN state (count and lock): an HMAC of the account id, nothing readable (RV-18). */
const pinKeyOf = (keys: Keys, driverId: string) => `pin:${keys.mac("driver-pin", driverId)}`;

function parsePin(raw: string | null): PinState {
  if (!raw) return INITIAL_PIN_STATE;
  try {
    const s = JSON.parse(raw) as PinState;
    return Number.isInteger(s.failedAttempts) &&
      (s.lockedUntil === null || Number.isFinite(s.lockedUntil))
      ? s
      : INITIAL_PIN_STATE;
  } catch {
    return INITIAL_PIN_STATE;
  }
}

/**
 * LIV-01 (cahier p.32, p.54), DR19, DR20: the phone and PIN sign-in and the list and removal of the phones. The database answers through
 * definers (0022); the PIN and the phone's `device_id` are never logged, stored as is, or returned.
 */
export class DriverService {
  private readonly now: () => Date;
  constructor(private readonly d: DriverDeps) {
    this.now = d.now ?? (() => new Date());
  }

  private async limit(scope: string, subject: string, cfg: { limit: number; windowMs: number }) {
    const key = `rl:${scope}:${this.d.keys.mac(scope, subject)}`;
    return { key, ...(await this.d.limiter.hit(key, cfg.limit, cfg.windowMs)) };
  }

  private async pinState(driverId: string): Promise<PinState> {
    return parsePin(await this.d.redis.get(pinKeyOf(this.d.keys, driverId)));
  }

  /**
   * One PIN check, counted atomically: the new state is written only if the stored one is still the one read (compare-and-set in one
   * Lua call; WATCH cannot be used on the shared connection). Two wrong PINs sent at once both count. Answers the lock if another call
   * locked the driver while this PIN was being checked: then even a right PIN does not sign in.
   */
  private async countAttempt(
    driverId: string,
    correct: boolean,
    at: number,
  ): Promise<{ locked: true; until: number } | { locked: false }> {
    const key = pinKeyOf(this.d.keys, driverId);
    // Retried only when another check of the same driver wrote in between: a few tries are plenty; past them, a logged 500.
    for (let tries = 0; tries < CAS_TRIES; tries += 1) {
      const raw = await this.d.redis.get(key);
      const current = parsePin(raw);
      const lock = pinLock(current, at);
      if (lock.locked) return lock;
      const next = afterPinAttempt(current, correct, at);
      const clean = next.failedAttempts === 0 && next.lockedUntil === null;
      const ttl = next.lockedUntil === null ? 0 : Math.max(1, next.lockedUntil - at);
      const done = await this.d.redis.eval(
        CAS,
        1,
        key,
        raw ?? "",
        clean ? "" : JSON.stringify(next),
        String(ttl),
      );
      if (Number(done) === 1) return { locked: false };
    }
    throw new Error("driver PIN state: too many concurrent writes");
  }

  /** `GET /v1/driver/devices/{device_id}` (AL01): the limits first, then the lookup (unknown and removed: one 404). */
  async hint(deviceId: string, ip: string): Promise<Schemas["DriverDeviceHint"]> {
    const hash = deviceHashOf(this.d.keys, deviceId);
    const byIp = await this.limit("driver-hint-ip", ipKey(ip), DRIVER_LIMITS.hintPerIp);
    const byDevice = await this.limit("driver-hint-device", hash, DRIVER_LIMITS.hintPerDevice);
    if (!byIp.allowed || !byDevice.allowed)
      throw this.tooMany(
        Math.max(
          byIp.allowed ? 0 : byIp.retryAfterMs,
          byDevice.allowed ? 0 : byDevice.retryAfterMs,
        ),
      );
    const row = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(sql`select driver_id, first_name from core.driver_device_hint(${hash})`),
      )
    ).rows[0] as { driver_id: string; first_name: string | null } | undefined;
    if (!row) throw new ApiError("NOT_FOUND");
    // Only misses count per IP: many drivers share one depot Wi-Fi or one carrier address (supervisor on #205, 13 Dec). The
    // per-device limit still caps a known phone.
    await this.d.limiter.undo(byIp.key);
    const lock = pinLock(await this.pinState(row.driver_id), this.now().getTime());
    return {
      first_name: row.first_name ?? "",
      locked_until: lock.locked ? new Date(lock.until).toISOString() : null,
    };
  }

  /**
   * `POST /v1/driver/sessions`, the contract's order: the body (guard, 400), the device (404), the lock and the limits (429, even with
   * the right PIN), then the PIN (401). A PIN of another length is a wrong PIN, checked against the hash all the same.
   */
  async signIn(
    body: Schemas["DriverSignInRequest"],
    ctx: { ip: string; previousSession?: string },
  ): Promise<SignedInDriver> {
    const hash = deviceHashOf(this.d.keys, body.device_id);
    const row = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`select device_id, driver_id, pin_hash, first_name, valid_from, on_duty from core.driver_sign_in_row(${hash})`,
        ),
      )
    ).rows[0] as
      | {
          device_id: string;
          driver_id: string;
          pin_hash: string;
          first_name: string | null;
          valid_from: string;
          on_duty: boolean;
        }
      | undefined;
    if (!row) {
      // A miss counts per IP (the answer stays 404 until the address is over the limit), so this route cannot probe device ids
      // without limit (supervisor on #205, M1).
      const miss = await this.limit("driver-login-ip", ipKey(ctx.ip), DRIVER_LIMITS.signInPerIp);
      if (!miss.allowed) throw this.tooMany(miss.retryAfterMs);
      throw new ApiError("NOT_FOUND");
    }

    const at = this.now().getTime();
    const lock = pinLock(await this.pinState(row.driver_id), at);
    if (lock.locked) throw this.tooMany(lock.until - at);
    const byDevice = await this.limit("driver-login-device", hash, DRIVER_LIMITS.signInPerDevice);
    const byIp = await this.limit("driver-login-ip", ipKey(ctx.ip), DRIVER_LIMITS.signInPerIp);
    if (!byDevice.allowed || !byIp.allowed)
      throw this.tooMany(
        Math.max(
          byDevice.allowed ? 0 : byDevice.retryAfterMs,
          byIp.allowed ? 0 : byIp.retryAfterMs,
        ),
      );

    // A PIN of another length is checked all the same (the same work), then counted as wrong.
    const matches = await this.d.passwords.verify(row.pin_hash, pinSecretOf(this.d.keys, body.pin));
    const correct = matches && isPinFormat(body.pin);
    const counted = await this.countAttempt(row.driver_id, correct, at);
    if (counted.locked) throw this.tooMany(counted.until - at);
    if (!correct)
      throw new ApiError("AUTH_REQUIRED", [{ name: "pin", reason: "invalidCredentials" }]);

    await this.d.limiter.reset(byDevice.key);
    await this.d.limiter.undo(byIp.key);
    if (ctx.previousSession) await this.d.sessions.destroy(ctx.previousSession);
    const bearer = body.transport === "bearer";
    const sessionId = await this.d.sessions.create(row.driver_id, true, row.valid_from, {
      deviceId: row.device_id,
      bearer,
    });
    return {
      sessionId,
      cookie: !bearer,
      body: {
        driver_id: row.driver_id,
        first_name: row.first_name ?? "",
        on_duty: row.on_duty,
        session_token: bearer ? sessionId : null,
      },
    };
  }

  /** `GET /v1/driver/session`: read with the actor, the definer answers only the caller's own row. */
  async me(actor: Actor): Promise<Schemas["DriverMe"]> {
    const row = (
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(sql`select first_name, on_duty from core.driver_me(${actor.userId}::uuid)`),
      )
    ).rows[0] as { first_name: string | null; on_duty: boolean } | undefined;
    if (!row) throw new ApiError("AUTH_REQUIRED");
    return { driver_id: actor.userId, first_name: row.first_name ?? "", on_duty: row.on_duty };
  }

  /** `GET /v1/devices`: row-level security decides (a driver their own, Logistique and Admin all); newest first. */
  async list(actor: Actor, q: { cursor?: string; limit: number }): Promise<Schemas["DeviceList"]> {
    let after = sql`true`;
    if (q.cursor) {
      const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|([0-9a-f-]{36})$/.exec(
        Buffer.from(q.cursor, "base64url").toString("utf8"),
      );
      if (!m || !isStorableTimestamp(m[1]!))
        throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
      after = sql`(enrolled_at, id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`;
    }
    const rows = (
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select id, driver_id, label, enrolled_at, last_seen_at,
                     to_char(enrolled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
                from core.driver_devices where removed_at is null and ${after}
               order by enrolled_at desc, id desc limit ${q.limit + 1}`,
        ),
      )
    ).rows as Record<string, unknown>[];
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id as string,
        driver_id: r.driver_id as string,
        label: (r.label as string | null) ?? null,
        enrolled_at: iso(r.enrolled_at),
        last_seen_at: r.last_seen_at === null ? null : iso(r.last_seen_at),
      })),
      next_cursor:
        rows.length > q.limit && last
          ? Buffer.from(`${last.cursor_at as string}|${last.id as string}`, "utf8").toString(
              "base64url",
            )
          : null,
    };
  }

  /** `DELETE /v1/devices/{id}` (DR20): the definer decides from the stored role; replay by state (204 again). */
  async remove(actor: Actor, id: string): Promise<void> {
    try {
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select core.remove_driver_device(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
        ),
      );
    } catch (error) {
      const e = error as { code?: string; cause?: { code?: string } };
      const code = e.cause?.code ?? e.code;
      if (code === "P0002") throw new ApiError("NOT_FOUND");
      if (code === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  /**
   * `GET /v1/driver/duty` (LIV-02): the caller's own row under the RLS (a driver reads only their own). No row is "off, never set".
   */
  async duty(actor: Actor): Promise<Schemas["DutyState"]> {
    const row = (
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select on_duty, since from core.driver_duty where driver_id = ${actor.userId}::uuid`,
        ),
      )
    ).rows[0] as { on_duty: boolean; since: string | Date | null } | undefined;
    return row
      ? { on_duty: row.on_duty, since: row.since === null ? null : iso(row.since) }
      : { on_duty: false, since: null };
  }

  /**
   * `PUT /v1/driver/duty` (LIV-02): the definer takes the driver from the request's actor, never from a parameter, and decides (replay by
   * state, 55000 for an `accepted` or `arrived` mission). The clock is the injected one (RV-08).
   */
  async setDuty(actor: Actor, on: boolean): Promise<Schemas["DutyState"]> {
    try {
      const row = (
        await this.d.db.withActor(actor, (tx) =>
          tx.execute(
            sql`select on_duty, since from core.set_driver_duty(${on}::boolean, ${this.now().toISOString()}::timestamptz)`,
          ),
        )
      ).rows[0] as { on_duty: boolean; since: string | Date | null };
      return { on_duty: row.on_duty, since: row.since === null ? null : iso(row.since) };
    } catch (error) {
      const e = error as { code?: string; cause?: { code?: string } };
      const code = e.cause?.code ?? e.code;
      if (code === "55000")
        throw new ApiError("STATE_CONFLICT", [{ name: "on_duty", reason: "activeMission" }]);
      if (code === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  private tooMany(retryAfterMs: number): ApiError {
    return new ApiError("TOO_MANY_ATTEMPTS", [], secs(retryAfterMs));
  }
}
