import { randomUUID } from "node:crypto";
import { isPinFormat } from "@fastgo/domain";
import { Keys } from "../auth/crypto.ts";
import { Passwords } from "../auth/password.ts";
import { connectOperator } from "../db/operator.ts";
import { deviceHashOf, pinSecretOf } from "./driver.service.ts";

// GH-205 DA1, staging only until the enrolment PR (G-30; #189: Logistics registers the phone in the back-office, an SMS code at
// first launch, then the PIN). After `pnpm build`: `pnpm --filter @fastgo/api driver:enrol --driver <account-id> [--label <text>]` or
// `... --name "<full name>" --phone +216XXXXXXXX [--label <text>]` (creates the driver account first). The PIN comes from the
// environment (DRIVER_PIN), never from the command line (it would show in the process list and the shell history). It connects with
// DATABASE_MIGRATOR_URL (the operator's login) and calls the definers core.driver_create_account and core.driver_enrol, which audit.
// The database must have `fastgo.staging_enrol = on` too (set by hand on staging only, infra/servers/README.md): the definers refuse
// without it, whatever this process says about its environment. The phone's device_id is made here and printed once: it is not stored, only its HMAC (AUTH_SECRET, the API's key).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USAGE = `usage (staging only, DRIVER_PIN in the environment):
  driver:enrol --driver <account-id> [--label <text>] [--platform android|ios]
  driver:enrol --name "<full name>" --phone +216XXXXXXXX [--label <text>] [--platform android|ios]`;
const PLATFORMS = ["android", "ios"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** `platform` (R305): an iPhone needs the app open to send positions, an Android phone sends them in the background. Absent: not judged. */
export type Command =
  | { driver: string; label: string | undefined; platform?: Platform }
  | { name: string; phone: string; label: string | undefined; platform?: Platform };

export function parseArgs(argv: string[]): Command {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!name?.startsWith("--") || value === undefined)
      throw new Error(`${USAGE}\n(${name ?? "a flag"} needs a value)`);
    if (!["--driver", "--name", "--phone", "--label", "--platform"].includes(name))
      throw new Error(`${USAGE}\n(${name} is not an option)`);
    flags.set(name, value);
  }
  const label = flags.get("--label")?.trim() || undefined;
  const platformFlag = flags.get("--platform");
  if (platformFlag !== undefined && !(PLATFORMS as readonly string[]).includes(platformFlag))
    throw new Error(`${USAGE}\n(--platform is android or ios)`);
  const platform = platformFlag as Platform | undefined;
  const driver = flags.get("--driver");
  if (driver !== undefined) {
    if (flags.has("--name") || flags.has("--phone"))
      throw new Error(`${USAGE}\n(--driver or --name/--phone, not both)`);
    if (!UUID.test(driver)) throw new Error(`${USAGE}\n(--driver is the uuid of a driver account)`);
    return { driver, label, ...(platform ? { platform } : {}) };
  }
  const name = flags.get("--name")?.trim();
  const phone = flags.get("--phone");
  if (!name || !phone) throw new Error(`${USAGE}\n(--name and --phone go together)`);
  return { name, phone, label, ...(platform ? { platform } : {}) };
}

type Queryable = { query(text: string, values?: unknown[]): Promise<unknown> };
const firstValue = (r: unknown): string =>
  String(Object.values((r as { rows: Record<string, unknown>[] }).rows[0] ?? {})[0]);

/** Enrols a new phone: returns the account and the phone's device_id, made here. */
export async function enrol(
  client: Queryable,
  keys: Keys,
  passwords: Passwords,
  command: Command,
  pin: string,
): Promise<{ driverId: string; deviceId: string }> {
  const deviceId = randomUUID();
  const pinHash = await passwords.hash(pinSecretOf(keys, pin));
  // One transaction: a refused enrolment leaves no driver account behind.
  await client.query("begin");
  try {
    const driverId =
      "driver" in command
        ? command.driver
        : firstValue(
            await client.query("select core.driver_create_account($1, $2)", [
              command.name,
              command.phone,
            ]),
          );
    const phone = [driverId, deviceHashOf(keys, deviceId), pinHash, command.label ?? null];
    if (command.platform)
      await client.query("select core.driver_enrol($1::uuid, $2, $3, $4, $5)", [
        ...phone,
        command.platform,
      ]);
    else await client.query("select core.driver_enrol($1::uuid, $2, $3, $4)", phone);
    await client.query("commit");
    return { driverId, deviceId };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}

export type Out = { log: (line: string) => void; err: (line: string) => void };

/** Returns the exit code. Nothing is printed that could hold a secret except the one device_id. The PIN is never printed. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  out: Out,
): Promise<number> {
  if (env["NODE_ENV"] === "production" || env["APP_ENV"] === "production") {
    out.err(
      "driver:enrol is for staging and tests only; it refuses NODE_ENV or APP_ENV production (enrolment is G-30, #189)",
    );
    return 1;
  }
  let command: Command;
  try {
    command = parseArgs(argv);
  } catch (error) {
    out.err((error as Error).message);
    return 1;
  }
  const pin = env["DRIVER_PIN"] ?? "";
  if (!isPinFormat(pin)) {
    out.err(
      "DRIVER_PIN must be set to the PIN, digits only, of the length the domain sets (DRIVER_PIN_LENGTH)",
    );
    return 1;
  }
  const url = env["DATABASE_MIGRATOR_URL"];
  if (!url) {
    out.err("DATABASE_MIGRATOR_URL is not set (the operator's login, direct connection)");
    return 1;
  }
  let keys: Keys;
  try {
    keys = new Keys(env["AUTH_SECRET"] ?? "");
  } catch {
    out.err(
      "AUTH_SECRET must be the API's (at least 32 characters): the phone is looked up by its HMAC",
    );
    return 1;
  }
  let client: Awaited<ReturnType<typeof connectOperator>> | undefined;
  try {
    client = await connectOperator(url);
    const done = await enrol(client, keys, new Passwords(), command, pin);
    out.log(
      `Enrolled a phone for driver ${done.driverId}. Its device_id, shown once and not stored:`,
    );
    out.log(done.deviceId);
    return 0;
  } catch (error) {
    out.err((error as Error).message);
    return 1;
  } finally {
    await client?.close().catch(() => undefined);
  }
}
