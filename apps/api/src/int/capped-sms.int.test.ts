import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runSmsOutbox } from "../auth/outbox-worker.ts";
import { AllowedSmsSender, type SmsKind, SmsSender } from "../auth/sms.ts";
import { loadConfig } from "../config.ts";
import { Db } from "../db/index.ts";
import { NotSentError, ProviderRefusal, SmsCapError } from "../mail/not-sent.ts";
import { runTrackingSms } from "../orders/tracking-sms.ts";
import { CappedSmsSender } from "../sms-cap/capped-sms.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// #733: the platform's ceiling of SMS a day (0205), against a real database. Fake phones; no provider is called.

let db: TestDb;
let worker: Db;
let other: Db;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const count = async () => Number((await q("select count(*) n from core.sms_sends")).rows[0].n);
const alerts = async () =>
  (
    await q(
      "select kind, rule, recipient_role, entity, details, dedupe_key from gestion.staff_alerts where kind in ('smsHeld', 'accountCodesHeld') order by created_at, dedupe_key desc",
    )
  ).rows;

beforeAll(async () => {
  db = await startTestDb();
  worker = new Db(db.url("fastgo_worker"), 4);
  other = new Db(db.url("fastgo_worker"), 4);
}, 240_000);
afterAll(async () => {
  await worker?.close();
  await other?.close();
  await db?.stop();
});
beforeEach(async () => {
  await q("delete from core.sms_sends");
  await q("delete from core.outbox");
  await q("delete from gestion.staff_alerts");
});

const T0 = Date.parse("2027-01-05T10:00:00Z");
const HOUR = 3_600_000;
const PHONE = "+21620000001";

/** A sender with its own clock, and an inner one that throws what `fail` holds. */
function rig(dailyLimit = 6, database: Db = worker) {
  const state = {
    at: T0,
    fail: undefined as Error | undefined,
    sent: [] as SmsKind[],
    refs: [] as string[],
  };
  const warnings: string[] = [];
  class Inner extends SmsSender {
    override async send(_phone: string, _text: string, ref: string, kind: SmsKind): Promise<void> {
      if (state.fail) throw state.fail;
      state.sent.push(kind);
      state.refs.push(ref);
    }
  }
  const capped = new CappedSmsSender(
    database,
    new Inner(),
    { dailyLimit },
    () => new Date(state.at),
    (line) => warnings.push(line),
  );
  const send = (kind: SmsKind = "code") =>
    capped.send(PHONE, "text", "row", kind).then(
      () => "sent",
      (e: Error) => e,
    );
  return { state, warnings, capped, send };
}

const queueCode = async (ageSeconds = 0) =>
  (
    await q(
      `insert into core.outbox (topic, payload, created_at)
         values ('sms.code', jsonb_build_object('phone', $1::text, 'code', '000000', 'purpose', 'reset'), now() - make_interval(secs => $2)) returning id`,
      [PHONE, ageSeconds],
    )
  ).rows[0].id as string;
const outboxRow = async (id: string) =>
  (
    await q("select attempts, processed_at is not null as closed from core.outbox where id = $1", [
      id,
    ])
  ).rows[0];

