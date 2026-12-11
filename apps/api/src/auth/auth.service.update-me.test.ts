import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ApiError } from "../http/errors.ts";
import { AuthService } from "./auth.service.ts";

const actor = { userId: "00000000-0000-4000-8000-000000000001", kind: "customer" } as never;

// A db that records the UPDATE and stops there (the read after it is not under test).
function service() {
  const seen: { text: string; params: unknown[] }[] = [];
  const db = {
    withActor: (_a: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        execute: (q: SQL) => {
          const { sql, params } = new PgDialect().sqlToQuery(q);
          seen.push({ text: sql, params });
          throw new Error("stop after the update");
        },
      }),
  };
  return { svc: new AuthService({ db } as never), seen };
}

describe("AuthService.updateMe name (GH-161 N2)", () => {
  it.each(["   ", "\t\n ", ""])(
    "refuses a blank name %j before touching the database",
    async (name) => {
      const { svc, seen } = service();
      const err = await svc.updateMe(actor, { name }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).code).toBe("VALIDATION_FAILED");
      expect((err as ApiError).fields).toEqual([{ name: "name", reason: "required" }]);
      expect(seen).toHaveLength(0);
    },
  );

  it("saves the name without its surrounding spaces", async () => {
    const { svc, seen } = service();
    await svc.updateMe(actor, { name: "  Sami Ben Ali \n" }).catch(() => undefined);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.params).toContain("Sami Ben Ali");
    expect(seen[0]?.params).not.toContain("  Sami Ben Ali \n");
  });
});
