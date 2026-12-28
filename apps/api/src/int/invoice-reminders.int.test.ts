/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { formatMillimes } from "@fastgo/i18n/format";
import { Db } from "../db/index.ts";
import { reminderEmail, reminderSms, runInvoiceReminders } from "../invoices/invoice-reminders.ts";
import { InvoicesRepo } from "../invoices/invoices.repo.ts";
import { sql } from "drizzle-orm";
import { MailHeldError, NotSentError } from "../mail/not-sent.ts";
import type { Email } from "../mail/sender.ts";
import { account, asApp, codeOf, individual, seedOrder } from "./cash-seed.ts";
import { seedMerchants, startTestDb, type TestDb } from "./harness.ts";

// FIN-07 (XA1, 0130): the automatic reminders of an unpaid invoice at D+0, D+15 and D+30 after its DUE date, by e-mail and SMS, against a
// real database. The clock is always passed in. The invoices are written by the test (a monthly one: due date, no order of its own).

const URL = "https://gofast.example";
let db: TestDb;
let worker: Db;
let appDb: Db;
let merchants: Awaited<ReturnType<typeof seedMerchants>>;
let priv: Awaited<ReturnType<typeof individual>>;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);
const rows = async (text: string, values: unknown[] = []) =>
  (await q(text, values)).rows as Record<string, any>[];

beforeAll(async () => {
  db = await startTestDb();
  worker = new Db(db.url("fastgo_worker"), 4);
  appDb = new Db(db.url("fastgo_app"), 2);
  merchants = await seedMerchants(db);
  priv = await individual(db);
}, 240_000);
afterAll(async () => {
  await worker?.close();
  await appDb?.close();
  await db?.stop();
});
/** Each test sees only its own invoices: the earlier ones are settled and their messages removed. */
afterEach(async () => {
  await q("update gestion.invoices set due_millimes = 0, status = 'paid'");
  await q("delete from gestion.invoice_reminder_messages");
});

