import { describe, expect, it } from "vitest";
import { BACKOFFICE_ROLES } from "@fastgo/domain";
import { createApiClient } from "./api";
import {
  canActOnClaims,
  canAssignAnyone,
  canManageTemplates,
  canProposeFromClaim,
  canReadClaims,
  canReadOrderFile,
  claimFiltersToSearch,
  claimRefusalOf,
  createTicket,
  dueIn,
  fetchQueue,
  maxCredit,
  parseClaimFilters,
  queueQuery,
  reportedWithin48h,
  sendMessage,
  templateBody,
} from "./claims";

const rolesWith = (can: (role: (typeof BACKOFFICE_ROLES)[number]) => boolean) =>
  BACKOFFICE_ROLES.filter(can);

describe("BO-12 DR21 DR22: the rights of the claims screens come from the matrix", () => {
  it("DR21: who reads, who acts, who manages", () => {
    expect(rolesWith(canReadClaims)).toEqual([
      "management",
      "operations",
      "agent",
      "logistics",
      "customer_service",
      "accountant",
      "admin",
    ]);
    const act = ["operations", "agent", "customer_service", "admin"];
    expect(rolesWith(canActOnClaims)).toEqual(act);
    const manage = ["operations", "customer_service", "admin"];
    expect(rolesWith(canAssignAnyone)).toEqual(manage);
    expect(rolesWith(canManageTemplates)).toEqual(manage);
  });
  it("DR22: only customer service proposes a credit note", () => {
    expect(rolesWith(canProposeFromClaim)).toEqual(["customer_service"]);
  });
  it("DR03: who gets a link to the order", () => {
    expect(canReadOrderFile("management")).toBe(false);
    expect(canReadOrderFile("customer_service")).toBe(true);
  });
});

describe("T48 R801: reported within 48 h of the delivery", () => {
  const delivered = "2026-12-20T10:00:00Z";
  it("is null while nothing is delivered", () => {
    expect(reportedWithin48h("2026-12-20T10:00:00Z", null)).toBeNull();
  });
  it("counts the 48th hour as inside", () => {
    expect(reportedWithin48h("2026-12-22T10:00:00Z", delivered)).toBe(true);
    expect(reportedWithin48h("2026-12-22T10:00:00.001Z", delivered)).toBe(false);
  });
  it("never calls a claim opened before the delivery late", () => {
    expect(reportedWithin48h("2026-12-01T10:00:00Z", delivered)).toBe(true);
  });
});

describe("R804: when the answer is due, in Tunis time", () => {
  const now = Date.parse("2026-12-22T09:00:00Z");
  it("is null when nobody waits", () => {
    expect(dueIn(null, now)).toBeNull();
  });
  it("is late from the due instant on", () => {
    expect(dueIn("2026-12-22T09:00:00Z", now)).toEqual({ kind: "late" });
  });
  it("counts minutes, rounded up, then hours", () => {
    expect(dueIn("2026-12-22T09:24:01Z", now)).toEqual({ kind: "minutes", minutes: 25 });
    expect(dueIn("2026-12-22T10:40:00Z", now)).toEqual({ kind: "hours", hours: 1, minutes: 40 });
  });
  it("says tomorrow from the Tunis midnight, then the date", () => {
    expect(dueIn("2026-12-22T23:30:00Z", now)?.kind).toBe("tomorrow");
    expect(dueIn("2026-12-22T22:59:00Z", now)?.kind).toBe("hours");
    expect(dueIn("2026-12-23T23:00:00Z", now)?.kind).toBe("date");
  });
});

describe("T48 R802: the most that can be proposed", () => {
  const invoice = { id: "i", number: "FAC-2026-0000001", creditable_millimes: 80_000 };
  it("is the lower of what is left of the cap and of the invoice", () => {
    expect(maxCredit({ left_millimes: 100_000 }, invoice)).toBe(80_000);
    expect(maxCredit({ left_millimes: 30_000 }, invoice)).toBe(30_000);
  });
});

describe("templates", () => {
  const template = { body_fr: "Bonjour", body_ar: "مرحبا", body_en: null };
  it("gives the customer's language and falls back to French", () => {
    expect(templateBody(template, "ar")).toBe("مرحبا");
    expect(templateBody(template, "en")).toBe("Bonjour");
  });
});

