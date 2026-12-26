import { CLAIM_MESSAGE_MAX_CHARS } from "@fastgo/domain";
import { describe, expect, it } from "vitest";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { type ClaimRow, type ClaimsPort, ClaimsService } from "./claims.service.ts";
import type { Report } from "./finding.ts";

// The clock is given (RV-08): every instant comes from NOW.
const NOW = new Date(Date.UTC(2026, 11, 10, 9, 0));
const CLAIM_REOPEN_WINDOW_MS = 30 * 24 * 3_600_000;
const actor: Actor = { userId: "u1", accountId: "u1", role: "individual" };
// S3: the window starts at the first closing; a row that is closed once has the same first and latest closing time.
const row = (over: Partial<ClaimRow> = {}): ClaimRow => {
  const r: ClaimRow = {
    ref: "T-0001",
    orderCode: "FG-AAAA-BBBB",
    category: "damage",
    status: "open",
    closedAt: null,
    firstClosedAt: null,
    createdAt: new Date(NOW.getTime() - 3_600_000),
    updatedAt: new Date(NOW.getTime() - 3_600_000),
    foundOn: null,
    foundTime: null,
    reopenDays: 30,
    answerHours: 48,
    reportDelayHours: 48,
    ...over,
  };
  return {
    ...r,
    firstClosedAt: over.firstClosedAt !== undefined ? over.firstClosedAt : r.closedAt,
  };
};

/** A port that records every call; nothing is written unless a test says so. */
function fakePort(over: Partial<ClaimsPort> = {}) {
  const calls: string[] = [];
  const port: ClaimsPort = {
    readAccount: async () => (calls.push("readAccount"), { status: "active" }),
    create: async () => (calls.push("create"), { outcome: "created", ref: "T-0001" }),
    list: async () => (calls.push("list"), { rows: [], nextCursor: null }),
    get: async () => (calls.push("get"), { row: row(), messages: [] }),
    reply: async () => (
      calls.push("reply"),
      {
        outcome: "replied",
        message: { id: "m1", author: "client", body: "x", createdAt: NOW, attachments: [] },
      }
    ),
    reopen: async () => (calls.push("reopen"), "reopened"),
    ...over,
  };
  return { port, calls };
}
const service = (port: ClaimsPort) => new ClaimsService({ port, now: () => NOW });
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ApiError);
  const a = e as ApiError;
  return { status: a.status, code: a.code, fields: a.fields };
};
const input = (over: Record<string, string> = {}) => ({
  order_code: "FG-AAAA-BBBB",
  category: "damage",
  message: "Le colis est arrivé abîmé.",
  // R801: a damage states its day; here the day of NOW. Another category states none.
  ...((over.category ?? "damage") === "damage" ? { found_on: "2026-12-10" } : {}),
  ...over,
});

describe("GH-24 B4 RV-22: createTicket refuses what the contract cannot say, before any read or write", () => {
  it.each([
    [
      "a blank message after trimming",
      { message: "   \n " },
      [{ name: "message", reason: "minLength" }],
    ],
    ["a NUL", { message: "a\u0000" }, [{ name: "message", reason: "invalid" }]],
    [
      "one code point over the cap",
      { message: "x".repeat(CLAIM_MESSAGE_MAX_CHARS + 1) },
      [{ name: "message", reason: "maxLength" }],
    ],
    [
      "an unknown category",
      { category: "refund" },
      [{ name: "category", reason: "categoryInvalid" }],
    ],
    [
      "a prototype key as category",
      { category: "toString" },
      [{ name: "category", reason: "categoryInvalid" }],
    ],
    [
      "both at once",
      { category: "x", message: " " },
      [
        { name: "category", reason: "categoryInvalid" },
        { name: "message", reason: "minLength" },
      ],
    ],
  ])("%s: 400 with the field, and the port is never called", async (_name, over, fields) => {
    const { port, calls } = fakePort();
    expect(await refusal(service(port).create(actor, input(over)))).toEqual({
      status: 400,
      code: "VALIDATION_FAILED",
      fields,
    });
    expect(calls).toEqual([]);
  });

  it("the message is stored trimmed, at the API clock; the cap itself passes", async () => {
    let got: unknown;
    const { port } = fakePort({
      create: async (_a, v, at) => ((got = { v, at }), { outcome: "created", ref: "T-0042" }),
    });
    const body = "y".repeat(CLAIM_MESSAGE_MAX_CHARS);
    expect(await service(port).create(actor, input({ message: `  ${body} ` }))).toEqual({
      ref: "T-0042",
    });
    expect(got).toEqual({
      v: { orderCode: "FG-AAAA-BBBB", category: "damage", body, files: [] },
      at: NOW,
    });
  });

  it("RV-19 RV-20: a closed account is 403 before the definer (which checks again under the lock)", async () => {
    const { port, calls } = fakePort({
      readAccount: async () => ({ status: "closed" }),
    });
    expect((await refusal(service(port).create(actor, input()))).status).toBe(403);
    expect(calls).not.toContain("create");
  });

  it("only an unknown or foreign order is 422 orderNotFound", async () => {
    const { port } = fakePort({ create: async () => ({ outcome: "orderNotFound" }) });
    expect(await refusal(service(port).create(actor, input()))).toEqual({
      status: 422,
      code: "RULE_REFUSED",
      fields: [{ name: "order_code", reason: "orderNotFound" }],
    });
  });
});

