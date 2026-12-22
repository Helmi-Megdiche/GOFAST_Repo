import { describe, expect, it, vi } from "vitest";
import { BACKOFFICE_ROLES, RIGHTS } from "@fastgo/domain";
import { createApiClient } from "./api";
import {
  MATRIX_COLUMNS,
  approvalState,
  cancelRoleRequest,
  canApprove,
  canManageUsers,
  matrixRows,
  needsApproval,
  parseRoleChangeView,
  parseStatusView,
  parseTab,
  patchOf,
  roleChangeQuery,
  signInAgo,
  tabsFor,
  userRefusalOf,
  usersQuery,
  usersSearch,
} from "./users";

const body = (code: string, name?: string, reason?: string) => ({
  error: { code, fields: reason ? [{ name, reason }] : [] },
});

describe("who sees what (DR33, DR34)", () => {
  it("only the admin manages accounts", () => {
    expect(BACKOFFICE_ROLES.filter(canManageUsers)).toEqual(["admin"]);
  });
  it("only management approves", () => {
    expect(BACKOFFICE_ROLES.filter(canApprove)).toEqual(["management"]);
  });
  it("admin has three tabs, management the last two, the others none", () => {
    expect(tabsFor("admin")).toEqual(["utilisateurs", "demandes", "matrice"]);
    expect(tabsFor("management")).toEqual(["demandes", "matrice"]);
    for (const r of ["operations", "agent", "accountant", "cashier"] as const)
      expect(tabsFor(r)).toEqual([]);
  });
  it("the tab of the address counts only when the role has it", () => {
    expect(parseTab("matrice", "admin")).toBe("matrice");
    expect(parseTab("utilisateurs", "management")).toBe("demandes");
    expect(parseTab(null, "admin")).toBe("utilisateurs");
    expect(parseTab("nope", "admin")).toBe("utilisateurs");
  });
});

describe("views and the address", () => {
  it("users: all by default", () => {
    expect(parseStatusView("invited")).toBe("invited");
    expect(parseStatusView("x")).toBe("all");
    expect(usersQuery("all")).toEqual({});
    expect(usersQuery("disabled")).toEqual({ status: ["disabled"] });
  });
  it("requests: pending by default", () => {
    expect(parseRoleChangeView(null)).toBe("pending");
    expect(parseRoleChangeView("all")).toBe("all");
    expect(roleChangeQuery("pending")).toEqual({ status: ["pending"] });
    expect(roleChangeQuery("all")).toEqual({});
  });
  it("writes only what differs from the defaults", () => {
    expect(usersSearch("utilisateurs", "all", "pending")).toBe("onglet=utilisateurs");
    expect(usersSearch("utilisateurs", "invited", "pending")).toBe(
      "onglet=utilisateurs&statut=invited",
    );
    expect(usersSearch("demandes", "invited", "approved")).toBe(
      "onglet=demandes&demandes=approved",
    );
  });
});

describe("accounting roles (DR34, CC3)", () => {
  it("accountant and management wait for Direction", () => {
    expect(needsApproval("accountant")).toBe(true);
    expect(needsApproval("management")).toBe(true);
    expect(needsApproval("admin")).toBe(false);
    expect(needsApproval("hr")).toBe(false);
  });
});

describe("patchOf", () => {
  const user = { name: "Omar L.", role: "agent" as const };
  it("sends only what changed", () => {
    expect(patchOf(user, "Omar L.", "agent")).toBeNull();
    expect(patchOf(user, " Omar L. ", "agent")).toBeNull();
    expect(patchOf(user, "Omar K.", "agent")).toEqual({ name: "Omar K." });
    expect(patchOf(user, "Omar L.", "logistics")).toEqual({ role: "logistics" });
    expect(patchOf({ name: null, role: "agent" }, "", "agent")).toBeNull();
  });
});

