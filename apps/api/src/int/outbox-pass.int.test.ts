import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EMAIL_CODE_TOPIC, runEmailCodes } from "../auth/email-code.ts";
import { SmsSender } from "../auth/sms.ts";
import { Db } from "../db/index.ts";
import { runWeightSms, WEIGHT_SMS_TOPIC } from "../dispatch/weight-sms.ts";
import { ORDER_EMAIL_TOPIC, runOrderEmails } from "../orders/order-email.ts";
import { runRecipientSms } from "../orders/recipient-sms.ts";
import { runSlotSms, SLOT_SMS_TOPIC } from "../orders/slot-sms.ts";
import { runTrackingSms, TRACKING_SMS_TOPIC } from "../orders/tracking-sms.ts";
import { account } from "./cash-seed.ts";
import { startTestDb, type TestDb } from "./harness.ts";

// R406 R903 GH-335: one pass of each outbox job. A row stays locked until its message is sent, so a second worker (a
// deploy runs two) cannot send it again. Fake names and phones.

const WEB = "https://app.gofast.example";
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

let seq = 0;
/** An active customer with an e-mail, an order with a sender and a recipient, and one weighed parcel. */
async function seed() {
  seq += 1;
  const owner = await account(db, "individual", "active");
  await q("update core.accounts set email = $2 where id = $1", [
    owner,
    `client${seq}@test.example`,
  ]);
  const [pickup, drop, recipient, order, parcel] = Array.from({ length: 5 }, () => randomUUID());
  for (const address of [pickup, drop])
    await q(
      `insert into core.addresses (id, owner_account_id, line, archived_at) values ($1, $2, 'Rue Test', now())`,
      [address, owner],
    );
  await q(
    `insert into core.recipients (id, owner_account_id, name, phone_e164, address_id, archived_at)
     values ($1, $2, 'Destinataire Test', $3, $4, now())`,
    [recipient, owner, `+2162066${String(1000 + seq)}`, drop],
  );
  await q(
    `insert into core.orders (id, tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
                              pickup_address_id, recipient_id, sender_name, sender_phone)
     values ($1, $2, $3, $3, 'standard', 'cashPickup', 'sender', 5000, $4, $5, 'Sami Expéditeur', $6)`,
    [
      order,
      `FG-S7${String(10 + seq)}-0000`,
      owner,
      pickup,
      recipient,
      `+2162055${String(1000 + seq)}`,
    ],
  );
  await q(
    `insert into core.parcels (id, order_id, position, size, weight_declared_g, proof_level, cod_millimes)
     values ($1, $2, 1, 'small', 800, 'codeOrPhotoWithPosition', 0)`,
    [parcel, order],
  );
  await q("update core.parcels set weight_measured_g = 1500 where id = $1", [parcel]);
  return { owner, order, parcel };
}
type Seed = Awaited<ReturnType<typeof seed>>;

type Job = {
  name: string;
  topic: string;
  payload: (s: Seed) => Record<string, unknown>;
  /** One pass; `onSend` gets the address of each message. */
  run: (onSend: (to: string) => Promise<void>, warn: (line: string) => void) => Promise<number>;
};
const sms = (onSend: (to: string) => Promise<void>): SmsSender =>
  new (class extends SmsSender {
    override send(phone: string): Promise<void> {
      return onSend(phone);
    }
  })();
