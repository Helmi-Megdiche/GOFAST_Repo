import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Db } from "../db/index.ts";
import {
  refuseStagingSwitch,
  StagingController,
  StagingService,
} from "../driver/staging.controller.ts";
import { stagingEnrol, startTestDb, type TestDb } from "./harness.ts";

// GH-205 T-sim S1 (Helmi, 15 Dec): GET /v1/staging reports the database-level switch fastgo.staging_enrol, read by the app login
// (one connection, so a session SET on it would stay), exactly as the enrolment definers read it.

let testDb: TestDb;
let db: Db;
let app: NestFastifyApplication;

beforeAll(async () => {
  testDb = await startTestDb();
  db = new Db(testDb.url("fastgo_app"), 1);
  app = await createApp(
    { trustProxy: false },
    {
      controllers: [StagingController],
      providers: [{ provide: StagingService, useValue: new StagingService(db) }],
    },
  );
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.close().catch(() => undefined);
  await testDb?.stop();
});

const get = async () => {
  const r = await app.inject({ method: "GET", url: "/v1/staging", remoteAddress: "127.0.0.1" });
  return { status: r.statusCode, body: r.json() as unknown };
};

describe("GH-205 S1: GET /v1/staging", () => {
  it("is false by default, and the body has that one field", async () => {
    expect(await get()).toEqual({ status: 200, body: { staging_enrol: false } });
  });

  it("is true once the database setting is on, and false again when it is taken away", async () => {
    await stagingEnrol(testDb.superClient);
    expect(await get()).toEqual({ status: 200, body: { staging_enrol: true } });
    await stagingEnrol(testDb.superClient, false);
    expect(await get()).toEqual({ status: 200, body: { staging_enrol: false } });
  });

  it("GH-736: a production start is refused while the setting is on", async () => {
    await stagingEnrol(testDb.superClient);
    try {
      await expect(refuseStagingSwitch("production", new StagingService(db))).rejects.toThrow(
        /staging_enrol is on/,
      );
    } finally {
      await stagingEnrol(testDb.superClient, false);
    }
    await refuseStagingSwitch("production", new StagingService(db));
  });

  it("a session SET on the app's own connection does not make it true (the catalog is read, not current_setting)", async () => {
    const seen = await db.withNoActor(async (tx) => {
      await tx.execute(sql`select set_config('fastgo.staging_enrol', 'on', false)`);
      return (await tx.execute(sql`select current_setting('fastgo.staging_enrol', true) as v`))
        .rows[0] as { v: string };
    });
    expect(seen.v).toBe("on"); // the only connection of the pool carries it: the test would see a leak
    expect(await get()).toEqual({ status: 200, body: { staging_enrol: false } });
  });

  it("a setting of one role (setrole <> 0) does not make it true either", async () => {
    // `alter role X set` (no `in database`) stores setdatabase = 0, which the pg_database join never matches: the test would pass even
    // without `setrole = 0`. `in database` stores a row with setdatabase = this database and setrole = the role, the case to refuse.
    const dbName = (
      (await testDb.superClient.query("select current_database() as d")) as {
        rows: { d: string }[];
      }
    ).rows[0]!.d;
    const quoted = `"${dbName.replace(/"/g, '""')}"`;
    await testDb.superClient.query(
      `alter role fastgo_app in database ${quoted} set fastgo.staging_enrol = on`,
    );
    try {
      expect(await get()).toEqual({ status: 200, body: { staging_enrol: false } });
    } finally {
      await testDb.superClient.query(
        `alter role fastgo_app in database ${quoted} reset fastgo.staging_enrol`,
      );
    }
  });
});
