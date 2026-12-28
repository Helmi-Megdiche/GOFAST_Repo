import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Redis } from "ioredis";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { authOptions } from "../auth/wiring.ts";
import { createRedis } from "../auth/redis.ts";
import { FakeSmsSender } from "../auth/sms.ts";
import { FakeEmailSender } from "../mail/sender.ts";
import { Db } from "../db/index.ts";
import { apiShutdownSteps, workerShutdownSteps } from "../lifecycle.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions, pricingOptions } from "../pricing/wiring.ts";
import { onShutdown } from "../shutdown.ts";
import { startWorkerLoops } from "../worker-loops.ts";
import { freePort } from "./free-port.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-118: SIGTERM on the api and the worker, in-process (a fake signal source and a fake exit, so it runs on
// Windows too), then once with a real signal on a real process (last block). The database is held with a lock taken by the
// test's own connection, so a request or a job is really in flight when the signal comes.

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await settle(25);
  }
  await fresh();
  const activity = await testDb.superClient.query(
    "select usename, state, wait_event_type, left(query, 70) as q from pg_stat_activity where datname = 'fastgo' and pid <> pg_backend_pid()",
  );
  throw new Error(`Timed out waiting for: ${what}. Activity: ${JSON.stringify(activity.rows)}`);
}

/** The fake process: signals are an emitter, exit records its code. */
function fakeProcess() {
  const signals = new EventEmitter();
  const exits: number[] = [];
  const logged: Array<Record<string, unknown>> = [];
  let done!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (done = resolve));
  return {
    signals,
    exits,
    logged,
    exited,
    options: {
      signals,
      log: (e: Record<string, unknown>) => logged.push(e),
      exit: (code: number) => {
        exits.push(code);
        done(code);
      },
    },
  };
}

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redisUrl: string;
beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  redisUrl = r.url;
  stopRedis = r.stop;
});
afterAll(async () => {
  rmSync(BUNDLE, { recursive: true, force: true });
  await stopRedis?.();
  await testDb?.stop();
});

const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
// The test holds a transaction (it takes the lock): inside one, pg_stat_activity is a snapshot taken at its first read.
const fresh = async () => void (await q("select pg_stat_clear_snapshot()"));
async function connectionsOf(login: string): Promise<number> {
  await fresh();
  const r = await q(
    "select count(*)::int as n from pg_stat_activity where usename = $1 and pid <> pg_backend_pid()",
    [login],
  );
  return Number(r.rows[0].n);
}
async function waitingOf(login: string): Promise<number> {
  await fresh();
  const r = await q(
    "select count(*)::int as n from pg_stat_activity where usename = $1 and wait_event_type = 'Lock'",
    [login],
  );
  return Number(r.rows[0].n);
}

