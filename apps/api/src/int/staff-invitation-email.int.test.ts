import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { MailHeldError } from "../mail/not-sent.ts";
import type { Email } from "../mail/sender.ts";
import { runStaffInvitationEmails, STAFF_INVITATION_TOPIC } from "../users/invitation-email.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// ADM5: the retries of the invitation e-mail, against a real database.

const ORIGIN = "https://bo.gofast.example";
const T0 = new Date("2026-12-01T08:00:00.000Z");
const at = (seconds: number) => () => new Date(T0.getTime() + seconds * 1000);
const MIN = 60;

let testDb: TestDb;
let workerDb: Db;
beforeAll(async () => {
  testDb = await startTestDb();
  workerDb = new Db(testDb.url("fastgo_worker"), 2);
}, 240_000);
afterAll(async () => {
  await workerDb?.close();
  await testDb?.stop();
});
beforeEach(async () => {
  await testDb.superClient.query("delete from core.outbox");
});

/** An invited account with its open invitation, and the e-mail in the outbox. */
const queue = async (email: string, createdAt: Date = T0) => {
  const token = randomUUID();
  const { rows } = await testDb.superClient.query(
    `with a as (insert into core.accounts (kind, role, full_name, email, locale)
                  values ('staff', 'agent', 'Agent Test', $1, 'fr') returning id),
          i as (insert into core.staff_invitations (account_id, token_hash, sent_at, expires_at)
                  select id, encode(sha256(convert_to($2, 'UTF8')), 'hex'), $3::timestamptz, $3::timestamptz + interval '72 hours' from a)
     insert into core.outbox (topic, payload, created_at)
       select $4, jsonb_build_object('account_id', id, 'email', $1::text, 'locale', 'fr', 'token', $2::text), $3 from a returning id`,
    [email, token, createdAt, STAFF_INVITATION_TOPIC],
  );
  return rows[0].id as string;
};
const row = async (id: string) =>
  (
    await testDb.superClient.query(
      "select attempts, processed_at, payload from core.outbox where id = $1",
      [id],
    )
  ).rows[0] as { attempts: number; processed_at: Date | null; payload: object };

let down = false;
const sent: Email[] = [];
const sender = {
  send: async (m: Email) => {
    if (down) throw new Error("mail down");
    sent.push(m);
  },
};
const pass = (seconds: number) =>
  runStaffInvitationEmails(workerDb, sender, ORIGIN, at(seconds), () => undefined);

describe("ADM5 invitation e-mail retries", () => {
  beforeEach(() => {
    down = true;
    sent.length = 0;
  });

  it("ADM5: a failed invitation is not tried again before 30 s", async () => {
    const id = await queue("a@fastgo.example");
    await pass(0);
    await pass(5);
    await pass(29);
    expect((await row(id)).attempts).toBe(1);
    await pass(30);
    expect((await row(id)).attempts).toBe(2);
  });

  it("ADM5: sent once mail works again after an outage of 20 min", async () => {
    const id = await queue("b@fastgo.example");
    // a pass every 5 s, as the worker does
    for (let s = 0; s < 20 * MIN; s += 5) await pass(s);
    down = false;
    for (let s = 20 * MIN; s <= 30 * MIN; s += 5) await pass(s);
    expect(sent.map((m) => m.to)).toEqual(["b@fastgo.example"]);
    expect(await row(id)).toMatchObject({ attempts: 5, payload: {} });
  });

  it("ADM5: closed with an empty payload after the 7th failure", async () => {
    const id = await queue("c@fastgo.example");
    for (const s of [0, 30, 2 * MIN, 10 * MIN, 30 * MIN, 60 * MIN]) expect(await pass(s)).toBe(0);
    expect((await row(id)).processed_at).toBeNull();
    expect(await pass(120 * MIN)).toBe(1);
    const closed = await row(id);
    expect(closed).toMatchObject({ attempts: 7, payload: {} });
    expect(closed.processed_at).not.toBeNull();
  });

  it.each([
    ["canceled", "delete from core.staff_invitations"],
    ["replaced by a new link", "update core.staff_invitations set token_hash = repeat('0', 64)"],
    [
      "for an account disabled since",
      "update core.accounts set status = 'closed', closed_at = now()",
    ],
  ])("ADM5: an invitation %s is closed without an e-mail at the next try", async (name, change) => {
    const email = `${name.replaceAll(" ", "-")}@fastgo.example`;
    const id = await queue(email);
    await pass(0);
    await testDb.superClient.query(
      `${change} where ${change.includes("staff_invitations") ? "account_id" : "id"} = (select id from core.accounts where email = $1)`,
      [email],
    );
    down = false;
    expect(await pass(30)).toBe(1);
    expect(sent).toEqual([]);
    expect(await row(id)).toMatchObject({ payload: {} });
  });

  it("ADM5 CLX4: a transaction a row: each is locked while sent, and recorded before the next leaves", async () => {
    const ids = [await queue("one@fastgo.example"), await queue("two@fastgo.example", at(1)())];
    const seenAtSecond: boolean[] = [];
    let locked = -1;
    let n = 0;
    await runStaffInvitationEmails(
      workerDb,
      {
        send: async () => {
          if (n++ === 0) return;
          seenAtSecond.push((await row(ids[0]!)).processed_at !== null);
          const free = await testDb.superClient.query(
            "select id from core.outbox where id = $1 for update skip locked",
            [ids[1]],
          );
          locked = free.rowCount ?? -1;
        },
      },
      ORIGIN,
      at(5),
    );
    expect([seenAtSecond, locked]).toEqual([[true], 0]);
  });

  it("ADM5 CLX4: a held e-mail counts no try, writes no line and stops the pass", async () => {
    const ids = [await queue("h1@fastgo.example"), await queue("h2@fastgo.example", at(1)())];
    const lines: string[] = [];
    let tried = 0;
    const held = {
      send: async () => {
        tried += 1;
        throw new MailHeldError("held");
      },
    };
    expect(
      await runStaffInvitationEmails(workerDb, held, ORIGIN, at(5), (l) => lines.push(l)),
    ).toBe(0);
    expect([tried, lines]).toEqual([1, []]);
    for (const id of ids) expect(await row(id)).toMatchObject({ attempts: 0, processed_at: null });
    down = false;
    expect(await pass(6)).toBe(2);
  });

  it("ADM5: waiting rows do not hold back a new one", async () => {
    for (let i = 0; i < 20; i += 1) await queue(`w${i}@fastgo.example`);
    await pass(0);
    const id = await queue("new@fastgo.example", at(1)());
    down = false;
    await pass(5);
    expect(sent.map((m) => m.to)).toEqual(["new@fastgo.example"]);
    expect((await row(id)).processed_at).not.toBeNull();
  });
});
