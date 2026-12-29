import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";
import { SmsSender } from "../auth/sms.ts";
import { Db } from "../db/index.ts";
import { runWeightSms } from "../dispatch/weight-sms.ts";
import { NotSentError } from "../mail/not-sent.ts";
import { runWhatsappPass } from "../notices/run-whatsapp.ts";
import { FakeWhatsappSender, WhatsappSender, type WhatsappMessage } from "../notices/whatsapp.ts";
import { runRecipientSms } from "../orders/recipient-sms.ts";
import { runSlotSms } from "../orders/slot-sms.ts";
import { runTrackingSms } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";
import { account } from "./cash-seed.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// SUI-07: WhatsApp first for the tracking notices, SMS when it did not deliver. Real database; fake providers, names and phones.

const WEB = "https://app.gofast.example";
const LIMIT = PROVISIONAL.whatsapp.validSeconds + PROVISIONAL.whatsapp.marginSeconds;
let db: TestDb;
let worker: Db;
const q = (text: string, values: unknown[] = []) => db.superClient.query(text, values);

beforeAll(async () => {
  db = await startTestDb();
  worker = new Db(db.url("fastgo_worker"), 4);
}, 240_000);
afterAll(async () => {
  await worker?.close();
  await db?.stop();
});
beforeEach(async () => {
  await q("delete from core.outbox");
});

type Locale = "fr" | "ar" | "en";
type Report = "sent" | "delivered" | "failed";
let seq = 0;
/** An order with a sender and a recipient, in `locale`, and one parcel. */
async function seed(locale: Locale = "fr") {
  seq += 1;
  const owner = await account(db, "individual", "active");
  await q("update core.accounts set locale = $2 where id = $1", [owner, locale]);
  const [pickup, drop, recipient, order, parcel] = Array.from({ length: 5 }, () => randomUUID());
  for (const address of [pickup, drop])
    await q(
      `insert into core.addresses (id, owner_account_id, line, archived_at) values ($1, $2, 'Rue Test', now())`,
      [address, owner],
    );
  const recipientPhone = `+2162066${String(1000 + seq)}`;
  const senderPhone = `+2162055${String(1000 + seq)}`;
  await q(
    `insert into core.recipients (id, owner_account_id, name, phone_e164, address_id, archived_at)
     values ($1, $2, 'Destinataire Test', $3, $4, now())`,
    [recipient, owner, recipientPhone, drop],
  );
  await q(
    `insert into core.orders (id, tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, recipient_locale,
                              total_millimes, pickup_address_id, recipient_id, sender_name, sender_phone)
     values ($1, $2, $3, $3, 'standard', 'cashPickup', 'sender', $4, 5000, $5, $6, 'Sami Expéditeur', $7)`,
    [order, `FG-W${String(100 + seq)}-0000`, owner, locale, pickup, recipient, senderPhone],
  );
  await q(
    `insert into core.parcels (id, order_id, position, size, weight_declared_g, proof_level, cod_millimes)
     values ($1, $2, 1, 'small', 800, 'codeOrPhotoWithPosition', 0)`,
    [parcel, order],
  );
  return { order, parcel, recipientPhone, senderPhone, tracking: `FG-W${String(100 + seq)}-0000` };
}

