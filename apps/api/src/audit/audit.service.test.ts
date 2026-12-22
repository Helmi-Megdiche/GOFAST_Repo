import { describe, expect, it, vi } from "vitest";
import type { Actor } from "../http/session.ts";
import {
  AuditService,
  type AuditCheck,
  type AuditListIn,
  type AuditPort,
} from "./audit.service.ts";

const actor: Actor = { userId: "u", accountId: "u", role: "admin" };
const CHECK: AuditCheck = {
  events: 3,
  sealed: 2,
  waiting: 1,
  altered: 0,
  missing: 0,
  brokenLinks: 0,
  firstProblem: null,
  head: { link: 2, fingerprint: "f".repeat(64) },
  checkedAt: "2026-12-22T10:00:00.000Z",
};
const make = (over: Partial<AuditPort> = {}) => {
  const port: AuditPort = {
    list: vi.fn(async () => ({ items: [], next_cursor: null })),
    check: vi.fn(async () => CHECK),
    filters: vi.fn(async () => ({ actors: [], actions: [], entities: [] })),
    ...over,
  };
  return { port, service: new AuditService({ port }) };
};

describe("DR35 R805 the audit service", () => {
  it.each<[Partial<AuditListIn>, string]>([
    [{ action: "a\0" }, "action"],
    [{ entity: "\0" }, "entity"],
    [{ entity: "order", entityId: "\0" }, "entity_id"],
    [{ entityId: "1" }, "entity_id"],
    [{ from: "0000-01-01" }, "from"],
    [{ to: "2026-02-30" }, "to"],
    [{ from: "2026-03-10", to: "2026-03-09" }, "to"],
  ])("R805: %j is refused on `%s` before any read", async (q, field) => {
    const { port, service } = make();
    await expect(service.list(actor, { limit: 20, ...q })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: field, reason: "invalid" }],
    });
    expect(port.list).not.toHaveBeenCalled();
  });

  it("R805: one day is a period; a bad cursor is refused on `cursor`", async () => {
    const { service } = make();
    await expect(
      service.list(actor, { limit: 20, from: "2026-03-10", to: "2026-03-10" }),
    ).resolves.toEqual({ items: [], next_cursor: null });
    const bad = make({ list: async () => "badCursor" });
    await expect(bad.service.list(actor, { limit: 20, cursor: "x" })).rejects.toMatchObject({
      fields: [{ name: "cursor", reason: "invalid" }],
    });
  });

  it.each(["altered", "missing", "brokenLinks"] as const)(
    "T49 R805: `%s` above zero makes the log broken",
    async (count) => {
      const { service } = make({ check: async () => ({ ...CHECK, [count]: 1 }) });
      expect((await service.integrity(actor)).status).toBe("broken");
    },
  );

  it("T49 R805: entries not linked yet do not make it broken", async () => {
    expect(await make().service.integrity(actor)).toEqual({
      status: "intact",
      events: 3,
      sealed: 2,
      waiting: 1,
      altered: 0,
      missing: 0,
      broken_links: 0,
      first_problem: null,
      head: CHECK.head,
      checked_at: CHECK.checkedAt,
    });
  });
});

describe("DR35 ADM7 the choices of the filters", () => {
  it.each<[string, string, string, string]>([
    ["0000-01-01", "2026-03-10", "from", "invalid"],
    ["2026-03-10", "2026-02-30", "to", "invalid"],
    ["2026-03-10", "2026-03-09", "to", "invalid"],
    ["2026-01-01", "2027-01-02", "to", "tooLong"],
  ])("DR35: %s to %s is refused on `%s` (%s) before any read", async (from, to, name, reason) => {
    const { port, service } = make();
    await expect(service.filters(actor, { from, to })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name, reason }],
    });
    expect(port.filters).not.toHaveBeenCalled();
  });

  it.each([
    ["2026-03-10", "2026-03-10"],
    ["2026-01-01", "2027-01-01"],
  ])("DR35: %s to %s (at most 366 days) is read", async (from, to) => {
    const { port, service } = make();
    await expect(service.filters(actor, { from, to })).resolves.toEqual({
      actors: [],
      actions: [],
      entities: [],
    });
    expect(port.filters).toHaveBeenCalledWith(actor, { from, to });
  });
});
