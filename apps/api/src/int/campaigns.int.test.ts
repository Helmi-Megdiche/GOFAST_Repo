/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { runCampaigns } from "../campaigns/send.ts";
import { campaignsOptions } from "../campaigns/wiring.ts";
import { Db, pgCode } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { CappedEmailSender } from "../mail/capped.ts";
import { MailHeldError, NotSentError, ProviderRefusal } from "../mail/not-sent.ts";
import type { Email } from "../mail/sender.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { PROVISIONAL } from "../provisional.ts";
import { codeOf } from "./cash-seed.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// BO-18 (YB1, provisional): the SMS and e-mail campaigns, over HTTP and through the worker pass, against a real database and Redis. All
// data is fake, the senders are capturing fakes and every clock is passed in.

const ORIGIN = "https://gofast.example";
const WEB = "https://app.gofast.example";
const DAY = "2030-03-10";
/** `time` in Tunis on `day`. */
const tunis = (time = "10:00", day = DAY) => new Date(`${day}T${time}:00+01:00`);

let clock = tunis();
let db: TestDb;
let appDb: Db;
let worker: Db;
let redis: Redis;
let stopRedis: () => Promise<void>;
let app: NestFastifyApplication;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) => (await q(text, values)).rows as any[];

type Json = Record<string, any>;
type Who = { id: string; cookie: string };
let ipSeq = 0;
const nextIp = () => `10.92.${Math.floor((ipSeq += 1) / 250)}.${ipSeq % 250}`;
const call = async (
  method: "GET" | "POST",
  url: string,
  opts: { body?: unknown; who?: Who; key?: string; ip?: string } = {},
): Promise<{ status: number; body: Json }> => {
  const res = await app.inject({
    method,
    url,
    remoteAddress: opts.ip ?? nextIp(),
    payload: opts.body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(opts.who ? { cookie: `session=${opts.who.cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": opts.key ?? randomUUID() } : {}),
    },
  });
  return { status: res.statusCode, body: (res.body ? res.json() : {}) as Json };
};
const ok = (r: { status: number; body: Json }, status = 200) => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const refusal = (r: { status: number; body: Json }) => [
  r.status,
  r.body.error?.code,
  (r.body.error?.fields ?? []).map((f: Json) => `${f.name}:${f.reason}`),
];

let seq = 0;
type Person = { id: string; phone: string; email: string };
type PersonOpts = {
  role?: string;
  locale?: "fr" | "ar" | "en";
  offers?: boolean;
  phoneVerified?: boolean;
  emailVerified?: boolean;
  notifySms?: boolean;
  notifyEmail?: boolean;
  status?: "active" | "closed";
  suspended?: boolean;
};
async function person(o: PersonOpts = {}): Promise<Person> {
  seq += 1;
  const role = o.role ?? "individual";
  const kind = role === "individual" ? "customer" : role === "merchant" ? "merchant" : "staff";
  const phone = `+2162466${String(1000 + seq)}`;
  const email = `bo18-${seq}@example.test`;
  const id = (
    await q(
      "insert into core.accounts (kind, role, full_name, phone_e164, locale) values ($1, $2, 'Personne Test', $3, $4) returning id",
      [kind, role, phone, o.locale ?? "fr"],
    )
  ).rows[0].id as string;
  // two statements: a changed e-mail loses its proof (0103)
  await q("update core.accounts set email = $2 where id = $1", [id, email]);
  await q(
    `update core.accounts set phone_verified_at = case when $2 then now() end, email_verified_at = case when $3 then now() end,
            notify_offers = $4, notify_sms = $5, notify_email = $6 where id = $1`,
    [
      id,
      o.phoneVerified ?? true,
      o.emailVerified ?? true,
      o.offers ?? true,
      o.notifySms ?? true,
      o.notifyEmail ?? true,
    ],
  );
  if (o.status === "closed")
    // a closed account is erased (R105): nothing left to write to
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              phone_verified_at = null, password_hash = null, google_sub = null where id = $1`,
      [id],
    );
  if (o.suspended)
    await q(
      "update core.accounts set suspended_at = now(), suspension_reason = 'test' where id = $1",
      [id],
    );
  return { id, phone, email };
}
async function memberOfCompany(o: PersonOpts & { companySuspended?: boolean } = {}) {
  const company = (
    await q(
      `insert into core.companies (legal_name, suspended_at, suspension_reason)
         values ('Boutique Campagne', case when $1 then now() end, case when $1 then 'test' end) returning id`,
      [o.companySuspended ?? false],
    )
  ).rows[0].id as string;
  const p = await person({ ...o, role: "merchant" });
  await q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, p.id],
  );
  return p;
}
async function staff(role: string): Promise<Who> {
  const p = await person({ role, offers: false });
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [p.id],
    )
  ).rows[0].v as string;
  return { id: p.id, cookie: await new SessionStore(redis).create(p.id, true, validFrom) };
}
async function customerWho(): Promise<Who> {
  const p = await person({ offers: false });
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [p.id],
    )
  ).rows[0].v as string;
  return { id: p.id, cookie: await new SessionStore(redis).create(p.id, false, validFrom) };
}

let ops: Who;
let admin: Who;
let mgmt: Who;

beforeAll(async () => {
  db = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(db.url("fastgo_app"), 8);
  worker = new Db(db.url("fastgo_worker"), 4);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(
    auth,
    campaignsOptions({ ...deps, emailDailyLimit: 300, now: () => clock }),
  );
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
  ops = await staff("operations");
  admin = await staff("admin");
  mgmt = await staff("management");
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  await worker?.close();
  redis?.disconnect();
  await stopRedis?.();
  await db?.stop();
});
/** Each test writes only to its own people: earlier consents are withdrawn and earlier campaigns removed (past the guard). */
beforeEach(async () => {
  clock = tunis();
  await q("set session_replication_role = replica");
  await q("delete from core.campaign_messages");
  await q("delete from core.campaigns");
  await q("set session_replication_role = origin");
  await q("update core.accounts set notify_offers = false where notify_offers");
  await q("delete from core.email_sends");
  await q("delete from core.campaign_sms_pause");
  await q("delete from gestion.staff_alerts");
});