async function queue(topic: string, payload: Record<string, unknown>, ageSeconds = 0) {
  const r = await q(
    `insert into core.outbox (topic, payload, created_at) values ($1, $2, now() - make_interval(secs => $3)) returning id`,
    [topic, JSON.stringify(payload), ageSeconds],
  );
  return r.rows[0].id as string;
}
const slot = { start_at: "2027-01-05T09:00:00Z", end_at: "2027-01-05T11:00:00Z" };
async function tracking(locale: Locale = "fr", ageSeconds = 0) {
  const s = await seed(locale);
  return { ...s, row: await queue("sms.tracking", { order_id: s.order }, ageSeconds) };
}
const row = async (id: string) =>
  (
    await q(
      `select attempts, processed_at is not null as closed, payload, whatsapp_state as state from core.outbox where id = $1`,
      [id],
    )
  ).rows[0] as {
    attempts: number;
    closed: boolean;
    payload: Record<string, unknown>;
    state: string | null;
  };

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string }[] = [];
  override async send(phone: string, text: string): Promise<void> {
    this.sent.push({ phone, text });
  }
}
class TestWhatsapp extends WhatsappSender {
  sent: WhatsappMessage[] = [];
  asked: string[] = [];
  onSend: (message: WhatsappMessage) => Promise<void> = async () => {};
  onState: (reference: string) => Promise<Report> = async () => "sent";
  override async send(message: WhatsappMessage): Promise<void> {
    this.sent.push(message);
    await this.onSend(message);
  }
  override async state(reference: string): Promise<Report> {
    this.asked.push(reference);
    return this.onState(reference);
  }
}

/** A clock `seconds` ahead. */
const at = (seconds: number) => () => new Date(Date.now() + seconds * 1000);
const lines: string[] = [];
const warn = (line: string) => void lines.push(line);
/** One turn of the worker's `notices` loop with WhatsApp on. */
async function turn(whatsapp: WhatsappSender, sms: SmsSender, seconds = 0) {
  const now = at(seconds);
  await runWhatsappPass(worker, whatsapp, WEB, now, warn);
  await runTrackingSms(worker, sms, WEB, now, warn, true);
  await runSlotSms(worker, sms, now, warn, true);
  await runWeightSms(worker, sms, now, warn);
  await runRecipientSms(worker, sms, WEB, now, warn, true);
}