describe("GH-24 R804: state in the answers, reply and reopen", () => {
  const closedAt = new Date(NOW.getTime() - CLAIM_REOPEN_WINDOW_MS + 60_000);

  it("the list and the detail give the derived state in the contract's words, and reopenable_until only while resolved", async () => {
    const archived = row({
      ref: "T-0002",
      status: "resolved",
      closedAt: new Date(NOW.getTime() - CLAIM_REOPEN_WINDOW_MS),
    });
    const resolved = row({ ref: "T-0003", status: "resolved", closedAt });
    const waiting = row({ ref: "T-0004", status: "to_complete" });
    const { port } = fakePort({
      list: async () => ({ rows: [archived, resolved, waiting], nextCursor: null }),
    });
    expect(
      (await service(port).list(actor, { limit: 20 })).items.map((t) => [t.ref, t.state]),
    ).toEqual([
      ["T-0002", "archived"],
      ["T-0003", "resolved"],
      ["T-0004", "to_complete"],
    ]);
    const detail = (r: ClaimRow) =>
      service(fakePort({ get: async () => ({ row: r, messages: [] }) }).port).get(actor, r.ref);
    expect((await detail(resolved)).reopenable_until).toBe(
      new Date(closedAt.getTime() + CLAIM_REOPEN_WINDOW_MS).toISOString(),
    );
    expect((await detail(archived)).reopenable_until).toBeNull();
    expect((await detail(waiting)).reopenable_until).toBeNull();
  });

  it("an unknown or foreign claim is 404 on read, reply and reopen", async () => {
    const { port } = fakePort({
      get: async () => null,
      reply: async () => ({ outcome: "notFound" }),
      reopen: async () => "notFound",
    });
    const s = service(port);
    expect((await refusal(s.get(actor, "T-0009"))).status).toBe(404);
    expect((await refusal(s.reply(actor, "T-0009", { message: "x" }))).status).toBe(404);
    expect((await refusal(s.reopen(actor, "T-0009"))).status).toBe(404);
  });

  it("a reply to a resolved or archived claim is 409 STATE_CONFLICT status/resolved or archived, like the reopen route", async () => {
    for (const outcome of ["resolved", "archived"] as const) {
      const { port } = fakePort({ reply: async () => ({ outcome }) });
      expect(await refusal(service(port).reply(actor, "T-0001", { message: "x" }))).toEqual({
        status: 409,
        code: "STATE_CONFLICT",
        fields: [{ name: "status", reason: outcome }],
      });
    }
  });

  it("S3: the state and reopenable_until read the FIRST closing time, not the latest (closed day 0 and day 30: archived at day 30)", async () => {
    const day = 24 * 3_600_000;
    const first = new Date(NOW.getTime() - 30 * day);
    const latest = new Date(NOW.getTime() - 1_000);
    const again = row({ status: "resolved", closedAt: latest, firstClosedAt: first });
    const detail = await service(
      fakePort({ get: async () => ({ row: again, messages: [] }) }).port,
    ).get(actor, "T-0001");
    expect([detail.state, detail.reopenable_until]).toEqual(["archived", null]);
    // CONTROL: the same latest close with a first close inside the window is resolved and reopenable until first + 30 d.
    const inside = row({
      status: "resolved",
      closedAt: latest,
      firstClosedAt: new Date(NOW.getTime() - 29 * day),
    });
    const ok = await service(
      fakePort({ get: async () => ({ row: inside, messages: [] }) }).port,
    ).get(actor, "T-0001");
    expect([ok.state, ok.reopenable_until]).toEqual([
      "resolved",
      new Date(NOW.getTime() - 29 * day + CLAIM_REOPEN_WINDOW_MS).toISOString(),
    ]);
  });

  it("a reply checks the message first (400, nothing called)", async () => {
    const { port, calls } = fakePort();
    expect((await refusal(service(port).reply(actor, "T-0001", { message: " " }))).status).toBe(
      400,
    );
    expect(calls).toEqual([]);
  });

  it("reopen: archived is 409 status/archived; reopened and notClosed (replay by state) answer the claim as it is", async () => {
    const { port } = fakePort({ reopen: async () => "archived" });
    expect(await refusal(service(port).reopen(actor, "T-0001"))).toEqual({
      status: 409,
      code: "STATE_CONFLICT",
      fields: [{ name: "status", reason: "archived" }],
    });
    for (const outcome of ["reopened", "notClosed"] as const) {
      const { port: p, calls } = fakePort({ reopen: async () => outcome });
      expect((await service(p).reopen(actor, "T-0001")).state).toBe("open");
      // the overridden reopen is not recorded: the claim is read after it, to answer it as it is now
      expect(calls).toEqual(["readAccount", "get"]);
    }
  });
});