const texts = (over: { sms?: Json | null; email?: Json | null } = {}) => ({
  name: "Offre de test",
  audience: "all",
  sms: { fr: "SMS fr", ar: "SMS ar", en: "SMS en" },
  email: {
    fr: { subject: "Sujet fr", body: "Corps fr" },
    ar: { subject: "Sujet ar", body: "Corps ar" },
    en: { subject: "Subject en", body: "Body en" },
  },
  starts_on: DAY,
  ends_on: "2030-03-20",
  ...over,
});
const prepare = (body: Json = texts(), who = ops) => call("POST", "/v1/campaigns", { who, body });
const approve = (id: string, who = mgmt) => call("POST", `/v1/campaigns/${id}/approve`, { who });
const stop = (id: string, who = ops) => call("POST", `/v1/campaigns/${id}/stop`, { who });
const approved = async (body: Json = texts()) => {
  const made = ok(await prepare(body), 201);
  return ok(await approve(made.id));
};
const read = async (id: string) =>
  (ok(await call("GET", "/v1/campaigns", { who: mgmt })).items as Json[]).find((c) => c.id === id)!;

type Sent = { sms: [string, string][]; mail: Email[] };
/** Capturing senders; `fail` may throw for a message, after it was counted. */
function fakes(
  fail: (channel: "sms" | "email") => Error | undefined | Promise<void> = () => undefined,
) {
  const sent: Sent = { sms: [], mail: [] };
  const attempts = { n: 0 };
  const warnings: string[] = [];
  const attempt = async (channel: "sms" | "email") => {
    attempts.n += 1;
    const error = await fail(channel);
    if (error) throw error;
  };
  return {
    sent,
    attempts,
    warnings,
    deps: {
      webUrl: WEB,
      sms: {
        send: async (phone: string, text: string) => {
          await attempt("sms");
          sent.sms.push([phone, text]);
        },
      },
      mailer: {
        send: async (email: Email) => {
          await attempt("email");
          sent.mail.push(email);
        },
      },
    },
  };
}
const pass = (f: ReturnType<typeof fakes>, at: Date = tunis(), stopping?: () => boolean) =>
  runCampaigns(
    worker,
    f.deps,
    () => at,
    (line) => f.warnings.push(line),
    stopping,
  );
const phones = (f: ReturnType<typeof fakes>) => f.sent.sms.map((s) => s[0]).sort();
const mails = (f: ReturnType<typeof fakes>) => f.sent.mail.map((m) => m.to).sort();
const tokenIn = (text: string) => text.match(/\/stop\/([A-Za-z0-9_-]{22})$/)![1]!;
const optOut = (token: string, ip?: string) =>
  call("POST", "/v1/offer-opt-outs", { body: { token }, ip });

describe("BO-18: consent", () => {
  it("BO-18: nobody without consent gets a message", async () => {
    const yes = await person();
    const never = await person({ offers: false });
    const withdrawn = await person();
    const unverified = await person({ phoneVerified: false, emailVerified: false });
    const smsOff = await person({ notifySms: false });
    const suspended = await person({ suspended: true });
    const closed = await person({ status: "closed" });
    const driver = await person({ role: "driver" });
    const agent = await person({ role: "agent" });
    const merchant = await memberOfCompany();
    const barred = await memberOfCompany({ companySuspended: true });
    const campaign = await approved();

    // the worker's first step alone writes the queue; the agreement is withdrawn before any claim
    await worker.withWorker((tx) =>
      tx.execute(sql`select core.campaigns_prepare(${tunis().toISOString()}::timestamptz, true)`),
    );
    expect((await read(campaign.id)).sms_counts.waiting).toBe(3);
    await q("update core.accounts set notify_offers = false where id = $1", [withdrawn.id]);
    const f = fakes();
    expect(await pass(f)).toBe(5);

    expect(phones(f)).toEqual([yes.phone, merchant.phone].sort());
    expect(mails(f)).toEqual([yes.email, smsOff.email, merchant.email].sort());
    for (const p of [never, withdrawn, unverified, suspended, closed, driver, agent, barred]) {
      expect(phones(f)).not.toContain(p.phone);
      expect(mails(f)).not.toContain(p.email);
    }
    const c = await read(campaign.id);
    expect(c.sms_counts).toEqual({ waiting: 0, sent: 2, failed: 0, skipped: 1 });
    expect(c.email_counts).toEqual({ waiting: 0, sent: 3, failed: 0, skipped: 1 });
    expect(c.state).toBe("done");
  });
});

const optedIn = async (id: string) =>
  (
    await rows("select notify_offers, notify_sms, notify_email from core.accounts where id = $1", [
      id,
    ])
  )[0];
const messages = (id: string) =>
  rows(
    "select channel, status, attempts, sent_at, opted_out_at from core.campaign_messages where campaign_id = $1 order by channel, account_id",
    [id],
  );

describe("BO-18: the way out", () => {
  it("BO-18: every message holds a working way out in its own language; the order notices are not touched", async () => {
    const people = {
      fr: await person({ locale: "fr" }),
      ar: await person({ locale: "ar" }),
      en: await person({ locale: "en" }),
    };
    const campaign = await approved();
    const f = fakes();
    expect(await pass(f)).toBe(6);

    const wayOut = {
      fr: "Ne plus recevoir nos offres : ",
      ar: "للتوقف عن تلقي عروضنا: ",
      en: "Stop receiving our offers: ",
    };
    const tokens: Record<string, string[]> = {};
    for (const [locale, p] of Object.entries(people) as ["fr" | "ar" | "en", Person][]) {
      const sms = f.sent.sms.find((s) => s[0] === p.phone)![1];
      const mail = f.sent.mail.find((m) => m.to === p.email)!;
      const link = (text: string) => `${WEB}/${locale}/stop/${tokenIn(text)}`;
      expect(sms).toBe(`SMS ${locale}\n${wayOut[locale]}${link(sms)}`);
      expect(mail.lang).toBe(locale);
      expect(mail.kind).toBe("campaign");
      expect(mail.subject).toBe(locale === "en" ? "Subject en" : `Sujet ${locale}`);
      expect(mail.text).toBe(
        `${locale === "en" ? "Body en" : `Corps ${locale}`}\n\n${wayOut[locale]}${link(mail.text)}`,
      );
      tokens[locale] = [tokenIn(sms), tokenIn(mail.text)];
    }
    // only the hashes are stored
    const stored = JSON.stringify(await rows("select * from core.campaign_messages"));
    for (const token of Object.values(tokens).flat()) expect(stored).not.toContain(token);

    // fr by the SMS link, ar by the e-mail link, en by both
    ok(await optOut(tokens.fr![0]!), 204);
    ok(await optOut(tokens.ar![1]!), 204);
    ok(await optOut(tokens.en![0]!), 204);
    ok(await optOut(tokens.en![1]!), 204);
    for (const p of Object.values(people))
      expect(await optedIn(p.id)).toEqual({
        notify_offers: false,
        notify_sms: true,
        notify_email: true,
      });
    expect((await read(campaign.id)).opt_outs).toBe(3);

    const again = fakes();
    const next = await approved();
    expect(await pass(again)).toBe(0);
    expect(again.attempts.n).toBe(0);
    expect((await read(next.id)).sms_counts).toEqual({
      waiting: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
    });

    // the same link again: 204 again, and an agreement given since is withdrawn
    const first = (await rows("select max(opted_out_at) as at from core.campaign_messages"))[0].at;
    await q("update core.accounts set notify_offers = true where id = $1", [people.fr.id]);
    clock = tunis("11:00");
    ok(await optOut(tokens.fr![0]!), 204);
    expect((await optedIn(people.fr.id)).notify_offers).toBe(false);
    expect(
      (await rows("select max(opted_out_at) as at from core.campaign_messages"))[0].at,
    ).toEqual(first);
  });

  it("BO-18: an unknown token is 404, a bad one 400, an address is limited, and an uncounted call is 503", async () => {
    const unknown = "A".repeat(22);
    expect((await optOut(unknown)).status).toBe(404);
    expect((await optOut("short")).status).toBe(400);
    const ip = "10.99.0.1";
    for (let n = 0; n < 30; n++) expect((await optOut(unknown, ip)).status).toBe(404);
    const limited = await optOut(unknown, ip);
    expect([limited.status, limited.body.error.code]).toEqual([429, "TOO_MANY_ATTEMPTS"]);
    const broken = vi.spyOn(redis, "multi").mockImplementation(() => {
      throw new Error("redis down");
    });
    try {
      expect((await optOut(unknown)).status).toBe(503);
    } finally {
      broken.mockRestore();
    }
  });
});