const mail = (onSend: (to: string) => Promise<void>) => ({
  send: (m: { to: string }) => onSend(m.to),
});
const JOBS: Job[] = [
  {
    name: "tracking SMS",
    topic: TRACKING_SMS_TOPIC,
    payload: (s) => ({ order_id: s.order }),
    run: (on, warn) => runTrackingSms(worker, sms(on), WEB, undefined, warn),
  },
  {
    name: "recipient SMS",
    topic: "sms.failed",
    payload: (s) => ({ order_id: s.order }),
    run: (on, warn) => runRecipientSms(worker, sms(on), WEB, undefined, warn),
  },
  {
    name: "slot SMS",
    topic: SLOT_SMS_TOPIC,
    payload: (s) => ({
      order_id: s.order,
      start_at: "2027-01-05T09:00:00Z",
      end_at: "2027-01-05T11:00:00Z",
    }),
    run: (on, warn) => runSlotSms(worker, sms(on), undefined, warn),
  },
  {
    name: "weight SMS",
    topic: WEIGHT_SMS_TOPIC,
    payload: (s) => ({
      order_id: s.order,
      parcel_id: s.parcel,
      measured_g: 1500,
      declared_g: 800,
    }),
    run: (on, warn) => runWeightSms(worker, sms(on), undefined, warn),
  },
  {
    name: "order e-mail",
    topic: ORDER_EMAIL_TOPIC,
    payload: (s) => ({ order_id: s.order, account_id: s.owner }),
    run: (on, warn) => runOrderEmails(worker, mail(on), WEB, undefined, warn),
  },
  {
    name: "e-mail code",
    topic: EMAIL_CODE_TOPIC,
    payload: (s) => ({
      account_id: s.owner,
      email: `code-${s.owner}@test.example`,
      code: "123456",
      locale: "fr",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    }),
    run: (on, warn) => runEmailCodes(worker, mail(on), undefined, warn),
  },
];

/** `n` rows of the job, oldest first, and nothing else in the outbox. */
async function queue(job: Job, n: number): Promise<string[]> {
  const seeds: Seed[] = [];
  for (let i = 0; i < n; i += 1) seeds.push(await seed());
  await q("delete from core.outbox");
  const ids: string[] = [];
  for (const [i, s] of seeds.entries()) {
    const r = await q(
      `insert into core.outbox (topic, payload, created_at) values ($1, $2, now() + make_interval(secs => $3)) returning id`,
      [job.topic, JSON.stringify(job.payload(s)), i],
    );
    ids.push(r.rows[0].id as string);
  }
  return ids;
}
const state = async (ids: string[]) =>
  (
    await q(
      `select attempts, processed_at is not null as closed from core.outbox where id = any($1) order by created_at`,
      [ids],
    )
  ).rows as { attempts: number; closed: boolean }[];
const silent = () => undefined;

describe.each(JOBS)("R406 R903 GH-335: the outbox pass of the $name", (job) => {
  it("R903 GH-335: each row stays locked while its message is sent", async () => {
    const ids = await queue(job, 2);
    const free: number[] = [];
    let sent = 0;
    const closed = await job.run(async () => {
      // what a second worker would pick up: another connection, the row being sent
      const r = await q("select id from core.outbox where id = $1 for update skip locked", [
        ids[sent],
      ]);
      free.push(r.rowCount ?? 0);
      sent += 1;
    }, silent);
    expect([closed, free]).toEqual([2, [0, 0]]);
  });

  it("R903 GH-335: two passes at the same time send each message once", async () => {
    await queue(job, 2);
    const sent: string[] = [];
    let second: Promise<number> | undefined;
    const onSend = async (to: string) => {
      sent.push(to);
      // the second worker does its whole pass while the first is sending
      if (!second) {
        second = job.run(onSend, silent);
        await second;
      }
    };
    const first = await job.run(onSend, silent);
    expect(sent).toHaveLength(2);
    expect(new Set(sent).size).toBe(2);
    expect(first + (await second!)).toBe(2);
  });

  it("R903 GH-335: a failing row is tried once per pass and does not stop the next rows", async () => {
    const ids = await queue(job, 3);
    const sent: string[] = [];
    const log = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const closed = await job.run(async (to) => {
      sent.push(to);
      if (sent.length === 1) throw new Error("provider down");
    }, silent);
    log.mockRestore();
    expect(closed).toBe(2);
    expect(new Set(sent).size).toBe(3);
    expect(sent).toHaveLength(3);
    expect(await state(ids)).toEqual([
      { attempts: 1, closed: false },
      { attempts: 1, closed: true },
      { attempts: 1, closed: true },
    ]);
  });
});
