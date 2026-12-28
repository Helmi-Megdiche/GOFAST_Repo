import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import { runRecipientReturns } from "../dispatch/recipient-returns.ts";
import { MailHeldError } from "../mail/not-sent.ts";
import { type RecurringServices, runRecurringOrders } from "../orders/recurring-orders-job.ts";
import { runStaffInvitationEmails } from "../users/invitation-email.ts";
import { startErrorLog, stopErrorLog } from "./app-errors.ts";

// #32 (WC11): a row that fails inside a job is also an error of the tracker, under the job's name.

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
    expect(titles()).toEqual([]);
    await pass(broken());
    expect(titles()).toEqual(["Error in sms"]);
    expect(written[0]).not.toContain("Fatma");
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