describe("BO-18: approval and stop", () => {
  it("BO-18: the author cannot approve, even once in management; only management approves", async () => {
    const author = await staff("operations");
    const made = ok(await prepare(texts(), author), 201);
    expect(made.state).toBe("draft");
    expect((await approve(made.id, ops)).status).toBe(403);
    expect((await approve(made.id, admin)).status).toBe(403);
    await q("update core.accounts set role = 'management' where id = $1", [author.id]);
    const own = await approve(made.id, author);
    expect(refusal(own)).toEqual([403, "SAME_ACTOR", ["status:preparedBySelf"]]);
    expect((await read(made.id)).approved_by).toBeNull();
    expect(ok(await approve(made.id)).state).toBe("sending");
    expect(refusal(await approve(made.id))).toEqual([409, "STATE_CONFLICT", ["status:notDraft"]]);
    expect((await approve(randomUUID())).status).toBe(404);
  });

  it("BO-18: a campaign that is done or past its days cannot be stopped", async () => {
    const over = [409, "STATE_CONFLICT", ["status:alreadyOver"]];
    await person({ notifyEmail: false });
    const done = await approved();
    await pass(fakes());
    expect((await read(done.id)).state).toBe("done");
    expect(refusal(await stop(done.id))).toEqual(over);

    const ended = await approved();
    const draft = ok(await prepare(), 201);
    // 23:30 in Tunis on the last day: still going; the next day: over
    clock = tunis("23:30", "2030-03-20");
    const last = await approved();
    expect(ok(await stop(last.id)).state).toBe("stopped");
    clock = tunis("00:30", "2030-03-21");
    expect(refusal(await stop(ended.id))).toEqual(over);
    expect((await read(ended.id)).stopped_at).toBeNull();
    expect(ok(await stop(draft.id)).state).toBe("stopped");
  });

  it("BO-18: a draft and a stopped campaign send nothing", async () => {
    await person();
    const draft = ok(await prepare(), 201);
    const stopped = await approved();
    expect(ok(await stop(stopped.id)).state).toBe("stopped");
    expect(refusal(await stop(stopped.id))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:alreadyStopped"],
    ]);
    const f = fakes();
    expect(await pass(f)).toBe(0);
    expect(f.attempts.n).toBe(0);
    expect(await messages(draft.id)).toEqual([]);
    expect(await messages(stopped.id)).toEqual([]);
  });

  it("BO-18: a stop in the middle of a pass skips the rest, a refused send included", async () => {
    await person();
    await person();
    const campaign = await approved();
    const f = fakes(async () => {
      if (f.attempts.n === 1) ok(await stop(campaign.id));
    });
    expect(await pass(f)).toBe(1);
    expect(f.attempts.n).toBe(1);
    expect((await messages(campaign.id)).map((m) => m.status).sort()).toEqual([
      "sent",
      "skipped",
      "skipped",
      "skipped",
    ]);
    await pass(f);
    expect(f.attempts.n).toBe(1);

    const other = await approved();
    const g = fakes(async () => {
      ok(await stop(other.id));
      throw new NotSentError("refused");
    });
    expect(await pass(g)).toBe(0);
    expect((await messages(other.id)).map((m) => m.status)).toEqual(Array(4).fill("skipped"));
  });
});

describe("BO-18: days and hours", () => {
  it("BO-18: outside the Tunis hours or the days nothing leaves", async () => {
    await person();
    const campaign = await approved(texts({}));
    const f = fakes();
    for (const at of [
      tunis("08:59"),
      tunis("18:00"),
      tunis("23:30"),
      tunis("10:00", "2030-03-09"),
      tunis("10:00", "2030-03-21"),
    ])
      expect(await pass(f, at), at.toISOString()).toBe(0);
    expect(f.attempts.n).toBe(0);
    expect(await pass(f, tunis("17:59", "2030-03-20"))).toBe(2);
    expect((await messages(campaign.id)).length).toBe(2);
  });

  it("BO-18: the hour is read again before each message, and a pass can be told to stop", async () => {
    await person();
    await approved();
    const f = fakes();
    let calls = 0;
    // 17:59 for the start and the first message, then 18:00
    const sent = await runCampaigns(
      worker,
      f.deps,
      () => (++calls <= 4 ? tunis("17:59") : tunis("18:00")),
      () => {},
    );
    expect(sent).toBe(1);
    expect(await pass(f, tunis("10:00"), () => true)).toBe(0);
    expect(await pass(f)).toBe(1);
  });

  it("BO-18: the state follows the days; what was not reached in time is skipped and the campaign ends", async () => {
    await person({ notifyEmail: false });
    const later = texts();
    later.starts_on = "2030-03-12";
    later.ends_on = "2030-03-13";
    const campaign = await approved(later);
    expect(campaign.state).toBe("scheduled");
    const down = fakes(() => new NotSentError("down"));
    await pass(down, tunis("10:00", "2030-03-12"));
    clock = tunis("10:00", "2030-03-12");
    expect((await read(campaign.id)).state).toBe("sending");
    clock = tunis("10:00", "2030-03-14");
    expect((await read(campaign.id)).state).toBe("ended");
    await pass(down, clock);
    const after = await read(campaign.id);
    expect(after.state).toBe("ended");
    expect(after.sms_counts).toEqual({ waiting: 0, sent: 0, failed: 0, skipped: 1 });
    expect(down.attempts.n).toBe(1);

    const never = ok(
      await prepare({ ...texts(), starts_on: "2030-03-14", ends_on: "2030-03-14" }),
      201,
    );
    clock = tunis("10:00", "2030-03-15");
    expect((await read(never.id)).state).toBe("ended");
    expect(refusal(await approve(never.id))).toEqual([422, "RULE_REFUSED", ["ends_on:pastDate"]]);
    expect(ok(await stop(never.id)).state).toBe("stopped");
  });
});

