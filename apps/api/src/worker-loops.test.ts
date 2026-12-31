import { startErrorLog, stopErrorLog } from "./errors/app-errors.ts";
import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "./db/index.ts";
import { CAMPAIGNS_EVERY_MS, CAMPAIGNS_FIRST_MS } from "./campaigns/send.ts";
import {
  DRIVER_APPLICATION_ERASURE_EVERY_MS,
  PROOF_ERASURE_EVERY_MS,
  PROOF_ERASURE_FIRST_MS,
} from "./orders/proof-erasure.ts";
import {
  INVOICE_REMINDERS_EVERY_MS,
  INVOICE_REMINDERS_FIRST_MS,
} from "./invoices/invoice-reminders.ts";
import { startWorkerLoops } from "./worker-loops.ts";

// #139: a worker pass stopped by a database limit leaves one line (job and code); any other failure leaves none,
// because its message could hold a phone.
describe("#139: worker passes and the database limits", () => {
  const passWith = async (
    code: string,
    job: "sms" | "cash" | "offers" | "audit" | "email_code" | "push" = "sms",
  ) => {
    const failing = {
      withWorker: () =>
        Promise.reject(
          new Error("Failed query +21620111001", {
            cause: Object.assign(new Error("x"), { code }),
          }),
        ),
    } as unknown as Db;
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const loops = startWorkerLoops(
      failing,
      {
        sender: { send: vi.fn() } as never,
        mailer: { send: vi.fn() },
        ...(job === "push" ? { push: { web: { send: vi.fn() } } } : {}),
      },
      {
        smsMs: job === "sms" ? 5 : 1_000_000,
        pushMs: job === "push" ? 5 : 1_000_000,
        emailMs: job === "email_code" ? 5 : 1_000_000,
        quotesMs: 1_000_000,
        idempotencyMs: 1_000_000,
        cashMs: job === "cash" ? 5 : 1_000_000,
        positionsMs: 1_000_000,
        offersMs: job === "offers" ? 5 : 1_000_000,
        confirmationsMs: 1_000_000,
        alertsMs: 1_000_000,
        recipientReturnsMs: 600_000,
        liveMs: 1_000_000,
        ttnMs: 1_000_000,
        auditMs: job === "audit" ? 5 : 1_000_000,
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    await loops.stop();
    const lines = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    return lines;
  };

  it.each([["55P03"], ["57014"]])(
    "%s: one line per pass with the job and the code, nothing else",
    async (code) => {
      const lines = await passWith(code);
      expect(lines.length).toBeGreaterThan(0);
      expect(JSON.parse(lines[0]!)).toEqual({ event: "worker_db_limit", job: "sms", code });
      expect(lines.join("\n")).not.toContain("+216");
    },
  );

  it("R304 the cash reconcile is a loop named `cash`: a database limit leaves one line with that job", async () => {
    const lines = await passWith("55P03", "cash");
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.parse(lines[0]!)).toEqual({ event: "worker_db_limit", job: "cash", code: "55P03" });
  });

  it("FE-13 the notifications are a loop named `push`, apart from the SMS", async () => {
    const lines = await passWith("55P03", "push");
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.parse(lines[0]!)).toEqual({ event: "worker_db_limit", job: "push", code: "55P03" });
  });

  it("R805 the sealing of the audit log is a loop named `audit`: a database limit leaves one line with that job", async () => {
    const lines = await passWith("57014", "audit");
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.parse(lines[0]!)).toEqual({
      event: "worker_db_limit",
      job: "audit",
      code: "57014",
    });
  });

  it("T42 R303 the offer timeouts are a loop named `offers`: a database limit leaves one line with that job", async () => {
    const lines = await passWith("57014", "offers");
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.parse(lines[0]!)).toEqual({
      event: "worker_db_limit",
      job: "offers",
      code: "57014",
    });
  });

  it("#213 the e-mail codes are a loop named `email_code`: a database limit leaves one line with that job", async () => {
    const lines = await passWith("55P03", "email_code");
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.parse(lines[0]!)).toEqual({
      event: "worker_db_limit",
      job: "email_code",
      code: "55P03",
    });
  });

  it("another failure (a unique violation) leaves no line", async () => {
    expect(await passWith("23505")).toEqual([]);
  });
});

