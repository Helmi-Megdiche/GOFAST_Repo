import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { Db } from "../db/index.ts";
import { CappedEmailSender } from "../mail/capped.ts";
import { MailHeldError, NotSentError, ProviderRefusal } from "../mail/not-sent.ts";
import type { Email } from "../mail/sender.ts";
import { runTestEmail } from "../mail/test-email.ts";
import { PROVISIONAL } from "../provisional.ts";
import { codeOf } from "./cash-seed.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// CLX4 (R904): the daily limit of the e-mails (0159), against a real database. Fake addresses; no provider is called.

let db: TestDb;
let worker: Db;
let other: Db;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const count = async () => Number((await q("select count(*) n from core.email_sends")).rows[0].n);
const alerts = async () =>
  (
    await q(
      "select rule, recipient_role, entity, details, dedupe_key from gestion.staff_alerts where kind = 'emailsHeld' order by created_at",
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
  await q("delete from core.email_sends");
  await q("delete from gestion.staff_alerts");
});

const T0 = Date.parse("2027-01-05T10:00:00Z");
const HOUR = 3_600_000;

/** A sender with its own clock, and an inner one that throws what `fail` holds. */
function rig(dailyLimit = 6, database: Db = worker) {
  const state = { at: T0, fail: undefined as Error | undefined, sent: 0 };
  const warnings: string[] = [];
  const capped = new CappedEmailSender(
    database,
    {
      send: async () => {
        if (state.fail) throw state.fail;
        state.sent += 1;
      },
    },
    { dailyLimit },
    () => new Date(state.at),
    (line) => warnings.push(line),
  );
  const send = (kind: Email["kind"] = "code") =>
    capped
      .send({
        to: "client@example.tn",
        subject: "s",
        text: "t",
        lang: "fr",
        kind,
        ref: "r",
      })
      .then(
        () => "sent",
        (e: Error) => e,
      );
  return { state, warnings, send };
}

describe("R904 CLX4: the daily limit", () => {
  it("notices fill two thirds of it, invitations five sixths, codes all of it", async () => {
    const r = rig(6);
    for (const [kind, allowed] of [
      ["notice", 4],
      ["invitation", 5],
      ["code", 6],
    ] as const) {
      while ((await count()) < allowed) expect(await r.send(kind)).toBe("sent");
      expect(await r.send(kind)).toBeInstanceOf(MailHeldError);
    }
    expect([await count(), r.state.sent]).toEqual([6, 6]);
  });

  it("FE-06: receipts stop at a sixth of it, whatever the others sent, with no staff alert; the notices keep the rest", async () => {
    const r = rig(12);
    expect(await r.send("notice")).toBe("sent");
    for (let i = 0; i < 2; i += 1) expect(await r.send("receipt")).toBe("sent");
    expect(await r.send("receipt")).toBeInstanceOf(MailHeldError);
    expect(await alerts()).toEqual([]);
    for (let i = 0; i < 5; i += 1) expect(await r.send("notice")).toBe("sent");
    expect(await r.send("notice")).toBeInstanceOf(MailHeldError);
    expect(await alerts()).toHaveLength(1);
  });

  it("FE-06: a receipt never passes the share of the notices", async () => {
    const r = rig(12);
    for (let i = 0; i < 8; i += 1) expect(await r.send("notice")).toBe("sent");
    expect(await r.send("receipt")).toBeInstanceOf(MailHeldError);
  });

  it("two senders at once never pass the limit", async () => {
    const [a, b] = [rig(5, worker), rig(5, other)];
    const results = await Promise.all(Array.from({ length: 16 }, (_, i) => (i % 2 ? a : b).send()));
    expect(results.filter((x) => x === "sent")).toHaveLength(5);
    expect(await count()).toBe(5);
  });

  it("the window slides over 24 hours and a minute, and rows older than 2 days go", async () => {
    const r = rig(1);
    expect(await r.send()).toBe("sent");
    r.state.at = T0 + 24 * HOUR + 59_000;
    expect(await r.send()).toBeInstanceOf(MailHeldError);
    r.state.at = T0 + 24 * HOUR + 61_000;
    expect(await r.send()).toBe("sent");
    expect(await count()).toBe(2);
    r.state.at = T0 + 49 * HOUR;
    await r.send();
    // the first row is older than 2 days: gone
    expect(await count()).toBe(2);
    const old = await q("select 1 from core.email_sends where sent_at = $1", [new Date(T0)]);
    expect(old.rowCount).toBe(0);
  });

  it.each([
    ["a refused message", new NotSentError("x"), 0],
    ["a held one", new MailHeldError("x"), 0],
    ["a busy provider", new ProviderRefusal("busy"), 0],
    ["no quota", new ProviderRefusal("quota"), 0],
    ["an unknown outcome", new Error("timeout"), 1],
  ])("after %s the send keeps %s place(s), and the error is passed on", async (_, error, kept) => {
    const r = rig();
    r.state.fail = error;
    expect(await r.send()).toBe(error);
    expect(await count()).toBe(kept);
  });
});