describe("BO-12: internal and awaits_client are the staff's", () => {
  it.each([
    [{ internal: false }, ["internal"]],
    [{ awaits_client: false }, ["awaits_client"]],
    [{ internal: true, awaits_client: true }, ["internal", "awaits_client"]],
  ])("from a customer %j is 400 staffOnly before anything else", async (flags, names) => {
    const { port, calls } = fakePort();
    expect(await refusal(service(port).reply(actor, "T-0001", { message: " ", ...flags }))).toEqual(
      {
        status: 400,
        code: "VALIDATION_FAILED",
        fields: names.map((name) => ({ name, reason: "staffOnly" })),
      },
    );
    expect(calls).toEqual([]);
  });
});

describe("ESP-06 GH-239: the hourly cap of claims per account", () => {
  const limited = (allowed: boolean) => {
    const { port, calls } = fakePort();
    const asked: unknown[] = [];
    const s = new ClaimsService({
      port,
      now: () => NOW,
      createLimit: async (...args) => (asked.push(args), { allowed, retryAfterMs: 90_500 }),
    });
    return { s, calls, asked };
  };

  it("refused when the limit says no: 429 with the wait in whole seconds, nothing written", async () => {
    const { s, calls, asked } = limited(false);
    await expect(s.create(actor, input())).rejects.toMatchObject({
      code: "TOO_MANY_ATTEMPTS",
      retryAfterSeconds: 91,
    });
    expect(calls).not.toContain("create");
    expect(asked).toEqual([[actor, NOW]]);
  });

  it("a 400 is not counted", async () => {
    const { s, asked } = limited(true);
    await refusal(s.create(actor, input({ category: "refund" })));
    expect(asked).toEqual([]);
  });
});

describe("T48 R801: createTicket and the finding", () => {
  const HOUR = 3_600_000;
  const dates = (deliveredHoursAgo: number | null = null) => ({
    orderedAt: new Date(NOW.getTime() - 30 * 24 * HOUR),
    pickedUpAt: null,
    deliveredAt:
      deliveredHoursAgo === null ? null : new Date(NOW.getTime() - deliveredHoursAgo * HOUR),
    lossValidatedAt: null,
    reportDelayHours: 48,
  });

  it.each([
    ["no day", { found_on: undefined }, "found_on", "required"],
    ["a day that does not exist", { found_on: "2026-02-30" }, "found_on", "invalid"],
    ["an hour that is none", { found_time: "25:00" }, "found_time", "invalid"],
    ["a day on a delay", { category: "delay", found_on: "2026-12-10" }, "found_on", "notAllowed"],
    ["an hour on a delay", { category: "delay", found_time: "10:00" }, "found_time", "notAllowed"],
    ["a late reason", { late_reason: "Appel" }, "late_reason", "staffOnly"],
  ])("T48 R801: %s is 400, and the port is never called", async (_name, over, name, reason) => {
    const { port, calls } = fakePort();
    const body = JSON.parse(JSON.stringify(input(over as Record<string, string>)));
    expect(await refusal(service(port).create(actor, body))).toEqual({
      status: 400,
      code: "VALIDATION_FAILED",
      fields: [{ name, reason }],
    });
    expect(calls).toEqual([]);
  });

  it("T48 R801: the port gets the finding and a judgment at the API clock", async () => {
    let got: Report | undefined;
    const { port } = fakePort({
      create: async (_a, _v, _at, report) => ((got = report), { outcome: "created", ref: "T-1" }),
    });
    await service(port).create(actor, input({ found_on: "2026-12-01", found_time: "09:30" }));
    expect(got!.finding).toEqual({ foundOn: "2026-12-01", foundTime: "09:30" });
    expect(got!.judge(dates(48))).toEqual({ lateReason: null });
    expect(() => got!.judge(dates(49))).toThrowError(
      expect.objectContaining({ fields: [{ name: "found_on", reason: "reportedLate" }] }),
    );
    expect(() => got!.judge(null)).toThrowError(
      expect.objectContaining({ fields: [{ name: "order_code", reason: "orderNotFound" }] }),
    );
  });

  it("T48 R801: another category gives no judgment", async () => {
    let got: unknown = "unset";
    const { port } = fakePort({
      create: async (_a, _v, _at, report) => ((got = report), { outcome: "created", ref: "T-1" }),
    });
    await service(port).create(actor, input({ category: "delay" }));
    expect(got).toBeUndefined();
  });
});
