import { Logger } from "@nestjs/common";
import type { components } from "@fastgo/contract";
import {
  afterPinAttempt,
  checkMissionMove,
  cleanFailureReason,
  DELIVERY_CODE_DIGITS,
  MISSION_EVENT_MAX_SKEW_MS,
  MISSION_REFUSAL_REASON_MAX_CODE_POINTS,
  MISSION_REFUSAL_REASON_MIN_CODE_POINTS,
  type MissionStatus,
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
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { jsonbRefuses } from "../http/text.ts";
import { describe } from "../http/error.filter.ts";
import { ApiError, BUSY_FIELDS } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { DELIVERY_CODE_PURPOSE, makeDeliveryCodeEntries } from "./delivery-code-maker.ts";
import { PROVISIONAL } from "../provisional.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";

type Schemas = components["schemas"];
/** The largest `integer` of PostgreSQL. A phone may report any whole number of wrong codes: over the limit it is a tampered app (R404), never a 500. */
const INT4_MAX = 2_147_483_647;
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
  /** SUI-08: masked calls are on. */
  callsOn?: boolean;
};

export type SignedInDriver = {
  body: Schemas["DriverSignedIn"];
  sessionId: string;
  cookie: boolean;
};

type MissionRow = Record<string, unknown>;
/** A text[] from a list: sent as JSON, so a comma or a quote in a barcode is only data (an array parameter would be expanded). */
const barcodes = (list: string[]) =>
  sql`(select array_agg(t.x order by t.o) from jsonb_array_elements_text(${JSON.stringify(list)}::jsonb) with ordinality as t (x, o))`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Position = { lat: number | null; lng: number | null; accuracy: number | null };
type EventExtra =
  | ({ type: "pickedUp"; barcodes: string[]; untrusted: boolean } & Position)
  | ({
      type: "pickupFailed";
      reasonCode: string;
      note: string | null;
      photoId: string;
      untrusted: boolean;
    } & Position)
  | ({
      type: "deliveryFailed";
      parcels: {
        parcel_id: string;
        reason_code: string;
        reason_note: string | null;
        photo_id: string;
        offline_failed_attempts: number;
      }[];
      untrusted: boolean;
    } & Position);