describe("R904 CLX4: the pause after a failure", () => {
  const paused = async (r: ReturnType<typeof rig>, ms: number) => {
    const end = r.state.at + ms;
    r.state.at = end - 1;
    r.state.fail = undefined;
    const sent = r.state.sent;
    expect(await r.send("notice")).toBeInstanceOf(MailHeldError);
    expect(r.state.sent).toBe(sent);
    r.state.at = end;
  };

  it("busy and unknown: 30 s, doubling to 15 min, and a success starts over", async () => {
    const r = rig(100);
    for (const seconds of [30, 60, 120, 240, 480, 900, 900]) {
      r.state.fail = seconds % 60 ? new ProviderRefusal("busy") : new Error("timeout");
      await r.send("notice");
      await paused(r, seconds * 1000);
    }
    expect(await r.send("notice")).toBe("sent");
    r.state.fail = new Error("timeout");
    await r.send("notice");
    await paused(r, PROVISIONAL.emailPause.firstMs);
  });

  it.each(["quota", "refused"] as const)("%s: 5 minutes, and the alert", async (reason) => {
    const r = rig();
    r.state.fail = new ProviderRefusal(reason);
    await r.send("notice");
    expect((await alerts()).map((a) => a.details)).toEqual([{ reason }]);
    await paused(r, 5 * 60_000);
    expect(await r.send("notice")).toBe("sent");
  });

  it("a code waits 30 s at most, its failure makes the pause no longer, and its success ends it", async () => {
    const r = rig(100);
    for (const ms of [30_000, 60_000, 0]) {
      r.state.fail = new Error("timeout");
      await r.send("notice");
      r.state.at += ms;
    }
    // paused 2 min for the notices
    expect(await r.send("code")).toBeInstanceOf(MailHeldError);
    r.state.at += 30_000;
    expect(await r.send("code")).toBe(r.state.fail);
    r.state.at += 30_000;
    r.state.fail = undefined;
    expect(await r.send("notice")).toBeInstanceOf(MailHeldError);
    expect(await r.send("code")).toBe("sent");
    expect(await r.send("notice")).toBe("sent");
  });

  it("failures of one moment count once", async () => {
    const r = rig(100);
    r.state.fail = new Error("timeout");
    await Promise.all([r.send("notice"), r.send("invitation"), r.send("code")]);
    await paused(r, 30_000);
    expect(await r.send("notice")).toBe("sent");
  });

  it("the longest pause alerts staff once", async () => {
    const r = rig(100);
    r.state.fail = new Error("timeout");
    for (const seconds of [30, 60, 120, 240, 480]) {
      await r.send("notice");
      r.state.at += seconds * 1000;
    }
    expect(await alerts()).toEqual([]);
    await r.send("notice");
    r.state.at += 900_000;
    await r.send("notice");
    expect((await alerts()).map((a) => a.details)).toEqual([{ reason: "down" }]);
  });

  it("a refused message makes no pause, and the limit none either", async () => {
    const r = rig(1);
    r.state.fail = new NotSentError("x");
    await r.send("notice");
    r.state.fail = undefined;
    expect(await r.send("code")).toBe("sent");
    const s = rig(6);
    await q(
      "insert into core.email_sends (kind, sent_at) select 'code', $1::timestamptz from generate_series(1, 4)",
      [new Date(T0)],
    );
    expect(await s.send("notice")).toBeInstanceOf(MailHeldError);
    expect(await s.send("code")).toBe("sent");
  });
});