describe("#733: the daily ceiling of SMS", () => {
  it("campaigns stop at half of it, notices at five sixths, codes use all of it", async () => {
    const r = rig(6);
    for (const [kind, allowed] of [
      ["campaign", 3],
      ["notice", 5],
      ["code", 6],
    ] as const) {
      while ((await count()) < allowed) expect(await r.send(kind)).toBe("sent");
      expect(await r.send(kind)).toBeInstanceOf(SmsCapError);
    }
    expect([await count(), r.state.sent.length]).toEqual([6, 6]);
  });

  it("with a limit of 6 the 6th notice waits, a code still leaves, the next day the notice leaves", async () => {
    const r = rig(6);
    for (let i = 0; i < 5; i++) expect(await r.send("notice")).toBe("sent");
    expect(await r.capped.room("notice")).toBe(false);
    expect(await r.send("notice")).toBeInstanceOf(SmsCapError);
    expect(await r.capped.room("code")).toBe(true);
    expect(await r.send("code")).toBe("sent");
    r.state.at += 24 * HOUR + 61_000;
    expect(await r.capped.room("notice")).toBe(true);
    expect(await r.send("notice")).toBe("sent");
  });

  it("SEC1 R102: codes for phones with no account stop at 60 % of the day, codes for accounts go on to its end", async () => {
    const r = rig(10);
    for (let i = 0; i < 6; i++) expect(await r.send("newPhoneCode")).toBe("sent");
    expect(await r.send("newPhoneCode")).toBeInstanceOf(SmsCapError);
    for (let i = 0; i < 4; i++) expect(await r.send("code")).toBe("sent");
    expect(await r.send("code")).toBeInstanceOf(SmsCapError);
    expect(await r.capped.used()).toBe(1);
    // the other messages of the day do not use up that share
    r.state.at += 24 * HOUR + 61_000;
    for (let i = 0; i < 6; i++) expect(await r.send("notice")).toBe("sent");
    expect(await r.send("newPhoneCode")).toBe("sent");
    expect(await r.capped.used()).toBe(0.7);
  });

  it.each([
    // limit, what everything else may reach, notices (5/6), campaigns (1/2), codes for new phones (60 %)
    [500, 450, 416, 250, 300],
    [47, 42, 39, 23, 28],
    [11, 9, 9, 5, 6],
    [1, 0, 0, 0, 0],
  ])(
    "SEC1 R102: of a limit of %i, a tenth rounded up stays for codes to accounts: the rest stops at %i",
    async (limit, ceiling, notices, campaigns, newPhones) => {
      const r = rig(limit);
      const fill = (n: number, kind: SmsKind) =>
        q(
          "insert into core.sms_sends (kind, sent_at) select $2, $3 from generate_series(1, $1::int)",
          [n, kind, new Date(T0)],
        );
      const full = async (kind: SmsKind, at: number, filler: SmsKind) => {
        await q("delete from core.sms_sends");
        if (at > 0) {
          await fill(at - 1, filler);
          expect([kind, at, await r.send(kind)]).toEqual([kind, at, "sent"]);
        }
        expect(await r.capped.room(kind)).toBe(false);
        expect(await r.send(kind)).toBeInstanceOf(SmsCapError);
        expect(await count()).toBe(at);
      };
      await full("campaign", campaigns, "code");
      await full("notice", notices, "code");
      await full("newPhoneCode", newPhones, "newPhoneCode");
      await full("newPhoneCode", ceiling, "code");
      await full("callerCode", ceiling, "callerCode");
      // the reserve, then nothing
      await full("code", limit, "code");
      expect(await r.capped.used()).toBe(1);
    },
  );

  it("SEC1 R102: after a failure of the provider, a code for a new phone waits as short as any code", async () => {
    const r = rig(10);
    r.state.fail = new ProviderRefusal("quota");
    expect(await r.send("newPhoneCode")).toBe(r.state.fail);
    r.state.fail = undefined;
    r.state.at += 31_000;
    expect(await r.send("newPhoneCode")).toBe("sent");
  });

  it("SEC1 R102: the worker asks whether the phone has an account, for the codes that may go to either", async () => {
    const r = rig(100);
    const known = "+21620000061";
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164, phone_verified_at) values ('customer', 'individual', 'Compte Test', $1, now())`,
      [known],
    );
    const kinds: Record<string, SmsKind[]> = {};
    for (const [phone, purpose] of [
      [PHONE, "signUp"],
      [PHONE, "order"],
      [PHONE, "googlePhone"],
      [PHONE, "teamJoin"],
      [PHONE, "appSignIn"],
      // SEC1: the purpose decides for these four, account or not
      [known, "signUp"],
      [known, "order"],
      [known, "googlePhone"],
      [known, "teamJoin"],
      [known, "appSignIn"],
      [known, "reset"],
      [known, "accountClose"], // SEC4 R105: only the signed-in holder asks for it
      // asked by the holder of an open registration or of an account; by an agent on the phone, with and without an account
      [PHONE, "driverRegistration"],
      [PHONE, "googleLink"],
      [PHONE, "customerPhone"],
      [known, "customerPhone"],
    ] as const) {
      await q(
        `insert into core.outbox (topic, payload) values ('sms.code', jsonb_build_object('phone', $1::text, 'code', '000000', 'purpose', $2::text))`,
        [phone, purpose],
      );
      await runSmsOutbox(worker, r.capped);
      (kinds[phone] ??= []).push(...r.state.sent.splice(0));
    }
    expect(kinds).toEqual({
      [PHONE]: [...Array<SmsKind>(5).fill("newPhoneCode"), "code", "code", "callerCode"],
      [known]: [...Array<SmsKind>(4).fill("newPhoneCode"), "code", "code", "code", "code"],
    });
    expect(
      (await q("select count(*)::int n from core.sms_sends where kind = 'newPhoneCode'")).rows[0].n,
    ).toBe(9);
  });

  it("SEC1 R102: a purpose the worker does not know, or none, never counts as a code to an account", async () => {
    const r = rig(100);
    for (const purpose of ["somethingNew", "toString", null]) {
      await q(
        `insert into core.outbox (topic, payload)
           values ('sms.code', jsonb_strip_nulls(jsonb_build_object('phone', $1::text, 'code', '000000', 'purpose', $2::text)))`,
        [PHONE, purpose],
      );
      await runSmsOutbox(worker, r.capped);
    }
    expect(r.state.sent).toEqual(["newPhoneCode", "newPhoneCode", "newPhoneCode"]);
  });

  it("two senders at once never pass the limit", async () => {
    const a = rig(6);
    const b = rig(6, other);
    await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 2 ? a : b).send("code")));
    expect([await count(), a.state.sent.length + b.state.sent.length]).toEqual([6, 6]);
  });

  it("operations is told once a day, and not for a campaign", async () => {
    const r = rig(2);
    await r.send("campaign");
    expect(await r.send("campaign")).toBeInstanceOf(SmsCapError);
    expect(await r.capped.room("campaign")).toBe(false);
    expect(await alerts()).toEqual([]);
    await r.send("code");
    await r.send("notice");
    await r.send("notice");
    await r.capped.room("notice");
    expect(await alerts()).toEqual([
      {
        kind: "smsHeld",
        rule: "R904",
        recipient_role: "operations",
        entity: "sms",
        details: { reason: "quota" },
        dedupe_key: "sms:held:quota:2027-01-05",
      },
    ]);
  });

  it("SEC1 R102: codes to accounts being held always tells operations, once a day, whatever was full before", async () => {
    const keys = async () => (await alerts()).map((a) => a.dedupe_key);
    const quota = "sms:held:quota:2027-01-05";
    const codes = "sms:held:accountCodes:2027-01-05";
    const r = rig(10);
    // first the share of the new phones
    for (let i = 0; i < 6; i++) await r.send("newPhoneCode");
    expect(await r.send("newPhoneCode")).toBeInstanceOf(SmsCapError);
    expect(await keys()).toEqual([quota]);
    // then the whole day
    for (let i = 0; i < 4; i++) await r.send("code");
    expect(await keys()).toEqual([quota]);
    for (let i = 0; i < 2; i++) expect(await r.send("code")).toBeInstanceOf(SmsCapError);
    expect(await keys()).toEqual([quota, codes]);
    // and alone, under a kind of its own
    await q("delete from gestion.staff_alerts");
    expect(await r.capped.room("code")).toBe(false);
    expect(await alerts()).toEqual([
      {
        kind: "accountCodesHeld",
        rule: "R904",
        recipient_role: "operations",
        entity: "sms",
        details: { reason: "accountCodes" },
        dedupe_key: codes,
      },
    ]);
  });

  it("SEC1 R102: the same when the provider's own quota holds them, before and during the pause", async () => {
    const reasons = async () => (await alerts()).map((a) => a.details.reason);
    const r = rig(10);
    for (let i = 0; i < 7; i++) await r.send("newPhoneCode");
    expect(await reasons()).toEqual(["quota"]);
    r.state.fail = new ProviderRefusal("quota");
    expect(await r.send("code")).toBe(r.state.fail);
    expect(await reasons()).toEqual(["quota", "accountCodes"]);
    // a notice finds the quota used up; the code held by the pause that follows tells too, without a try
    await q("delete from gestion.staff_alerts");
    const other = rig(10);
    other.state.fail = r.state.fail;
    expect(await other.send("notice")).toBe(other.state.fail);
    expect(await reasons()).toEqual(["quota"]);
    expect(await other.send("newPhoneCode")).toBeInstanceOf(Error);
    expect(await reasons()).toEqual(["quota"]);
    expect(await other.send("code")).toBeInstanceOf(Error);
    expect(await reasons()).toEqual(["quota", "accountCodes"]);
    expect(other.state.sent).toEqual([]);
  });

  it("SEC1 R102: codes to accounts that keep meeting the provider's quota do not hide that the other SMS wait", async () => {
    const r = rig(100);
    r.state.fail = new ProviderRefusal("quota");
    for (let minute = 0; minute < 60; minute++) {
      expect(await r.send("code")).toBe(r.state.fail);
      expect((await r.send("notice")) as Error).toHaveProperty("message", "sms paused");
      r.state.at += 60_000;
    }
    expect((await alerts()).map((a) => a.kind)).toEqual(["smsHeld", "accountCodesHeld"]);
  });

  it("SEC1 R102: a timeout during the pause of a used-up quota does not silence the next held code to an account", async () => {
    const r = rig(100);
    r.state.fail = new ProviderRefusal("quota");
    await r.send("notice");
    r.state.at += 31_000;
    r.state.fail = new Error("timeout");
    expect(await r.send("code")).toBe(r.state.fail);
    expect((await alerts()).map((a) => a.kind)).toEqual(["smsHeld"]);
    r.state.at += 1_000;
    expect((await r.send("code")) as Error).toHaveProperty("message", "sms paused");
    expect((await alerts()).map((a) => a.kind)).toEqual(["smsHeld", "accountCodesHeld"]);
  });

  it.each(["refused", "down"] as const)(
    "SEC1 R904: a provider that takes nothing (%s) keeps its one alert a day, account codes included",
    async (reason) => {
      const r = rig(10);
      r.state.fail = reason === "refused" ? new ProviderRefusal("refused") : new Error("timeout");
      for (let i = 0; i < 8; i++) {
        await r.send(i % 2 ? "notice" : "code");
        r.state.at += 16 * 60_000;
      }
      expect((await alerts()).map((a) => a.details.reason)).toEqual([reason]);
    },
  );

  it("a message that certainly did not leave gives its place back; an unknown outcome keeps it", async () => {
    const r = rig(6);
    r.state.fail = new NotSentError("bad number");
    await r.send("notice");
    expect(await count()).toBe(0);
    r.state.fail = new Error("timeout");
    await r.send("notice");
    expect(await count()).toBe(1);
  });

  it("a provider that refuses pauses the sends and alerts", async () => {
    const r = rig(6);
    r.state.fail = new ProviderRefusal("refused");
    await r.send("notice");
    r.state.fail = undefined;
    expect(await r.capped.room("notice")).toBe(false);
    expect((await alerts()).map((a) => a.details)).toEqual([{ reason: "refused" }]);
    r.state.at += HOUR;
    expect(await r.send("notice")).toBe("sent");
  });

  it("a held code waits in the outbox with no try counted", async () => {
    const r = rig(1);
    await r.send("code");
    const id = await queueCode();
    await runSmsOutbox(worker, r.capped);
    expect(await outboxRow(id)).toEqual({ attempts: 0, closed: false });
    r.state.at += 25 * HOUR;
    await runSmsOutbox(worker, r.capped);
    expect(await outboxRow(id)).toEqual({ attempts: 1, closed: true });
  });

  it("a code that waited past its life is closed without an SMS", async () => {
    const r = rig(6);
    const id = await queueCode(301);
    await runSmsOutbox(worker, r.capped);
    expect([(await outboxRow(id)).closed, r.state.sent, await count()]).toEqual([true, [], 0]);
  });

  it("a held tracking notice is not prepared: no link is minted while it waits", async () => {
    const r = rig(1);
    await r.send("code");
    await q(
      `insert into core.outbox (topic, payload) values ('sms.tracking', jsonb_build_object('order_id', gen_random_uuid()))`,
    );
    await runTrackingSms(worker, r.capped, "https://app.example");
    expect((await q("select processed_at from core.outbox")).rows[0].processed_at).toBeNull();
  });

  it("R102 SMS1: behind the allow-list a listed phone is counted and keeps its row's id; another phone gets nothing and is not counted", async () => {
    const r = rig(6);
    const sender = new AllowedSmsSender(r.capped, new Set([PHONE]));
    const id = await queueCode();
    await q(
      `insert into core.outbox (topic, payload) values ('sms.code', '{"phone":"+21620000002","code":"000000"}')`,
    );
    expect(await runSmsOutbox(worker, sender)).toBe(2);
    expect([r.state.refs, await count()]).toEqual([[id], 1]);
  });

  it("R904 SMS1: behind the allow-list a refusal of the provider holds the notices, prepared by none, then ends", async () => {
    const r = rig(6);
    const sender = new AllowedSmsSender(r.capped, new Set([PHONE]));
    r.state.fail = new ProviderRefusal("quota");
    const id = await queueCode();
    await runSmsOutbox(worker, sender);
    r.state.fail = undefined;
    expect([await outboxRow(id), await count()]).toEqual([{ attempts: 0, closed: false }, 0]);
    expect(await sender.room("notice")).toBe(false);
    r.state.at += HOUR;
    expect(await sender.room("notice")).toBe(true);
  });

  it("SMS_DAILY_LIMIT is 500 unless set", () => {
    const env = { NODE_ENV: "test" };
    expect(loadConfig(env).smsDailyLimit).toBe(500);
    expect(loadConfig({ ...env, SMS_DAILY_LIMIT: "40" }).smsDailyLimit).toBe(40);
  });
});