describe("BO-18: at most once", () => {
  it("BO-18: two passes at the same time send each message once", async () => {
    for (let n = 0; n < 8; n++) await person();
    const campaign = await approved();
    const f = fakes(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    const [a, b] = await Promise.all([pass(f), pass(f)]);
    expect(a + b).toBe(16);
    expect(new Set(phones(f)).size).toBe(8);
    expect(f.sent.sms.length).toBe(8);
    expect(f.sent.mail.length).toBe(8);
    expect(
      (await messages(campaign.id)).every((m) => m.status === "sent" && m.attempts === 1),
    ).toBe(true);
  });

  it("BO-18: a crash after the claim never sends again", async () => {
    await person({ notifyEmail: false });
    const campaign = await approved();
    const at = tunis().toISOString();
    await worker.withWorker((tx) =>
      tx.execute(sql`select core.campaigns_prepare(${at}::timestamptz, true)`),
    );
    const claimed = await worker.withWorker((tx) =>
      tx.execute(
        sql`select * from core.campaign_claim(${at}::timestamptz, ${at}::timestamptz, true, true, '\\x01'::bytea)`,
      ),
    );
    expect(claimed.rows.length).toBe(1);
    const f = fakes();
    expect(await pass(f, tunis("10:10"))).toBe(0);
    expect((await read(campaign.id)).sms_counts.waiting).toBe(1);
    expect(await pass(f, tunis("10:16"))).toBe(0);
    expect(f.attempts.n).toBe(0);
    expect((await read(campaign.id)).sms_counts).toEqual({
      waiting: 0,
      sent: 0,
      failed: 1,
      skipped: 0,
    });
  });

  it("BO-18: an unknown failure is never tried again, and its link keeps working", async () => {
    const p = await person({ notifyEmail: false });
    const campaign = await approved();
    let text = "";
    const sms = {
      send: async (_: string, t: string) => (
        (text = t),
        Promise.reject(new Error(`timeout ${p.phone}`))
      ),
    };
    const lines: string[] = [];
    await runCampaigns(
      worker,
      { ...fakes().deps, sms },
      () => tunis(),
      (l) => lines.push(l),
    );
    const f = fakes();
    await pass(f, tunis("11:00"));
    expect(f.attempts.n).toBe(0);
    expect((await read(campaign.id)).sms_counts.failed).toBe(1);
    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain(p.phone);
    expect(lines[0]).not.toContain(tokenIn(text));
    ok(await optOut(tokenIn(text)), 204);
  });

  it("BO-18: a refused message is tried three times, one try a pass, each with a new link", async () => {
    await person({ notifyEmail: false });
    const campaign = await approved();
    const seen: string[] = [];
    const deps = {
      ...fakes().deps,
      sms: {
        send: async (_: string, t: string) => {
          seen.push(tokenIn(t));
          throw new NotSentError("refused");
        },
      },
    };
    for (const time of ["10:00", "10:05", "10:10", "10:15"])
      await runCampaigns(
        worker,
        deps,
        () => tunis(time),
        () => {},
      );
    expect(seen.length).toBe(3);
    expect(new Set(seen).size).toBe(3);
    expect(await messages(campaign.id)).toMatchObject([{ status: "failed", attempts: 3 }]);
    expect((await optOut(seen[0]!)).status).toBe(404);
  });
});

describe("BO-18: read again before each message (no prepare in between)", () => {
  const smsOnly = () => person({ notifyEmail: false });
  const statuses = async (id: string) => (await messages(id)).map((m) => m.status).sort();

  it("BO-18: an agreement withdrawn in the middle of a pass stops the next message", async () => {
    const a = await smsOnly();
    const b = await smsOnly();
    const campaign = await approved();
    const f = fakes(async () => {
      await q("update core.accounts set notify_offers = false where id = any($1)", [[a.id, b.id]]);
    });
    expect(await pass(f)).toBe(1);
    expect(f.attempts.n).toBe(1);
    expect(await statuses(campaign.id)).toEqual(["sent", "skipped"]);
  });

  it("BO-18: a campaign stopped in the middle of a pass sends nothing more", async () => {
    await smsOnly();
    await smsOnly();
    const campaign = await approved();
    // the row alone, so that the queued messages stay queued: only the claim is left to hold them
    const f = fakes(async () => {
      await q(
        "update core.campaigns set status = 'stopped', stopped_by = $2, stopped_at = $3 where id = $1",
        [campaign.id, ops.id, tunis().toISOString()],
      );
    });
    expect(await pass(f)).toBe(1);
    expect(f.attempts.n).toBe(1);
    expect(await statuses(campaign.id)).toEqual(["queued", "sent"]);
  });

  it("BO-18: a last day that ends in the middle of a pass sends nothing more", async () => {
    await smsOnly();
    await smsOnly();
    const campaign = await approved(texts({}));
    let at = tunis("17:59", "2030-03-20");
    const f = fakes(() => {
      // a send so slow that it answers the next morning, inside the sending hours
      at = tunis("09:00", "2030-03-21");
      return undefined;
    });
    expect(
      await runCampaigns(
        worker,
        f.deps,
        () => at,
        () => {},
      ),
    ).toBe(1);
    expect(f.attempts.n).toBe(1);
    expect(await statuses(campaign.id)).toEqual(["queued", "sent"]);
  });
});

describe("BO-18: an SMS provider that is down", () => {
  const down = (channel: "sms" | "email") =>
    channel === "sms" ? new NotSentError("down") : undefined;

  it("BO-18: after three SMS failures in a row the pass tries no more SMS, the e-mails go on", async () => {
    for (let n = 0; n < 20; n++) await person();
    const campaign = await approved();
    const f = fakes(down);
    expect(await pass(f)).toBe(20);
    expect(f.attempts.n).toBe(3 + 20);
    expect(f.sent.mail.length).toBe(20);
    expect((await read(campaign.id)).sms_counts).toEqual({
      waiting: 20,
      sent: 0,
      failed: 0,
      skipped: 0,
    });
    // the pause of 10 minutes
    const back = fakes();
    expect(await pass(back, tunis("10:05"))).toBe(0);
    expect(await pass(back, tunis("10:10"))).toBe(20);
    expect(new Set(phones(back)).size).toBe(20);
    expect((await read(campaign.id)).sms_counts.sent).toBe(20);
  });

  it("BO-18: three messages always refused never stand before the others", async () => {
    for (let n = 0; n < 8; n++) await person({ notifyEmail: false });
    const campaign = await approved();
    // the first three people tried are refused for ever, as with a wrong number
    const refused = new Set<string>();
    // the pauses of 10, 10, 20 and 40 minutes are waited out
    const passes = ["10:00", "10:05", "10:10", "10:20", "10:40", "11:20"].map((t) => tunis(t));
    const left: string[] = [];
    for (const at of passes) {
      const sms = {
        send: async (to: string) => {
          if (refused.size < 3) refused.add(to);
          if (refused.has(to)) throw new NotSentError("wrong number");
          left.push(to);
        },
      };
      const f = fakes();
      await pass({ ...f, deps: { ...f.deps, sms } }, at);
      if (at === passes[1]) expect(left).toHaveLength(0);
      if (at === passes[2]) expect(left).toHaveLength(5);
    }
    expect(new Set(left).size).toBe(5);
    expect(left).toHaveLength(5);
    expect((await read(campaign.id)).sms_counts).toEqual({
      waiting: 0,
      sent: 5,
      failed: 3,
      skipped: 0,
    });
    expect((await messages(campaign.id)).filter((m) => m.status === "failed")).toMatchObject(
      Array(3).fill({ attempts: 3 }),
    );
    expect(await alerts()).toEqual([]);
  });

  it("BO-18: unknown failures count too", async () => {
    for (let n = 0; n < 5; n++) await person({ notifyEmail: false });
    await approved();
    const f = fakes(() => new Error("timeout"));
    expect(await pass(f)).toBe(0);
    expect(f.attempts.n).toBe(3);
  });

  it("BO-18: an SMS that leaves starts the count again", async () => {
    for (let n = 0; n < 9; n++) await person({ notifyEmail: false });
    await approved();
    const f = fakes(() => (f.attempts.n % 3 === 0 ? undefined : new NotSentError("flaky")));
    expect(await pass(f)).toBe(3);
    expect(f.attempts.n).toBe(9);
  });
});

const alerts = () =>
  rows(
    "select kind, rule, recipient_role, entity, details, dedupe_key from gestion.staff_alerts order by created_at, dedupe_key",
  );
const pauses = () => rows("select pauses, paused_until from core.campaign_sms_pause");
const smsAlert = (reason: string, day = DAY) => ({
  kind: "smsHeld",
  rule: "R904",
  recipient_role: "operations",
  entity: "sms",
  details: { reason },
  dedupe_key: `sms:held:${reason}:${day}`,
});

describe("BO-18: the growing pause of the SMS (#603)", () => {
  const smsOnly = () => person({ notifyEmail: false });
  const smsTexts = () => texts({ email: null });
  const counts = async (id: string) => (await read(id)).sms_counts;
  /** A pass every 5 minutes of the sending hours of `day`, from `from`. */
  const every5 = (day: string, from = "09:00") => {
    const found: Date[] = [];
    for (let t = tunis(from, day).getTime(); t < tunis("18:00", day).getTime(); t += 5 * 60_000)
      found.push(new Date(t));
    return found;
  };

  it("BO-18: a long outage costs nobody a try: a probe after 10, 20, 40, 60 and 60 minutes", async () => {
    for (let n = 0; n < 20; n++) await smsOnly();
    const campaign = await approved(smsTexts());
    const back = tunis("12:00", "2030-03-12");
    let at = tunis();
    const calls: string[] = [];
    const f = fakes(() => {
      calls.push(at.toISOString());
      return at < back ? new ProviderRefusal("busy") : undefined;
    });
    const days = [every5(DAY, "10:00"), every5("2030-03-11"), every5("2030-03-12")];
    for (at of days.flat()) {
      if (at.getTime() === back.getTime()) {
        expect(await counts(campaign.id)).toMatchObject({ waiting: 20, failed: 0 });
        expect((await messages(campaign.id)).every((m) => m.attempts === 0)).toBe(true);
      }
      await pass(f, at);
    }
    const on = (day: string, ...times: string[]) => times.map((t) => tunis(t, day).toISOString());
    const outage = [
      ...on(DAY, "10:00", "10:10", "10:30", "11:10", "12:10", "13:10", "14:10", "15:10"),
      ...on(DAY, "16:10", "17:10"),
      ...on("2030-03-11", "09:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00"),
      ...on("2030-03-11", "16:00", "17:00"),
      ...on("2030-03-12", "09:00", "10:00", "11:00"),
    ];
    expect(calls).toEqual([...outage, ...Array(20).fill(back.toISOString())]);
    expect(new Set(phones(f)).size).toBe(20);
    expect(f.sent.sms.length).toBe(20);
    expect(await counts(campaign.id)).toEqual({ waiting: 0, sent: 20, failed: 0, skipped: 0 });
    expect(await alerts()).toEqual(
      [DAY, "2030-03-11", "2030-03-12"].map((day) => smsAlert("down", day)),
    );
    expect(await pauses()).toEqual([]);
  });

  it("BO-18: a pause left by an old outage does not lengthen the first one of the next", async () => {
    await smsOnly();
    await approved(smsTexts());
    const busy = () => fakes(() => new ProviderRefusal("busy"));
    await pass(busy(), tunis("10:00"));
    await pass(busy(), tunis("10:10"));
    // the night does not end an outage, a day with nothing to probe with does
    await pass(busy(), tunis("09:00", "2030-03-11"));
    expect(await pauses()).toMatchObject([{ pauses: 3 }]);
    await pass(busy(), tunis("10:00", "2030-03-13"));
    expect(await pauses()).toMatchObject([{ pauses: 1 }]);
  });

  it("BO-18: the e-mails go on during the pause", async () => {
    for (let n = 0; n < 5; n++) await person();
    await approved();
    const f = fakes((channel) => (channel === "sms" ? new ProviderRefusal("busy") : undefined));
    expect(await pass(f)).toBe(5);
    expect(f.attempts.n).toBe(1 + 5);
    await person();
    await approved();
    const g = fakes((channel) => (channel === "sms" ? new ProviderRefusal("busy") : undefined));
    expect(await pass(g, tunis("10:05"))).toBe(6);
    expect(g.attempts.n).toBe(6);
  });

  it("BO-18: held e-mails open no SMS pause", async () => {
    await person();
    await approved();
    const f = fakes((channel) => (channel === "email" ? new ProviderRefusal("quota") : undefined));
    expect(await pass(f)).toBe(1);
    expect(f.sent.sms.length).toBe(1);
    expect(await pauses()).toEqual([]);
    expect(await alerts()).toEqual([]);
  });

  it("BO-18: an outage past the last day: skipped, cut short, nothing sent afterwards", async () => {
    for (let n = 0; n < 4; n++) await smsOnly();
    const campaign = await approved({ ...smsTexts(), ends_on: DAY });
    const down = fakes(() => new ProviderRefusal("busy"));
    for (const at of every5(DAY, "10:00")) await pass(down, at);
    const after = fakes();
    for (const at of every5("2030-03-11")) await pass(after, at);
    expect(after.attempts.n).toBe(0);
    expect(await counts(campaign.id)).toEqual({ waiting: 0, sent: 0, failed: 0, skipped: 4 });
    expect(await rows("select cut_short from core.campaigns")).toEqual([{ cut_short: true }]);
  });

  it("BO-18: an unknown failure of a probe gives up that message only", async () => {
    for (let n = 0; n < 10; n++) await smsOnly();
    const campaign = await approved(smsTexts());
    await pass(fakes(() => new ProviderRefusal("busy")));
    const f = fakes(() => new Error("timeout"));
    for (const time of ["10:10", "10:30", "11:10"]) await pass(f, tunis(time));
    expect(f.attempts.n).toBe(3);
    expect(await counts(campaign.id)).toMatchObject({ waiting: 7, failed: 3 });
    const waiting = (await messages(campaign.id)).filter((m) => m.status === "queued");
    expect(waiting.every((m) => m.attempts === 0)).toBe(true);
    // the fourth pause has the longest length
    expect(await alerts()).toEqual([smsAlert("down")]);
    expect(await pass(fakes(), tunis("12:10"))).toBe(7);
  });

  it.each(["quota", "refused"] as const)(
    "BO-18: a provider that says %s is alerted at once",
    async (reason) => {
      await smsOnly();
      await approved(smsTexts());
      await pass(fakes(() => new ProviderRefusal(reason)));
      expect(await alerts()).toEqual([smsAlert(reason)]);
    },
  );

  it("BO-18: an alert that cannot be written breaks nothing", async () => {
    await person();
    const campaign = await approved();
    const fn = "core.sms_held_alert(text, timestamptz)";
    await q(`revoke execute on function ${fn} from fastgo_worker`);
    try {
      const f = fakes((channel) => (channel === "sms" ? new ProviderRefusal("quota") : undefined));
      expect(await pass(f)).toBe(1);
      expect(f.sent.mail.length).toBe(1);
      expect(f.warnings.join()).toContain("campaign_alert_error");
    } finally {
      await q(`grant execute on function ${fn} to fastgo_worker`);
    }
    expect((await messages(campaign.id)).find((m) => m.channel === "sms")).toMatchObject({
      status: "queued",
      attempts: 0,
    });
    expect((await pauses()).map((p) => p.pauses)).toEqual([1]);
  });

  it("BO-18: two passes at the same time open one pause, then send each once", async () => {
    for (let n = 0; n < 8; n++) await smsOnly();
    const campaign = await approved(smsTexts());
    const down = fakes(async () => {
      await new Promise((r) => setTimeout(r, 5));
      throw new ProviderRefusal("busy");
    });
    await Promise.all([pass(down), pass(down)]);
    expect((await pauses()).map((p) => p.pauses)).toEqual([1]);
    await Promise.all([pass(down, tunis("10:10")), pass(down, tunis("10:10"))]);
    expect((await pauses()).map((p) => p.pauses)).toEqual([2]);
    expect((await messages(campaign.id)).every((m) => m.attempts === 0)).toBe(true);
    const f = fakes(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    const [a, b] = await Promise.all([pass(f, tunis("10:30")), pass(f, tunis("10:30"))]);
    expect(a + b).toBe(8);
    expect(new Set(phones(f)).size).toBe(8);
    expect(await pauses()).toEqual([]);
  });
});

describe("BO-18: the unsubscribe button of a mailbox (RFC 8058)", () => {
  const BOUNDARY = "x-boundary";
  const BODIES = {
    form: ["application/x-www-form-urlencoded", "List-Unsubscribe=One-Click"],
    multipart: [
      `multipart/form-data; boundary=${BOUNDARY}`,
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--${BOUNDARY}--\r\n`,
    ],
    none: [undefined, undefined],
  } as const;
  /** As a mail provider calls it: no cookie, no Origin, no key. */
  const oneClick = async (token: string, body: keyof typeof BODIES = "form", ip = nextIp()) => {
    const [type, payload] = BODIES[body];
    const res = await app.inject({
      method: "POST",
      url: `/v1/offer-opt-outs/${token}`,
      remoteAddress: ip,
      ...(payload ? { payload, headers: { "content-type": type } } : {}),
    });
    return res.statusCode;
  };
  /** One e-mail of a campaign, and its token. */
  const mailed = async (locale: "fr" | "ar" | "en" = "fr") => {
    const p = await person({ locale });
    const campaign = await approved();
    const f = fakes((channel) => (channel === "sms" ? new ProviderRefusal("busy") : undefined));
    await pass(f);
    const mail = f.sent.mail.find((m) => m.to === p.email)!;
    return { p, campaign, mail, token: tokenIn(mail.text) };
  };

  it("BO-18: a campaign e-mail carries the address of its own way out, with the token of its link", async () => {
    const { mail, token, p } = await mailed();
    expect(mail.unsubscribeUrl).toBe(`${WEB}/v1/offer-opt-outs/${token}`);
    expect(await oneClick(token)).toBe(204);
    expect((await optedIn(p.id)).notify_offers).toBe(false);
  });

  it.each(Object.keys(BODIES) as (keyof typeof BODIES)[])(
    "BO-18: the body (%s) is not read: 204",
    async (body) => {
      const { p, token } = await mailed();
      expect(await oneClick(token, body)).toBe(204);
      expect((await optedIn(p.id)).notify_offers).toBe(false);
    },
  );

  it("BO-18: only that person's choice changes; what waits on the other channel is skipped", async () => {
    const other = await person();
    const { p, campaign, token } = await mailed();
    expect(await oneClick(token)).toBe(204);
    expect(await optedIn(p.id)).toEqual({
      notify_offers: false,
      notify_sms: true,
      notify_email: true,
    });
    expect((await optedIn(other.id)).notify_offers).toBe(true);
    const later = fakes();
    await pass(later, tunis("10:10"));
    expect(phones(later)).toEqual([other.phone]);
    expect(await counts(campaign.id)).toMatchObject({ skipped: 1, sent: 1 });
  });
  const counts = async (id: string) => (await read(id)).sms_counts;

  it("BO-18: the notice of an order is still wanted afterwards", async () => {
    const { p, token } = await mailed();
    const address = (
      await rows(
        "insert into core.addresses (owner_account_id, line, archived_at) values ($1, 'Rue Test', now()) returning id",
        [p.id],
      )
    )[0].id;
    const recipient = (
      await rows(
        `insert into core.recipients (owner_account_id, name, phone_e164, address_id, archived_at)
           values ($1, 'Destinataire', '+21620000066', $2, now()) returning id`,
        [p.id, address],
      )
    )[0].id;
    const order = (
      await rows(
        `insert into core.orders (tracking_number, owner_account_id, service, payment_mode, freight_payer, total_millimes,
                                  pickup_address_id, recipient_id, status, sender_name, sender_phone, pickup_slot_start, pickup_slot_end)
           values ('FG-ZA80-0001', $1, 'standard', 'cashPickup', 'sender', 1000, $2, $3, 'received', 'Expediteur',
                   '+21620000067', now(), now() + interval '2 hours') returning id`,
        [p.id, address, recipient],
      )
    )[0].id;
    expect(await oneClick(token)).toBe(204);
    const wanted = await worker.withWorker((tx) =>
      tx.execute(sql`select core.email_order_payload(${order}::uuid, ${p.id}::uuid) as payload`),
    );
    expect((wanted.rows[0] as Json).payload).toMatchObject({ email: p.email });
  });

  it("BO-18: an unknown token is 204 too, a bad one 400, and the GET changes nothing", async () => {
    const unknown = "A".repeat(22);
    expect(await oneClick(unknown)).toBe(204);
    expect(await oneClick("short")).toBe(400);
    const { p, token } = await mailed();
    for (const t of [token, unknown]) {
      const res = await app.inject({ method: "GET", url: `/v1/offer-opt-outs/${t}` });
      expect([res.statusCode, res.headers.location]).toEqual([303, `/stop/${t}`]);
    }
    expect((await optedIn(p.id)).notify_offers).toBe(true);
  });

  it("BO-18: the address limit is wide, and the withdrawal goes through when it cannot be counted", async () => {
    const unknown = "B".repeat(22);
    const ip = "10.99.0.2";
    for (let n = 0; n < 31; n++) expect(await oneClick(unknown, "none", ip)).toBe(204);
    const { p, token } = await mailed();
    const broken = vi.spyOn(redis, "multi").mockImplementation(() => {
      throw new Error("redis down");
    });
    try {
      expect(await oneClick(token)).toBe(204);
    } finally {
      broken.mockRestore();
    }
    expect((await optedIn(p.id)).notify_offers).toBe(false);
  });

  it("BO-18: past its own limit an address is 429", async () => {
    const ip = "10.99.0.3";
    const { limit } = PROVISIONAL.offerOneClickPerIp;
    for (let n = 0; n < limit; n++) await oneClick("C".repeat(22), "none", ip);
    expect(await oneClick("C".repeat(22), "none", ip)).toBe(429);
  });

  it("BO-18: the source and the time of a withdrawal are kept, by the page and by the button", async () => {
    const a = await mailed();
    const b = await mailed();
    clock = tunis("11:00");
    ok(await optOut(a.token), 204);
    clock = tunis("12:00");
    expect(await oneClick(b.token)).toBe(204);
    const last = (id: string) =>
      rows(
        "select agreed, source, at from core.offer_consents where account_id = $1 order by id desc limit 1",
        [id],
      );
    expect(await last(a.p.id)).toEqual([
      { agreed: false, source: "message_link", at: tunis("11:00") },
    ]);
    expect(await last(b.p.id)).toEqual([
      { agreed: false, source: "one_click", at: tunis("12:00") },
    ]);
  });
});

describe("BO-18: the e-mail limit", () => {
  it("BO-18: held e-mails count no try and do not block the SMS", async () => {
    await person();
    await person();
    const campaign = await approved();
    const f = fakes((channel) => (channel === "email" ? new MailHeldError("held") : undefined));
    expect(await pass(f)).toBe(2);
    expect(f.sent.sms.length).toBe(2);
    // one e-mail tried, then none for the rest of the pass
    expect(f.attempts.n).toBe(3);
    const c = await read(campaign.id);
    expect(c.email_counts).toEqual({ waiting: 2, sent: 0, failed: 0, skipped: 0 });
    expect(
      (await messages(campaign.id)).filter((m) => m.channel === "email").map((m) => m.attempts),
    ).toEqual([0, 0]);
    const g = fakes();
    expect(await pass(g, tunis("10:05"))).toBe(2);
  });

  it("BO-18: campaigns fill 50 of 300 e-mails, raise no alert and leave room for the order notices", async () => {
    for (let n = 0; n < 52; n++) await person({ notifySms: false });
    const campaign = await approved();
    const sent: Email[] = [];
    const capped = new CappedEmailSender(
      worker,
      { send: async (e: Email) => void sent.push(e) },
      { dailyLimit: 300 },
      () => tunis(),
      () => {},
    );
    expect(
      await runCampaigns(
        worker,
        { ...fakes().deps, mailer: capped },
        () => tunis(),
        () => {},
      ),
    ).toBe(50);
    expect((await read(campaign.id)).email_counts).toEqual({
      waiting: 2,
      sent: 50,
      failed: 0,
      skipped: 0,
    });
    expect(await rows("select * from gestion.staff_alerts")).toEqual([]);
    await capped.send({
      to: "a@example.test",
      subject: "s",
      text: "t",
      lang: "fr",
      kind: "notice",
      ref: "r",
    });
    expect(sent.length).toBe(51);
  });
});

describe("BO-18: the notices keep their places", () => {
  it("BO-18: campaigns take nothing past half of the day's limit; a notice still leaves", async () => {
    await person({ notifySms: false });
    const campaign = await approved();
    await q(
      "insert into core.email_sends (kind, sent_at) select 'notice', $1 from generate_series(1, 160)",
      [tunis().toISOString()],
    );
    const sent: Email[] = [];
    const capped = new CappedEmailSender(
      worker,
      { send: async (e: Email) => void sent.push(e) },
      { dailyLimit: 300 },
      () => tunis(),
      () => {},
    );
    expect(
      await runCampaigns(
        worker,
        { ...fakes().deps, mailer: capped },
        () => tunis(),
        () => {},
      ),
    ).toBe(0);
    expect((await read(campaign.id)).email_counts.waiting).toBe(1);
    await capped.send({
      to: "a@example.test",
      subject: "s",
      text: "t",
      lang: "fr",
      kind: "notice",
      ref: "r",
    });
    expect(sent.map((e) => e.kind)).toEqual(["notice"]);
    expect(await rows("select * from gestion.staff_alerts")).toEqual([]);
  });
});

describe("BO-18: audiences and reach", () => {
  it("BO-18: individuals are in no company, merchants are active members, all is both; the reach gives counts only", async () => {
    const single = await person({ notifyEmail: false });
    const merchant = await memberOfCompany();
    await memberOfCompany({ companySuspended: true });
    const removed = await memberOfCompany();
    await q("update core.company_members set removed_at = now() where account_id = $1", [
      removed.id,
    ]);
    await person({ offers: false });
    const reach = async (audience: string) =>
      ok(await call("GET", `/v1/campaigns/audience?audience=${audience}`, { who: ops }));
    expect(await reach("individuals")).toEqual({ people: 1, sms: 1, email: 0, emails_per_day: 50 });
    expect(await reach("merchants")).toEqual({ people: 1, sms: 1, email: 1, emails_per_day: 50 });
    expect(await reach("all")).toEqual({ people: 2, sms: 2, email: 1, emails_per_day: 50 });
    for (const [audience, expected] of [
      ["individuals", [single.phone]],
      ["merchants", [merchant.phone]],
    ] as const) {
      await approved({ ...texts({ email: null }), audience });
      const f = fakes();
      await pass(f);
      expect(phones(f)).toEqual(expected);
      expect(f.sent.mail).toEqual([]);
    }
  });

  it("BO-18: a campaign with nobody to reach is done", async () => {
    const campaign = await approved();
    expect(campaign.state).toBe("sending");
    await pass(fakes());
    expect((await read(campaign.id)).state).toBe("done");
  });
});

describe("BO-18: the texts of the staff and the input", () => {
  it("BO-18: the texts leave as typed, never as templates", async () => {
    await person();
    const typed = "Promo {link} $& $1 {number} 100%";
    await approved(
      texts({
        sms: { fr: typed, ar: typed, en: typed },
        email: Object.fromEntries(
          ["fr", "ar", "en"].map((l) => [l, { subject: typed, body: `${typed}\nfin $\`` }]),
        ),
      }),
    );
    const f = fakes();
    await pass(f);
    expect(f.sent.sms[0]![1].startsWith(`${typed}\nNe plus`)).toBe(true);
    expect(f.sent.mail[0]!.subject).toBe(typed);
    expect(f.sent.mail[0]!.text.startsWith(`${typed}\nfin $\`\n\nNe plus`)).toBe(true);
  });

  it("BO-18: refuses no channel, past or reversed days, and text the database cannot hold, with nothing written", async () => {
    const no = async (body: Json) => refusal(await prepare(body));
    expect(await no(texts({ sms: null, email: null }))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["sms:required"],
    ]);
    expect(await no({ ...texts(), ends_on: "2030-03-09", starts_on: "2030-03-01" })).toEqual([
      422,
      "RULE_REFUSED",
      ["ends_on:pastDate"],
    ]);
    expect(await no({ ...texts(), starts_on: "2030-03-21" })).toEqual([
      422,
      "RULE_REFUSED",
      ["ends_on:invalid"],
    ]);
    expect(await no({ ...texts(), name: "a\u0000b" })).toEqual([
      400,
      "VALIDATION_FAILED",
      ["name:invalid"],
    ]);
    expect(await no(texts({ sms: { fr: "a\ud800", ar: "b", en: "c" }, email: null }))).toEqual([
      400,
      "VALIDATION_FAILED",
      ["sms:invalid"],
    ]);
    expect((await no({ ...texts(), starts_on: "0000-01-01" }))[0]).toBe(400);
    expect(await rows("select 1 from core.campaigns")).toEqual([]);
    // a start day already past is fine
    ok(await prepare({ ...texts(), starts_on: "2030-03-01" }), 201);
  });
});

