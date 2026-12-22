import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/index.ts";
import { AUDIT_SEAL_MAX_BATCHES, runAuditSeal } from "./seal.ts";

/** A database whose sealer answers `heads` one batch after the other, then nothing. */
const fake = (heads: ({ seq: string; chain: string } | Error)[]) => {
  let calls = 0;
  const db = {
    withWorker: (work: (tx: unknown) => Promise<unknown>) =>
      work({
        execute: async () => {
          const next = heads[calls++];
          if (next instanceof Error) throw next;
          return { rows: next ? [next] : [] };
        },
      }),
  } as unknown as Db;
  return { db, calls: () => calls };
};
const lines = () => {
  const log = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  return () => log.mock.calls.map((c) => JSON.parse(String(c[0])) as unknown);
};
afterEach(() => vi.restoreAllMocks());

describe("R805 the sealing pass", () => {
  it("T49 R805: batches until nothing is left, then one line with the last head only", async () => {
    const logged = lines();
    const f = fake([
      { seq: "1000", chain: "a" },
      { seq: "1003", chain: "b" },
    ]);
    await runAuditSeal(f.db);
    expect(f.calls()).toBe(3);
    expect(logged()).toEqual([{ event: "audit_sealed", seq: 1003, head: "b" }]);
  });

  it("T49 R805: nothing to link, no line", async () => {
    const logged = lines();
    await runAuditSeal(fake([]).db);
    expect(logged()).toEqual([]);
  });

  it("T49 R805: a pass is bounded", async () => {
    lines();
    const f = fake(
      Array.from({ length: AUDIT_SEAL_MAX_BATCHES + 5 }, (_, i) => ({
        seq: String(i + 1),
        chain: "c",
      })),
    );
    await runAuditSeal(f.db);
    expect(f.calls()).toBe(AUDIT_SEAL_MAX_BATCHES);
  });

  it("T49 R805: a batch that fails still leaves the head linked before it, and the error goes on", async () => {
    const logged = lines();
    await expect(
      runAuditSeal(fake([{ seq: "1", chain: "a" }, new Error("down")]).db),
    ).rejects.toThrow("down");
    expect(logged()).toEqual([{ event: "audit_sealed", seq: 1, head: "a" }]);
  });
});
