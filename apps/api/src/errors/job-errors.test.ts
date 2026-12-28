import { runCampaigns } from "../campaigns/send.ts";
import { runInvoiceReminders } from "../invoices/invoice-reminders.ts";
import { runTtnOutbox } from "../invoices/ttn/run-ttn.ts";
import { runWebhooks } from "../merchants/webhooks/run-webhooks.ts";
import { runWhatsappPass } from "../notices/run-whatsapp.ts";
import { runProofFileErasure } from "../orders/proof-erasure.ts";
import { runPushOutbox } from "../push/run-push.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import { runRecipientReturns } from "../dispatch/recipient-returns.ts";
import { MailHeldError, NotSentError } from "../mail/not-sent.ts";
import { type RecurringServices, runRecurringOrders } from "../orders/recurring-orders-job.ts";
import { runStaffInvitationEmails } from "../users/invitation-email.ts";
import { startErrorLog, stopErrorLog } from "./app-errors.ts";

// #32: a row that fails inside a job is also an error of the tracker, under the job's name.

let written: string[] = [];
beforeEach(() => {
  written = [];
  startErrorLog("worker", { write: (text) => written.push(text) });
});
afterEach(() => stopErrorLog());

const broken = () => {
  // no place of ours, so that the title says the job
  const error = new Error("Fatma Ben Ali");
  error.stack = "";
  return error;
};
/** Every statement answers the same rows. */
const dbOf = (rows: unknown[]) =>
  ({
    withWorker: (work: (tx: unknown) => unknown) => work({ execute: async () => ({ rows }) }),
  }) as unknown as Db;
const titles = () => written.map((w) => (JSON.parse(w) as { title: string }).title);

