import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createRedis } from "../auth/redis.ts";
import {
  recordError,
  recordJobError,
  recordReport,
  startErrorLog,
  stopErrorLog,
} from "./app-errors.ts";

// #32 (WC11): what the api, ws and worker write of an error. Nothing of a person, and never a throw.

const PERSON = "Fatma Ben Ali +216 20 123 456 fatma@example.tn";
const T = 1_800_000_000_000;

type Written = { text: string; sync: boolean };
let written: Written[] = [];
let clock = T;
let dir: string;

const lines = () => written.map((w) => JSON.parse(w.text) as Record<string, string | number>);
const start = (app: "api" | "ws" | "worker" = "api") => {
  written = [];
  clock = T;
  startErrorLog(app, {
    write: (text, sync) => written.push({ text, sync }),
    now: () => clock,
    mapDir: dir,
  });
};
/** An error whose stack is the header of V8 and the given places. */
const thrown = (places: string[], error: Error = new Error("x")) => {
  error.stack = [`${error.name}: ${error.message}`, ...places.map((p) => `    at ${p}`)].join("\n");
  return error;
};

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const vlq = (n: number) => {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = "";
  do {
    const digit = v & 31;
    v >>>= 5;
    out += B64[v ? digit | 32 : digit];
  } while (v);
  return out;
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fg-map-"));
  // bundle.js line 120 column 7 is orders.service.ts line 42 column 5
  const mappings = ";".repeat(119) + [6, 0, 41, 4].map(vlq).join("");
  writeFileSync(
    join(dir, "bundle.js.map"),
    JSON.stringify({
      version: 3,
      sources: ["../src/orders/orders.service.ts"],
      names: [],
      mappings,
    }),
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => stopErrorLog());

describe("#32 error log: the line", () => {
  it("does nothing before startErrorLog", () => {
    written = [];
    expect(() => recordError(new Error("x"))).not.toThrow();
    expect(written).toEqual([]);
  });

  it("is one JSON line that starts with the event", () => {
    start();
    recordError(thrown(["total (/app/apps/api/src/a.ts:1:2)"]), { trace_id: "t-1" });
    expect(written).toHaveLength(1);
    expect(written[0]!.text.startsWith('{"event":"app_error"')).toBe(true);
    expect(written[0]!.text.indexOf("\n")).toBe(written[0]!.text.length - 1);
    expect(written[0]!.sync).toBe(false);
    expect(lines()[0]).toMatchObject({
      level: "error",
      app: "api",
      title: "Error at total@a.ts",
      stack: "total@a.ts:1:2",
      trace_id: "t-1",
      times: 1,
    });
  });

  it("holds nothing of a person, wherever the error carries it", () => {
    start();
    const cause = Object.assign(new Error(PERSON), { detail: PERSON, code: "23505" });
    const error = Object.assign(new TypeError(PERSON, { cause }), {
      detail: PERSON,
      customer: PERSON,
      params: [PERSON],
    });
    // the message is at the head of the real stack, where a line of it could pass for a place
    error.message = `${PERSON}\n    at Fatma.Ben (fatma.js:1:2)`;
    error.stack = `TypeError: ${error.message}\n    at total (/app/apps/api/src/a.ts:1:2)`;
    recordError(error, { where: "POST /v1/orders" });
    const all = written.map((w) => w.text).join("");
    expect(all).not.toMatch(/fatma|ben ali|ben\b|20 123 456|216|example\.tn/i);
    expect(lines()[0]).toMatchObject({
      title: "TypeError 23505 at total@a.ts",
      stack: "total@a.ts:1:2",
    });
  });

  it("resolves the places of the bundle, and names the error without the line", () => {
    start();
    recordError(thrown(["OrdersService.create (file:///app/apps/api/dist/bundle.js:120:7)"]));
    expect(lines()[0]).toMatchObject({
      title: "Error at OrdersService.create@orders.service.ts",
      stack: "OrdersService.create@orders.service.ts:42:5",
    });
  });

  it("the same error again within a minute writes nothing; after it, how many", () => {
    start();
    const boom = () => recordError(thrown(["a (/x/bundle.js:120:7)"]));
    boom();
    boom();
    expect(written).toHaveLength(1);
    clock += 60_000;
    boom();
    expect(lines()[1]).toMatchObject({ times: 2, stack: "a@orders.service.ts:42:5" });
  });

  it("with no map the places of the bundle are kept", () => {
    start();
    recordError(thrown(["a (/app/dist/chunk-AB.js:3:4)"]));
    expect(lines()[0]).toMatchObject({
      title: "Error at a@chunk-AB.js",
      stack: "a@chunk-AB.js:3:4",
    });
  });

  it("our own frames only; those of the cause when the error has none", () => {
    start();
    const cause = thrown(["save (/app/apps/api/src/repo.ts:5:6)"]);
    const lib = "query (/app/node_modules/.pnpm/pg/client.js:9:9)";
    recordError(thrown([lib], new Error("x", { cause })));
    expect(lines()[0]!.stack).toBe("save@repo.ts:5:6");
  });

  it("where is given only when no place of ours names the error", () => {
    start();
    recordError(thrown([]), { where: "GET /v1/orders" });
    recordError(thrown(["a (/app/src/a.ts:1:2)"]), { where: "GET /v1/orders" });
    expect(lines().map((l) => l.title)).toEqual(["Error in GET /v1/orders", "Error at a@a.ts"]);
  });

  it.each([
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EPIPE",
    "EAI_AGAIN",
    "57P01",
    "57P02",
    "57P03",
    "53300",
    "08006",
  ])("%s is one outage: one error, whatever the route or place", (code) => {
    start();
    const fail = (place: string, where: string) =>
      recordError(thrown([place], Object.assign(new Error("x"), { code })), { where });
    fail("a (/app/src/a.ts:1:2)", "GET /v1/a");
    fail("b (/app/src/b.ts:1:2)", "GET /v1/b");
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ title: `Error ${code}`, stack: "a@a.ts:1:2" });
  });

  it("takes the code of the cause", () => {
    start();
    const cause = Object.assign(new Error("x"), { code: "ENOTFOUND" });
    recordError(new TypeError("fetch failed", { cause }), { where: "sms" });
    expect(lines()[0]!.title).toBe("TypeError ENOTFOUND: fetch failed");
  });

  it("at most 20 new errors a day, then one shared id", () => {
    start();
    for (let i = 0; i < 22; i += 1) recordError(thrown([]), { where: `job${i}` });
    expect(new Set(lines().map((l) => l.error)).size).toBe(21);
    expect(lines().at(-1)!.error).toMatch(/^api-others-\d{4}-\d\d-\d\d$/);
    expect(lines().at(-1)!.what).toContain("job21");
  });

  it("survives a hostile error", () => {
    start();
    const getters = {};
    for (const key of ["message", "stack", "code", "cause", "constructor", "name"])
      Object.defineProperty(getters, key, {
        get: () => {
          throw new Error("trap");
        },
      });
    const cyclic = new Error("x") as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    const huge = new Error("y".repeat(1_000_000));
    huge.stack = "    at a (/app/src/a.ts:1:2)\n".repeat(100_000);
    const proxy = new Proxy(
      {},
      {
        get: () => {
          throw new Error("trap");
        },
        getPrototypeOf: () => {
          throw new Error("trap");
        },
      },
    );
    for (const value of [
      getters,
      proxy,
      Object.freeze(new Error("z")),
      null,
      undefined,
      PERSON,
      7,
      cyclic,
      huge,
    ])
      expect(() => recordError(value, { where: "job" })).not.toThrow();
    expect(written.length).toBeGreaterThan(0);
    expect(written.map((w) => w.text).join("")).not.toContain("Fatma");
  });

  it("a writer that throws never reaches the caller", () => {
    startErrorLog("api", {
      write: () => {
        throw new Error("closed");
      },
    });
    expect(() => recordError(new Error("x"))).not.toThrow();
  });
});