// #298: the orders a pass of the offers job skipped (one savepoint each) leave one line with the job and the count.
describe("#298 R303: the offers pass logs the orders it skipped", () => {
  const passReturning = async (counts: Record<string, number>) => {
    const db = {
      withWorker: (fn: (tx: unknown) => unknown) =>
        fn({ execute: () => Promise.resolve({ rows: [{ r: counts }] }) }),
    } as unknown as Db;
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const loops = startWorkerLoops(
      db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() } },
      {
        smsMs: 1_000_000,
        emailMs: 1_000_000,
        quotesMs: 1_000_000,
        idempotencyMs: 1_000_000,
        cashMs: 1_000_000,
        positionsMs: 1_000_000,
        offersMs: 5,
        confirmationsMs: 1_000_000,
        alertsMs: 1_000_000,
        recipientReturnsMs: 600_000,
        liveMs: 1_000_000,
        ttnMs: 1_000_000,
        auditMs: 1_000_000,
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    await loops.stop();
    const lines = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    return lines;
  };

  it("T42 R303: skipped > 0 leaves worker_rows_skipped with the job and the count, nothing else", async () => {
    const lines = await passReturning({ expired: 1, reoffered: 0, alerts: 0, skipped: 2 });
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.parse(lines[0]!)).toEqual({
      event: "worker_rows_skipped",
      job: "offers",
      count: 2,
    });
  });

  it("T42 R303: skipped = 0 leaves no line", async () => {
    expect(await passReturning({ expired: 1, reoffered: 1, alerts: 1, skipped: 0 })).toEqual([]);
  });
});

// BOR4 (R210): the same line for the confirmation alerts.
describe("R210: the confirmations loop", () => {
  it("T40 R210: a skipped order leaves worker_rows_skipped with the job `confirmations`", async () => {
    const db = {
      withWorker: (fn: (tx: unknown) => unknown) =>
        fn({ execute: () => Promise.resolve({ rows: [{ r: { alerts: 1, skipped: 3 } }] }) }),
    } as unknown as Db;
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const loops = startWorkerLoops(
      db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() } },
      {
        smsMs: 1_000_000,
        emailMs: 1_000_000,
        quotesMs: 1_000_000,
        idempotencyMs: 1_000_000,
        cashMs: 1_000_000,
        positionsMs: 1_000_000,
        offersMs: 1_000_000,
        confirmationsMs: 5,
        alertsMs: 1_000_000,
        recipientReturnsMs: 600_000,
        liveMs: 1_000_000,
        ttnMs: 1_000_000,
        auditMs: 1_000_000,
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    await loops.stop();
    const lines = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(JSON.parse(lines[0]!)).toEqual({
      event: "worker_rows_skipped",
      job: "confirmations",
      count: 3,
    });
  });
});

// RA7: the same line for the alerts of staff.
describe("RA7 BO-01: the alerts loop", () => {
  it("RA7 BO-01: a skipped mission leaves worker_rows_skipped with the job `alerts`", async () => {
    const db = {
      withWorker: (fn: (tx: unknown) => unknown) =>
        fn({
          execute: () => Promise.resolve({ rows: [{ r: { alerts: 1, closed: 0, skipped: 3 } }] }),
        }),
    } as unknown as Db;
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const loops = startWorkerLoops(
      db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() } },
      {
        smsMs: 1_000_000,
        emailMs: 1_000_000,
        quotesMs: 1_000_000,
        idempotencyMs: 1_000_000,
        cashMs: 1_000_000,
        positionsMs: 1_000_000,
        offersMs: 1_000_000,
        confirmationsMs: 1_000_000,
        alertsMs: 5,
        recipientReturnsMs: 600_000,
        liveMs: 1_000_000,
        ttnMs: 1_000_000,
        auditMs: 1_000_000,
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    await loops.stop();
    const lines = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    expect(JSON.parse(lines[0]!)).toEqual({
      event: "worker_rows_skipped",
      job: "alerts",
      // the pass makes four calls (run_staff_alerts, run_weight_price_alerts, run_claim_answer_alerts, run_vehicle_paper_alerts):
      // their counts are summed
      count: 12,
    });
  });
});