describe("#32 the rows of the jobs", () => {
  it("an outbox row", async () => {
    const row = { id: "r1", topic: "t", attempts: 0, payload: {} };
    await runOutboxPass(
      dbOf([row]),
      { topics: ["t"], job: "sms", now: () => new Date(), warn: () => undefined },
      async () => {
        throw broken();
      },
    );
    expect(titles()).toEqual(["Error in sms"]);
  });

  it("an outbox row whose sending fails, but not one held for tomorrow", async () => {
    const row = { id: "r1", topic: "t", attempts: 0, payload: {} };
    const pass = (error: Error) =>
      runOutboxPass(
        dbOf([row]),
        { topics: ["t"], job: "sms", now: () => new Date(), warn: () => undefined },
        async () => () => Promise.reject(error),
      );
    await pass(new MailHeldError());
    await pass(new NotSentError("wrong number")); // nor an address the provider refused
    expect(titles()).toEqual([]);
    await pass(broken());
    expect(titles()).toEqual(["Error in sms"]);
    expect(written[0]).not.toContain("Fatma");
  });

  const TEN = () => new Date("2027-01-15T09:00:00Z"); // 10:00 in Tunis
  /** One row, then the worker stops. */
  const once = () => {
    let asked = 0;
    return () => (asked += 1) > 1;
  };
  const down = { send: () => Promise.reject(broken()) };
  const quiet = () => undefined;
  const text = { subject: "s", body: "b" };

  it.each(["sms", "email"])("a campaign's %s that may have left", async (channel) => {
    const row = {
      ...{ id: "r1", channel, address: "x", locale: "fr", paused_until: "2027-01-01" },
      ...{ sms: { fr: "b" }, email: { fr: text } },
    };
    const deps = { sms: down, mailer: down, webUrl: "https://example.tn" };
    await runCampaigns(dbOf([row]), deps, TEN, quiet, once());
    expect(titles()).toEqual(["Error in campaigns"]);
  });

  it("an invoice reminder that may have left", async () => {
    const row = {
      ...{ id: "r1", channel: "sms", address: "x", locale: "fr", number: "F-1" },
      ...{ due_millimes: "1000", due_on: "2027-01-10", overdue: true },
    };
    const deps = { sms: down, mailer: down, webUrl: "https://example.tn" };
    await runInvoiceReminders(dbOf([row]), deps, TEN, quiet, once());
    expect(titles()).toEqual(["Error in invoice_reminders"]);
  });

  const waiting = {
    ...{ id: "r1", topic: "sms.slot", expired: false },
    payload: { order_id: "o1", start_at: "2027-01-15T09:00:00Z", end_at: "2027-01-15T11:00:00Z" },
    p: { phone: "x", tracking_number: "GF-1", locale: "fr" },
  };

  it("a WhatsApp report that cannot be read", async () => {
    const sender = { state: () => Promise.reject(broken()), send: vi.fn() };
    await runWhatsappPass(dbOf([waiting]), sender, undefined, TEN, quiet, () => true);
    expect(titles()).toEqual(["Error in whatsapp"]);
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("a WhatsApp message that may have left", async () => {
    const sender = { state: async () => "sent" as const, ...down };
    await runWhatsappPass(dbOf([waiting]), sender, undefined, TEN, quiet);
    expect(titles()).toEqual(["Error in whatsapp"]);
  });

  it("a notification of a phone", async () => {
    const row = {
      ...{ id: "r1", topic: "push.arrived", attempts: 1, created_at: "1" },
      payload: { order_id: "o1", subscription_id: "s1", at: TEN().toISOString() },
      p: { kind: "app", endpoint: "e", locale: "fr", status: "arrived", tracking_number: "GF-1" },
    };
    await runPushOutbox(dbOf([row]), { app: down as never }, TEN, quiet);
    expect(titles()).toEqual(["Error in push"]);
  });

  it("a proof file that is not erased", async () => {
    const db = dbOf([{ id: "r1", key: "k", n: 0 }]);
    await runProofFileErasure(db, { delete: () => Promise.reject(broken()) });
    expect(titles()).toEqual(["Error in proof_files"]);
  });

  it("an invoice our own code cannot prepare for TTN", async () => {
    const row = { document_id: "d1", attempts: 1, duplicates: 0, teif: null, payload: {} };
    const opts = { sendFrom: TEN(), sellerTaxId: "x", now: TEN, log: quiet };
    const run = await runTtnOutbox(dbOf([row]), {} as never, {} as never, opts);
    expect(run.claimed).toBe(1);
    expect(titles()).toEqual([expect.stringMatching(/^TypeError/)]);
  });

  it("a webhook whose result cannot be recorded", async () => {
    const row = { id: "r1", webhook_id: "w1", order_id: "o1", attempts: 1, failing: false };
    let calls = 0;
    const claimed = dbOf([row]);
    const db = {
      withWorker: (work: never) =>
        (calls += 1) === 1 ? claimed.withWorker(work) : Promise.reject(broken()),
    } as unknown as Db;
    const sender = { send: async () => ({ ok: true, status: 200 }) };
    await runWebhooks(db, sender as never, Buffer.alloc(32), TEN, quiet);
    expect(titles()).toEqual(["Error in webhooks"]);
  });

  it("a staff invitation that is not sent", async () => {
    const row = {
      id: "r1",
      topic: "t",
      attempts: 0,
      payload: { email: "staff@example.tn", token: "fake", locale: "fr" },
    };
    const sender = { send: vi.fn().mockRejectedValue(broken()) };
    // every row the fake gives is an open invitation
    await runStaffInvitationEmails(
      dbOf([{ ...row, open: true, is_open: true, ok: true }]),
      sender,
      "https://bo.example.tn",
      undefined,
      () => undefined,
    );
    expect(titles()).toEqual(["Error in staff_invitation"]);
  });

  it("a recurring order", async () => {
    const services = {
      repo: { row: () => Promise.reject(broken()) },
    } as unknown as RecurringServices;
    const due = { id: "d1", account_id: "a", user_id: "u", role: "individual" };
    await runRecurringOrders(dbOf([due]), services, undefined, () => undefined);
    expect(titles()).toEqual(["Error in recurring_orders"]);
  });

  it("a parcel that does not go back", async () => {
    let calls = 0;
    const db = {
      withWorker: async (work: (tx: unknown) => unknown) => {
        calls += 1;
        if (calls > 1) throw broken();
        return work({ execute: async () => ({ rows: [{ parcel_id: "p1" }] }) });
      },
    } as unknown as Db;
    await runRecipientReturns(db, undefined, () => undefined);
    expect(titles()).toEqual(["Error in recipient_returns"]);
  });
});
