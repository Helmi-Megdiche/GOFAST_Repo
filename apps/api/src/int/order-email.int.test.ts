import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Email, EmailSender } from "../mail/sender.ts";
import { runOrderEmails } from "../orders/order-email.ts";
import { PROVISIONAL } from "../provisional.ts";
import { expectDbError } from "./harness.ts";
import { startOrderWorld, type OrderWorld, type Who } from "./order-mail-setup.ts";

// CMD-06 (CLX1): the confirmation e-mail from the outbox, over a real database: written once with the order, read by the worker only
// through core.email_order_payload (0082), never an address in the payload.
const WEB = "https://app.gofast.example";

class CaptureEmail extends EmailSender {
  sent: Email[] = [];
  fail = false;
  override async send(email: Email): Promise<void> {
    if (this.fail) throw new Error("smtp down");
    this.sent.push(email);
  }
}

let world: OrderWorld;
beforeAll(async () => {
  world = await startOrderWorld();
}, 240_000);
afterAll(async () => world?.stop());
beforeEach(async () => {
  await world.q("delete from core.outbox where topic = 'email.orderConfirmation'");
});

const rows = async () =>
  (
    await world.q(
      "select attempts, processed_at, payload from core.outbox where topic = 'email.orderConfirmation'",
    )
  ).rows;
const run = async (sender: EmailSender, afterSeconds = 0) =>
  runOrderEmails(world.workerDb, sender, WEB, () => new Date(Date.now() + afterSeconds * 1000));
const customer = async (email: string | null = null, locale = "fr"): Promise<Who> => {
  const who = await world.account("individual");
  await world.q("update core.accounts set email = $2, locale = $3 where id = $1", [
    who.id,
    email,
    locale,
  ]);
  return who;
};
const address = () => `fictif-${randomUUID()}@example.test`;

describe("CMD-06: the order confirmation e-mail", () => {
  it("R202 R904: one e-mail per order (a replayed key adds none), in the account's language, ids only in the payload", async () => {
    const to = address();
    const who = await customer(to, "ar");
    const key = randomUUID();
    const body = await world.orderBody(who);
    const order = await world.place(who, key, body);
    expect((await world.place(who, key, body)).id).toBe(order.id);
    expect((await rows()).map((r) => r.payload)).toEqual([
      { template: "orderConfirmation", order_id: order.id, account_id: who.id },
    ]);
    const sender = new CaptureEmail();
    expect(await run(sender)).toBe(1);
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.to).toBe(to);
    expect(sender.sent[0]!.subject).toContain("تم تسجيل");
    expect(sender.sent[0]!.text).toContain(
      `${WEB}/ar/commander/confirmation?n=${order.tracking_number}`,
    );
    expect((await rows())[0]).toMatchObject({ attempts: 1, payload: {} });
    expect(await run(sender)).toBe(0);
  });

  it.each([
    ["no e-mail", "update core.accounts set email = null where id = $1"],
    ["notify_email off", "update core.accounts set notify_email = false where id = $1"],
    [
      "closed account",
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, phone_verified_at = null where id = $1",
    ],
  ])("R105: %s sends nothing, and the row is closed and emptied", async (_name, change) => {
    const who = await customer(address());
    await world.place(who);
    await world.q(change, [who.id]);
    const sender = new CaptureEmail();
    expect(await run(sender)).toBe(1);
    expect(sender.sent).toEqual([]);
    expect((await rows())[0]!.payload).toEqual({});
  });

  it("R202: an account that does not own the order gets nothing", async () => {
    const who = await customer(address());
    const stranger = await customer(address());
    await world.place(who);
    await world.q(
      `update core.outbox set payload = jsonb_set(payload, '{account_id}', to_jsonb($1::text))
        where topic = 'email.orderConfirmation'`,
      [stranger.id],
    );
    const sender = new CaptureEmail();
    expect(await run(sender)).toBe(1);
    expect(sender.sent).toEqual([]);
  });

  it("CMD-06: a member of the order's company gets it, a removed one does not", async () => {
    const to = address();
    const member = await world.account("merchant");
    await world.q("update core.accounts set email = $2 where id = $1", [member.id, to]);
    const order = await world.place(member);
    expect((await rows())[0]!.payload).toMatchObject({ account_id: member.id });
    const payload = async () =>
      (
        await world.workerDb.withWorker((tx) =>
          tx.execute(
            sql`select core.email_order_payload(${order.id}::uuid, ${member.id}::uuid) as p`,
          ),
        )
      ).rows[0]!.p;
    expect(await payload()).toMatchObject({ email: to, tracking_number: order.tracking_number });
    await world.q("update core.company_members set removed_at = now() where account_id = $1", [
      member.id,
    ]);
    expect(await payload()).toBeNull();
  });

  it("CMD-06 BO-04: a phone order writes to its customer, individual or merchant, never to the agent", async () => {
    const agent = await world.account("agent");
    await world.q("update core.accounts set email = $2 where id = $1", [agent.id, address()]);
    for (const role of ["individual", "merchant"]) {
      const who = await world.account(role);
      const to = address();
      await world.q("update core.accounts set email = $2 where id = $1", [who.id, to]);
      const body = (await world.orderBody(agent)) as { sender: object };
      await world.place(agent, randomUUID(), {
        ...body,
        customer_id: who.id,
        sender: { ...body.sender, phone: who.phone },
      });
      const sender = new CaptureEmail();
      await run(sender);
      expect(sender.sent.map((e) => e.to)).toEqual([to]);
    }
  });

  it("CMD-06: a failing sender is tried again after each delay, 8 times in all, then the payload is emptied", async () => {
    await world.place(await customer(address()));
    const sender = new CaptureEmail();
    sender.fail = true;
    const delays = PROVISIONAL.orderEmailTryAfterSeconds;
    expect(await run(sender)).toBe(0);
    // not due yet: not tried
    await run(sender, delays[1]! - 5);
    expect((await rows())[0]).toMatchObject({ attempts: 1, processed_at: null });
    for (let i = 1; i < delays.length - 1; i += 1)
      expect(await run(sender, delays[i]! + 5)).toBe(0);
    expect((await rows())[0]).toMatchObject({ attempts: 7, processed_at: null });
    expect(await run(sender, delays.at(-1)! + 5)).toBe(1);
    expect((await rows())[0]).toMatchObject({ attempts: 8, payload: {} });
  });

  it("RV-21: only the worker login may execute the definer", async () => {
    await expectDbError(
      world.appDb.withWorker((tx) =>
        tx.execute(sql`select core.email_order_payload(null::uuid, null::uuid)`),
      ),
      /permission denied/,
    );
  });
});