describe("BO-18: audit, rights and the guard", () => {
  it("BO-18: the three steps are in the audit log, with no phone or address", async () => {
    const p = await person();
    const made = ok(await prepare(texts(), admin), 201);
    ok(await approve(made.id));
    // refused sends: something is still waiting, so there is something to stop
    await pass(fakes(() => new NotSentError("down")));
    ok(await stop(made.id, mgmt));
    const entries = await rows(
      "select action, actor_id, entity, details from gestion.audit_events where entity_id = $1 order by at",
      [made.id],
    );
    expect(entries.map((e) => [e.action, e.actor_id, e.entity])).toEqual([
      ["campaignPrepared", admin.id, "campaign"],
      ["campaignApproved", mgmt.id, "campaign"],
      ["campaignStopped", mgmt.id, "campaign"],
    ]);
    const kept = JSON.stringify(entries);
    expect(kept).not.toContain(p.phone);
    expect(kept).not.toContain(p.email);
  });

  it("BO-18: other roles are refused, and the app role reads no message and writes nothing", async () => {
    const made = ok(await prepare(), 201);
    const outsiders = [await customerWho()];
    for (const role of ["agent", "logistics", "accountant", "customer_service", "cashier"])
      outsiders.push(await staff(role));
    for (const who of outsiders) {
      for (const r of [
        await call("GET", "/v1/campaigns", { who }),
        await call("GET", "/v1/campaigns/audience?audience=all", { who }),
        await prepare(texts(), who),
        await approve(made.id, who),
        await stop(made.id, who),
      ])
        expect(r.status, JSON.stringify(r.body)).toBe(403);
    }
    expect((await prepare(texts(), mgmt)).status).toBe(403);
    expect((await call("GET", "/v1/campaigns")).status).toBe(401);
    const asOps = (text: ReturnType<typeof sql>) =>
      appDb.withActor({ userId: ops.id, accountId: ops.id, role: "operations" }, (tx) =>
        tx.execute(text),
      );
    expect(await asOps(sql`select * from core.campaign_messages`).catch(pgCode)).toBe("42501");
    expect(await asOps(sql`update core.campaigns set name = 'x'`).catch(pgCode)).toBe("42501");
    expect(await asOps(sql`select core.campaigns_prepare(now(), true)`).catch(pgCode)).toBe(
      "42501",
    );
  });

  it("BO-18: the content never changes and nothing is deleted", async () => {
    const made = ok(await prepare(), 201);
    for (const statement of [
      "update core.campaigns set name = 'x' where id = $1",
      "update core.campaigns set sms = null where id = $1",
      "update core.campaigns set ends_on = ends_on + 1 where id = $1",
      "update core.campaigns set queued_at = now() where id = $1",
      "delete from core.campaigns where id = $1",
    ])
      expect(await codeOf(q(statement, [made.id])), statement).toBe("23001");
  });
});