describe("#32 error log: the processes", () => {
  it("a crash is written at once, and the process is left to end as before", () => {
    const before = process.listenerCount("uncaughtExceptionMonitor");
    start("worker");
    start("worker");
    expect(process.listenerCount("uncaughtExceptionMonitor")).toBe(before + 1);
    (process as NodeJS.EventEmitter).emit(
      "uncaughtExceptionMonitor",
      thrown(["a (/app/src/a.ts:1:2)"]),
      "uncaughtException",
    );
    expect(written).toEqual([expect.objectContaining({ sync: true })]);
    expect(lines()[0]).toMatchObject({ app: "worker", title: "Error at a@a.ts" });
    stopErrorLog();
    expect(process.listenerCount("uncaughtExceptionMonitor")).toBe(before);
  });

  it("a job: a Redis that is not there is not an error either, it has its own alert", async () => {
    start("worker");
    const redis = createRedis("redis://127.0.0.1:1");
    redis.disconnect();
    const error: unknown = await redis.get("k").catch((e: unknown) => e);
    recordJobError(error, "sms");
    recordJobError(new Error("x", { cause: error }), "sms");
    expect(error).toBeInstanceOf(Error);
    expect(written).toEqual([]);
  });

  it("a job: a busy database is not an error", () => {
    start("worker");
    recordJobError(Object.assign(new Error("x"), { code: "55P03" }), "sms");
    recordJobError(new Error("x", { cause: { code: "40P01" } }), "sms");
    expect(written).toEqual([]);
    recordJobError(thrown([], Object.assign(new Error("x"), { code: "57014" })), "sms");
    expect(lines()[0]!.title).toBe("Error 57014 in sms");
  });

  const report = { app: "driver", name: "Error", where: "/x", frames: [] } as const;

  it("the errors a stranger invents take no place of the server's own", () => {
    start();
    for (let i = 1; i <= 30; i += 1) recordReport({ ...report, where: `/${"a".repeat(i)}` });
    expect(new Set(lines().map((l) => l.error)).size).toBe(6); // 5 of the app and its shared one
    recordError(thrown([]), { where: "sms" });
    expect(lines().at(-1)).toMatchObject({ app: "api", title: "Error in sms" });
    expect(lines().at(-1)!.error).toMatch(/^[0-9a-f]{12}$/);
  });

  it("a report's other keys are never written", () => {
    start();
    recordReport({ ...report, stack: "Fatma Ben Ali", trace_id: "Fatma", note: "Fatma" } as never);
    expect(lines()).toHaveLength(1);
    expect(written[0]!.text).not.toContain("Fatma");
  });

  it("a browser's report keeps its app, and is cleaned again", () => {
    start();
    recordReport({
      app: "driver",
      name: "Error",
      message: PERSON,
      where: "/missions/:id",
      frames: ["n@index-a.js:1:2"],
    });
    expect(lines()[0]).toMatchObject({
      app: "driver",
      title: "Error at n@index-a.js:1:2 in /missions/:id",
    });
    expect(written[0]!.text).not.toContain("Fatma");
  });
});
