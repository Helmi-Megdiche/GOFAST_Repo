import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  alertFamily,
  alertsQuery,
  alertsSearch,
  fetchAlerts,
  groupByDay,
  parseAlertFilters,
  updateAlert,
  type StaffAlert,
} from "./alerts";
import { ALERT_KINDS } from "./live";

const ID = "7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e09";
const alert = (over: Partial<StaffAlert> = {}): StaffAlert => ({
  id: ID,
  kind: "proofFar",
  rule: "R403",
  recipient_role: "agent",
  driver: null,
  order_id: null,
  tracking_number: null,
  created_at: "2026-12-18T10:00:00Z",
  state: "open",
  handled_at: null,
  handled_by: null,
  ...over,
});
const parse = (search: string) => parseAlertFilters(new URLSearchParams(search));
const clientOf = (status: number, body: unknown, seen: Request[] = []) =>
  createApiClient({
    baseUrl: "http://bo.test",
    fetch: async (request) => {
      seen.push(request);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });

describe("RA7 the filters in the address", () => {
  it("shows the open alerts of every kind by default, and ignores what it does not know", () => {
    expect(parse("")).toEqual({ state: "open", kind: "" });
    expect(parse("etat=nimporte&type=autre")).toEqual({ state: "open", kind: "" });
    expect(parse("etat=traitees&type=cashGap")).toEqual({ state: "handled", kind: "cashGap" });
    expect(parse("etat=toutes")).toEqual({ state: "all", kind: "" });
  });
  it("writes only what differs from the default", () => {
    expect(alertsSearch({ state: "open", kind: "" })).toBe("");
    expect(alertsSearch({ state: "handled", kind: "cashGap" })).toBe("etat=traitees&type=cashGap");
    expect(alertsSearch({ state: "all", kind: "" })).toBe("etat=toutes");
  });
  it("asks the API with no state for all", () => {
    expect(alertsQuery({ state: "open", kind: "" })).toEqual({ state: "open" });
    expect(alertsQuery({ state: "all", kind: "ttnDown" })).toEqual({ kind: "ttnDown" });
  });
});

describe("RA7 the days, in Africa/Tunis", () => {
  it("groups by the Tunis day: 23:30 UTC is already the next day there", () => {
    const groups = groupByDay(
      [
        alert({ id: "a", created_at: "2026-12-17T23:30:00Z" }),
        alert({ id: "b", created_at: "2026-12-17T22:30:00Z" }),
        alert({ id: "c", created_at: "2026-12-10T09:00:00Z" }),
      ],
      "2026-12-18",
    );
    expect(groups.map((g) => [g.day, g.label, g.items.map((i) => i.id)])).toEqual([
      ["2026-12-18", "today", ["a"]],
      ["2026-12-17", "yesterday", ["b"]],
      ["2026-12-10", "date", ["c"]],
    ]);
  });
});

describe("RA7 the family of a kind", () => {
  it("gives every kind one of seven families", () => {
    for (const kind of ALERT_KINDS)
      expect(["delivery", "cash", "invoice", "order", "claim", "vehicle", "system"]).toContain(
        alertFamily(kind),
      );
    expect(alertFamily("proofMissing")).toBe("delivery");
    expect(alertFamily("cashEscalated")).toBe("cash");
    expect(alertFamily("ttnDown")).toBe("invoice");
    expect(alertFamily("ttnCreditNoteRejected")).toBe("invoice");
    expect(alertFamily("ttnDuplicate")).toBe("invoice");
    expect(alertFamily("ttnLookupRefused")).toBe("invoice");
    expect(alertFamily("confirmationWaiting")).toBe("order");
    expect(alertFamily("weightPriceWaiting")).toBe("order");
    expect(alertFamily("claimAnswerLate")).toBe("claim"); // BO-16 R804
    expect(alertFamily("vehiclePaperEnding")).toBe("vehicle"); // GES-03 R302
    expect(alertFamily("driverUnavailable")).toBe("delivery"); // LIV-11 R302
    expect(alertFamily("emailsHeld")).toBe("system"); // CLX4 R904
    expect(alertFamily("smsHeld")).toBe("system"); // ZA8 R904
    expect(alertFamily("accountCodesHeld")).toBe("system"); // SEC1 R904
  });
});

describe("RA7 reading the answers", () => {
  it("reads a page with its cursor and the open count", async () => {
    const seen: Request[] = [];
    const client = clientOf(200, { items: [alert()], next_cursor: "c2", open_count: 7 }, seen);
    expect(await fetchAlerts(client, { state: "open" }, "c1")).toEqual({
      status: "ok",
      items: [alert()],
      nextCursor: "c2",
      openCount: 7,
    });
    expect(new URL(seen[0]!.url).search).toBe("?state=open&cursor=c1");
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [400, "rejected"],
    [500, "unavailable"],
  ])("a %i read is %s", async (status, expected) => {
    expect(await fetchAlerts(clientOf(status, {}), {})).toEqual({ status: expected });
  });
  it("reads the alert after a PATCH", async () => {
    const seen: Request[] = [];
    const done = alert({ state: "handled", handled_at: "2026-12-18T11:00:00Z" });
    expect(await updateAlert(clientOf(200, done, seen), ID, true)).toEqual({
      status: "ok",
      item: done,
    });
    expect([seen[0]!.method, new URL(seen[0]!.url).pathname]).toEqual([
      "PATCH",
      `/v1/alerts/${ID}`,
    ]);
    expect(await seen[0]!.json()).toEqual({ handled: true });
  });
  const conflict = { error: { fields: [{ name: "handled", reason: "settled" }] } };
  it.each([
    [409, conflict, { status: "refused", refusal: "settled" }],
    [404, {}, { status: "refused", refusal: "gone" }],
    [403, {}, { status: "refused", refusal: "denied" }],
    [401, {}, { status: "unauthorized" }],
    [409, {}, { status: "unavailable" }],
    [500, {}, { status: "unavailable" }],
  ])("a %i PATCH is %j", async (status, body, expected) => {
    expect(await updateAlert(clientOf(status, body), ID, false)).toEqual(expected);
  });
});