describe("GH-118: the api stops taking requests, finishes the one in flight, then closes redis and the database", () => {
  let db: Db;
  let redis: Redis;
  let app: NestFastifyApplication;
  let base: string;
  beforeAll(async () => {
    db = new Db(testDb.url("fastgo_app"), 4);
    redis = createRedis(redisUrl);
    // The same parts as main.ts: auth, pricing and orders over one Db and one Redis.
    // totpKey: the staff sign-in route is always wired (GH-25), so the deps carry the second-factor key like main.ts does.
    const deps = { db, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
    const auth = authOptions({ nodeEnv: "test", allowedOrigins: [] }, deps);
    const merged = mergeOptions(
      auth,
      pricingOptions(deps),
      ordersOptions({ ...deps, webUrl: "https://app.gofast.example" }),
    );
    app = await createApp(
      { trustProxy: false },
      { ...auth, controllers: merged.controllers, providers: merged.providers },
    );
    await app.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  });

  it("answers the request in flight in full, refuses a new one, exits 0, leaves no connection, closes redis", async () => {
    const proc = fakeProcess();
    onShutdown("api", apiShutdownSteps({ app, redis, db }), proc.options);

    // Hold core.orders: the tracking lookup now waits in the database, inside a request.
    await q("begin");
    await q("lock table core.orders in access exclusive mode");
    let inFlight: Promise<Response>;
    try {
      inFlight = fetch(`${base}/v1/tracking/FG-ZZZZ-0000`);
      await until(
        async () => (await waitingOf("fastgo_app")) >= 1,
        "the request to wait on the lock",
      );

      proc.signals.emit("SIGTERM");
      await settle(300);
      expect(proc.exits, "the process must wait for the request in flight").toEqual([]);

      // Stopped taking requests: a new connection is refused.
      const refused = await fetch(`${base}/v1/tracking/FG-ZZZZ-0001`).then(
        () => "answered",
        (e: { cause?: { code?: string } }) => e.cause?.code ?? "failed",
      );
      expect(refused).toBe("ECONNREFUSED");
    } finally {
      await q("rollback"); // release the lock
    }

    // The request in flight gets its whole answer: the database and redis were still open for it.
    const res = await inFlight;
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("NOT_FOUND");
    expect(await proc.exited, JSON.stringify(proc.logged)).toBe(0);
    expect(await connectionsOf("fastgo_app")).toBe(0);
    expect(redis.status).toBe("end");
  });
});

describe("GH-118: the worker finishes the pass in flight, starts no other, then closes the database", () => {
  // The twin of the next test: Db.close() also waits for a client that is in use, so the process test below cannot tell
  // whether loops.stop() itself waited. This one asks stop() directly.
  it("loops.stop() does not resolve while a pass is in flight, and resolves when it has ended", async () => {
    const workerDb = new Db(testDb.url("fastgo_worker"), 4);
    await q(
      `insert into core.idempotency_keys (scope, fingerprint, token, locked_until, expires_at, status, response_status, body)
       values ('stop-A', 'fp', gen_random_uuid(), now(), now() - interval '2 hours', 'done', 201, '{}')`,
    );
    const loops = startWorkerLoops(
      workerDb,
      { sender: new FakeSmsSender(), mailer: new FakeEmailSender() },
      {
        smsMs: 600_000,
        emailMs: 600_000,
        quotesMs: 600_000,
        idempotencyMs: 40,
        cashMs: 600_000,
        positionsMs: 600_000,
        offersMs: 600_000,
        confirmationsMs: 600_000,
        alertsMs: 600_000,
        recipientReturnsMs: 600_000,
        liveMs: 1_000_000,
        ttnMs: 1_000_000,
        auditMs: 1_000_000,
      },
    );
    await q("begin");
    await q("select 1 from core.idempotency_keys where scope = 'stop-A' for update");
    let released = false;
    try {
      await until(
        async () => (await waitingOf("fastgo_worker")) >= 1,
        "a purge pass to wait on the locked row",
      );
      const stopped = loops.stop().then(() => released);
      const early = await Promise.race([
        stopped.then(() => "resolved"),
        settle(300).then(() => "pending"),
      ]);
      expect(early, "stop() must wait for the pass in flight").toBe("pending");
      released = true;
      await q("rollback");
      expect(await stopped, "stop() resolved only after the lock was released").toBe(true);
    } finally {
      if (!released) await q("rollback");
    }
    expect(
      (await q("select 1 from core.idempotency_keys where scope = 'stop-A'")).rowCount,
      "the pass that was in flight ended its delete",
    ).toBe(0);
    await workerDb.close();
  });

  it("SIGTERM during a blocked purge: no new pass, the pass ends, exit 0, no connection left", async () => {
    const workerDb = new Db(testDb.url("fastgo_worker"), 4);
    const expired = (scope: string, hours: number) =>
      q(
        `insert into core.idempotency_keys (scope, fingerprint, token, locked_until, expires_at, status, response_status, body)
         values ($1, 'fp', gen_random_uuid(), now(), now() + make_interval(hours => $2), 'done', 201, '{}')`,
        [scope, hours],
      );
    // A is held by the test, B would be deleted in the same pass, C is not expired (RV-24: only what is past its time).
    await expired("shutdown-A", -2);
    await expired("shutdown-B", -2);
    await expired("shutdown-C", 5);
    const loops = startWorkerLoops(
      workerDb,
      { sender: new FakeSmsSender(), mailer: new FakeEmailSender() },
      {
        smsMs: 600_000,
        emailMs: 600_000,
        quotesMs: 600_000,
        idempotencyMs: 40,
        cashMs: 600_000,
        positionsMs: 600_000,
        offersMs: 600_000,
        confirmationsMs: 600_000,
        alertsMs: 600_000,
        recipientReturnsMs: 600_000,
        liveMs: 1_000_000,
        ttnMs: 1_000_000,
        auditMs: 1_000_000,
      },
    );
    const proc = fakeProcess();
    onShutdown("worker", workerShutdownSteps({ loops, db: workerDb }), proc.options);

    await q("begin");
    await q("select 1 from core.idempotency_keys where scope = 'shutdown-A' for update");
    try {
      await until(
        async () => (await waitingOf("fastgo_worker")) >= 1,
        "a purge pass to wait on the locked row",
      );
      proc.signals.emit("SIGTERM");
      await settle(300);
      expect(proc.exits, "the process must wait for the pass in flight").toEqual([]);
    } finally {
      await q("rollback");
    }

    expect(await proc.exited).toBe(0);
    const left = (
      await q(
        "select scope from core.idempotency_keys where scope like 'shutdown-%' order by scope",
      )
    ).rows.map((r) => r.scope);
    expect(left, "A and B were purged by the pass that ended; C is not expired").toEqual([
      "shutdown-C",
    ]);
    expect(await connectionsOf("fastgo_worker")).toBe(0);

    // No pass starts after the stop: an expired key written now is still there a few intervals later.
    await expired("shutdown-D", -2);
    await settle(250);
    expect(
      (await q("select 1 from core.idempotency_keys where scope = 'shutdown-D'")).rowCount,
    ).toBe(1);
  });
});

// The real thing: a real `main.ts` bundle gets a real SIGTERM while a request is in flight. On Windows a SIGTERM ends a
// process at once and cannot be caught, so this test only runs where signals exist (CI). It shares the database and
// redis of this file, and it builds the bundle only when it runs.
// The same bundle as production (`node dist/main.js`): it is built from the project's own `tsup.config.ts`, and only the
// output folder (and `clean`, so a second build does not wipe it) is overridden. Node's type stripping cannot run Nest's
// decorators. The folder is under node_modules/.cache so the bundle finds the packages the config leaves external.
const BUNDLE = join(process.cwd(), "node_modules", ".cache", "shutdown-spawn");
async function buildBundle(): Promise<void> {
  rmSync(BUNDLE, { recursive: true, force: true });
  mkdirSync(BUNDLE, { recursive: true });
  await build({ config: join(process.cwd(), "tsup.config.ts"), outDir: BUNDLE, clean: false });
}

/** What `main.ts` and `ws.ts` need to start. */
const processEnv = () => ({
  ...process.env,
  NODE_ENV: "development",
  HOST: "127.0.0.1",
  DATABASE_URL: testDb.url("fastgo_app"),
  REDIS_URL: redisUrl,
  AUTH_SECRET: "s".repeat(40),
  TOTP_KEY: Buffer.alloc(32, 6).toString("base64"), // required at boot since GH-25 (RV-27: every place that starts the process)
  // GH-27 (RV-27): the contact form's captcha key and file store are required at boot too. The S3 client connects only when a
  // file is sent, which this test never does, so no store runs behind the endpoint.
  ALTCHA_HMAC_KEY: "h".repeat(40),
  S3_ENDPOINT: "http://127.0.0.1:9",
  S3_BUCKET: "gofast-files-test",
  S3_ACCESS_KEY: "test-access",
  S3_SECRET_KEY: "test-secret",
  // GH-230 (RV-27): the scan is required at boot (no scan, no photo). Nothing connects to it in this test.
  CLAMAV_HOST: "127.0.0.1",
  CLAMAV_PORT: "3310",
});

describe("GH-118: a real SIGTERM on a real process", () => {
  beforeAll(async () => {
    if (process.platform !== "win32") await buildBundle();
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "answers the request in flight, exits 0 and leaves no connection",
    async () => {
      const port = await freePort();
      const child = spawn(process.execPath, [join(BUNDLE, "main.js")], {
        cwd: process.cwd(),
        env: {
          ...processEnv(),
          PORT: String(port),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (d: Buffer) => (output += d.toString()));
      child.stderr.on("data", (d: Buffer) => (output += d.toString()));
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
        child.on("exit", (code, signal) => resolve({ code, signal })),
      );
      try {
        const up = Date.now() + 60_000;
        while (!output.includes("listening on")) {
          if (child.exitCode !== null || Date.now() > up)
            throw new Error(`The api did not start. Output: ${output.slice(-3000)}`);
          await settle(100);
        }

        await q("begin");
        await q("lock table core.orders in access exclusive mode");
        let inFlight: Promise<Response>;
        try {
          inFlight = fetch(`http://127.0.0.1:${port}/v1/tracking/FG-ZZZZ-0000`);
          const waiting = Date.now() + 15_000;
          for (;;) {
            await q("select pg_stat_clear_snapshot()");
            const n = (
              await q(
                "select count(*)::int as n from pg_stat_activity where usename = 'fastgo_app' and wait_event_type = 'Lock'",
              )
            ).rows[0].n;
            if (n >= 1) break;
            if (Date.now() > waiting) throw new Error("The request never waited on the lock");
            await settle(50);
          }
          child.kill("SIGTERM");
          await settle(400);
          expect(child.exitCode, "the process must wait for the request in flight").toBeNull();
        } finally {
          await q("rollback");
        }

        const res = await inFlight;
        expect(res.status).toBe(404);
        const end = await Promise.race([exited, settle(15_000).then(() => "hung" as const)]);
        expect(end, `Output: ${output.slice(-800)}`).toEqual({ code: 0, signal: null });
        await q("select pg_stat_clear_snapshot()");
        expect(
          (await q("select count(*)::int as n from pg_stat_activity where usename = 'fastgo_app'"))
            .rows[0].n,
        ).toBe(0);
        expect(output).toContain("shutdown_done");
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    },
    120_000,
  );

  it.skipIf(process.platform === "win32")(
    "T59: the live process whose Redis never answered still stops at once, with exit 0",
    async () => {
      const child = spawn(process.execPath, [join(BUNDLE, "ws.js")], {
        cwd: process.cwd(),
        // Nothing listens on port 9: its subscribe waits in the queue.
        env: {
          ...processEnv(),
          REDIS_URL: "redis://127.0.0.1:9",
          WS_PORT: String(await freePort()),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (d: Buffer) => (output += d.toString()));
      child.stderr.on("data", (d: Buffer) => (output += d.toString()));
      const exited = new Promise((resolve) =>
        child.on("exit", (code, signal) => resolve({ code, signal })),
      );
      try {
        const up = Date.now() + 30_000;
        while (!output.includes("redis_lost")) {
          if (child.exitCode !== null || Date.now() > up)
            throw new Error(`The live process did not start. Output: ${output.slice(-3000)}`);
          await settle(25);
        }
        child.kill("SIGTERM");
        const end = await Promise.race([exited, settle(15_000).then(() => "hung" as const)]);
        expect(end, `Output: ${output.slice(-800)}`).toEqual({ code: 0, signal: null });
        expect(output).toContain("shutdown_done");
        expect(output).not.toContain("shutdown_step_failed");
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    },
    60_000,
  );
});
