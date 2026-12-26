import type { components } from "@fastgo/contract";
import { CODE_LENGTH, isPinFormat, normalizePhone } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import { LIMITS } from "../auth/auth.service.ts";
import { type Keys, sixDigitCode } from "../auth/crypto.ts";
import { ipKey } from "../auth/ip.ts";
import { SMS_TOPIC } from "../auth/outbox-worker.ts";
import type { Passwords } from "../auth/password.ts";
import type { PhoneChecks, Purpose } from "../auth/phone-check.ts";
import type { RateLimiter } from "../auth/rate-limit.ts";
import type { Redis } from "../auth/redis.ts";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { UUID } from "../http/cursor.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { bad, check } from "../me/me.service.ts";
import { PROVISIONAL } from "../provisional.ts";
import { deviceHashOf, deviceSignInKeyOf, pinKeyOf, pinSecretOf } from "./driver.service.ts";

type Schemas = components["schemas"];
type Item = Schemas["DriverListItem"];
const PURPOSE: Purpose = "driverRegistration";
const HOUR = 3_600_000;

type Row = Omit<
  Item,
  "papers" | "last_seen_at" | "phone_registration_until" | "access_closed_at"
> & {
  licence: Item["papers"]["licence"];
  insurance: Item["papers"]["insurance"];
  inspection: Item["papers"]["inspection"];
  last_seen_at: string | Date | null;
  phone_registration_until: string | Date | null;
  access_closed_at: string | Date | null;
};

const stamp = (v: string | Date | null) => (v === null ? null : new Date(v).toISOString());
const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

const toItem = (r: Row): Item => ({
  driver_id: r.driver_id,
  name: r.name,
  phone: r.phone,
  on_duty: r.on_duty,
  last_seen_at: stamp(r.last_seen_at),
  device_platform: r.device_platform,
  vehicle_kind: r.vehicle_kind,
  vehicle: r.vehicle,
  zones: r.zones,
  licence_until: r.licence_until,
  insurance_until: r.insurance_until,
  inspection_until: r.inspection_until,
  papers: { licence: r.licence, insurance: r.insurance, inspection: r.inspection },
  renewals: r.renewals,
  phone_registration_until: stamp(r.phone_registration_until),
  access_closed_at: stamp(r.access_closed_at),
});

const DRIVER_REFUSALS = [
  "openMission",
  "parcelsHeld",
  "openCashSession",
  "accessClosed",
  "workChanged",
];

/** ZB3: what the definers of 0185 refuse on the driver, every reason at once (the hint, comma-separated). */
export function driverRefusal(error: unknown): ApiError | undefined {
  if (pgCode(error) !== "55000") return undefined;
  const reasons = (pgHint(error) ?? "").split(",");
  return reasons.every((r) => DRIVER_REFUSALS.includes(r))
    ? new ApiError(
        "STATE_CONFLICT",
        reasons.map((reason) => ({ name: "driver", reason })),
      )
    : undefined;
}

/** The list's cursor: `[name, id]` of the last row. A NUL or a lone surrogate cannot reach the database (RV-22). */
function cursorOf(cursor: string): [string, string] {
  try {
    const [name, id, ...rest] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [
      unknown,
      unknown,
    ];
    if (rest.length === 0 && typeof name === "string" && typeof id === "string" && UUID.test(id)) {
      check(bad("cursor", name, false));
      return [name, id];
    }
  } catch {
    // not our cursor: refused below
  }
  throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
}

/**
 * The staff writes that may tell whether a phone has an account (createDriver, openDriverPhoneRegistration, and since GH-62 the
 * acceptance of a driver application): one counter per person, in a rolling window (PROVISIONAL.driverStaffWrites).
 */
export async function countDriverStaffWrite(
  limiter: RateLimiter,
  actor: Actor,
  at: Date,
): Promise<void> {
  const { limit, windowMs } = PROVISIONAL.driverStaffWrites;
  const r = await limiter.slide(`rl:driver-staff:${actor.userId}`, limit, windowMs, at.getTime());
  if (!r.allowed) throw new ApiError("TOO_MANY_ATTEMPTS", [], secs(r.retryAfterMs));
}

