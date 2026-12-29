import { readFileSync } from "node:fs";
import "reflect-metadata";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { loadOperations } from "../http/spec.ts";
import type { Db } from "../db/index.ts";
import { refuseStagingSwitch, StagingController, StagingService } from "./staging.controller.ts";

// GH-205 T-sim S1 (Helmi, 15 Dec): the API tells its own staging switch, so the test driver can refuse a non-staging API before it
// sends a PIN. The switch itself is read in SQL (the catalog read of the enrolment definers); the database test is
// src/int/staging.int.test.ts.

/** A Db whose one query answers `rows` and records the SQL text it was given. */
const dbWith = (rows: unknown[], seen: string[] = []) =>
  ({
    withNoActor: async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: async (q: { queryChunks?: unknown[] }) => {
          seen.push(JSON.stringify(q.queryChunks ?? q));
          return { rows };
        },
      }),
  }) as unknown as Db;

describe("GH-205 S1: StagingService reads the switch", () => {
  it("true only when the database says true", async () => {
    expect(await new StagingService(dbWith([{ on: true }])).enrolOn()).toBe(true);
  });

  it("false for false, for no row and for anything that is not the boolean true", async () => {
    for (const rows of [[{ on: false }], [], [{ on: "t" }], [{ on: 1 }], [{}]])
      expect(await new StagingService(dbWith(rows)).enrolOn()).toBe(false);
  });

  it("reads the catalog the way the definers do: database level, setrole 0, this database, no session setting", async () => {
    const seen: string[] = [];
    await new StagingService(dbWith([{ on: false }], seen)).enrolOn();
    const text = seen.join(" ");
    expect(text).toContain("pg_db_role_setting");
    expect(text).toContain("setrole = 0");
    expect(text).toContain("current_database()");
    expect(text).toContain("fastgo.staging_enrol=on");
    expect(text).not.toMatch(/current_setting/);
  });
});

describe("GH-736: production does not start on a database with the switch on", () => {
  const reads = (on: boolean) => ({ enrolOn: async () => on });

  it("refuses the start in production when the switch is on, and not when it is off", async () => {
    await expect(refuseStagingSwitch("production", reads(true))).rejects.toThrow(
      /fastgo\.staging_enrol is on/,
    );
    await expect(refuseStagingSwitch("production", reads(false))).resolves.toBeUndefined();
  });

  it("a database that cannot be read stops the start too", async () => {
    const down = {
      enrolOn: async () => {
        throw new Error("connection refused");
      },
    };
    await expect(refuseStagingSwitch("production", down)).rejects.toThrow("connection refused");
  });

  it("outside production the database is not read", async () => {
    let read = 0;
    const spy = { enrolOn: async () => ++read > 0 };
    for (const nodeEnv of ["development", "test"] as const) await refuseStagingSwitch(nodeEnv, spy);
    expect(read).toBe(0);
  });

  // main.ts starts a server when it is imported, so its text is read: the call is there, awaited, before the app is made.
  it("main.ts asks before it serves anything", () => {
    const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
    const check = main.indexOf(
      "\nawait refuseStagingSwitch(config.nodeEnv, new StagingService(db));",
    );
    expect(check).toBeGreaterThan(0);
    expect(main.indexOf("await createApp(")).toBeGreaterThan(check);
  });
});

describe("GH-205 S1: GET /v1/staging", () => {
  const operation = loadOperations().get("getStaging");

  it("is in the contract: GET /v1/staging, public, an addition", () => {
    expect(operation).toMatchObject({ method: "GET", path: "/v1/staging" });
  });

  it("the controller answers exactly { staging_enrol } and no other field", async () => {
    for (const on of [true, false])
      expect(
        await new StagingController({ enrolOn: async () => on } as StagingService).get(),
      ).toEqual({
        staging_enrol: on,
      });
  });

  let app: NestFastifyApplication | undefined;
  afterAll(() => app?.close());

  it("over HTTP, with no session: 200 and the body", async () => {
    app = await createApp(
      { trustProxy: false },
      {
        controllers: [StagingController],
        providers: [{ provide: StagingService, useValue: { enrolOn: async () => true } }],
      },
    );
    const r = await app.inject({ method: "GET", url: "/v1/staging" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ staging_enrol: true });
  });

  it("a database error is a 500 with no detail in the body", async () => {
    const failing = await createApp(
      { trustProxy: false },
      {
        controllers: [StagingController],
        providers: [
          {
            provide: StagingService,
            useValue: {
              enrolOn: async () => {
                throw new Error("connection refused at 10.0.0.5:5432 password=hunter2");
              },
            },
          },
        ],
      },
    );
    try {
      const r = await failing.inject({ method: "GET", url: "/v1/staging" });
      expect(r.statusCode).toBe(500);
      // The trace_id is random hex and may hold "5432" by chance: only the rest of the body is checked.
      const body = r.json();
      const { trace_id, ...error } = body.error;
      expect(trace_id).toEqual(expect.any(String));
      expect(JSON.stringify({ ...body, error })).not.toMatch(
        /10\.0\.0\.5|5432|hunter2|connection refused|staging_enrol/,
      );
    } finally {
      await failing.close();
    }
  });
});
