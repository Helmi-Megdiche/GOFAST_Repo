import { describe, expect, it } from "vitest";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { Report } from "./finding.ts";
import { type StaffClaimsPort, StaffClaimsService } from "./staff-claims.service.ts";

const NOW = new Date(Date.UTC(2026, 11, 10, 9, 0));
const actor: Actor = { userId: "u1", accountId: "u1", role: "operations" };
const queue = (cursor: string) => {
  const port = {
    queue: async () => ({ items: [], counts: { open: 0, mine: 0, due_soon: 0, resolved: 0 } }),
  } as unknown as StaffClaimsPort;
  return new StaffClaimsService({ port, now: () => NOW }).queue(actor, {
    view: "open",
    limit: 2,
    cursor,
  });
};
const cursor = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const AT = "2026-12-10 09:00:00.123456+00";

describe("BO-12 RV-22: the queue cursor is checked strictly", () => {
  it.each([AT, "2026-12-10 10:00:00+01", "infinity"])(
    "takes a key with the time %s",
    async (at) => {
      await expect(queue(cursor({ view: "open", key: [2, at, 7] }))).resolves.toMatchObject({
        next_cursor: null,
      });
    },
  );

  it.each([
    ["not base64 JSON", "%%%"],
    ["null", cursor(null)],
    ["another view", cursor({ view: "resolved", key: [0, AT, 1] })],
    ["a short key", cursor({ view: "open", key: [0, AT] })],
    ["a rank of 3", cursor({ view: "open", key: [3, AT, 1] })],
    ["a rank as text", cursor({ view: "open", key: ["0", AT, 1] })],
    ["a day that does not exist", cursor({ view: "open", key: [0, "2026-02-30 09:00:00+00", 1] })],
    ["a word as the time", cursor({ view: "open", key: [0, "now", 1] })],
    ["an offset of +16", cursor({ view: "open", key: [0, "2026-12-10 09:00:00+16", 1] })],
    ["an offset of -23:59", cursor({ view: "open", key: [0, "2026-12-10 09:00:00-23:59", 1] })],
    ["a number of 0", cursor({ view: "open", key: [0, AT, 0] })],
    ["a number past 2^53", cursor({ view: "open", key: [0, AT, 2 ** 53] })],
  ])("%s is 400 cursor", async (_name, c) => {
    const e = await queue(c).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).fields).toEqual([{ name: "cursor", reason: "invalid" }]);
  });
});

describe("T48 R801: staff opening a claim late", () => {
  const HOUR = 3_600_000;
  const body = {
    order_code: "FG-AAAA-BBBB",
    category: "loss",
    message: "Le colis est introuvable.",
    found_on: "2026-12-01",
  };
  const late = {
    orderedAt: new Date(NOW.getTime() - 30 * 24 * HOUR),
    pickedUpAt: null,
    deliveredAt: null,
    lossValidatedAt: null,
    reportDelayHours: 48,
  };
  const opening = (extra: object) => {
    let report: Report | undefined;
    const port = {
      create: async (_a: Actor, _v: unknown, _at: Date, r?: Report) => (
        (report = r),
        { outcome: "created" as const, ref: "T-1" }
      ),
    } as unknown as StaffClaimsPort;
    const done = new StaffClaimsService({ port, now: () => NOW }).create(actor, {
      ...body,
      ...extra,
    });
    return done.then(() => report!);
  };

  it("T48 R801: the reason, trimmed, takes a late claim; without it reportedLate", async () => {
    expect((await opening({ late_reason: "  Appel " })).judge(late)).toEqual({
      lateReason: "Appel",
    });
    expect((await opening({})).judge.bind(null, late)).toThrowError(
      expect.objectContaining({ fields: [{ name: "found_on", reason: "reportedLate" }] }),
    );
    // In time: the reason is not kept.
    const inTime = { ...late, lossValidatedAt: new Date(NOW.getTime() - HOUR) };
    expect((await opening({ late_reason: "Appel" })).judge(inTime)).toEqual({ lateReason: null });
  });

  it.each([
    [" \n ", "minLength"],
    ["a\u0000", "invalid"],
    ["x".repeat(501), "maxLength"],
  ])("T48 R801: the reason %j is 400 %s", async (late_reason, reason) => {
    await expect(opening({ late_reason })).rejects.toMatchObject({
      fields: [{ name: "late_reason", reason }],
    });
  });
});

describe("T48 R801 BO-12: a claim moved to damage or loss", () => {
  const HOUR = 3_600_000;
  const updating = (body: object) => {
    let sent: { changes: object; report: Parameters<StaffClaimsPort["update"]>[4] } | undefined;
    const port = {
      update: async (...[, , changes, , report]: Parameters<StaffClaimsPort["update"]>) => {
        sent = { changes, report };
        throw new Error("stop");
      },
    } as unknown as StaffClaimsPort;
    const done = new StaffClaimsService({ port, now: () => NOW }).update(actor, "T-1", body);
    return done.catch((e: unknown) => {
      if (!sent) throw e;
      return sent;
    });
  };

  it.each([
    [{ found_on: "2026-12-01" }, [["found_on", "notAllowed"]]],
    [
      { category: "delay", found_time: "10:00", late_reason: "a" },
      [
        ["found_time", "notAllowed"],
        ["late_reason", "notAllowed"],
      ],
    ],
    [{ category: "loss", late_reason: "a" }, [["found_on", "required"]]],
    [{ category: "loss", found_on: "2026-02-30" }, [["found_on", "invalid"]]],
    [
      { category: "loss", found_on: "2026-12-01", late_reason: " " },
      [["late_reason", "minLength"]],
    ],
  ])("T48 R801 BO-12: %j is 400 before the database", async (body, fields) => {
    await expect(updating(body)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: fields.map(([name, reason]) => ({ name, reason })),
    });
  });

  it("T48 R801 BO-12: late is judged against the claim's opening, the future against now", async () => {
    const { report } = (await updating({
      category: "damage",
      found_on: "2026-12-01",
      late_reason: " Appel ",
    })) as { report: (reportedAt: Date) => Report };
    const dates = {
      orderedAt: new Date(NOW.getTime() - 30 * 24 * HOUR),
      pickedUpAt: null,
      deliveredAt: null,
      lossValidatedAt: null,
      reportDelayHours: 48,
    };
    expect(report(NOW).judge(dates)).toEqual({ lateReason: "Appel" });
    // Opened within 48 hours of the finding.
    expect(report(new Date(Date.UTC(2026, 11, 2))).judge(dates)).toEqual({ lateReason: null });
  });

  it("T48 R801 BO-12: with no found_on nothing is judged", async () => {
    expect((await updating({ category: "damage" })) as object).toMatchObject({
      changes: { category: "damage" },
      report: undefined,
    });
  });
});