describe("SUI-07: WhatsApp first, SMS as the fallback", () => {
  it("SUI-07: a refused WhatsApp message leaves by SMS, once, same phone; row closed and emptied; not tried again", async () => {
    const t = await tracking();
    const whatsapp = new TestWhatsapp();
    whatsapp.onSend = async () => {
      throw new NotSentError("refused");
    };
    const sms = new CaptureSms();
    lines.length = 0;
    await turn(whatsapp, sms);
    await turn(whatsapp, sms, LIMIT + 60);
    expect(whatsapp.sent.map((m) => m.phone)).toEqual([t.recipientPhone]);
    expect(sms.sent.map((m) => m.phone)).toEqual([t.recipientPhone]);
    expect(await row(t.row)).toMatchObject({ closed: true, attempts: 1, payload: {} });
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { event: "worker_whatsapp_fallback", refused: 1, undelivered: 0 },
    ]);
  });

  it("SUI-07: delivered: no SMS, row closed and emptied", async () => {
    const t = await tracking();
    const whatsapp = new TestWhatsapp();
    whatsapp.onState = async () => "delivered";
    const sms = new CaptureSms();
    await turn(whatsapp, sms);
    expect(await row(t.row)).toMatchObject({ closed: false, state: "waiting" });
    await turn(whatsapp, sms);
    await turn(whatsapp, sms, LIMIT + 60);
    expect(sms.sent).toEqual([]);
    expect(whatsapp.sent).toHaveLength(1);
    expect(whatsapp.asked).toEqual([t.row]);
    expect(await row(t.row)).toMatchObject({ closed: true, attempts: 1, payload: {} });
  });

  it("SUI-07: the fake provider delivers, so no SMS follows, and its log masks the phone", async () => {
    const t = await tracking();
    const log = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const sms = new CaptureSms();
    await turn(new FakeWhatsappSender(), sms);
    await turn(new FakeWhatsappSender(), sms);
    const logged = log.mock.calls.map((c) => String(c[0])).join("\n");
    log.mockRestore();
    expect(logged).toContain("whatsapp to ");
    expect(logged).not.toContain(t.recipientPhone);
    expect(logged).not.toContain("http");
    expect(sms.sent).toEqual([]);
    expect(await row(t.row)).toMatchObject({ closed: true });
  });

  it("SUI-07: accepted then reported failed: SMS once", async () => {
    const t = await tracking();
    const whatsapp = new TestWhatsapp();
    whatsapp.onState = async () => "failed";
    const sms = new CaptureSms();
    lines.length = 0;
    await turn(whatsapp, sms);
    await turn(whatsapp, sms);
    await turn(whatsapp, sms, LIMIT + 60);
    expect(sms.sent.map((m) => m.phone)).toEqual([t.recipientPhone]);
    expect(whatsapp.sent).toHaveLength(1);
    expect(await row(t.row)).toMatchObject({ closed: true, payload: {} });
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      { event: "worker_whatsapp_fallback", refused: 0, undelivered: 1 },
    ]);
  });

  it("SUI-07: accepted, no report: no SMS before the limit, one after", async () => {
    const t = await tracking();
    const whatsapp = new TestWhatsapp();
    const sms = new CaptureSms();
    await turn(whatsapp, sms);
    await turn(whatsapp, sms);
    await turn(whatsapp, sms, LIMIT - 30);
    expect(sms.sent).toEqual([]);
    await turn(whatsapp, sms, LIMIT + 60);
    await turn(whatsapp, sms, LIMIT + 120);
    expect(sms.sent.map((m) => m.phone)).toEqual([t.recipientPhone]);
    expect(whatsapp.sent).toHaveLength(1);
  });

  it.each([
    [
      "an unknown error",
      async () => {
        throw new Error("socket closed");
      },
    ],
    ["no answer (timeout)", () => new Promise<void>(() => {})],
  ])(
    "SUI-07: %s on send: the row waits, no SMS before the limit, one after; no new row that pass",
    async (_name, onSend) => {
      const first = await tracking("fr", 10);
      const second = await tracking();
      const whatsapp = new TestWhatsapp();
      whatsapp.onSend = onSend;
      const sms = new CaptureSms();
      await turn(whatsapp, sms);
      expect(whatsapp.sent.map((m) => m.reference)).toEqual([first.row]);
      expect(sms.sent).toEqual([]);
      expect(await row(first.row)).toMatchObject({ closed: false, state: "waiting" });
      expect(await row(second.row)).toMatchObject({ closed: false, state: null, attempts: 0 });
      whatsapp.onSend = async () => {};
      await turn(whatsapp, sms, LIMIT + 60);
      expect(sms.sent.map((m) => m.phone).sort()).toEqual(
        [first.recipientPhone, second.recipientPhone].sort(),
      );
      expect(whatsapp.sent).toHaveLength(1);
    },
    30_000,
  );

  it("SUI-07: an unknown error on send, later reported delivered: no SMS at all", async () => {
    const t = await tracking();
    const whatsapp = new TestWhatsapp();
    whatsapp.onSend = async () => {
      throw new Error("socket closed");
    };
    whatsapp.onState = async () => "delivered";
    const sms = new CaptureSms();
    await turn(whatsapp, sms);
    // the report is not asked while the send may still be running
    await turn(whatsapp, sms);
    expect(whatsapp.asked).toEqual([]);
    await turn(whatsapp, sms, PROVISIONAL.whatsapp.checkEverySeconds + 1);
    await turn(whatsapp, sms, LIMIT + 60);
    expect(sms.sent).toEqual([]);
    expect(await row(t.row)).toMatchObject({ closed: true, payload: {} });
  });

  it("SUI-07: state() that throws: no SMS before the limit, one past it, each row asked first", async () => {
    const a = await tracking();
    const b = await tracking();
    const whatsapp = new TestWhatsapp();
    whatsapp.onState = async () => {
      throw new Error("provider down");
    };
    const sms = new CaptureSms();
    await turn(whatsapp, sms);
    await turn(whatsapp, sms);
    expect(sms.sent).toEqual([]);
    whatsapp.asked = [];
    await turn(whatsapp, sms, LIMIT + 60);
    expect([...whatsapp.asked].sort()).toEqual([a.row, b.row].sort());
    expect(sms.sent).toHaveLength(2);
  });

  it("SUI-07: a report that throws does not decide another row: only its own notice goes to SMS", async () => {
    const broken = await tracking("fr", 10);
    const fine = await tracking();
    const whatsapp = new TestWhatsapp();
    const sms = new CaptureSms();
    await turn(whatsapp, sms);
    whatsapp.onState = async (reference) => {
      if (reference === broken.row) throw new Error("not found");
      return "delivered";
    };
    // the worker comes back after a stop: both are past the limit
    await turn(whatsapp, sms, LIMIT + 60);
    expect(sms.sent.map((m) => m.phone)).toEqual([broken.recipientPhone]);
    expect(await row(fine.row)).toMatchObject({ closed: true, payload: {} });
  });

  it("SUI-07: a waiting row must have its limit and its next check", async () => {
    const t = await tracking();
    for (const set of ["whatsapp_until = now()", "whatsapp_check_at = now()"])
      await expect(
        q(`update core.outbox set whatsapp_state = 'waiting', ${set} where id = $1`, [t.row]),
      ).rejects.toMatchObject({ code: "23514", constraint: "outbox_whatsapp_waiting" });
  });

  it("SUI-07: two workers at once: one WhatsApp message, at most one SMS", async () => {
    await tracking();
    const whatsapp = new TestWhatsapp();
    const sms = new CaptureSms();
    let second: Promise<void> | undefined;
    // the second worker does its whole turn while the first is sending
    whatsapp.onSend = async () => {
      second = turn(whatsapp, sms);
      await second;
    };
    await turn(whatsapp, sms);
    await second;
    expect(whatsapp.sent).toHaveLength(1);
    expect(sms.sent).toEqual([]);
    await Promise.all([turn(whatsapp, sms, LIMIT + 60), turn(whatsapp, sms, LIMIT + 60)]);
    expect(whatsapp.sent).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
  });

  it.each(["fr", "ar", "en"] as const)(
    "SUI-07 T50: the five notices go by WhatsApp in %s, filling the template gives the text; sms.code and sms.weight never do",
    async (locale) => {
      const s = await seed(locale);
      const topics = ["sms.tracking", "sms.departure", "sms.failed", "sms.delivered"];
      for (const topic of topics) await queue(topic, { order_id: s.order });
      await queue("sms.slot", { order_id: s.order, ...slot });
      // no try left (R501): the other failure template
      const given = await seed(locale);
      await q("update core.parcels set status = 'delivery_failed', attempts = 3 where id = $1", [
        given.parcel,
      ]);
      await queue("sms.failed", { order_id: given.order });
      const code = await queue("sms.code", { phone: s.senderPhone, text: "123456" });
      const weight = await queue("sms.weight", {
        order_id: s.order,
        parcel_id: s.parcel,
        measured_g: 1500,
        declared_g: 800,
      });
      const whatsapp = new TestWhatsapp();
      await runWhatsappPass(worker, whatsapp, WEB, at(0), warn);
      expect(whatsapp.sent.map((m) => m.template).sort()).toEqual([
        "delivered",
        "deliveryFailed",
        "deliveryFailedFinal",
        "departure",
        "slotChosen",
        "tracking",
      ]);
      const catalog = { fr: fr.apiSms, ar: ar.apiSms, en: en.apiSms }[locale];
      for (const m of whatsapp.sent) {
        expect(m.locale).toBe(locale);
        expect(m.validSeconds).toBe(PROVISIONAL.whatsapp.validSeconds);
        const of = m.template === "deliveryFailedFinal" ? given : s;
        expect(m.phone).toBe(m.template === "slotChosen" ? of.senderPhone : of.recipientPhone);
        const filled = catalog[m.template].replace(/\{(\w+)\}/g, (_, key) => m.params[key]!);
        expect(filled).toBe(m.text);
        expect(m.text).toContain(of.tracking);
      }
      for (const id of [code, weight])
        expect(await row(id)).toMatchObject({ closed: false, state: null, attempts: 0 });
    },
  );

  it("SUI-04 SUI-07: the driver left and delivered go by WhatsApp, and have no SMS fallback when it refuses them; a failure has one", async () => {
    const s = await seed("fr");
    const ids: Record<string, string> = {};
    for (const topic of ["sms.departure", "sms.failed", "sms.delivered"])
      ids[topic] = await queue(topic, { order_id: s.order });
    const whatsapp = new TestWhatsapp();
    whatsapp.onSend = async () => {
      throw new NotSentError("refused");
    };
    const sms = new CaptureSms();
    await turn(whatsapp, sms);
    expect(whatsapp.sent).toHaveLength(3);
    expect(sms.sent.map((m) => m.phone)).toEqual([s.recipientPhone]);
    expect(sms.sent[0]!.text).toContain("/d/");
    for (const id of Object.values(ids))
      expect(await row(id)).toMatchObject({ closed: true, payload: {} });
  });

  it("SUI-07: without the web address only the slot notice is taken", async () => {
    const t = await tracking();
    await queue("sms.slot", { order_id: t.order, ...slot });
    const whatsapp = new TestWhatsapp();
    await runWhatsappPass(worker, whatsapp, undefined, at(0), warn);
    expect(whatsapp.sent.map((m) => m.template)).toEqual(["slotChosen"]);
    expect(await row(t.row)).toMatchObject({ state: null });
  });

  it("SUI-07: a backlog older than the limit goes straight to SMS", async () => {
    const t = await tracking("fr", LIMIT + 5);
    const whatsapp = new TestWhatsapp();
    const sms = new CaptureSms();
    await turn(whatsapp, sms);
    expect(whatsapp.sent).toEqual([]);
    expect(sms.sent.map((m) => m.phone)).toEqual([t.recipientPhone]);
  });

  it("SUI-07: switched off with a waiting row: SMS after the limit, not before", async () => {
    const t = await tracking();
    const whatsapp = new TestWhatsapp();
    await runWhatsappPass(worker, whatsapp, WEB, at(0), warn);
    const sms = new CaptureSms();
    await runTrackingSms(worker, sms, WEB, at(0), warn);
    expect(sms.sent).toEqual([]);
    await runTrackingSms(worker, sms, WEB, at(LIMIT + 60), warn);
    expect(sms.sent.map((m) => m.phone)).toEqual([t.recipientPhone]);
    expect(await row(t.row)).toMatchObject({ closed: true, payload: {} });
  });

  it("SUI-07: no transaction is open while WhatsApp is called", async () => {
    await tracking();
    const whatsapp = new TestWhatsapp();
    const open: number[] = [];
    const count = async () => {
      const r = await q(
        `select count(*)::int as n from pg_stat_activity where usename = 'fastgo_worker' and state like 'idle in transaction%'`,
      );
      open.push(r.rows[0].n as number);
    };
    whatsapp.onSend = count;
    whatsapp.onState = async () => {
      await count();
      return "delivered";
    };
    await runWhatsappPass(worker, whatsapp, WEB, at(0), warn);
    await runWhatsappPass(worker, whatsapp, WEB, at(0), warn);
    expect(open).toEqual([0, 0]);
  });

  it("SUI-07: the logs hold no phone and no link", async () => {
    const a = await tracking("fr", 10);
    const b = await tracking();
    const logger = (["log", "warn", "error"] as const).map((level) =>
      vi.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
    );
    lines.length = 0;
    const whatsapp = new TestWhatsapp();
    whatsapp.onSend = async (m) => {
      if (m.reference === a.row) throw new NotSentError(`${m.phone} ${m.text}`);
      throw new Error(`${m.phone} ${m.text}`);
    };
    await runWhatsappPass(worker, whatsapp, WEB, at(0));
    await runWhatsappPass(worker, whatsapp, WEB, at(LIMIT + 60), warn);
    const logged = [
      ...lines,
      ...logger.flatMap((spy) => spy.mock.calls.map((c) => String(c[0]))),
    ].join("\n");
    logger.forEach((spy) => spy.mockRestore());
    expect(logged).toContain("worker_whatsapp_fallback");
    for (const secret of [a.recipientPhone, b.recipientPhone, "http", "/d/"])
      expect(logged).not.toContain(secret);
  });
});
