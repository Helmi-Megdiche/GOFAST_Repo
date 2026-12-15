import { randomUUID } from "node:crypto";
import { isPinFormat } from "@fastgo/domain";
import type { Operator } from "../db/operator.ts";

// LIV-01 LIV-02 LIV-03 GH-205 T-sim, staging only: a test driver on the REAL API with fake data (Helmi, 14 Dec, Q3). After `pnpm build`:
// `pnpm --filter @fastgo/api driver:sim <command>`; see USAGE. It is a server-side client: it signs in with `transport: bearer` and keeps the
// `session_token` in memory only (every command signs in again; nothing is written to disk). The phone's id and the PIN come from the
// environment (SIM_DEVICE_ID, DRIVER_PIN), never from the command line. Offers are not made here: they come from the dispatch route
// `POST /v1/dispatch/assignments` (back-office or staff, Helmi 15 Dec), so there is no `offer` command.
//
// Guards, all before any call to the API (each has a test that fails without it):
//   1. NODE_ENV or APP_ENV = production: refused.
//   2. DATABASE_MIGRATOR_URL is needed and the database must have `fastgo.staging_enrol = on` (the same catalog read the enrolment
//      definers do, migration 0022). A phone this database enrols and signs in is therefore a staging one (guard 4 is that sign-in).
//   3. SIM_API_URL points at loopback, or at a host listed in STAGING_API_HOSTS (https only for the latter). Anything else is refused.
//   3b. (round 2, S1) before any sign-in, GET /v1/staging on that API (no redirect, no secret): it must answer 200 with
//      `staging_enrol: true`, the API's own read of the database setting. Guard 2 stays as an extra check, but it only proves the database
//      this machine can reach; this one proves the API that would receive the PIN.
//   4. (round 1, S4) HTTP_PROXY, HTTPS_PROXY, ALL_PROXY or NODE_USE_ENV_PROXY set (any case), or --use-env-proxy in NODE_OPTIONS: refused,
//      so "localhost" is never the proxy's view of localhost. Every fetch also refuses redirects (B1) and the session is signed out at the
//      end of every command (S3).
//
// Extension points, not built: positions (#223) join as a `position` command and a call in `pollOnce`'s loop; the other mission events
// (#230) join as more `type` values in `COMMANDS.arrived`'s body and one command each.

/** Hosts other than loopback the command may talk to. Add the staging host when the staging server exists (infra/servers/README.md). */
export const STAGING_API_HOSTS: readonly string[] = [];

/** The reason sent by `run --policy refuse`: a neutral test text, not a business value. */
export const FAKE_REFUSAL_REASON = "Test: refus simulé";

const DEFAULT_EVERY_S = 5;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USAGE = `usage (staging only; SIM_API_URL, SIM_DEVICE_ID, DRIVER_PIN, DATABASE_MIGRATOR_URL in the environment):
  driver:sim signin
  driver:sim duty on|off
  driver:sim missions
  driver:sim accept <mission-id>
  driver:sim refuse <mission-id> <reason>
  driver:sim arrived <mission-id>
  driver:sim run --policy accept|refuse|ignore [--every <seconds>] [--for <seconds>]`;

export type Policy = "accept" | "refuse" | "ignore";
export type Command =
  | { kind: "signin" }
  | { kind: "duty"; on: boolean }
  | { kind: "missions" }
  | { kind: "accept" | "arrived"; id: string }
  | { kind: "refuse"; id: string; reason: string }
  | { kind: "run"; policy: Policy; everyS: number; forS: number | undefined };