describe("the filters in the address", () => {
  it("keeps the known values only", () => {
    const parsed = parseClaimFilters(
      new URLSearchParams("vue=mine&categorie=contact&priorite=high"),
    );
    expect(parsed).toEqual({ view: "mine", category: "contact", priority: "high" });
    expect(claimFiltersToSearch(parsed)).toBe("vue=mine&categorie=contact&priorite=high");
    expect(queueQuery(parsed)).toEqual({ view: "mine", category: "contact", priority: "high" });
  });
  it("defaults to the open claims", () => {
    const parsed = parseClaimFilters(new URLSearchParams("vue=x&categorie=y&priorite=z"));
    expect(parsed).toEqual({ view: "open", category: null, priority: null });
    expect(claimFiltersToSearch(parsed)).toBe("");
    expect(queueQuery(parsed)).toEqual({ view: "open" });
  });
});

describe("refusals by status, code and reason, never the server's text", () => {
  const body = (code: string, reason?: string) => ({
    error: { code, fields: reason ? [{ name: "x", reason }] : [] },
  });
  it.each([
    [403, body("ACCESS_DENIED"), "forbidden"],
    [404, body("NOT_FOUND"), "notFound"],
    [409, body("KEY_REUSED"), "keyReused"],
    [409, body("STATE_CONFLICT", "busy"), "busy"],
    [409, body("STATE_CONFLICT", "archived"), "archived"],
    [409, body("STATE_CONFLICT", "resolved"), "resolved"],
    [409, body("STATE_CONFLICT", "other"), "stale"],
    [422, body("RULE_REFUSED", "assigneeInvalid"), "assigneeInvalid"],
    [422, body("RULE_REFUSED", "contactCategory"), "contactCategory"],
    [422, body("RULE_REFUSED", "noClientChannel"), "noClientChannel"],
    [422, body("RULE_REFUSED", "orderNotFound"), "orderNotFound"],
    [422, body("RULE_REFUSED", "exceedsInvoice"), "exceedsInvoice"],
    [422, body("RULE_REFUSED", "exceedsClaimCap"), "exceedsClaimCap"],
    [422, body("RULE_REFUSED", "invoiceNotOfOrder"), "invoiceNotOfOrder"],
    [422, body("RULE_REFUSED", "ticketInvalid"), "ticketInvalid"],
    [422, body("RULE_REFUSED", "reasonRequired"), "reasonRequired"],
    [422, body("RULE_REFUSED", "titleTaken"), "titleTaken"],
    [400, body("VALIDATION_FAILED", "required"), "required"],
    [400, body("VALIDATION_FAILED", "categoryInvalid"), "invalid"],
    [500, undefined, null],
  ])("%s %j is %s", (status, answer, refusal) => {
    expect(claimRefusalOf(status, answer)).toBe(refusal);
  });
});

describe("reads and steps", () => {
  const client = (reply: () => Response, seen: Request[] = []) =>
    createApiClient({
      baseUrl: "http://x",
      fetch: async (request) => {
        seen.push(request);
        return reply();
      },
    });
  const json = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });

  it("the queue keeps the counts beside the page", async () => {
    const counts = { open: 2, mine: 1, due_soon: 0, resolved: 3 };
    const answer = await fetchQueue(
      client(() => json(200, { items: [], next_cursor: null, counts })),
      { view: "open" },
    );
    expect(answer).toEqual({ status: "ok", items: [], nextCursor: null, counts });
  });
  it("a cut is unavailable, not a refusal", async () => {
    const down = client(() => {
      throw new TypeError("cut");
    });
    expect(await fetchQueue(down, { view: "open" })).toEqual({ status: "unavailable" });
    expect(await sendMessage(down, "T-2041", { message: "a" }, "k")).toEqual({
      status: "unavailable",
    });
  });
  it("R202: a new claim and a message carry the key", async () => {
    const seen: Request[] = [];
    const ok = client(() => json(201, { ref: "T-2050" }), seen);
    await createTicket(
      ok,
      { order_code: "FG-7K4M-2QXP", category: "delay", message: "m" },
      "key-1",
    );
    await sendMessage(ok, "T-2050", { message: "a", internal: true }, "key-2");
    expect(seen.map((r) => r.headers.get("Idempotency-Key"))).toEqual(["key-1", "key-2"]);
    expect(seen[1]!.url).toBe("http://x/v1/tickets/T-2050/messages");
  });
});