/** The `position` of a body, checked (400 on the field that is wrong), as three nullable numbers. */
function positionOf(p: unknown, bad: (name: string, reason: string) => never): Position {
  if (p === undefined || p === null) return { lat: null, lng: null, accuracy: null };
  const q = p as Record<string, unknown>;
  const ok = (v: unknown, lo: number, hi: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
  if (!ok(q.lat, -90, 90)) bad("position.lat", "invalid");
  if (!ok(q.lng, -180, 180)) bad("position.lng", "invalid");
  if (!ok(q.accuracy_m, 0, Number.MAX_VALUE)) bad("position.accuracy_m", "invalid");
  return { lat: q.lat as number, lng: q.lng as number, accuracy: q.accuracy_m as number };
}
const isUuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const stamp = (v: unknown) => (v === null || v === undefined ? null : iso(v));
const win = (a: unknown, b: unknown) =>
  a === null || a === undefined || b === null || b === undefined
    ? null
    : { start_at: iso(a), end_at: iso(b) };
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

type ItemRow = {
  mission_id: string;
  parcel_id: string;
  barcode: string;
  outcome: "delivered" | "failed" | null;
  offline_salt: Buffer | null;
  offline_iterations: number | null;
  offline_fingerprint: string | null;
  max_attempts: number | null;
  valid_until: string | Date | null;
  validation_requested_at: string | Date | null;
  validation_validated_at: string | Date | null;
};

/** The contract's AgentValidation: the request and, once an agent answered, its validation. */
const agentValidationOf = (
  requestedAt: string | Date,
  validatedAt: string | Date | null,
): Schemas["AgentValidation"] => ({
  requested_at: iso(requestedAt),
  validated_at: validatedAt === null ? null : iso(validatedAt),
});

/** The contract's Mission, from a row of `core.driver_missions` (it carries exactly these fields: no phone, no earnings). */
function toMission(
  r: MissionRow,
  items?: Schemas["MissionParcel"][],
  round?: Schemas["MissionRound"],
  canCall = false,
): Schemas["Mission"] {
  const stop = (p: "pickup" | "delivery") => ({
    name: (r[`${p}_name`] as string | null) ?? null,
    street: r[`${p}_street`] as string,
    zone_id: r[`${p}_zone_id`] as string,
    zone_name: (r[`${p}_zone_name`] as string | null) ?? "",
    note: (r[`${p}_note`] as string | null) ?? null,
    latitude: num(r[`${p}_latitude`]),
    longitude: num(r[`${p}_longitude`]),
    window: win(r[`${p}_window_start`], r[`${p}_window_end`]),
  });
  // SUI-03 (D2): the position the recipient shared, on the delivery leg only (the definer reads it from `accepted` on, null otherwise)
  const recipientPosition =
    r.delivery_position_lat === null || r.delivery_position_lat === undefined
      ? null
      : {
          lat: Number(r.delivery_position_lat),
          lng: Number(r.delivery_position_lng),
          accuracy_m: Number(r.delivery_position_accuracy_m),
          shared_at: iso(r.delivery_position_shared_at),
        };
  return {
    id: r.id as string,
    order_id: r.order_id as string,
    tracking_number: r.tracking_number as string,
    kind: r.kind as Schemas["Mission"]["kind"],
    status: r.status as Schemas["Mission"]["status"],
    offered_at: iso(r.offered_at),
    expires_at: stamp(r.expires_at),
    arrived_at: stamp(r.arrived_at),
    finished_at: stamp(r.finished_at),
    service: r.service as Schemas["Mission"]["service"],
    pickup: stop("pickup"),
    delivery: { ...stop("delivery"), recipient_position: recipientPosition },
    parcels: {
      count: Number(r.parcel_count),
      size: r.parcel_size as Schemas["Mission"]["parcels"]["size"],
      weight_grams: Number(r.weight_grams),
      ...(items === undefined ? {} : { items }),
    },
    cash_to_collect_millimes: num(r.cash_to_collect_millimes),
    proof_level: r.proof_level as Schemas["Mission"]["proof_level"],
    can_call: canCall,
    ...(round === undefined ? {} : { round }),
  };
}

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
export const pinKeyOf = (keys: Keys, driverId: string) => `pin:${keys.mac("driver-pin", driverId)}`;

/** The rate-limit key of one phone's sign-in tries. `limit()` builds the same one; a new registration of the phone clears it. */
export const deviceSignInKeyOf = (keys: Keys, deviceHash: string) =>
  `rl:driver-login-device:${keys.mac("driver-login-device", deviceHash)}`;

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
  private readonly log = new Logger("DriverService");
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
          sql`select device_id, driver_id, pin_hash, valid_from from core.driver_sign_in_row(${hash})`,
        ),
      )
    ).rows[0] as
      | {
          device_id: string;
          driver_id: string;
          pin_hash: string;
          valid_from: string;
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
    // The answer is the read of `GET /v1/driver/session`, made before the session is.
    const signedIn = await this.me({
      accountId: row.driver_id,
      userId: row.driver_id,
      role: "driver",
      deviceId: row.device_id,
    });
    if (ctx.previousSession) await this.d.sessions.destroy(ctx.previousSession);
    const bearer = body.transport === "bearer";
    const sessionId = await this.d.sessions.create(row.driver_id, true, row.valid_from, {
      deviceId: row.device_id,
      bearer,
    });
    return {
      sessionId,
      cookie: !bearer,
      body: { ...signedIn, session_token: bearer ? sessionId : null },
    };
  }

  /** `GET /v1/driver/session`: read with the actor, the definer answers only the caller's own row. */
  async me(actor: Actor): Promise<Schemas["DriverMe"]> {
    const row = (
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select first_name, on_duty, manager_phone, pin_changed_at from core.driver_me(${actor.userId}::uuid)`,
        ),
      )
    ).rows[0] as
      | {
          first_name: string | null;
          on_duty: boolean;
          manager_phone: string | null;
          pin_changed_at: string | Date | null;
        }
      | undefined;
    if (!row) throw new ApiError("AUTH_REQUIRED");
    return {
      driver_id: actor.userId,
      first_name: row.first_name ?? "",
      on_duty: row.on_duty,
      manager_phone: row.manager_phone,
      pin_changed_at: stamp(row.pin_changed_at),
    };
  }

  /**
   * `PUT /v1/driver/pin` (LIV-01), in the contract's order: the new PIN (400), the same twice (422), the lock and the limit (429), then
   * the current PIN (422, counted with the sign-in's). The session that asked stays; the database ends the others at the commit. The
   * PINs are never logged.
   */
  async changePin(
    actor: Actor,
    sessionId: string,
    body: Schemas["DriverPinChange"],
  ): Promise<void> {
    if (!isPinFormat(body.new_pin))
      throw new ApiError("VALIDATION_FAILED", [{ name: "new_pin", reason: "invalid" }]);
    if (body.current_pin === body.new_pin)
      throw new ApiError("RULE_REFUSED", [{ name: "new_pin", reason: "unchanged" }]);
    const device = actor.deviceId;
    if (!device) throw new ApiError("AUTH_REQUIRED");

    const at = this.now().getTime();
    const lock = pinLock(await this.pinState(actor.userId), at);
    if (lock.locked) throw this.tooMany(lock.until - at);
    const byDriver = await this.limit(
      "driver-pin-change",
      actor.userId,
      DRIVER_LIMITS.signInPerDevice,
    );
    if (!byDriver.allowed) throw this.tooMany(byDriver.retryAfterMs);

    const row = (
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(sql`select core.driver_pin_hash(${device}::uuid) as hash`),
      )
    ).rows[0] as { hash: string | null };
    if (row.hash === null) throw new ApiError("AUTH_REQUIRED");
    // As the sign-in: a PIN of another length is checked all the same, then counted as wrong.
    const matches = await this.d.passwords.verify(
      row.hash,
      pinSecretOf(this.d.keys, body.current_pin),
    );
    const correct = matches && isPinFormat(body.current_pin);
    const counted = await this.countAttempt(actor.userId, correct, at);
    if (counted.locked) throw this.tooMany(counted.until - at);
    if (!correct) throw new ApiError("RULE_REFUSED", [{ name: "current_pin", reason: "wrong" }]);

    const next = await this.d.passwords.hash(pinSecretOf(this.d.keys, body.new_pin));
    let others: string[] = [];
    try {
      // Never in DEADLOCK_RETRY: the transaction also writes Redis.
      await this.d.db.withActor(actor, async (tx) => {
        const changed = (
          await tx.execute(
            sql`select o_valid_before, o_valid_after from core.change_driver_pin(${device}::uuid, ${row.hash}, ${next}, ${new Date(at).toISOString()}::timestamptz)`,
          )
        ).rows[0] as { o_valid_before: string; o_valid_after: string };
        // Before the commit, so this session is never behind the account. A Redis error rolls the change back.
        const kept = await this.d.sessions.expectNext(
          sessionId,
          changed.o_valid_before,
          changed.o_valid_after,
        );
        if (!kept) throw new ApiError("AUTH_REQUIRED");
        others = await this.d.sessions.others(actor.accountId, sessionId);
      });
    } catch (error) {
      const code = pgCode(error);
      if (code === "55000" && pgHint(error) === "busy")
        throw new ApiError("STATE_CONFLICT", BUSY_FIELDS);
      if (code === "P0002") throw new ApiError("AUTH_REQUIRED");
      throw error;
    }
    // The change is made. What follows only tidies Redis: the database already refuses the other sessions.
    try {
      await this.d.limiter.reset(byDriver.key);
      await this.d.sessions.end(actor.accountId, others);
    } catch (error) {
      this.log.warn(`PIN changed, other sessions left in Redis: ${describe(error)}`);
    }
  }

  /** `GET /v1/devices`: row-level security decides (a driver their own, Logistique and Admin all); newest first. */
  async list(
    actor: Actor,
    q: { driverId?: string; cursor?: string; limit: number },
  ): Promise<Schemas["DeviceList"]> {
    // The filter narrows what row-level security already shows: another driver's id is an empty page for a driver.
    const of = q.driverId === undefined ? sql`true` : sql`driver_id = ${q.driverId}::uuid`;
    let after = sql`true`;
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!))
        throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
      after = sql`(enrolled_at, id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`;
    }
    const rows = (
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select id, driver_id, label, enrolled_at, last_seen_at,
                     to_char(enrolled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
                from core.driver_devices where removed_at is null and ${of} and ${after}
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
      const code = pgCode(error);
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
      const code = pgCode(error);
      if (code === "55000" && pgHint(error) === "activeMission")
        throw new ApiError("STATE_CONFLICT", [{ name: "on_duty", reason: "activeMission" }]);
      if (code === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  /**
   * `POST /v1/positions` (LIV-02, LIV-10, R305). The body's shape and its 100 cap are the contract guard's. Here, before anything is written
   * (the whole batch is refused): an `occurred_at` that cannot be stored or is later than the reception plus the skew is 400 on
   * `items[n].occurred_at` (the skew is the one of the mission events). Then the definer judges each point by the duty periods and by replay:
   * the same `event_id` with other content is 409 `eventReused` and nothing is written. Positions are personal data: never logged.
   */
  async recordPositions(
    actor: Actor,
    body: Schemas["PositionBatch"],
  ): Promise<Schemas["PositionBatchResult"]> {
    const received = this.now();
    const limit = received.getTime() + MISSION_EVENT_MAX_SKEW_MS;
    body.items.forEach((item, n) => {
      if (!isStorableTimestamp(item.occurred_at) || Number.isNaN(Date.parse(item.occurred_at)))
        throw new ApiError("VALIDATION_FAILED", [
          { name: `items[${n}].occurred_at`, reason: "invalid" },
        ]);
      if (Date.parse(item.occurred_at) > limit)
        throw new ApiError("VALIDATION_FAILED", [
          { name: `items[${n}].occurred_at`, reason: "inTheFuture" },
        ]);
    });
    try {
      const row = (
        await this.d.db.withActor(actor, (tx) =>
          tx.execute(
            sql`select core.record_positions(${JSON.stringify(body.items)}::jsonb, ${received.toISOString()}::timestamptz) as r`,
          ),
        )
      ).rows[0] as { r: { recorded: number; ignored: number } };
      return { recorded: Number(row.r.recorded), ignored: Number(row.r.ignored) };
    } catch (error) {
      const code = pgCode(error);
      if (code === "55000" && pgHint(error) === "eventReused")
        throw new ApiError("STATE_CONFLICT", [{ name: "event_id", reason: "eventReused" }]);
      if (code === "42501") throw new ApiError("ACCESS_DENIED");
      throw error;
    }
  }

  // ---- missions (GH-205 DA3, LIV-03, LIV-04) ---------------------------------------------------------------------------------------

  /**
   * One mission of the caller, in ANY state (the definer reads the driver from the actor: another driver's is no row). `at` is the
   * request's one clock reading (N6). `acceptedAt` is internal: the API checks `occurred_at` against it first (RV-22) and never sends it.
   */
  private async oneMission(
    tx: Tx,
    id: string,
    at: Date,
  ): Promise<{ mission: Schemas["Mission"]; acceptedAt: Date | null } | undefined> {
    const row = (
      await tx.execute(
        sql`select * from core.driver_missions(null::text[], null::timestamptz, null::uuid, 1, ${at.toISOString()}::timestamptz, ${id}::uuid)`,
      )
    ).rows[0] as MissionRow | undefined;
    if (!row) return undefined;
    const items = await this.itemsOf(tx, [row], at);
    const rounds = await this.roundsOf(tx, [row], at);
    return {
      mission: toMission(
        row,
        items.get(row.id as string),
        rounds.get(row.id as string),
        (await this.callableOf(tx, [row])).has(row.id as string),
      ),
      acceptedAt: row.accepted_at === null ? null : new Date(row.accepted_at as string | Date),
    };
  }

  /** SUI-08: the missions a masked call can be asked on now (`core.callable_missions`, the window of the call itself). */
  private async callableOf(tx: Tx, rows: MissionRow[]): Promise<Set<string>> {
    const ids = rows
      .filter((r) => ["accepted", "arrived"].includes(r.status as string))
      .map((r) => r.id as string);
    if (!this.d.callsOn || ids.length === 0) return new Set();
    const found = (
      await tx.execute(sql`select core.callable_missions(${`{${ids.join(",")}}`}::uuid[]) as id`)
    ).rows as { id: string }[];
    return new Set(found.map((r) => r.id));
  }

  /**
   * `MissionParcels.items` (LIV-05, R402): the parcels one by one, with the `offline_check` where the database allows it (the caller's
   * delivery mission, `accepted` or `arrived`, a parcel `in_transit` with an attempt left, a code not expired, no proof rejected with
   * `codeInvalid`). An offer (`proposed`) has none: the totals only. The salt and the fingerprint are never logged.
   */
  private async itemsOf(
    tx: Tx,
    rows: MissionRow[],
    at: Date,
  ): Promise<Map<string, Schemas["MissionParcel"][]>> {
    const out = new Map<string, Schemas["MissionParcel"][]>();
    const ids = rows
      .filter((r) => ["accepted", "arrived", "finished"].includes(r.status as string))
      .map((r) => r.id as string);
    if (ids.length === 0) return out;
    for (const id of ids) out.set(id, []);
    const found = (
      await tx.execute(
        sql`select * from core.driver_mission_items(${`{${ids.join(",")}}`}::uuid[], ${PROVISIONAL.proofCodeLimit}::integer, ${PROVISIONAL.offlineCheckHours * 3600}::integer, ${at.toISOString()}::timestamptz)`,
      )
    ).rows as ItemRow[];
    for (const r of found) {
      out.get(r.mission_id)?.push({
        parcel_id: r.parcel_id,
        barcode: r.barcode,
        outcome: r.outcome,
        offline_check:
          r.offline_salt === null || r.offline_fingerprint === null
            ? null
            : {
                alg: "pbkdf2-sha256-t8",
                salt: Buffer.from(r.offline_salt).toString("base64url"),
                iterations: Number(r.offline_iterations),
                fingerprint: r.offline_fingerprint,
                max_attempts: Number(r.max_attempts),
                valid_until: iso(r.valid_until),
              },
        agent_validation:
          r.validation_requested_at === null
            ? null
            : agentValidationOf(r.validation_requested_at, r.validation_validated_at),
      });
    }
    return out;
  }

  /** BO-15: the place of each mission in the driver's round. An offer is in none (a round's missions are made accepted). */
  private async roundsOf(
    tx: Tx,
    rows: MissionRow[],
    at: Date,
  ): Promise<Map<string, Schemas["MissionRound"]>> {
    const ids = rows.filter((r) => r.status !== "proposed").map((r) => r.id as string);
    if (ids.length === 0) return new Map();
    const found = (
      await tx.execute(
        sql`select * from core.mission_rounds(${`{${ids.join(",")}}`}::uuid[], ${at.toISOString()}::timestamptz)`,
      )
    ).rows as Record<string, unknown>[];
    return new Map(
      found.map((r) => [
        r.mission_id as string,
        {
          round_id: r.round_id as string,
          name: r.name as string,
          start_at: iso(r.start_at),
          position: Number(r.position),
          stop_count: Number(r.stop_count),
        },
      ]),
    );
  }

  /** `GET /v1/missions` (LIV-04): live missions, oldest offer first, keyset cursor on (offered_at, id). */
  async listMissions(
    actor: Actor,
    q: { status?: string[]; cursor?: string; limit: number },
  ): Promise<Schemas["MissionList"]> {
    let afterAt: string | null = null;
    let afterId: string | null = null;
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (
        !m ||
        !isStorableTimestamp(m[1]!) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(m[2]!)
      )
        throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
      afterAt = m[1]!;
      afterId = m[2]!;
    }
    const at = this.now();
    const statuses = q.status && q.status.length > 0 ? `{${q.status.join(",")}}` : null;
    const rows = (
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select * from core.driver_missions(${statuses}::text[], ${afterAt}::timestamptz, ${afterId}::uuid, ${q.limit + 1}, ${at.toISOString()}::timestamptz)`,
        ),
      )
    ).rows as MissionRow[];
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    const { items, rounds, callable } = await this.d.db.withActor(actor, async (tx) => ({
      items: await this.itemsOf(tx, page, at),
      rounds: await this.roundsOf(tx, page, at),
      callable: await this.callableOf(tx, page),
    }));
    return {
      items: page.map((r) =>
        toMission(
          r,
          items.get(r.id as string),
          rounds.get(r.id as string),
          callable.has(r.id as string),
        ),
      ),
      next_cursor:
        rows.length > q.limit && last
          ? Buffer.from(`${last.cursor_at as string}|${last.id as string}`, "utf8").toString(
              "base64url",
            )
          : null,
      server_time: at.toISOString(),
    };
  }

  /**
   * `POST /v1/parcels/{id}/validation-requests` (LIV-07, R401, T15): the definer `core.request_agent_validation` answers the request of this
   * parcel on this delivery mission, made now or before (one alert to the agents).
   */
  async requestAgentValidation(
    actor: Actor,
    parcelId: string,
  ): Promise<Schemas["AgentValidation"]> {
    const at = this.now().toISOString();
    try {
      const res = await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select core.request_agent_validation(${parcelId}::uuid, ${at}::timestamptz) as r`,
        ),
      );
      const r = (res.rows[0] as { r: { requested_at: string; validated_at: string | null } }).r;
      return agentValidationOf(r.requested_at, r.validated_at);
    } catch (error) {
      return this.missionError(error);
    }
  }

  /** The database's refusals, in the contract's words. The reason of a 55000 or a 22023 is in the hint. */
  private missionError(error: unknown): never {
    const code = pgCode(error);
    const hint = pgHint(error);
    if (code === "P0002") throw new ApiError("NOT_FOUND");
    if (code === "42501") throw new ApiError("ACCESS_DENIED");
    if (code === "55000" && (hint === "expired" || hint === "notOffered" || hint === "illegalMove"))
      throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: hint }]);
    const parcelState = hint === undefined ? null : /^parcelState:(\d+)$/.exec(hint);
    if (code === "55000" && parcelState)
      throw new ApiError("STATE_CONFLICT", [
        { name: `parcels[${parcelState[1]}].status`, reason: "illegalMove" },
      ]);
    if (code === "55000" && hint === "eventReused")
      throw new ApiError("STATE_CONFLICT", [{ name: "event_id", reason: "eventReused" }]);
    if (code === "55000" && hint === "offDuty")
      throw new ApiError("RULE_REFUSED", [{ name: "on_duty", reason: "offDuty" }]);
    if (
      code === "22023" &&
      (hint === "unknownBarcode" || hint === "duplicate" || hint === "parcels")
    )
      throw new ApiError("VALIDATION_FAILED", [
        { name: "parcels", reason: hint === "parcels" ? "invalid" : hint },
      ]);
    const unknownParcel = hint === undefined ? null : /^unknownParcel:(\d+)$/.exec(hint);
    if (code === "22023" && unknownParcel)
      throw new ApiError("VALIDATION_FAILED", [
        { name: `parcels[${unknownParcel[1]}].parcel_id`, reason: "unknownParcel" },
      ]);
    const photo = hint === undefined ? null : /^(unknownPhoto|photoUsed):(\d+)$/.exec(hint);
    if (code === "22023" && photo)
      throw new ApiError("VALIDATION_FAILED", [
        { name: `parcels[${photo[2]}].photo_id`, reason: photo[1]! },
      ]);
    const image =
      hint === undefined
        ? null
        : /^(unknownPhoto|photoUsed):(photo_id|signature_photo_id)$/.exec(hint);
    if (code === "22023" && image)
      throw new ApiError("VALIDATION_FAILED", [{ name: `proof.${image[2]}`, reason: image[1]! }]);
    if (code === "22023" && hint === "positionRequired")
      throw new ApiError("VALIDATION_FAILED", [{ name: "position", reason: "required" }]);
    if (code === "22023" && (hint === "unknownPhoto" || hint === "photoUsed"))
      throw new ApiError("VALIDATION_FAILED", [{ name: "photo_id", reason: hint }]);
    const indexed =
      hint === undefined ? null : /^(required|offline_failed_attempts):(\d+)$/.exec(hint);
    if (code === "22023" && indexed)
      throw new ApiError("VALIDATION_FAILED", [
        indexed[1] === "required"
          ? { name: `parcels[${indexed[2]}].reason_note`, reason: "required" }
          : { name: `parcels[${indexed[2]}].offline_failed_attempts`, reason: "invalid" },
      ]);
    if (code === "22023" && hint === "required")
      throw new ApiError("VALIDATION_FAILED", [{ name: "reason_note", reason: "required" }]);
    if (
      code === "22023" &&
      (hint === "reason_code" || hint === "reason_note" || hint === "position")
    )
      throw new ApiError("VALIDATION_FAILED", [{ name: hint, reason: "invalid" }]);
    if (code === "22023" && hint === "offline_failed_attempts")
      throw new ApiError("VALIDATION_FAILED", [
        { name: "proof.offline_failed_attempts", reason: "invalid" },
      ]);
    if (code === "22023" && (hint === "reason" || hint === "occurred_at"))
      throw new ApiError("VALIDATION_FAILED", [{ name: hint, reason: "invalid" }]);
    throw error;
  }

  /** `POST /v1/missions/{id}/accept`: the definer decides (replay by state, expired, notOffered, offDuty), under the locks. */
  async acceptMission(actor: Actor, id: string): Promise<Schemas["Mission"]> {
    const at = this.now();
    try {
      return await this.d.db.withActor(actor, async (tx) => {
        await tx.execute(
          sql`select core.accept_mission(${id}::uuid, ${at.toISOString()}::timestamptz)`,
        );
        const m = await this.oneMission(tx, id, at);
        if (!m) throw new ApiError("NOT_FOUND");
        // LIV-05, LIV-07: the departure made the parcels `in_transit`; the delivery codes are made now, once (a replay finds none to make).
        if (m.mission.kind === "delivery") {
          if (await this.makeDeliveryCodes(tx, m.mission, at)) {
            const again = await this.oneMission(tx, id, at);
            if (!again) throw new ApiError("NOT_FOUND");
            return again.mission;
          }
        }
        return m.mission;
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      return this.missionError(error);
    }
  }

  /** LIV-07: the codes of the accepted delivery leg's parcels that have none (`delivery-code-maker.ts`). True when codes were made. */
  private async makeDeliveryCodes(tx: Tx, mission: Schemas["Mission"], at: Date): Promise<boolean> {
    const targets = (
      await tx.execute(sql`select core.delivery_code_targets(${mission.id}::uuid) as id`)
    ).rows.map((r) => (r as { id: string }).id);
    if (targets.length === 0) return false;
    const made = await makeDeliveryCodeEntries(this.d.keys, targets, at);
    const stored = (
      await tx.execute(
        sql`select core.make_delivery_codes(${mission.id}::uuid, ${JSON.stringify(made.entries)}::jsonb, ${made.expiresAt.toISOString()}::timestamptz, ${at.toISOString()}::timestamptz) as id`,
      )
    ).rows.map((r) => (r as { id: string }).id);
    return stored.length > 0;
  }

  /**
   * `POST /v1/parcels/{id}/proofs` (LIV-06, R401, R402, T15, T16). THE ORDER OF THE ANSWERS is the contract's, steps 1 to 7: the body here
   * (the shape was checked by the contract's schema; `occurred_at` ahead of the skew, an unreadable time or position), then the definer
   * `core.parcel_proof`, under the locks: 404, the time before the acceptance (400), the replay, `eventReused`, the state, the gate, the compare.
   * The 422s are RETURNED by the definer (a raise would roll back the count of wrong codes) and thrown here, after the commit.
   * The code goes to the database only as its HMAC, and is never logged.
   */
  async createParcelProof(
    actor: Actor,
    parcelId: string,
    body: Schemas["ParcelProofRequest"],
  ): Promise<Schemas["ProofResult"]> {
    const received = this.now();
    const bad = (name: string, reason: string): never => {
      throw new ApiError("VALIDATION_FAILED", [{ name, reason }]);
    };
    // LIV-07: the body is checked by kind (RV-22: every refusal the input can reach answers 400 on its field before the database is asked).
    const proof = body.proof as Schemas["DeliveryProof"] | undefined;
    const kind = proof?.kind as string | undefined;
    if (kind !== "code" && kind !== "photo" && kind !== "signatureAndPhoto")
      bad("proof.kind", "invalid");
    const imageIds: { photo: string; signature: string | null } | null =
      proof?.kind === "photo"
        ? { photo: proof.photo_id, signature: null }
        : proof?.kind === "signatureAndPhoto"
          ? { photo: proof.photo_id, signature: proof.signature_photo_id }
          : null;
    if (proof?.kind === "code") {
      if (!new RegExp(`^[0-9]{${DELIVERY_CODE_DIGITS}}$`).test(String(proof.code)))
        bad("proof.code", "invalid");
    } else if (imageIds) {
      if (!isUuid(imageIds.photo)) bad("proof.photo_id", "invalid");
      if (imageIds.signature !== null && !isUuid(imageIds.signature))
        bad("proof.signature_photo_id", "invalid");
      // RV-22: the same image twice is the database's 400 too (kept there as the last line); the service answers it first.
      if (
        imageIds.signature !== null &&
        imageIds.signature.toLowerCase() === imageIds.photo.toLowerCase()
      )
        bad("proof.photo_id", "photoUsed");
    }
    if (!isStorableTimestamp(body.occurred_at) || Number.isNaN(Date.parse(body.occurred_at)))
      bad("occurred_at", "invalid");
    if (Date.parse(body.occurred_at) > received.getTime() + MISSION_EVENT_MAX_SKEW_MS)
      bad("occurred_at", "inTheFuture");
    if (!isStorableTimestamp(body.client_sent_at) || Number.isNaN(Date.parse(body.client_sent_at)))
      bad("client_sent_at", "invalid");
    const pos = positionOf(body.position, bad);
    if (proof?.kind === "photo" && pos.lat === null) bad("position", "required");
    // The instants go to the database in UTC: it refuses an offset past 15:59 that the contract's date-time allows (a 500 otherwise).
    const occurredAt = new Date(Date.parse(body.occurred_at)).toISOString();
    const sentAt = new Date(Date.parse(body.client_sent_at)).toISOString();
    let r: {
      outcome:
        "verified" | "rejected" | "codeInvalid" | "agentRequired" | "gate" | "kindNotAllowed";
      reason: Schemas["ProofRejectReason"] | null;
      attempts_left: number | null;
      mission_status: Schemas["MissionStatus"];
    };
    try {
      r = await this.d.db.withActor(actor, async (tx) => {
        const res =
          proof?.kind === "code"
            ? await tx.execute(
                sql`select core.parcel_proof(${parcelId}::uuid, ${body.event_id}::uuid, ${occurredAt}::timestamptz, ${sentAt}::timestamptz, ${pos.lat}::double precision, ${pos.lng}::double precision, ${pos.accuracy}::double precision, ${this.d.keys.mac(DELIVERY_CODE_PURPOSE, `${parcelId.toLowerCase()}:${proof.code}`)}, ${proof.checked_offline}::boolean, ${Math.min(proof.offline_failed_attempts, INT4_MAX)}::integer, ${PROVISIONAL.proofCodeLimit}::integer, ${PROVISIONAL.offlineCheckHours * 3600}::integer, ${MISSION_EVENT_MAX_SKEW_MS / 1000}::integer, ${received.toISOString()}::timestamptz) as r`,
              )
            : await tx.execute(
                sql`select core.parcel_proof_images(${parcelId}::uuid, ${body.event_id}::uuid, ${occurredAt}::timestamptz, ${sentAt}::timestamptz, ${pos.lat}::double precision, ${pos.lng}::double precision, ${pos.accuracy}::double precision, ${proof?.kind}, ${imageIds?.photo}::uuid, ${imageIds?.signature ?? null}::uuid, ${PROVISIONAL.proofCodeLimit}::integer, ${MISSION_EVENT_MAX_SKEW_MS / 1000}::integer, ${received.toISOString()}::timestamptz) as r`,
              );
        return (res.rows[0] as { r: typeof r }).r;
      });
    } catch (error) {
      return this.missionError(error);
    }
    if (r.outcome === "codeInvalid")
      throw new ApiError("RULE_REFUSED", [
        {
          name: "proof.code",
          reason: "codeInvalid",
          details: { attempts_left: Number(r.attempts_left) },
        },
      ]);
    if (r.outcome === "kindNotAllowed")
      throw new ApiError("RULE_REFUSED", [{ name: "proof.kind", reason: "proofKindNotAllowed" }]);
    if (r.outcome === "agentRequired" || r.outcome === "gate")
      throw new ApiError("RULE_REFUSED", [
        { name: proof?.kind === "code" ? "proof.code" : "proof.kind", reason: "agentRequired" },
      ]);
    return {
      parcel_id: parcelId,
      proof_status: r.outcome,
      reason: r.outcome === "verified" ? null : r.reason,
      mission_status: r.mission_status,
    };
  }

  /** `POST /v1/missions/{id}/refuse`: the reason is checked here first (400), then the definer decides. */
  async refuseMission(
    actor: Actor,
    id: string,
    reason: string,
  ): Promise<Schemas["MissionRefused"]> {
    const text = reason.trim();
    const points = [...text].length;
    // RV-22: a text the database would refuse (a NUL, a lone surrogate) is a 400 here, before anything is written.
    if (jsonbRefuses(text))
      throw new ApiError("VALIDATION_FAILED", [{ name: "reason", reason: "invalid" }]);
    if (points < MISSION_REFUSAL_REASON_MIN_CODE_POINTS)
      throw new ApiError("VALIDATION_FAILED", [{ name: "reason", reason: "minLength" }]);
    if (points > MISSION_REFUSAL_REASON_MAX_CODE_POINTS)
      throw new ApiError("VALIDATION_FAILED", [{ name: "reason", reason: "maxLength" }]);
    try {
      await this.d.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select core.refuse_mission(${id}::uuid, ${text}, ${this.now().toISOString()}::timestamptz)`,
        ),
      );
      return { id, status: "refused" };
    } catch (error) {
      return this.missionError(error);
    }
  }

  /**
   * `POST /v1/missions/{id}/events`, types `arrived`, `pickedUp`, `pickupFailed` and `deliveryFailed`.
   * THE ORDER OF THE ANSWERS (the same as in the definers `core.mission_arrived`, `mission_picked_up`, `mission_pickup_failed`,
   * `mission_delivery_failed`): 400 on
   * the body (`occurred_at` unreadable, ahead of the skew, or before the acceptance; the reason, the note, the barcodes, the position,
   * `client_sent_at`), then 404 (not his mission), then for a mission that can never take an event (proposed, refused, expired) 409
   * illegalMove, then the database: the replay of the same event (200, even when the mission has moved on, e.g. finished by a cancel, or
   * the photo is used), 409 eventReused, 409 illegalMove for the other states, then what only the database knows (400 on an unknown
   * barcode or photo, 409 on a parcel that is not `to_collect`). The mission is read in any state (S1).
   */
  async createMissionEvent(
    actor: Actor,
    id: string,
    body: Schemas["MissionEventRequest"],
  ): Promise<Schemas["Mission"]> {
    // RV-22: an unknown type is refused before any read or write.
    const type = body.type as string;
    if (
      type !== "arrived" &&
      type !== "pickedUp" &&
      type !== "pickupFailed" &&
      type !== "deliveryFailed"
    )
      throw new ApiError("STATE_CONFLICT", [{ name: "type", reason: "illegalMove" }]);
    const received = this.now();
    if (!isStorableTimestamp(body.occurred_at) || Number.isNaN(Date.parse(body.occurred_at)))
      throw new ApiError("VALIDATION_FAILED", [{ name: "occurred_at", reason: "invalid" }]);
    if (Date.parse(body.occurred_at) > received.getTime() + MISSION_EVENT_MAX_SKEW_MS)
      throw new ApiError("VALIDATION_FAILED", [{ name: "occurred_at", reason: "inTheFuture" }]);
    const extra = type === "arrived" ? null : this.eventExtra(body, received);
    try {
      return await this.d.db.withActor(actor, async (tx) => {
        const read = await this.oneMission(tx, id, received);
        if (!read) throw new ApiError("NOT_FOUND");
        const { mission } = read;
        // An `arrived` or `finished` mission may be a replay: the definer answers it first.
        const maybeReplay = mission.status === "arrived" || mission.status === "finished";
        const verdict = checkMissionMove(
          { kind: mission.kind, status: mission.status as MissionStatus },
          "arrived",
          null,
          [],
          "public",
        );
        if (!("ok" in verdict) && !maybeReplay)
          throw new ApiError("STATE_CONFLICT", [{ name: "status", reason: "illegalMove" }]);
        // RV-22: the event before the acceptance is refused here first; the definer keeps the same check as the last line. For `arrived`
        // only an accepted mission is looked at (its answers of 0033); the new types look at any mission that was accepted.
        if (
          (type === "arrived" ? mission.status === "accepted" : true) &&
          read.acceptedAt !== null &&
          Date.parse(body.occurred_at) < read.acceptedAt.getTime()
        )
          throw new ApiError("VALIDATION_FAILED", [{ name: "occurred_at", reason: "invalid" }]);
        const at = sql`${received.toISOString()}::timestamptz`;
        // UTC to PostgreSQL: an offset past 15:59 is a valid date-time that it refuses (a 500)
        const when = sql`${new Date(Date.parse(body.occurred_at)).toISOString()}::timestamptz`;
        const event = sql`${body.event_id}::uuid`;
        // R304 (D8): only the answer of a `pickedUp` says whether the delivery of the order is offered to this driver
        let delivery: { delivery_offered: boolean } | undefined;
        if (extra === null) {
          await tx.execute(sql`select core.mission_arrived(${id}::uuid, ${event}, ${when}, ${at})`);
        } else if (extra.type === "pickedUp") {
          const { rows } = await tx.execute(
            sql`select core.mission_picked_up(${id}::uuid, ${event}, ${when}, ${barcodes(extra.barcodes)}, ${extra.lat}::double precision, ${extra.lng}::double precision, ${extra.accuracy}::double precision, ${extra.untrusted}, ${at}) as outcome`,
          );
          const outcome = (rows[0] as { outcome: string }).outcome;
          delivery = { delivery_offered: outcome === "finished" || outcome === "replay" };
        } else if (extra.type === "deliveryFailed") {
          await tx.execute(
            sql`select core.mission_delivery_failed(${id}::uuid, ${event}, ${when}, ${JSON.stringify(extra.parcels)}::jsonb, ${extra.lat}::double precision, ${extra.lng}::double precision, ${extra.accuracy}::double precision, ${extra.untrusted}, ${PROVISIONAL.proofCodeLimit}::integer, ${at})`,
          );
        } else {
          await tx.execute(
            sql`select core.mission_pickup_failed(${id}::uuid, ${event}, ${when}, ${extra.reasonCode}, ${extra.note}, ${extra.photoId}::uuid, ${extra.lat}::double precision, ${extra.lng}::double precision, ${extra.accuracy}::double precision, ${extra.untrusted}, ${at})`,
          );
        }
        const after = await this.oneMission(tx, id, received);
        if (!after) throw new ApiError("NOT_FOUND");
        return { ...after.mission, ...delivery };
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      return this.missionError(error);
    }
  }

  /**
   * The body of a `pickedUp` or `pickupFailed`, checked BEFORE any read (RV-22: the database would refuse these too). 400 on the field
   * that is wrong. `client_sent_at` far from the reception (more than the skew) marks the phone's clock untrusted: it never refuses.
   */
  private eventExtra(body: Schemas["MissionEventRequest"], received: Date): EventExtra {
    const b = body as Record<string, unknown>;
    const bad = (name: string, reason: string): never => {
      throw new ApiError("VALIDATION_FAILED", [{ name, reason }]);
    };
    const sent = b.client_sent_at;
    let untrusted = false;
    if (sent !== undefined && sent !== null) {
      if (typeof sent !== "string" || !isStorableTimestamp(sent) || Number.isNaN(Date.parse(sent)))
        bad("client_sent_at", "invalid");
      untrusted =
        Math.abs(Date.parse(sent as string) - received.getTime()) > MISSION_EVENT_MAX_SKEW_MS;
    }
    const pos = positionOf(b.position, bad);
    if (b.type === "pickedUp") {
      const parcels = b.parcels;
      if (!Array.isArray(parcels) || parcels.length < 1) return bad("parcels", "required");
      if (parcels.some((c) => typeof c !== "string" || c === "" || jsonbRefuses(c)))
        return bad("parcels", "invalid");
      if (new Set(parcels).size !== parcels.length) return bad("parcels", "duplicate");
      return { type: "pickedUp", barcodes: parcels as string[], untrusted, ...pos };
    }
    if (b.type === "deliveryFailed") {
      const parcels = b.parcels;
      if (!Array.isArray(parcels) || parcels.length < 1) return bad("parcels", "required");
      const seen = new Set<string>();
      const clean = parcels.map((raw, i) => {
        const field = `parcels[${i}]`;
        if (typeof raw !== "object" || raw === null || Array.isArray(raw))
          return bad(field, "invalid");
        const e = raw as Record<string, unknown>;
        if (typeof e.parcel_id !== "string" || !UUID.test(e.parcel_id))
          return bad(`${field}.parcel_id`, "invalid");
        if (seen.has(e.parcel_id.toLowerCase())) return bad("parcels", "duplicate");
        seen.add(e.parcel_id.toLowerCase());
        const verdict = cleanFailureReason(
          typeof e.reason_code === "string" ? e.reason_code : "",
          typeof e.reason_note === "string" ? e.reason_note : null,
        );
        if ("refused" in verdict) {
          return verdict.refused === "reasonCode"
            ? bad(`${field}.reason_code`, "invalid")
            : bad(`${field}.reason_note`, verdict.refused);
        }
        if (typeof e.photo_id !== "string" || !UUID.test(e.photo_id))
          return bad(`${field}.photo_id`, "invalid");
        if (
          !Number.isSafeInteger(e.offline_failed_attempts) ||
          (e.offline_failed_attempts as number) < 0
        )
          return bad(`${field}.offline_failed_attempts`, "invalid");
        return {
          parcel_id: e.parcel_id,
          reason_code: verdict.reasonCode,
          reason_note: verdict.note,
          photo_id: e.photo_id,
          offline_failed_attempts: e.offline_failed_attempts as number,
        };
      });
      return { type: "deliveryFailed", parcels: clean, untrusted, ...pos };
    }
    const verdict = cleanFailureReason(
      typeof b.reason_code === "string" ? b.reason_code : "",
      typeof b.reason_note === "string" ? b.reason_note : null,
    );
    if ("refused" in verdict) {
      return verdict.refused === "reasonCode"
        ? bad("reason_code", "invalid")
        : bad("reason_note", verdict.refused);
    }
    if (typeof b.photo_id !== "string" || !UUID.test(b.photo_id)) return bad("photo_id", "invalid");
    return {
      type: "pickupFailed",
      reasonCode: verdict.reasonCode,
      note: verdict.note,
      photoId: b.photo_id,
      untrusted,
      ...pos,
    };
  }

  private tooMany(retryAfterMs: number): ApiError {
    return new ApiError("TOO_MANY_ATTEMPTS", [], secs(retryAfterMs));
  }
}
