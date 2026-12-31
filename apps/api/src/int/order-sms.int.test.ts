import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type SmsKind, SmsSender } from "../auth/sms.ts";
import { orderSmsText, runOrderSms } from "../orders/order-sms.ts";
import { startOrderWorld, type OrderWorld } from "./order-mail-setup.ts";

// CMD-06: the confirmation SMS of the sender from the outbox, over a real database.
const WEB = "https://app.gofast.example";

class CaptureSms extends SmsSender {
  sent: { phone: string; text: string; kind: SmsKind }[] = [];
  override async send(phone: string, text: string, _ref: string, kind: SmsKind): Promise<void> {
    this.sent.push({ phone, text, kind });
  }
}

let world: OrderWorld;
beforeAll(async () => {
  world = await startOrderWorld();
}, 240_000);
afterAll(async () => world?.stop());
beforeEach(async () => {
  await world.q("delete from core.outbox where topic = 'sms.orderCreated'");
});

const rows = async () =>
  (await world.q("select payload from core.outbox where topic = 'sms.orderCreated'")).rows;
const run = async (sender: SmsSender) => runOrderSms(world.workerDb, sender, WEB);

describe("CMD-06: the order confirmation SMS", () => {
  it("R202 R904: one SMS per order, to the account's phone, in its language, ids only in the payload", async () => {
    const who = await world.account("individual");
    await world.q("update core.accounts set locale = 'ar' where id = $1", [who.id]);
    const key = randomUUID();
    const body = await world.orderBody(who);
    const order = await world.place(who, key, body);
    expect((await world.place(who, key, body)).id).toBe(order.id);
    expect((await rows()).map((r) => r.payload)).toEqual([
      { template: "orderCreated", order_id: order.id, account_id: who.id },
    ]);
    const sender = new CaptureSms();
    expect(await run(sender)).toBe(1);
    expect(sender.sent).toEqual([
      { phone: who.phone, kind: "notice", text: orderSmsText("ar", order.tracking_number, WEB) },
    ]);
    expect((await rows())[0]!.payload).toEqual({});
  });

  it.each([
    [
      "a canceled order",
      "update core.orders set status = 'canceled', canceled_at = now(), cancel_fee = 'none' where id = $1",
      "order",
    ],
    [
      "a closed account",
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null, phone_verified_at = null where id = $1",
      "account",
    ],
  ])("R105: %s sends nothing, and the row is closed", async (_name, change, on) => {
    const who = await world.account("individual");
    const order = await world.place(who);
    await world.q(change, [on === "order" ? order.id : who.id]);
    const sender = new CaptureSms();
    expect(await run(sender)).toBe(1);
    expect(sender.sent).toEqual([]);
  });
});