// LIVE1: the live outbox loop runs only when a Redis is given.
describe("LIVE1: the live loop of the worker", () => {
  const run = async (redis?: { publish: ReturnType<typeof vi.fn> }) => {
    const withWorker = vi.fn((fn: (tx: unknown) => unknown) =>
      fn({
        execute: () =>
          Promise.resolve({
            rows: [{ id: "i", created_at: new Date(), payload: { name: "a.b" } }],
          }),
      }),
    );
    const loops = startWorkerLoops(
      { withWorker } as unknown as Db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() }, redis: redis as never },
      {
        smsMs: 1_000_000,
        emailMs: 1_000_000,
        quotesMs: 1_000_000,
        idempotencyMs: 1_000_000,
        cashMs: 1_000_000,
        positionsMs: 1_000_000,
        offersMs: 1_000_000,
        confirmationsMs: 1_000_000,
        alertsMs: 1_000_000,
        recipientReturnsMs: 600_000,
        liveMs: 5,
        ttnMs: 1_000_000,
        auditMs: 1_000_000,
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    await loops.stop();
    return withWorker.mock.calls.length;
  };
  it("LIVE1 with a Redis the loop publishes; without one it does not run", async () => {
    const publish = vi.fn().mockResolvedValue(1);
    expect(await run({ publish })).toBeGreaterThan(0);
    expect(publish).toHaveBeenCalled();
    expect(await run(undefined)).toBe(0);
  });
});