/** 10:00 in Tunis on `day`, or the Tunis time given. */
const tunis = (day: string, time = "10:00") => new Date(`${day}T${time}:00+01:00`);
const DUE = "2027-01-10";
const plus = (days: number) =>
  new Date(Date.parse(`${DUE}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

let seq = 0;
type Person = { id: string; email: string; phone: string };
type PersonOpts = {
  role?: "admin" | "user";
  locale?: "fr" | "ar" | "en";
  emailVerified?: boolean;
  phoneVerified?: boolean;
  notifyEmail?: boolean;
  notifySms?: boolean;
};
async function member(company: string, o: PersonOpts = {}): Promise<Person> {
  seq += 1;
  const id = await account(db, "merchant");
  const email = `fin07-${seq}@example.test`;
  const phone = `+2162077${String(1000 + seq)}`;
  // two statements: a changed e-mail loses its proof (0103)
  await q("update core.accounts set email = $2 where id = $1", [id, email]);
  await q(
    `update core.accounts set phone_e164 = $2, locale = $3,
            email_verified_at = case when $4 then now() end, phone_verified_at = case when $5 then now() end,
            notify_email = $6, notify_sms = $7 where id = $1`,
    [
      id,
      phone,
      o.locale ?? "fr",
      o.emailVerified ?? true,
      o.phoneVerified ?? true,
      o.notifyEmail ?? true,
      o.notifySms ?? true,
    ],
  );
  await q("insert into core.company_members (company_id, account_id, role) values ($1, $2, $3)", [
    company,
    id,
    o.role ?? "admin",
  ]);
  return { id, email, phone };
}
async function company(o: PersonOpts = {}) {
  const id = (
    await q("insert into core.companies (legal_name, tax_number) values ($1, $2) returning id", [
      "Societe Test",
      `TN-FAKE-R${++seq}`,
    ])
  ).rows[0].id as string;
  return { id, admin: await member(id, o) };
}
type Invoice = { id: string; number: string; order: string; company: string; admin: Person };
async function invoice(
  c: Awaited<ReturnType<typeof company>>,
  o: { due?: string; amount?: number } = {},
): Promise<Invoice> {
  seq += 1;
  const order = (await seedOrder(db, merchants, priv, { segment: "b2c" })).id;
  const number = `FAC-2027-${String(seq).padStart(7, "0")}`;
  const id = randomUUID();
  const amount = o.amount ?? 48500;
  await q(
    `insert into gestion.invoices (id, number, customer_id, company_id, issued_at, net_millimes, total_millimes, due_millimes,
                                   buyer_name, period, due_on)
     values ($1, $2, $3, $4, '2026-12-01T09:00:00Z', $5, $5, $5, 'Societe Test', '2026-11', $6)`,
    [id, number, c.admin.id, c.id, amount, o.due ?? DUE],
  );
  await q(
    `insert into gestion.invoice_lines (invoice_id, order_id, tracking_number, kind, service, net_millimes)
     values ($1, $2, 'FG-R000-0000', 'freight', 'standard', $3)`,
    [id, order, amount],
  );
  return { id, number, order, company: c.id, admin: c.admin };
}

type Sent = { sms: [string, string][]; mail: Email[] };
function fakes(
  fail: () => boolean = () => false,
  error = (text: string): Error => new NotSentError(text),
) {
  const sent: Sent = { sms: [], mail: [] };
  const attempts = { n: 0 };
  const warnings: string[] = [];
  const attempt = () => {
    attempts.n += 1;
    if (fail()) throw error("provider down +21620000000 someone@example.test");
  };
  return {
    sent,
    attempts,
    warnings,
    deps: {
      webUrl: URL,
      sms: {
        send: async (phone: string, text: string) => {
          attempt();
          sent.sms.push([phone, text]);
        },
      },
      mailer: {
        send: async (email: Email) => {
          attempt();
          sent.mail.push(email);
        },
      },
    },
  };
}
const pass = (f: ReturnType<typeof fakes>, at: Date, stopping?: () => boolean) =>
  runInvoiceReminders(
    worker,
    f.deps,
    () => at,
    (line) => f.warnings.push(line),
    stopping,
  );
const messages = (invoiceId: string) =>
  rows(
    "select step, account_id, channel, status, attempts, sent_at from gestion.invoice_reminder_messages where invoice_id = $1 order by step, channel, account_id",
    [invoiceId],
  );

describe("FIN-07: the reminder steps", () => {
  it("FIN-07: nothing the day before the due date; D+0, D+15 and D+30 send one e-mail and one SMS to each admin, in their language", async () => {
    const c = await company();
    const second = await member(c.id, { locale: "ar" });
    const third = await member(c.id, { locale: "en" });
    const inv = await invoice(c);
    const f = fakes();
    expect(await pass(f, tunis(plus(-1), "17:59"))).toBe(0);
    expect(await messages(inv.id)).toEqual([]);

    for (const [day, overdue, step] of [
      [0, false, 0],
      [15, true, 15],
      [30, true, 30],
    ] as const) {
      const g = fakes();
      expect(await pass(g, tunis(plus(day)))).toBe(6);
      expect(g.sent.sms.map((s) => s[0]).sort()).toEqual(
        [c.admin.phone, second.phone, third.phone].sort(),
      );
      expect(g.sent.mail.map((m) => m.to).sort()).toEqual(
        [c.admin.email, second.email, third.email].sort(),
      );
      const amount = formatMillimes(48500, "fr");
      const date = "10 janvier 2027";
      const fr = overdue
        ? `Apex Delivery : la facture ${inv.number} est échue depuis le ${date}. Reste à payer : ${amount}.`
        : `Apex Delivery : la facture ${inv.number} arrive à échéance aujourd'hui. Reste à payer : ${amount}.`;
      expect(g.sent.sms.find((s) => s[0] === c.admin.phone)![1]).toBe(fr);
      for (const [who, locale] of [
        [c.admin, "fr"],
        [second, "ar"],
        [third, "en"],
      ] as const) {
        const about = { locale, number: inv.number, dueMillimes: 48500, dueOn: DUE, overdue };
        expect(g.sent.sms.find((s) => s[0] === who.phone)![1]).toBe(reminderSms(about));
        const mail = g.sent.mail.find((m) => m.to === who.email)!;
        expect(mail).toEqual({
          to: who.email,
          kind: "notice",
          ref: expect.any(String),
          ...reminderEmail({ ...about, webUrl: URL }),
        });
        expect(mail.text).toContain(`${URL}/${locale}/pro/releves`);
      }
      expect((await messages(inv.id)).filter((m) => m.step === step)).toHaveLength(6);
    }
    expect((await messages(inv.id)).every((m) => m.status === "sent" && m.sent_at)).toBe(true);
    expect(await pass(fakes(), tunis(plus(60)))).toBe(0);
  });

  it("FIN-07: the texts of each language carry the number, the amount left, the date when overdue, and no placeholder", () => {
    for (const locale of ["fr", "ar", "en"] as const) {
      for (const overdue of [false, true]) {
        const about = { locale, number: "FAC-1", dueMillimes: 1500, dueOn: DUE, overdue };
        const mail = reminderEmail({ ...about, webUrl: URL });
        for (const text of [reminderSms(about), mail.text]) {
          expect(text).toContain("FAC-1");
          expect(text).toContain(formatMillimes(1500, locale));
          expect(text).not.toMatch(/[{}]/);
          expect(text.includes("2027")).toBe(overdue);
        }
        expect(mail.subject).toContain("FAC-1");
        expect(mail.subject).not.toMatch(/[{}]/);
      }
    }
  });

  it("FIN-07: a second pass and two concurrent passes send nothing twice", async () => {
    const c = await company();
    await member(c.id);
    const inv = await invoice(c);
    const f = fakes();
    const counts = await Promise.all([pass(f, tunis(DUE)), pass(f, tunis(DUE))]);
    expect(counts[0]! + counts[1]!).toBe(4);
    expect(f.sent.sms).toHaveLength(2);
    expect(f.sent.mail).toHaveLength(2);
    expect(await pass(f, tunis(DUE, "11:00"))).toBe(0);
    expect(await pass(f, tunis(plus(14)))).toBe(0);
    expect(await messages(inv.id)).toHaveLength(4);
  });

  it("FIN-07: two passes at once leave nothing for the next one, also when the database is slow to commit", async () => {
    // the locks of a claim last until its commit: without one claim at a time, each pass could skip what the other held and both stop
    const slow = {
      withWorker: (run: Parameters<Db["withWorker"]>[0]) =>
        worker.withWorker(async (tx) => {
          const result = await run(tx);
          await new Promise((done) => setTimeout(done, Math.random() * 15));
          return result;
        }),
    } as Db;
    for (let round = 0; round < 40; round += 1) {
      const c = await company();
      await member(c.id);
      await invoice(c);
      const f = fakes();
      const at = () => tunis(DUE);
      const counts = await Promise.all([1, 2].map(() => runInvoiceReminders(slow, f.deps, at)));
      expect([counts[0]! + counts[1]!, f.attempts.n]).toEqual([4, 4]);
    }
  });

  it("FIN-07: after an outage from before D+0 to D+31 only the step 30 is sent", async () => {
    const inv = await invoice(await company());
    const f = fakes();
    expect(await pass(f, tunis(plus(31)))).toBe(2);
    expect((await messages(inv.id)).map((m) => m.step)).toEqual([30, 30]);
    expect(await pass(f, tunis(plus(45)))).toBe(0);
  });

  it("FIN-07: a queued message of an earlier step is not sent once a later step is queued", async () => {
    const inv = await invoice(await company());
    const down = fakes(() => true);
    await pass(down, tunis(DUE));
    const f = fakes();
    expect(await pass(f, tunis(plus(15)))).toBe(2);
    expect(
      (await messages(inv.id)).map((m) => [m.step, m.status]).sort((a, b) => a[0] - b[0]),
    ).toEqual([
      [0, "queued"],
      [0, "queued"],
      [15, "sent"],
      [15, "sent"],
    ]);
  });

  it("FIN-07: the hours are [09:00, 18:00) in Tunis", async () => {
    const inv = await invoice(await company());
    const f = fakes();
    expect(await pass(f, tunis(DUE, "08:59"))).toBe(0);
    expect(await messages(inv.id)).toEqual([]);
    expect(await pass(f, tunis(DUE, "09:00"))).toBe(2);
    expect(await pass(f, tunis(plus(15), "18:00"))).toBe(0);
    expect(await messages(inv.id)).toHaveLength(2);
    expect(await pass(f, tunis(plus(15), "17:59"))).toBe(2);
  });

  it("FIN-07: a pass that reaches 18:00 stops; the rest leaves the next morning", async () => {
    const inv = await invoice(await company());
    const f = fakes();
    // the clock turns 18:00 as soon as one message has left
    const now = () => (f.attempts.n > 0 ? tunis(DUE, "18:00") : tunis(DUE, "17:59"));
    expect(await runInvoiceReminders(worker, f.deps, now)).toBe(1);
    expect((await messages(inv.id)).map((m) => m.status).sort()).toEqual(["queued", "sent"]);
    expect(await pass(f, tunis(plus(1), "09:00"))).toBe(1);
  });

  it("FIN-07: a stopping worker claims nothing", async () => {
    const inv = await invoice(await company());
    const f = fakes();
    expect(await pass(f, tunis(DUE), () => true)).toBe(0);
    expect((await messages(inv.id)).map((m) => m.status)).toEqual(["queued", "queued"]);
  });
});