export function parseArgs(argv: string[]): Command {
  const bad = (why: string): never => {
    throw new Error(`${USAGE}\n(${why})`);
  };
  const [cmd, ...rest] = argv;
  const id = (): string => {
    const value = rest[0];
    return value !== undefined && UUID.test(value)
      ? value
      : bad(`${cmd} needs a mission id (uuid)`);
  };
  switch (cmd) {
    case "signin":
    case "missions":
      if (rest.length > 0) bad(`${cmd} takes no argument`);
      return { kind: cmd };
    case "duty":
      if (rest.length !== 1 || (rest[0] !== "on" && rest[0] !== "off")) bad("duty is on or off");
      return { kind: "duty", on: rest[0] === "on" };
    case "accept":
    case "arrived":
      if (rest.length !== 1) bad(`${cmd} takes one mission id`);
      return { kind: cmd, id: id() };
    case "refuse": {
      const missionId = id();
      const reason = rest.slice(1).join(" ").trim();
      if (!reason) bad("refuse needs a reason");
      return { kind: "refuse", id: missionId, reason };
    }
    case "run": {
      const flags = new Map<string, string>();
      for (let i = 0; i < rest.length; i += 2) {
        const name = rest[i];
        const value = rest[i + 1];
        if (!name?.startsWith("--") || value === undefined)
          bad(`${name ?? "a flag"} needs a value`);
        if (!["--policy", "--every", "--for"].includes(name as string))
          bad(`${name} is not an option`);
        flags.set(name as string, value as string);
      }
      const policy = flags.get("--policy");
      if (policy !== "accept" && policy !== "refuse" && policy !== "ignore")
        bad("--policy is accept, refuse or ignore");
      const seconds = (name: string): number | undefined => {
        const raw = flags.get(name);
        if (raw === undefined) return undefined;
        return /^\d+$/.test(raw) && Number(raw) > 0
          ? Number(raw)
          : bad(`${name} is a whole number of seconds, 1 or more`);
      };
      return {
        kind: "run",
        policy: policy as Policy,
        everyS: seconds("--every") ?? DEFAULT_EVERY_S,
        forS: seconds("--for"),
      };
    }
    default:
      return bad(cmd === undefined ? "a command is needed" : `${cmd} is not a command`);
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Guard 3. Returns the origin to call; throws a refusal otherwise. `hosts` is a parameter so a test can name a staging host. */
export function checkApiUrl(raw: string, hosts: readonly string[] = STAGING_API_HOSTS): string {
  const refuse = (why: string): never => {
    throw new Error(
      `SIM_API_URL ${why}: driver:sim talks only to localhost, 127.0.0.1, ::1 or a host of STAGING_API_HOSTS (it never reaches production)`,
    );
  };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return refuse("is not a URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") refuse("must be http or https");
  if (url.username || url.password) refuse("must not carry a login");
  if (LOOPBACK.has(url.hostname)) return url.origin;
  if (!hosts.includes(url.hostname)) refuse("names a host that is not allowed");
  if (url.protocol !== "https:") refuse("must use https for a host other than loopback");
  return url.origin;
}

// The same catalog read as the enrolment definers (migration 0022): database level, setrole 0. A session SET cannot turn it on.
const SWITCH_QUERY = `select 1 from pg_catalog.pg_db_role_setting s join pg_catalog.pg_database d on d.oid = s.setdatabase
  where d.datname = current_database() and s.setrole = 0 and 'fastgo.staging_enrol=on' = any (s.setconfig)`;

export type Clock = { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> };
export type Deps = {
  fetch: typeof globalThis.fetch;
  connect: (url: string) => Promise<Operator>;
  clock: Clock;
  /** Aborted by Ctrl-C (sim-main). */
  signal?: AbortSignal;
};
export type Out = { log: (line: string) => void; err: (line: string) => void };

type Reply = { status: number; json: unknown; retryAfter: string | null };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One short line for a status. Never the body of a sign-in, never a message (it is localised), only codes and field reasons. */
function describe(method: string, path: string, r: Reply): string {
  const json = isRecord(r.json) ? r.json : null;
  if (r.status >= 200 && r.status < 300) {
    if (path === "/v1/staging") return `staging_enrol=${String(json?.["staging_enrol"])}`;
    if (path === "/v1/driver/sessions")
      return `signed in, driver ${String(json?.["driver_id"] ?? "?")}`;
    if (json && Array.isArray(json["items"])) return `${json["items"].length} mission(s)`;
    if (json && "on_duty" in json) return `on_duty=${String(json["on_duty"])}`;
    if (json && "status" in json) return `mission ${String(json["status"])}`;
    return "ok";
  }
  const rawError = json?.["error"];
  const error = isRecord(rawError) ? (rawError as { code?: unknown; fields?: unknown }) : null;
  if (!error) return "no JSON body";
  const fields = Array.isArray(error.fields)
    ? (error.fields as { name?: unknown; reason?: unknown }[]).map(
        (f) => `${String(f.name)}: ${String(f.reason)}`,
      )
    : [];
  const parts = [String(error.code ?? "error")];
  if (fields.length > 0) parts.push(`(${fields.join(", ")})`);
  if (r.status === 429 && r.retryAfter) parts.push(`retry after ${r.retryAfter} s`);
  return parts.join(" ");
}

class Session {
  private token: string | undefined;
  /** Set when the server answered 401 after the sign-in: the session is gone, there is nothing to sign out or go off duty with. */
  dead = false;
  constructor(
    private readonly origin: string,
    private readonly deps: Deps,
    private readonly out: Out,
  ) {}

  /** Every line goes through here: the token is scrubbed, whatever a server echoes. */
  say(line: string): void {
    this.out.log(this.token ? line.split(this.token).join("***") : line);
  }

  /** Makes the call and logs one line. status 0 is a network failure. */
  async call(method: string, path: string, body?: unknown): Promise<Reply> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.token) headers["authorization"] = `Bearer ${this.token}`;
    let reply: Reply;
    try {
      const res = await this.deps.fetch(`${this.origin}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        // B1: a redirect would re-send the PIN and the device id to a host the guards never checked.
        redirect: "error",
      });
      if (res.status >= 300 && res.status < 400) {
        reply = { status: 0, json: null, retryAfter: null };
        this.say(`${method} ${path} -> redirect refused (${res.status}), not followed`);
        return reply;
      }
      const json = await res.json().catch(() => null);
      reply = { status: res.status, json, retryAfter: res.headers.get("retry-after") };
      if (res.status === 401 && this.token) this.dead = true;
      this.say(`${method} ${path} -> ${res.status} ${describe(method, path, reply)}`);
    } catch (error) {
      reply = { status: 0, json: null, retryAfter: null };
      this.say(`${method} ${path} -> network error: ${(error as Error).message}`);
    }
    return reply;
  }

  /**
   * S1 (Helmi, 15 Dec): the API tells its own staging switch, before any secret is sent. True only for a 200 whose body is exactly
   * `{ staging_enrol: true }`; a 404 (an API without the route), a redirect, a network error or anything else is false.
   */
  async apiIsStaging(): Promise<boolean> {
    const r = await this.call("GET", "/v1/staging");
    return r.status === 200 && isRecord(r.json) && r.json["staging_enrol"] === true;
  }

  async signIn(deviceId: string, pin: string): Promise<boolean> {
    const r = await this.call("POST", "/v1/driver/sessions", {
      device_id: deviceId,
      pin,
      transport: "bearer",
    });
    const token = (r.json as { session_token?: unknown } | null)?.session_token;
    if (r.status !== 201 || typeof token !== "string" || token === "") return false;
    this.token = token;
    return true;
  }

  /** S3: ends the server-side session. Best effort: a failure is a line, never a change of the exit code. */
  async signOut(): Promise<void> {
    if (!this.token || this.dead) return;
    await this.call("DELETE", "/v1/sessions");
  }

  setDuty = (on: boolean): Promise<Reply> => this.call("PUT", "/v1/driver/duty", { on_duty: on });
  accept = (id: string): Promise<Reply> => this.call("POST", `/v1/missions/${id}/accept`);
  refuse = (id: string, reason: string): Promise<Reply> =>
    this.call("POST", `/v1/missions/${id}/refuse`, { reason });
  arrived = (id: string): Promise<Reply> =>
    this.call("POST", `/v1/missions/${id}/events`, {
      event_id: randomUUID(),
      occurred_at: new Date(this.deps.clock.now()).toISOString().replace(/\.\d{3}Z$/, "Z"),
      type: "arrived",
    });
  missions = (query = ""): Promise<Reply> => this.call("GET", `/v1/missions${query}`);
}

const ok = (r: Reply): boolean => r.status >= 200 && r.status < 300;
type Mission = { id: string; status: string };

/** One page of the list, or null when the 200 body is not the contract's shape (a proxy page, a changed API). */
function parsePage(json: unknown): { items: Mission[]; next: string | null } | null {
  if (!isRecord(json) || !Array.isArray(json["items"])) return null;
  const items: Mission[] = [];
  for (const m of json["items"] as unknown[]) {
    if (!isRecord(m) || typeof m["id"] !== "string" || !UUID.test(m["id"])) return null;
    if (typeof m["status"] !== "string") return null;
    items.push({ id: m["id"], status: m["status"] });
  }
  const next = json["next_cursor"];
  if (next !== undefined && next !== null && typeof next !== "string") return null;
  return { items, next: next ?? null };
}

/** B2: the contract refuses duty off while a mission is accepted or arrived (409 STATE_CONFLICT, on_duty: activeMission). */
function isActiveMission(r: Reply): boolean {
  const error = isRecord(r.json) ? r.json["error"] : null;
  if (r.status !== 409 || !isRecord(error) || error["code"] !== "STATE_CONFLICT") return false;
  const fields = Array.isArray(error["fields"]) ? (error["fields"] as unknown[]) : [];
  return fields.some(
    (f) => isRecord(f) && f["name"] === "on_duty" && f["reason"] === "activeMission",
  );
}

/** The polling part of `run`. Returns 0 or 1; the caller always goes off duty after it, even when it throws. */
async function pollLoop(
  session: Session,
  command: Extract<Command, { kind: "run" }>,
  deps: Deps,
): Promise<number> {
  const { clock, signal } = deps;
  const end = command.forS ? clock.now() + command.forS * 1000 : Number.POSITIVE_INFINITY;
  const seen = new Set<string>();
  while (!signal?.aborted && clock.now() < end) {
    // One poll: the pages of the proposed missions, then the policy for each new one.
    const fresh: Mission[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query: string = `?status=proposed${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const r = await session.missions(query);
      if (!ok(r)) return 1;
      const parsed = parsePage(r.json);
      if (!parsed) {
        session.say("unexpected response shape from GET /v1/missions: run stopped");
        return 1;
      }
      for (const m of parsed.items) if (m.status === "proposed" && !seen.has(m.id)) fresh.push(m);
      cursor = parsed.next;
      if (!cursor) break;
    }
    for (const m of fresh) {
      if (signal?.aborted) break;
      if (command.policy === "ignore") {
        seen.add(m.id);
        session.say(`mission ${m.id}: ignored, left to expire (R303)`);
        continue;
      }
      const r =
        command.policy === "accept"
          ? await session.accept(m.id)
          : await session.refuse(m.id, FAKE_REFUSAL_REASON);
      if (session.dead) return 1;
      // A network error or a 5xx is tried again at the next poll (accept and refuse replay by state); any answer is final.
      if (r.status !== 0 && r.status < 500) seen.add(m.id);
    }
    if (signal?.aborted) break;
    await clock.sleep(Math.max(0, Math.min(command.everyS * 1000, end - clock.now())), signal);
  }
  return 0;
}

/** The `run` loop: on duty, applies the policy once to each new proposed mission, off duty at the end, on Ctrl-C or on a failure. */
async function runLoop(
  session: Session,
  command: Extract<Command, { kind: "run" }>,
  deps: Deps,
): Promise<number> {
  const duty = await session.setDuty(true);
  if (!ok(duty)) return 1;
  session.say(
    `on duty; policy ${command.policy}, every ${command.everyS} s${command.forS ? `, for ${command.forS} s` : ", until Ctrl-C"}`,
  );
  let code: number;
  try {
    code = await pollLoop(session, command, deps);
  } catch (error) {
    session.say(`unexpected error: ${(error as Error).message}`);
    code = 1;
  }
  if (session.dead) {
    session.say("session ended by the server (401): cannot go off duty from here");
    return 1;
  }
  if (deps.signal?.aborted) session.say("interrupted");
  const off = await session.setDuty(false);
  if (ok(off)) return code;
  if (isActiveMission(off)) {
    // Expected after `--policy accept`: the contract keeps a driver with an accepted or arrived mission on duty.
    session.say("still holds active missions, stays on duty");
    return code;
  }
  return 1;
}

/** Returns the exit code. The PIN is never printed, and the session token is scrubbed from every line. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  out: Out,
  deps: Deps,
): Promise<number> {
  // Guards 1 to 3: nothing below touches the database or the API until they pass.
  const isProd = (v: string | undefined): boolean =>
    ["production", "prod"].includes((v ?? "").trim().toLowerCase());
  if (isProd(env["NODE_ENV"]) || isProd(env["APP_ENV"])) {
    out.err(
      "driver:sim is for staging and tests only; it refuses NODE_ENV or APP_ENV production (enrolment is G-30, #189)",
    );
    return 1;
  }
  const proxied = Object.keys(env).filter(
    (k) => /^(http_proxy|https_proxy|all_proxy|node_use_env_proxy)$/i.test(k) && env[k]?.trim(),
  );
  if (proxied.length > 0 || /--use-env-proxy/.test(env["NODE_OPTIONS"] ?? "")) {
    out.err(
      "driver:sim refuses to start with HTTP_PROXY, HTTPS_PROXY, ALL_PROXY, NODE_USE_ENV_PROXY or --use-env-proxy set: a proxy changes where localhost leads",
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
  const deviceId = env["SIM_DEVICE_ID"] ?? "";
  if (!UUID.test(deviceId)) {
    out.err("SIM_DEVICE_ID must be the device_id printed by driver:enrol (a uuid)");
    return 1;
  }
  const dbUrl = env["DATABASE_MIGRATOR_URL"];
  if (!dbUrl) {
    out.err(
      "DATABASE_MIGRATOR_URL is not set (the operator's login, direct connection): driver:sim reads the staging switch with it",
    );
    return 1;
  }
  let origin: string;
  try {
    origin = checkApiUrl(env["SIM_API_URL"] ?? "");
  } catch (error) {
    out.err((error as Error).message);
    return 1;
  }
  let on: boolean;
  try {
    const client = await deps.connect(dbUrl);
    try {
      const rows = ((await client.query(SWITCH_QUERY)) as { rows?: unknown[] }).rows ?? [];
      on = rows.length > 0;
    } finally {
      await client.close().catch(() => undefined);
    }
  } catch (error) {
    out.err(`could not read fastgo.staging_enrol from the database: ${(error as Error).message}`);
    return 1;
  }
  if (!on) {
    out.err(
      "fastgo.staging_enrol is not on in this database: driver:sim runs on staging only (infra/servers/README.md)",
    );
    return 1;
  }

  const session = new Session(origin, deps, out);
  try {
    // S1: the guard that ties the switch to the API actually called (the database above may be another one: a tunnel, a local copy).
    if (!(await session.apiIsStaging())) {
      out.err(
        "the API at SIM_API_URL does not say it is a staging one (GET /v1/staging must answer 200 with staging_enrol true): no PIN is sent",
      );
      return 1;
    }
    if (!(await session.signIn(deviceId, pin))) return 1;
    return await execute(session, command, deps);
  } catch (error) {
    session.say(`unexpected error: ${(error as Error).message}`);
    return 1;
  } finally {
    await session.signOut().catch(() => undefined);
  }
}

async function execute(session: Session, command: Command, deps: Deps): Promise<number> {
  switch (command.kind) {
    case "signin":
      return 0;
    case "duty":
      return ok(await session.setDuty(command.on)) ? 0 : 1;
    case "missions":
      return ok(await session.missions()) ? 0 : 1;
    case "accept":
      return ok(await session.accept(command.id)) ? 0 : 1;
    case "refuse":
      return ok(await session.refuse(command.id, command.reason)) ? 0 : 1;
    case "arrived":
      return ok(await session.arrived(command.id)) ? 0 : 1;
    case "run":
      return runLoop(session, command, deps);
  }
}