/**
 * BO-11, LIV-01 (#189): the drivers of the back-office, and the registration of a driver's phone (staff open it; at first launch the
 * driver proves the number by SMS, enrols the phone and picks the PIN). The database answers through the definers of 0106, which read the
 * staff member's stored role. No phone, code, PIN or `device_id` is logged.
 */
export class RegistrationService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      db: Db;
      redis: Redis;
      keys: Keys;
      passwords: Passwords;
      limiter: RateLimiter;
      checks: PhoneChecks;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  // ---- staff (DR19) --------------------------------------------------------------------------------

  async list(
    actor: Actor,
    q: { cursor?: string; limit: number; closed: boolean },
  ): Promise<Schemas["DriverList"]> {
    const after = q.cursor ? cursorOf(q.cursor) : null;
    const { rows, total } = await this.staff(actor, async (tx) => ({
      rows: await this.rows(tx, { after, limit: q.limit + 1, closed: q.closed }),
      total: (
        await tx.execute(
          sql`select core.driver_renewals_total(${PROVISIONAL.paperRenewalDays}::integer, ${this.now().toISOString()}::timestamptz) as n`,
        )
      ).rows[0] as { n: number },
    }));
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      renewals_total: total.n,
      items: page.map(toItem),
      next_cursor:
        rows.length > q.limit && last
          ? Buffer.from(JSON.stringify([last.name, last.driver_id]), "utf8").toString("base64url")
          : null,
    };
  }

  get(actor: Actor, id: string): Promise<Item> {
    return this.staff(actor, (tx) => this.one(tx, id));
  }

  async create(actor: Actor, body: Schemas["DriverCreate"]): Promise<Item> {
    const name = this.nameOf(body.name);
    const phone = this.phoneOf(body.phone);
    // Counted before anything tells whether the phone has an account (the route cannot be used to probe many numbers).
    await this.countStaffWrite(actor);
    return this.staff(actor, async (tx) => {
      const made = (await tx.execute(sql`select core.create_driver(${name}, ${phone}) as id`))
        .rows[0] as { id: string };
      return this.one(tx, made.id);
    });
  }

  async openRegistration(
    actor: Actor,
    id: string,
    body: Schemas["DriverPhoneRegistrationRequest"],
  ): Promise<Item> {
    const phone = this.phoneOf(body.phone);
    await this.countStaffWrite(actor);
    const at = this.now();
    const until = new Date(at.getTime() + PROVISIONAL.driverRegistrationHours * HOUR);
    return this.staff(actor, async (tx) => {
      await tx.execute(
        sql`select core.open_driver_registration(${id}::uuid, ${phone}, ${at.toISOString()}::timestamptz, ${until.toISOString()}::timestamptz)`,
      );
      return this.one(tx, id);
    });
  }

  /** ZB3 (DR19): the four below replay by state and answer the driver as they are now. */
  cancelRegistration(actor: Actor, id: string): Promise<Item> {
    return this.write(
      actor,
      id,
      sql`select core.cancel_driver_registration(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
    );
  }

  rename(actor: Actor, id: string, body: Schemas["DriverChange"]): Promise<Item> {
    const name = this.nameOf(body.name);
    return this.write(
      actor,
      id,
      sql`select core.rename_driver(${id}::uuid, ${name}, ${this.now().toISOString()}::timestamptz)`,
    );
  }

  /** The definer removes the phone, which ends its sessions, and refuses while work or cash is open (R702). */
  close(actor: Actor, id: string): Promise<Item> {
    return this.write(
      actor,
      id,
      sql`select core.close_driver(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
    );
  }

  /** WA5: the driver cannot be reached. The definer releases the work, declares the open cash as 0 and closes the access, in one transaction. */
  closeUnreachable(
    actor: Actor,
    id: string,
    body: Schemas["DriverCloseUnreachable"],
  ): Promise<Item> {
    check(bad("reason", body.reason, false));
    return this.write(
      actor,
      id,
      sql`select core.close_unreachable_driver(${id}::uuid, ${body.reason}, ${this.now().toISOString()}::timestamptz)`,
    );
  }

  reopen(actor: Actor, id: string): Promise<Item> {
    return this.write(
      actor,
      id,
      sql`select core.reopen_driver(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
    );
  }

  private write(actor: Actor, id: string, work: SQL): Promise<Item> {
    return this.staff(actor, async (tx) => {
      await tx.execute(work);
      return this.one(tx, id);
    });
  }

  private nameOf(raw: string): string {
    check(bad("name", raw, false));
    const name = raw.trim();
    if (!name) throw new ApiError("VALIDATION_FAILED", [{ name: "name", reason: "required" }]);
    return name;
  }

  private countStaffWrite(actor: Actor): Promise<void> {
    return countDriverStaffWrite(this.d.limiter, actor, this.now());
  }

  private async rows(
    tx: Tx,
    q: { id?: string; after?: [string, string] | null; limit: number; closed?: boolean },
  ): Promise<Row[]> {
    const work: SQL = sql`select * from core.driver_list_rows(${q.id ?? null}::uuid, ${q.after?.[0] ?? null}::text,
      ${q.after?.[1] ?? null}::uuid, ${q.limit}::integer, ${this.now().toISOString()}::timestamptz,
      ${PROVISIONAL.paperRenewalDays}::integer, ${q.closed ?? false}::boolean)`;
    return (await tx.execute(work)).rows as Row[];
  }

  private async one(tx: Tx, id: string): Promise<Item> {
    const row = (await this.rows(tx, { id, limit: 1 }))[0];
    if (!row) throw new ApiError("NOT_FOUND");
    return toItem(row);
  }

  private async staff<T>(actor: Actor, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.d.db.withActor(actor, work);
    } catch (error) {
      const code = pgCode(error);
      if (code === "42501") throw new ApiError("ACCESS_DENIED");
      if (code === "P0002") throw new ApiError("NOT_FOUND");
      // The only unique value these writes set is the phone (R101), checked first; this also catches the race.
      if (code === "23505")
        throw new ApiError("RULE_REFUSED", [{ name: "phone", reason: "phoneTaken" }]);
      if (code === "55000" && pgHint(error) === "activePhone")
        throw new ApiError("STATE_CONFLICT", [{ name: "phone", reason: "activePhone" }]);
      throw driverRefusal(error) ?? error;
    }
  }

  // ---- the first launch (public) ---------------------------------------------------------------------

  /**
   * The same limits and order as `createPhoneCheck`. A number with no open registration gets the same work and the same answer; its
   * outbox row carries `skip`, no phone and no code. The code is bound to the phone only: a per-device scope would multiply the guesses.
   */
  async sendCode(
    body: Schemas["DriverRegistrationCodeRequest"],
    ctx: { ip: string; locale: string },
  ): Promise<{ expires_at: string; resend_at: string }> {
    await this.limitIp("code-ip", ctx.ip, LIMITS.codeSendPerIp);
    const phone = this.phoneOf(body.phone);
    const open = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(
          sql`select core.driver_registration_open(${phone}, ${this.now().toISOString()}::timestamptz) as ok`,
        ),
      )
    ).rows[0] as { ok: boolean } | undefined;
    const code = sixDigitCode(CODE_LENGTH);
    const sent = await this.d.checks.send(phone, PURPOSE, code);
    if (!sent.ok) throw this.tooMany(sent.retryAfterMs);
    const payload = open?.ok
      ? { kind: "code", purpose: PURPOSE, phone, code, locale: ctx.locale }
      : { kind: "code", purpose: PURPOSE, skip: true };
    await this.d.db.withNoActor((tx) =>
      tx.execute(
        sql`insert into core.outbox (topic, payload) values (${SMS_TOPIC}, ${JSON.stringify(payload)}::jsonb)`,
      ),
    );
    return {
      expires_at: new Date(sent.expiresAt).toISOString(),
      resend_at: new Date(sent.resendAt).toISOString(),
    };
  }

  /**
   * The order of the contract: the PIN's length (400), the per-IP limit (429), the `device_id` (422), then the code. Nothing before the
   * code check spends the code. The PIN is hashed once the code is right, whether or not a registration is open.
   */
  async register(
    body: Schemas["DriverRegistrationRequest"],
    ctx: { ip: string },
  ): Promise<Schemas["DriverDeviceHint"]> {
    if (!isPinFormat(body.pin))
      throw new ApiError("VALIDATION_FAILED", [{ name: "pin", reason: "invalid" }]);
    await this.limitIp("driver-register-ip", ctx.ip, LIMITS.codeVerifyPerIp);
    const phone = this.phoneOf(body.phone);
    const hash = deviceHashOf(this.d.keys, body.device_id);
    if (await this.phoneInUse(hash)) throw this.deviceTaken();

    const r = await this.d.checks.verify(phone, PURPOSE, body.code);
    if (!r.ok) {
      if (r.reason === "locked") throw this.tooMany(r.retryAfterMs);
      if (r.reason === "wrong")
        await this.d.db.withNoActor((tx) =>
          tx.execute(
            sql`select core.driver_registration_wrong_code(${phone}, ${this.now().toISOString()}::timestamptz, ${PROVISIONAL.driverRegistrationMaxWrongCodes}::integer)`,
          ),
        );
      throw this.codeRefused(r.reason, r.attemptsLeft);
    }
    await this.d.checks.consume(r.checkId, phone, PURPOSE);
    const pinHash = await this.d.passwords.hash(pinSecretOf(this.d.keys, body.pin));
    let driverId: string | null;
    try {
      const row = (
        await this.d.db.withNoActor((tx) =>
          tx.execute(
            sql`select core.driver_register_device(${phone}, ${hash}, ${pinHash}, ${body.platform}, ${this.now().toISOString()}::timestamptz) as id`,
          ),
        )
      ).rows[0] as { id: string | null };
      driverId = row.id;
    } catch (error) {
      if (pgCode(error) === "23505") throw this.deviceTaken();
      throw error;
    }
    if (!driverId) throw this.codeRefused("noCode", 0);
    // After the commit (RV-22): the wrong PINs, the lock and this phone's own count do not outlive the former PIN.
    await this.d.redis.del(pinKeyOf(this.d.keys, driverId), deviceSignInKeyOf(this.d.keys, hash));
    const hint = (
      await this.d.db.withNoActor((tx) =>
        tx.execute(sql`select first_name from core.driver_device_hint(${hash})`),
      )
    ).rows[0] as { first_name: string | null } | undefined;
    return { first_name: hint?.first_name ?? "", locked_until: null };
  }

  private async phoneInUse(hash: string): Promise<boolean> {
    const found = await this.d.db.withNoActor((tx) =>
      tx.execute(sql`select 1 from core.driver_device_hint(${hash})`),
    );
    return found.rows.length > 0;
  }

  private deviceTaken(): ApiError {
    return new ApiError("RULE_REFUSED", [{ name: "device_id", reason: "deviceTaken" }]);
  }

  /** As `verifyPhoneCheck` answers a refused code. */
  private codeRefused(reason: "wrong" | "expired" | "noCode", attemptsLeft: number): ApiError {
    return new ApiError("RULE_REFUSED", [
      { name: "code", reason, details: { attempts_left: attemptsLeft } },
    ]);
  }

  private async limitIp(scope: string, ip: string, cfg: { limit: number; windowMs: number }) {
    const key = `rl:${scope}:${this.d.keys.mac(scope, ipKey(ip))}`;
    const r = await this.d.limiter.hit(key, cfg.limit, cfg.windowMs);
    if (!r.allowed) throw this.tooMany(r.retryAfterMs);
  }

  private tooMany(retryAfterMs: number): ApiError {
    return new ApiError("TOO_MANY_ATTEMPTS", [], secs(retryAfterMs));
  }

  private phoneOf(raw: string): string {
    const phone = normalizePhone(raw);
    if (!phone) throw new ApiError("VALIDATION_FAILED", [{ name: "phone", reason: "format" }]);
    return phone;
  }
}