// CLX8 (D9): the erasure of the old proof images runs a few minutes after start, then daily, and only with a file store.
describe("CLX8 D9: the proof_files loop of the worker", () => {
  const start = (files?: { delete: () => Promise<void> }) => {
    const statements: string[] = [];
    const withWorker = vi.fn((fn: (tx: unknown) => unknown) =>
      fn({
        execute: (query: unknown) => {
          const text = JSON.stringify(query);
          statements.push(text);
          return Promise.resolve({ rows: text.includes("expire_proof_files") ? [{ n: 0 }] : [] });
        },
      }),
    );
    const erasure = () => statements.filter((s) => s.includes("expire_proof_files")).length;
    const never = 2 ** 30;
    const loops = startWorkerLoops(
      { withWorker } as unknown as Db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() }, files },
      {
        smsMs: never,
        emailMs: never,
        quotesMs: never,
        idempotencyMs: never,
        cashMs: never,
        positionsMs: never,
        offersMs: never,
        confirmationsMs: never,
        alertsMs: never,
        recipientReturnsMs: never,
        liveMs: never,
        ttnMs: never,
        auditMs: never,
      },
    );
    return { loops, erasure, statements };
  };

  it("SEC8 FE-05: the driver applications never sent are looked for every 15 minutes; none without a file store", async () => {
    vi.useFakeTimers();
    try {
      const withStore = start({ delete: () => Promise.resolve() });
      const without = start();
      const looked = (statements: string[]) =>
        statements.filter((s) => s.includes("expire_driver_applications")).length;
      // The daily pass, 5 minutes after the start, looks once too.
      await vi.advanceTimersByTimeAsync(PROOF_ERASURE_FIRST_MS);
      const first = looked(withStore.statements);
      await vi.advanceTimersByTimeAsync(
        4 * DRIVER_APPLICATION_ERASURE_EVERY_MS - PROOF_ERASURE_FIRST_MS,
      );
      expect(DRIVER_APPLICATION_ERASURE_EVERY_MS).toBe(15 * 60_000);
      expect(looked(withStore.statements) - first).toBe(4);
      expect(withStore.erasure()).toBe(1);
      expect(looked(without.statements)).toBe(0);
      await withStore.loops.stop();
      await without.loops.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("CLX8 D9: a first pass after the first delay, then one a day; none without a file store", async () => {
    vi.useFakeTimers();
    try {
      const withStore = start({ delete: () => Promise.resolve() });
      const without = start();
      await vi.advanceTimersByTimeAsync(PROOF_ERASURE_FIRST_MS - 1);
      expect(withStore.erasure()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(withStore.erasure()).toBe(1);
      await vi.advanceTimersByTimeAsync(PROOF_ERASURE_EVERY_MS);
      expect(withStore.erasure()).toBe(2);
      expect(without.erasure()).toBe(0);
      await withStore.loops.stop();
      await without.loops.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("CLX8 D9: stop() clears the first timer", async () => {
    vi.useFakeTimers();
    try {
      const { loops, erasure } = start({ delete: () => Promise.resolve() });
      await loops.stop();
      await vi.advanceTimersByTimeAsync(PROOF_ERASURE_EVERY_MS * 2);
      expect(erasure()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("D9: the personal data the `positions` loop deletes", () => {
  it("ESP-07: the driver positions, the recipient's position and the chat messages, each even when another fails", async () => {
    const statements: string[] = [];
    const db = {
      withWorker: (work: (tx: unknown) => Promise<unknown>) =>
        work({
          execute: (query: unknown) => {
            statements.push(JSON.stringify(query));
            return Promise.reject(new Error("one job fails"));
          },
        }),
    } as unknown as Db;
    const never = 1_000_000;
    const loops = startWorkerLoops(
      db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() } },
      {
        smsMs: never,
        emailMs: never,
        quotesMs: never,
        idempotencyMs: never,
        cashMs: never,
        positionsMs: 5,
        offersMs: never,
        confirmationsMs: never,
        alertsMs: never,
        recipientReturnsMs: never,
        liveMs: never,
        ttnMs: never,
        auditMs: never,
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    await loops.stop();
    expect(statements.join("\n")).toContain("purge_delivery_messages");
    expect(new Set(statements).size).toBeGreaterThanOrEqual(3);
  });
});

describe("#497: the figure of the public uploads", () => {
  const GiB = 1024 ** 3;
  it("#497: the first pass comes early, warns for the areas at 80 % of their ceiling and hands the figure to the health server", async () => {
    // pg gives a bigint as a string.
    const rows = [
      { o_area: "driverApplications", o_files: "4", o_bytes: String(8 * GiB) },
      { o_area: "claimUploads", o_files: "3", o_bytes: String(4 * GiB - 1) },
      { o_area: "contact", o_files: "0", o_bytes: "0" },
    ];
    const db = {
      withWorker: (work: (tx: unknown) => Promise<unknown>) =>
        work({ execute: () => Promise.resolve({ rows }) }),
    } as unknown as Db;
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const figures: unknown[] = [];
    const never = 1_000_000;
    const loops = startWorkerLoops(
      db,
      {
        sender: { send: vi.fn() } as never,
        mailer: { send: vi.fn() },
        publicUploads: (f) => figures.push(f),
      },
      {
        smsMs: never,
        emailMs: never,
        quotesMs: never,
        idempotencyMs: never,
        cashMs: never,
        positionsMs: never,
        offersMs: never,
        confirmationsMs: never,
        alertsMs: never,
        recipientReturnsMs: never,
        liveMs: never,
        ttnMs: never,
        auditMs: never,
        uploadsMs: never,
        uploadsFirstMs: 5,
      },
    );
    await new Promise((r) => setTimeout(r, 40));
    await loops.stop();
    const lines = warn.mock.calls.map((c) => JSON.parse(String(c[0])) as unknown);
    warn.mockRestore();
    expect(figures).toEqual([
      {
        read_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        areas: {
          driverApplications: { files: 4, bytes: 8 * GiB, ceiling: 10 * GiB },
          claimUploads: { files: 3, bytes: 4 * GiB - 1, ceiling: 5 * GiB },
          contact: { files: 0, bytes: 0, ceiling: GiB },
        },
      },
    ]);
    expect(lines).toEqual([
      {
        event: "public_uploads_high",
        area: "driverApplications",
        files: 4,
        bytes: 8 * GiB,
        ceiling: 10 * GiB,
      },
    ]);
  });
});

// FIN-07: the invoice reminders run a few minutes after the start, then every 15 minutes, and only with the web address.
describe("FIN-07: the invoice_reminders loop of the worker", () => {
  const start = (publicWebUrl?: string) => {
    let queued = 0;
    const withWorker = (fn: (tx: unknown) => unknown) =>
      fn({
        execute: (query: unknown) => {
          if (JSON.stringify(query).includes("invoice_reminders_queue")) queued += 1;
          return Promise.resolve({ rows: [] });
        },
      });
    const never = 2 ** 30;
    const loops = startWorkerLoops(
      { withWorker } as unknown as Db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() }, publicWebUrl },
      {
        smsMs: never,
        emailMs: never,
        quotesMs: never,
        idempotencyMs: never,
        cashMs: never,
        positionsMs: never,
        offersMs: never,
        confirmationsMs: never,
        alertsMs: never,
        recipientReturnsMs: never,
        liveMs: never,
        ttnMs: never,
        auditMs: never,
        uploadsMs: never,
        uploadsFirstMs: never,
      },
    );
    return { loops, queued: () => queued };
  };

  it("FIN-07: a first pass after 2 minutes, then every 15; none without the web address", async () => {
    vi.useFakeTimers();
    // 10:00 in Tunis, inside the sending hours
    vi.setSystemTime(new Date("2027-01-10T09:00:00Z"));
    try {
      const withUrl = start("https://gofast.example");
      const without = start();
      await vi.advanceTimersByTimeAsync(INVOICE_REMINDERS_FIRST_MS - 1);
      expect(withUrl.queued()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(withUrl.queued()).toBe(1);
      await vi.advanceTimersByTimeAsync(INVOICE_REMINDERS_EVERY_MS);
      expect(withUrl.queued()).toBe(2);
      expect(without.queued()).toBe(0);
      await withUrl.loops.stop();
      await without.loops.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// BO-18: the campaigns run a few minutes after the start, then every 5 minutes, and only with the web address.
describe("BO-18: the campaigns loop of the worker", () => {
  const start = (publicWebUrl?: string) => {
    let queued = 0;
    const withWorker = (fn: (tx: unknown) => unknown) =>
      fn({
        execute: (query: unknown) => {
          if (JSON.stringify(query).includes("campaigns_prepare")) queued += 1;
          return Promise.resolve({ rows: [] });
        },
      });
    const never = 2 ** 30;
    const loops = startWorkerLoops(
      { withWorker } as unknown as Db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() }, publicWebUrl },
      {
        smsMs: never,
        emailMs: never,
        quotesMs: never,
        idempotencyMs: never,
        cashMs: never,
        positionsMs: never,
        offersMs: never,
        confirmationsMs: never,
        alertsMs: never,
        recipientReturnsMs: never,
        liveMs: never,
        ttnMs: never,
        auditMs: never,
        uploadsMs: never,
        uploadsFirstMs: never,
      },
    );
    return { loops, queued: () => queued };
  };

  it("BO-18: a first pass after 2 minutes, then every 5; none without the web address", async () => {
    vi.useFakeTimers();
    // 10:00 in Tunis, inside the sending hours
    vi.setSystemTime(new Date("2027-01-10T09:00:00Z"));
    try {
      const withUrl = start("https://gofast.example");
      const without = start();
      await vi.advanceTimersByTimeAsync(CAMPAIGNS_FIRST_MS - 1);
      expect(withUrl.queued()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(withUrl.queued()).toBe(1);
      await vi.advanceTimersByTimeAsync(CAMPAIGNS_EVERY_MS);
      expect(withUrl.queued()).toBe(2);
      expect(without.queued()).toBe(0);
      await withUrl.loops.stop();
      await vi.advanceTimersByTimeAsync(CAMPAIGNS_EVERY_MS);
      expect(withUrl.queued()).toBe(2);
      await without.loops.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// WC8 (#32): every finished pass is reported by its job name, for the metrics. Nothing of an error goes with it.
describe("WC8: the loops report their passes", () => {
  const every = {
    smsMs: 5,
    emailMs: 1_000_000,
    quotesMs: 1_000_000,
    idempotencyMs: 1_000_000,
    cashMs: 1_000_000,
    positionsMs: 1_000_000,
    offersMs: 1_000_000,
    confirmationsMs: 1_000_000,
    alertsMs: 1_000_000,
    recipientReturnsMs: 600_000,
    liveMs: 1_000_000,
    ttnMs: 1_000_000,
    auditMs: 1_000_000,
  };
  const start = (
    withWorker: () => Promise<unknown>,
    onPass: (job: string, ok: boolean) => void,
    whatsapp?: boolean,
  ) =>
    startWorkerLoops(
      { withWorker } as unknown as Db,
      {
        sender: { send: vi.fn() } as never,
        mailer: { send: vi.fn() },
        onPass,
        ...(whatsapp ? { whatsapp: { send: vi.fn() } as never } : {}),
      },
      every,
    );
  const empty = () => Promise.resolve([]);

  it("a failing pass, then a succeeding one", async () => {
    let down = true;
    const onPass = vi.fn();
    const loops = start(() => (down ? Promise.reject(new Error("+21620000000")) : empty()), onPass);
    await vi.waitFor(() => expect(onPass).toHaveBeenCalledWith("sms", false));
    down = false;
    await vi.waitFor(() => expect(onPass).toHaveBeenCalledWith("sms", true));
    await loops.stop();
    expect(JSON.stringify(onPass.mock.calls)).not.toContain("+216");
  });

  it("an onPass that throws does not break the loop", async () => {
    const onPass = vi.fn(() => {
      throw new Error("boom");
    });
    const loops = start(empty, onPass);
    await vi.waitFor(() => expect(onPass.mock.calls.length).toBeGreaterThan(2));
    await expect(loops.stop()).resolves.toBeUndefined();
  });

  it("tells when a pass begins, before it ends; a hung pass is never told as ended", async () => {
    const onStart = vi.fn();
    const onPass = vi.fn();
    const loops = startWorkerLoops(
      { withWorker: () => new Promise(() => undefined) } as unknown as Db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() }, onStart, onPass },
      every,
    );
    await vi.waitFor(() => expect(onStart).toHaveBeenCalledWith("sms"));
    expect(onPass).not.toHaveBeenCalled();
    expect(onStart.mock.calls.filter(([job]) => job === "sms")).toHaveLength(1);
    void loops.stop();
  });

  it("an onStart that throws does not stop the pass", async () => {
    const onPass = vi.fn();
    const onStart = () => {
      throw new Error("boom");
    };
    const loops = startWorkerLoops(
      { withWorker: empty } as unknown as Db,
      { sender: { send: vi.fn() } as never, mailer: { send: vi.fn() }, onStart, onPass },
      every,
    );
    await vi.waitFor(() => expect(onPass).toHaveBeenCalledWith("sms", true));
    await loops.stop();
  });

  // #32: a failed pass is also an error of the tracker; a busy database is not.
  it.each([
    ["57014", ["Error 57014 in sms"]],
    [undefined, ["Error in sms"]],
    ["55P03", []],
    ["40P01", []],
  ])("a pass that fails with %s writes %j", async (code, titles) => {
    const written: string[] = [];
    startErrorLog("worker", { write: (text) => written.push(text) });
    const error = Object.assign(new Error("+21620000000"), { code });
    error.stack = "";
    const onPass = vi.fn();
    const loops = start(() => Promise.reject(error), onPass);
    await vi.waitFor(() => expect(onPass).toHaveBeenCalledWith("sms", false));
    await loops.stop();
    stopErrorLog();
    const sms = written
      .map((w) => (JSON.parse(w) as { title: string }).title)
      .filter((t) => t.endsWith(" sms"));
    expect(sms).toEqual(titles);
    expect(written.join("")).not.toContain("+216");
  });

  it("whatsapp is a job of its own: its failure does not make `notices` fail", async () => {
    const onPass = vi.fn();
    const loops = start(() => Promise.reject(new Error("down")), onPass, true);
    await vi.waitFor(() => expect(onPass).toHaveBeenCalledWith("whatsapp", false));
    await loops.stop();
  });
});