describe("FIN-07: what holds or ends a reminder", () => {
  const settle = (id: string, due: number) =>
    q(
      "update gestion.invoices set due_millimes = $2::bigint, status = case when $2::bigint = 0 then 'paid' else 'partial' end where id = $1",
      [id, due],
    );
  const queue = (at: Date) =>
    asApp(db, null, "select gestion.invoice_reminders_queue($1)", [at], "fastgo_worker");

  it("FIN-07: a paid invoice is never reminded, also when paid between the queue and the claim", async () => {
    const c = await company();
    const before = await invoice(c);
    await settle(before.id, 0);
    const between = await invoice(c);
    await queue(tunis(DUE));
    await settle(between.id, 0);
    const f = fakes();
    expect(await pass(f, tunis(DUE))).toBe(0);
    expect(await messages(before.id)).toEqual([]);
    expect((await messages(between.id)).map((m) => m.status)).toEqual(["queued", "queued"]);
  });

  it("FIN-07: an invoice being paid at the moment of the claim is skipped, then never reminded", async () => {
    const inv = await invoice(await company());
    await queue(tunis(DUE));
    const f = fakes();
    await q("begin");
    try {
      await q("update gestion.invoices set due_millimes = 0, status = 'paid' where id = $1", [
        inv.id,
      ]);
      expect(await pass(f, tunis(DUE))).toBe(0);
    } finally {
      await q("commit");
    }
    expect(await pass(f, tunis(DUE, "10:15"))).toBe(0);
    expect(f.attempts.n).toBe(0);
    expect((await messages(inv.id)).map((m) => m.status)).toEqual(["queued", "queued"]);
  });

  it("FIN-07: a partial payment gives the amount left", async () => {
    const inv = await invoice(await company());
    await settle(inv.id, 12000);
    const f = fakes();
    expect(await pass(f, tunis(DUE))).toBe(2);
    expect(f.sent.sms[0]![1]).toContain(formatMillimes(12000, "fr"));
  });

  async function creditNote(invoiceId: string, amount: number) {
    const sc = await account(db, "customer_service");
    const ops = await account(db, "operations");
    const acc = await account(db, "accountant");
    const at = new Date("2026-12-20T10:00:00Z");
    const run = async (user: string, role: string, text: string, values: unknown[]) =>
      (await asApp(db, { user, role }, text, values))[0]!.id as string;
    const id = await run(
      sc,
      "customer_service",
      "select gestion.propose_credit_note($1::uuid, $2::bigint, 'Geste test', $3::timestamptz, null, null, null) as id",
      [invoiceId, amount, at],
    );
    return {
      approve: () =>
        run(
          ops,
          "operations",
          "select gestion.approve_credit_note($1::uuid, $2::timestamptz) as id",
          [id, at],
        ),
      issue: () =>
        run(
          acc,
          "accountant",
          "select gestion.issue_credit_note($1::uuid, $2::timestamptz) as id",
          [id, at],
        ),
    };
  }

  it("FIN-07: an invoice cancelled in full by an issued credit note is not reminded", async () => {
    const inv = await invoice(await company());
    const note = await creditNote(inv.id, 48500);
    await note.approve();
    await note.issue();
    expect(await pass(fakes(), tunis(DUE))).toBe(0);
    expect(await messages(inv.id)).toEqual([]);
  });

  it("FIN-07: a proposed or approved credit note holds; once issued the reminder leaves with what is left", async () => {
    const inv = await invoice(await company());
    const note = await creditNote(inv.id, 8500);
    const f = fakes();
    expect(await pass(f, tunis(DUE))).toBe(0);
    await note.approve();
    expect(await pass(f, tunis(DUE, "10:15"))).toBe(0);
    await note.issue();
    expect(await pass(f, tunis(DUE, "10:30"))).toBe(2);
    expect(f.sent.sms[0]![1]).toContain(formatMillimes(40000, "fr"));
  });

  it("FIN-07: an open billing claim holds, then the reminder resumes; a damage claim does not hold", async () => {
    const c = await company();
    const held = await invoice(c);
    const damaged = await invoice(c);
    const claim = async (order: string, category: string) =>
      (
        await q(
          "insert into core.tickets (order_id, opened_by, category) values ($1, $2, $3) returning id",
          [order, c.admin.id, category],
        )
      ).rows[0].id as string;
    const ticket = await claim(held.order, "billing");
    await claim(damaged.order, "damage");
    const f = fakes();
    expect(await pass(f, tunis(DUE))).toBe(2);
    expect(await messages(held.id)).toEqual([]);
    await q("update core.tickets set status = 'to_complete' where id = $1", [ticket]);
    expect(await pass(f, tunis(DUE, "10:15"))).toBe(0);
    await q("update core.tickets set status = 'resolved', closed_at = now() where id = $1", [
      ticket,
    ]);
    expect(await pass(f, tunis(DUE, "10:30"))).toBe(2);
  });

  it("FIN-07: an invoice TTN rejected holds", async () => {
    const inv = await invoice(await company());
    await q("update gestion.ttn_submissions set status = 'sending' where invoice_id = $1", [
      inv.id,
    ]);
    await q(
      "update gestion.ttn_submissions set status = 'rejected', reject_code = 'X1' where invoice_id = $1",
      [inv.id],
    );
    expect(await pass(fakes(), tunis(DUE))).toBe(0);
    expect(await messages(inv.id)).toEqual([]);
  });

  it("FIN-07: a per-order invoice has no due date and is never reminded", async () => {
    const c = await company();
    const order = (await seedOrder(db, merchants, priv, { segment: "b2c" })).id;
    const id = randomUUID();
    await q(
      `insert into gestion.invoices (id, number, customer_id, company_id, source_order_id, issued_at, net_millimes, total_millimes,
                                     due_millimes, buyer_name)
       values ($1, 'FAC-2027-9999999', $2, $3, $4, '2026-12-01T09:00:00Z', 1000, 1000, 1000, 'Societe Test')`,
      [id, c.admin.id, c.id, order],
    );
    expect(await pass(fakes(), tunis(plus(30)))).toBe(0);
    expect(await messages(id)).toEqual([]);
  });

  it("FIN-07: a plain member, a removed one, a closed account, an unverified e-mail and refused SMS get nothing", async () => {
    const c = await company({ notifySms: false });
    await member(c.id, { role: "user" });
    const removed = await member(c.id);
    await q("update core.company_members set removed_at = now() where account_id = $1", [
      removed.id,
    ]);
    const closed = await member(c.id);
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              email_verified_at = null, phone_verified_at = null where id = $1`,
      [closed.id],
    );
    const unverified = await member(c.id, { emailVerified: false, phoneVerified: false });
    const noMail = await member(c.id, { notifyEmail: false });
    const inv = await invoice(c);
    const f = fakes();
    expect(await pass(f, tunis(DUE))).toBe(2);
    expect(f.sent.mail.map((m) => m.to)).toEqual([c.admin.email]);
    expect(f.sent.sms.map((s) => s[0])).toEqual([noMail.phone]);
    expect((await messages(inv.id)).map((m) => m.account_id)).not.toContain(unverified.id);
  });

  it("FIN-07: a person who is no longer a recipient after the queue gets nothing", async () => {
    const c = await company();
    const inv = await invoice(c);
    await queue(tunis(DUE));
    await q("update core.accounts set notify_sms = false where id = $1", [c.admin.id]);
    const f = fakes();
    expect(await pass(f, tunis(DUE))).toBe(1);
    expect(f.sent.sms).toEqual([]);
    expect((await messages(inv.id)).map((m) => [m.channel, m.status])).toEqual([
      ["email", "sent"],
      ["sms", "queued"],
    ]);
  });
});

describe("FIN-07: failures", () => {
  it("FIN-07 CLX4: held e-mails go back to the queue with their tries, the SMS still leave, and the next pass sends them", async () => {
    const c = await company();
    await member(c.id);
    const inv = await invoice(c);
    const f = fakes();
    let asked = 0;
    f.deps.mailer.send = async () => {
      asked += 1;
      throw new MailHeldError("held");
    };
    // several passes: a held message never runs out of tries
    for (let i = 0; i < 4; i += 1) await pass(f, tunis(plus(0), `10:0${i}`));
    expect([asked, f.sent.sms.length, f.warnings]).toEqual([4, 2, []]);
    const state = async (channel: string) =>
      (await messages(inv.id))
        .filter((m) => m.channel === channel)
        .map((m) => [m.status, m.attempts]);
    expect(await state("email")).toEqual([
      ["queued", 0],
      ["queued", 0],
    ]);
    expect(await state("sms")).toEqual([
      ["sent", 1],
      ["sent", 1],
    ]);
    const g = fakes();
    expect(await pass(g, tunis(plus(0), "11:00"))).toBe(2);
    expect([g.sent.mail.length, g.sent.sms.length]).toEqual([2, 0]);
  });

  it("FIN-07: a held SMS holds no e-mail", async () => {
    const c = await company();
    const admins = [await member(c.id), await member(c.id)];
    await invoice(c);
    const at = tunis(plus(0));
    await worker.withWorker((tx) =>
      tx.execute(sql`select gestion.invoice_reminders_queue(${at.toISOString()}::timestamptz)`),
    );
    // the SMS are claimed first
    await q(
      "update gestion.invoice_reminder_messages set created_at = '2000-01-01' where channel = 'sms' and status = 'queued'",
    );
    const f = fakes();
    f.deps.sms.send = async () => {
      throw new MailHeldError("held");
    };
    await pass(f, at);
    // other tests may have left their own messages in the queue
    expect(f.sent.mail.map((m) => m.to)).toEqual(
      expect.arrayContaining(admins.map((a) => a.email)),
    );
  });

  it("FIN-07: a sender that fails: one try a pass, failed after three, one warn line with no address and no message", async () => {
    const inv = await invoice(await company());
    const f = fakes(() => true);
    for (const [i, time] of ["10:00", "10:15", "10:30"].entries()) {
      expect(await pass(f, tunis(DUE, time))).toBe(0);
      expect(f.attempts.n).toBe(2 * (i + 1));
      expect((await messages(inv.id)).map((m) => [m.status, m.attempts])).toEqual(
        Array(2).fill([i < 2 ? "queued" : "failed", i + 1]),
      );
    }
    expect(await pass(f, tunis(DUE, "10:45"))).toBe(0);
    expect(f.attempts.n).toBe(6);
    expect(f.warnings).toHaveLength(6);
    expect(Object.keys(JSON.parse(f.warnings[0]!)).sort()).toEqual(["event", "job", "row"]);
    expect(f.warnings.join("")).not.toMatch(/\+216|@/);
  });

  it("FIN-07: a send whose outcome is unknown (a timeout) is given up at once: it may have left", async () => {
    const inv = await invoice(await company());
    const f = fakes(
      () => true,
      (text) => new Error(text),
    );
    expect(await pass(f, tunis(DUE))).toBe(0);
    expect(await pass(f, tunis(DUE, "10:15"))).toBe(0);
    expect(f.attempts.n).toBe(2);
    expect((await messages(inv.id)).map((m) => m.status)).toEqual(["failed", "failed"]);
  });

  it("FIN-07: a slow send given up by another pass is still recorded as sent", async () => {
    const inv = await invoice(await company({ notifyEmail: false }));
    const slow = fakes();
    let clock = tunis(DUE);
    slow.deps.sms.send = async () => {
      clock = tunis(DUE, "10:20");
      expect(await pass(fakes(), clock)).toBe(0);
      expect((await messages(inv.id)).map((m) => m.status)).toEqual(["failed"]);
    };
    expect(await runInvoiceReminders(worker, slow.deps, () => clock)).toBe(1);
    expect((await messages(inv.id)).map((m) => m.status)).toEqual(["sent"]);
  });

  it("FIN-07: a message left in sending (a crash) is never sent again and ends failed", async () => {
    const inv = await invoice(await company());
    await asApp(
      db,
      null,
      "select gestion.invoice_reminders_queue($1)",
      [tunis(DUE)],
      "fastgo_worker",
    );
    await asApp(
      db,
      null,
      "select * from gestion.invoice_reminder_claim($1, $1)",
      [tunis(DUE)],
      "fastgo_worker",
    );
    const f = fakes();
    expect(await pass(f, tunis(DUE, "10:10"))).toBe(1);
    expect((await messages(inv.id)).map((m) => m.status).sort()).toEqual(["sending", "sent"]);
    expect(await pass(f, tunis(DUE, "10:16"))).toBe(0);
    expect((await messages(inv.id)).map((m) => m.status).sort()).toEqual(["failed", "sent"]);
    expect(f.attempts.n).toBe(1);
  });
});

describe("FIN-07 R204: an invoice of 0", () => {
  it("FIN-07 R204: an invoice of 0 is settled from the start: no reminder at any step, never late, not in the receivables", async () => {
    const c = await company();
    const zero = await invoice(c, { amount: 0 });
    const f = fakes();
    for (const day of [0, 15, 30]) expect(await pass(f, tunis(plus(day)))).toBe(0);
    expect(await messages(zero.id)).toEqual([]);
    expect(f.attempts.n).toBe(0);
    const at = tunis(plus(40)).toISOString();
    expect(await rows("select status from gestion.invoices where id = $1", [zero.id])).toEqual([
      { status: "paid" },
    ]);
    expect(
      await rows("select core.customer_overdue('merchant', $1, $2) as late", [c.id, at]),
    ).toEqual([{ late: false }]);
    expect(
      await rows("select invoices, overdue_invoices from gestion.invoice_receivables($1)", [at]),
    ).toEqual([{ invoices: "0", overdue_invoices: "0" }]);

    // the same company with 1 millime to pay is reminded: the silence above is the amount
    const one = await invoice(c, { amount: 1 });
    expect(await pass(fakes(), tunis(DUE))).toBe(2);
    expect(await messages(one.id)).toHaveLength(2);
  });
});

describe("FIN-07: who sees and who writes", () => {
  it("FIN-07: the staff detail lists the reminders by step; the customer's has no `reminders`", async () => {
    const c = await company();
    await member(c.id);
    const inv = await invoice(c);
    const repo = new InvoicesRepo(appDb);
    const acc = await account(db, "accountant");
    const staff = { accountId: acc, userId: acc, role: "accountant" as const };
    const at = new Date().toISOString();
    expect((await repo.get(staff, inv.id, at))!.reminders).toEqual([]);
    await pass(fakes(), tunis(DUE));
    let n = 0;
    // D+15: the e-mails leave, the SMS provider is down for good
    const half = fakes();
    half.deps.sms.send = async () => {
      n += 1;
      throw new NotSentError("down");
    };
    for (const time of ["10:00", "10:15", "10:30"]) await pass(half, tunis(plus(15), time));
    expect(n).toBe(6);
    // D+30: queued only, nothing sent and nothing failed yet
    await asApp(
      db,
      null,
      "select gestion.invoice_reminders_queue($1)",
      [tunis(plus(30))],
      "fastgo_worker",
    );
    expect((await repo.get(staff, inv.id, at))!.reminders).toEqual([
      { step: 0, sent_at: tunis(DUE).toISOString(), emails: 2, sms: 2, failed: 0 },
      { step: 15, sent_at: tunis(plus(15)).toISOString(), emails: 2, sms: 0, failed: 2 },
    ]);
    const merchant = { accountId: c.id, userId: c.admin.id, role: "merchant" as const };
    const theirs = await repo.get(merchant, inv.id, at);
    expect(theirs).not.toBeNull();
    expect(theirs).not.toHaveProperty("reminders");
    expect(
      await asApp(
        db,
        { user: c.admin.id, company: c.id, role: "merchant" },
        "select step from gestion.invoice_reminder_messages",
      ),
    ).toEqual([]);
  });

  it("FIN-07: only the worker executes the three functions; no login writes the table; a null clock is refused", async () => {
    const acc = await account(db, "accountant");
    const staff = { user: acc, role: "accountant" };
    const calls = [
      "select gestion.invoice_reminders_queue(now())",
      "select * from gestion.invoice_reminder_claim(now(), now())",
      "select gestion.invoice_reminder_done(gen_random_uuid(), 'sent', now())",
    ];
    const inner = "select gestion.invoice_remindable(gen_random_uuid())";
    const writes = [
      "insert into gestion.invoice_reminder_messages (invoice_id) values (gen_random_uuid())",
      "update gestion.invoice_reminder_messages set status = 'queued'",
      "delete from gestion.invoice_reminder_messages",
    ];
    for (const text of [...calls, inner, ...writes])
      expect(await codeOf(asApp(db, staff, text)), text).toBe("42501");
    for (const text of [inner, ...writes])
      expect(await codeOf(asApp(db, null, text, [], "fastgo_worker")), text).toBe("42501");
    expect(await codeOf(asApp(db, staff, "select id from gestion.invoice_reminder_messages"))).toBe(
      "42501",
    );
    const readonly = new pg.Client({ connectionString: db.url("fastgo_readonly") });
    await readonly.connect();
    try {
      for (const text of [
        ...calls,
        inner,
        ...writes,
        "select step from gestion.invoice_reminder_messages",
      ])
        expect(await codeOf(readonly.query(text)), text).toBe("42501");
    } finally {
      await readonly.end();
    }
    for (const text of [
      "select gestion.invoice_reminders_queue(null)",
      "select * from gestion.invoice_reminder_claim(null, now())",
      "select * from gestion.invoice_reminder_claim(now(), null)",
      "select gestion.invoice_reminder_done(gen_random_uuid(), 'sent', null)",
      "select gestion.invoice_reminder_done(gen_random_uuid(), null, now())",
      "select gestion.invoice_reminder_done(gen_random_uuid(), 'other', now())",
      "select gestion.invoice_reminder_done(gen_random_uuid(), 'held', null)",
    ])
      expect(await codeOf(asApp(db, null, text, [], "fastgo_worker")), text).toBe("22023");
  });
});
