import { describe, expect, it } from "vitest";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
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