describe("userRefusalOf", () => {
  it.each([
    [422, body("RULE_REFUSED", "email", "emailTaken"), "emailTaken"],
    [409, body("STATE_CONFLICT", "role", "ownAccount"), "ownAccount"],
    [403, body("SAME_ACTOR", "id", "ownAccount"), "ownAccount"],
    [403, body("SAME_ACTOR", "id", "requestedBySelf"), "requestedBySelf"],
    [409, body("STATE_CONFLICT", "active", "lastManagement"), "lastManagement"],
    [409, body("STATE_CONFLICT", "status", "notInvited"), "notInvited"],
    [409, body("STATE_CONFLICT", "status", "notPending"), "notPending"],
    [409, body("STATE_CONFLICT", "status", "lastAdmin"), "lastAdmin"],
    [409, body("KEY_REUSED"), "keyReused"],
    [409, body("STATE_CONFLICT"), "busy"],
    [429, body("TOO_MANY_ATTEMPTS"), "tooMany"],
    [403, body("ACCESS_DENIED"), "forbidden"],
    [404, body("NOT_FOUND"), "notFound"],
    [400, body("VALIDATION_FAILED", "name", "required"), "invalid"],
  ])("%i %j is %s", (status, b, refusal) => {
    expect(userRefusalOf(status, b)).toBe(refusal);
  });
  it("a 5xx is not a refusal", () => {
    expect(userRefusalOf(500, {})).toBeNull();
  });
});

describe("signInAgo (mockup A31)", () => {
  const now = new Date("2026-12-22T10:00:00Z");
  it.each([
    [null, { kind: "never" }],
    ["2026-12-22T09:59:40Z", { kind: "now" }],
    ["2026-12-22T09:55:00Z", { kind: "minutes", count: 5 }],
    ["2026-12-22T09:00:00Z", { kind: "hours", count: 1 }],
    ["2026-12-21T15:00:00Z", { kind: "yesterday" }],
    ["2026-12-20T15:00:00Z", { kind: "date" }],
    // 23:30 UTC is already the 22nd in Tunis.
    ["2026-12-21T23:30:00Z", { kind: "hours", count: 10 }],
  ])("%s", (value, expected) => {
    expect(signInAgo(value, now)).toEqual(expected);
  });
});

describe("approvalState (CC3)", () => {
  const change = { status: "pending" as const, requested_by: "a", user_id: "b" };
  it("management approves another's request for another person", () => {
    expect(approvalState(change, "c")).toBe("approvable");
    expect(approvalState(change, "a")).toBe("requester");
    expect(approvalState(change, "b")).toBe("self");
    expect(approvalState({ ...change, status: "approved" }, "c")).toBe("none");
  });
});

describe("the matrix", () => {
  it("has the 36 rows and 9 columns of the cahier", () => {
    expect(matrixRows()).toEqual(Object.keys(RIGHTS));
    expect(MATRIX_COLUMNS).toEqual([
      "management",
      "operations",
      "agent",
      "logistics",
      "customer_service",
      "accountant",
      "cashier",
      "admin",
      "hr",
    ]);
  });
});

describe("cancelRoleRequest", () => {
  const user = { id: "u1", role: "agent" as const };
  const run = async (pages: Response[]) => {
    const fetch = vi.fn(async (request: Request) =>
      request.method === "PATCH" ? Response.json({ id: "u1" }) : pages.shift()!,
    );
    const answer = await cancelRoleRequest(
      createApiClient({ fetch, baseUrl: "http://x" }),
      user,
      "c1",
    );
    return { answer, patches: fetch.mock.calls.filter(([r]) => r.method === "PATCH").length };
  };
  it("follows the pages to the request, then asks for the role held", async () => {
    const { answer, patches } = await run([
      Response.json({ items: [{ id: "c0" }], next_cursor: "n" }),
      Response.json({ items: [{ id: "c1" }], next_cursor: null }),
    ]);
    expect(answer.status).toBe("ok");
    expect(patches).toBe(1);
  });
  it("sends nothing when the request no longer waits, or when the read fails", async () => {
    const gone = await run([Response.json({ items: [], next_cursor: null })]);
    expect(gone).toEqual({ answer: { status: "refused", refusal: "notPending" }, patches: 0 });
    const failed = await run([new Response("", { status: 500 })]);
    expect(failed).toEqual({ answer: { status: "unavailable" }, patches: 0 });
  });
});
