import { describe, expect, it } from "vitest";
import type { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import {
  CompaniesService,
  type CompaniesPort,
  type CompanyListQuery,
} from "./companies.service.ts";

// MER9 RV-22: what the input alone decides is answered by the service, before the port (the database) is called.

const agent: Actor = { userId: "u1", accountId: "u1", role: "agent" };

function setup(page: "ok" | "badCursor" = "ok") {
  const seen: CompanyListQuery[] = [];
  const port: CompaniesPort = {
    async list(_actor, q) {
      seen.push(q);
      return page === "ok" ? { items: [], next_cursor: null } : "badCursor";
    },
    async get() {
      return null;
    },
    async setIdentity() {
      throw new Error("not used");
    },
  };
  return { svc: new CompaniesService({ port, admins: { isMoneyAdmin: async () => true } }), seen };
}

describe("BO-10 listCompanies", () => {
  it("BO-10 DR12: q is trimmed, becomes a contains pattern (name) and a prefix pattern (tax number)", async () => {
    const { svc, seen } = setup();
    await svc.list(agent, { q: "  Carthage ", limit: 20 });
    expect(seen[0]!.search).toEqual({ name: "%Carthage%", taxNumber: "Carthage%" });
  });

  it("BO-10 DR12: the LIKE characters % _ \\ are only themselves", async () => {
    const { svc, seen } = setup();
    await svc.list(agent, { q: "a%b_c\\d", limit: 20 });
    expect(seen[0]!.search).toEqual({ name: "%a\\%b\\_c\\\\d%", taxNumber: "a\\%b\\_c\\\\d%" });
  });

  it("BO-10 DR12: a blank q is no filter", async () => {
    const { svc, seen } = setup();
    await svc.list(agent, { q: "   ", limit: 20 });
    await svc.list(agent, { limit: 20 });
    expect(seen.map((s) => s.search)).toEqual([undefined, undefined]);
  });

  it("BO-10 DR12: NUL in q is 400 invalid and the database is not called", async () => {
    const { svc, seen } = setup();
    await expect(svc.list(agent, { q: "a\0b", limit: 20 })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "q", reason: "invalid" }],
    } satisfies Partial<ApiError>);
    expect(seen).toEqual([]);
  });

  it("BO-10 DR12: a bad cursor is 400 invalid; an unknown company is 404", async () => {
    const { svc } = setup("badCursor");
    await expect(svc.list(agent, { cursor: "x", limit: 20 })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      fields: [{ name: "cursor", reason: "invalid" }],
    });
    await expect(svc.get(agent, "c1")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