describe("R904 CLX4: the alert", () => {
  it("one a Tunis day and reason, for Exploitation", async () => {
    const r = rig(0);
    await r.send();
    await r.send();
    r.state.at = Date.parse("2027-01-05T22:59:00Z");
    await r.send();
    expect(await alerts()).toEqual([
      {
        rule: "R904",
        recipient_role: "operations",
        entity: "mail",
        details: { reason: "quota" },
        dedupe_key: "mail:held:quota:2027-01-05",
      },
    ]);
    // 23:00 UTC is already the next day in Tunis
    r.state.at = Date.parse("2027-01-05T23:00:00Z");
    await r.send();
    expect((await alerts()).map((a) => a.dedupe_key)).toEqual([
      "mail:held:quota:2027-01-05",
      "mail:held:quota:2027-01-06",
    ]);
  });

  it("an alert that cannot be written never hides the error: one line with the database's code", async () => {
    await q(
      "revoke execute on function core.email_held_alert(text, timestamptz) from fastgo_worker",
    );
    try {
      const r = rig();
      const error = new ProviderRefusal("refused");
      r.state.fail = error;
      expect(await r.send()).toBe(error);
      expect(r.warnings).toEqual(['{"event":"email_cap_error","step":"alert","code":"42501"}']);
    } finally {
      await q(
        "grant execute on function core.email_held_alert(text, timestamptz) to fastgo_worker",
      );
    }
  });

  it("a count that cannot be taken holds the e-mail, without a call", async () => {
    await q("revoke insert on core.email_sends from fastgo_worker");
    try {
      const r = rig();
      expect(await r.send()).toBeInstanceOf(MailHeldError);
      expect([r.state.sent, r.warnings]).toEqual([
        0,
        ['{"event":"email_cap_error","step":"claim","code":"42501"}'],
      ]);
    } finally {
      await q("grant insert on core.email_sends to fastgo_worker");
    }
  });

  it("RV-21: only the worker has a right on the table and the definer", async () => {
    for (const login of ["fastgo_app", "fastgo_readonly"] as const) {
      const client = new pg.Client({ connectionString: db.url(login) });
      await client.connect();
      try {
        for (const text of [
          "select id from core.email_sends",
          "insert into core.email_sends (kind, sent_at) values ('code', now())",
          "delete from core.email_sends",
          "select core.email_held_alert('quota', now())",
        ])
          expect(await codeOf(client.query(text)), `${login}: ${text}`).toBe("42501");
      } finally {
        await client.end();
      }
    }
    const client = new pg.Client({ connectionString: db.url("fastgo_worker") });
    await client.connect();
    try {
      expect(await codeOf(client.query("update core.email_sends set kind = 'code'"))).toBe("42501");
      for (const reason of ["'busy'", "null"])
        expect(await codeOf(client.query(`select core.email_held_alert(${reason}, now())`))).toBe(
          "22023",
        );
    } finally {
      await client.end();
    }
  });
});

describe("CLX4: the test e-mail command", () => {
  const brevo = {
    EMAIL_PROVIDER: "brevo",
    BREVO_API_KEY: "xkeysib-fake-key",
    EMAIL_FROM_ADDRESS: "envoi@example.tn",
  };
  const run = async (
    args: string[],
    status = 201,
    env: Record<string, string> = brevo,
    code?: string,
  ) => {
    const lines: string[] = [];
    const bodies: string[] = [];
    const exit = await runTestEmail(
      args,
      loadConfig(env),
      worker,
      (l) => lines.push(l),
      async (_url, init) => {
        bodies.push(String(init!.body));
        if (status === 0) throw new Error("reset");
        return new Response(JSON.stringify({ code }), { status });
      },
    );
    return { exit, lines, bodies };
  };

  it("sends one e-mail in the language asked, counted as a code", async () => {
    const r = await run(["qa@example.tn", "ar"]);
    expect([r.exit, r.lines]).toEqual([0, ["accepted by Brevo"]]);
    expect(JSON.parse(r.bodies[0]!)).toMatchObject({ to: [{ email: "qa@example.tn" }] });
    expect(r.bodies[0]).toContain('dir=\\"rtl\\"');
    expect((await q("select kind from core.email_sends")).rows).toEqual([{ kind: "code" }]);
  });

  it.each([
    [402, "quota"],
    [401, "refused"],
    [429, "busy"],
    [400, "message refused"],
    [500, "unknown"],
    [0, "unknown"],
  ])("answer %s: says %s, without the key, and fails", async (status, reason) => {
    const r = await run(["qa@example.tn"], status);
    expect([r.exit, r.lines]).toEqual([1, [`not sent: ${reason}`]]);
  });

  const resend = {
    EMAIL_PROVIDER: "resend",
    RESEND_API_KEY: "re_fake_key",
    EMAIL_FROM_ADDRESS: "envoi@example.tn",
  };

  it("with resend: the same command through Resend, counted as a code", async () => {
    const r = await run(["qa@example.tn"], 200, resend);
    expect([r.exit, r.lines]).toEqual([0, ["accepted by Resend"]]);
    expect(JSON.parse(r.bodies[0]!)).toMatchObject({ to: ["qa@example.tn"] });
    expect((await q("select kind from core.email_sends")).rows).toEqual([{ kind: "code" }]);
  });

  it("with resend: a refused key says refused, without the key", async () => {
    const r = await run(["qa@example.tn"], 401, resend);
    expect([r.exit, r.lines]).toEqual([1, ["not sent: refused"]]);
  });

  it("says quota at the daily limit, without calling", async () => {
    await q("insert into core.email_sends (kind, sent_at) values ('code', now())");
    const r = await run(["qa@example.tn"], 201, { ...brevo, EMAIL_DAILY_LIMIT: "1" });
    expect([r.lines, r.bodies]).toEqual([["not sent: quota"], []]);
  });

  it("refuses the fake provider, a bad address and an unknown language", async () => {
    for (const r of [
      await run(["qa@example.tn"], 201, {}),
      await run([]),
      await run(["not-an-address"]),
      await run(["qa@example.tn", "de"]),
    ])
      expect([r.exit, r.bodies]).toEqual([1, []]);
  });
});
