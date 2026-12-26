import { describe, expect, it } from "vitest";
import { BACKOFFICE_ROLES } from "@fastgo/domain";
import { createApiClient } from "./api";
import {
  declareLoss,
  agentValidationState,
  canPrintLabels,
  canValidateDelivery,
  isLabelPrintable,
  labelsHref,
  deadlineOf,
  explainKey,
  fetchOffers,
  fetchParcel,
  fetchParcelQueue,
  foundParcel,
  handBackParcel,
  nextLabel,
  parcelActions,
  queueTab,
  receiveParcel,
  removeOffer,
  scanQuery,
  searchParcels,
  validateDelivery,
  validateLoss,
  weighParcel,
  type ParcelDetail,
} from "./parcels";
import { returnParcel } from "./incidents";

// BOR6 BO-08 BO-09 DR09 DR10 DR11 R208: the pure parts of A08.

const ID = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1001";

type Seen = { method: string; url: string; body: unknown; headers: Headers };
const client = (status: number, body: unknown = {}, seen: Seen[] = []) =>
  createApiClient({
    baseUrl: "http://api.test",
    fetch: async (request: Request) => {
      const text = await request.clone().text();
      seen.push({
        method: request.method,
        url: request.url.replace("http://api.test", ""),
        body: text ? JSON.parse(text) : undefined,
        headers: request.headers,
      });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
const cut = () =>
  createApiClient({
    baseUrl: "http://api.test",
    fetch: async () => {
      throw new TypeError("cut");
    },
  });
const conflict = (reason: string, name = "from", code = "STATE_CONFLICT") => ({
  error: { code, message: "x", fields: [{ name, reason }], trace_id: "t" },
});

describe("queueTab", () => {
  it.each([
    ["", "undelivered"],
    ["file=returning", "returning"],
    ["file=at_depot", "at_depot"],
    ["file=lost_damaged", "lost_damaged"],
    ["file=agent_validation", "agent_validation"],
    ["file=x", "undelivered"],
  ])("?%s opens %s", (search, expected) => {
    expect(queueTab(new URLSearchParams(search))).toBe(expected);
  });
});

describe("deadlineOf", () => {
  // 10:00 UTC on 22 Dec is 11:00 in Tunis.
  const now = Date.parse("2026-12-22T10:00:00Z");
  it.each([
    ["2026-12-22T09:59:00Z", "past"],
    ["2026-12-22T10:00:00Z", "past"],
    ["2026-12-22T20:00:00Z", "today"],
    // 23:30 UTC is 00:30 the next day in Tunis.
    ["2026-12-22T23:30:00Z", "tomorrow"],
    ["2026-12-23T22:00:00Z", "tomorrow"],
    ["2026-12-24T09:00:00Z", "later"],
  ])("%s is %s", (at, expected) => {
    expect(deadlineOf(at, now)).toBe(expected);
  });
  it("has nothing to say without a date", () => expect(deadlineOf(null, now)).toBeNull());
});

describe("scanQuery", () => {
  it("trims what the scanner typed and turns Arabic digits into Latin ones", () => {
    expect(scanQuery("  FG-7K4M-2QXP-١ \n")).toBe("FG-7K4M-2QXP-1");
  });
  it("asks nothing for an empty or an oversized text", () => {
    expect(scanQuery("   ")).toBeNull();
    expect(scanQuery("x".repeat(41))).toBeNull();
  });
});

const parcel = (over: Partial<ParcelDetail>): ParcelDetail => ({
  parcel_id: ID,
  barcode: "FG-7K4M-2QXP-1",
  order_id: ID,
  tracking_number: "FG-7K4M-2QXP",
  order_status: "in_transit",
  status: "delivery_failed",
  position: 1,
  parcel_count: 1,
  attempts: 1,
  attempts_max: 2,
  last_failure: null,
  recipient_slot: null,
  sender_name: null,
  recipient_name: null,
  next_action: null,
  deadline_at: null,
  claim_ref: null,
  weight_declared_g: 2000,
  weight_measured_g: null,
  weight_over_tolerance: false,
  return_fee_millimes: 5000,
  loss_declaration: null,
  agent_validation: null,
  delivery_mission: null,
  moves: [],
  ...over,
});
const declaration = (declared_by: string, validated_by: string | null = null) => ({
  id: ID,
  parcel_id: ID,
  order_id: ID,
  declared_by,
  declared_at: "2026-12-22T09:00:00Z",
  reason: "Introuvable",
  validated_by,
  validated_at: validated_by ? "2026-12-22T10:00:00Z" : null,
});
const on = (
  over: Partial<ParcelDetail>,
  role: Parameters<typeof parcelActions>[1] = "operations",
) =>
  Object.entries(parcelActions(parcel(over), role, "me"))
    .filter(([, value]) => value !== false && value !== null)
    .map(([name, value]) => (value === true ? name : `${name}:${value}`))
    .sort();

describe("the next step in words", () => {
  const step = (over: Partial<ParcelDetail>) => {
    const p = parcel(over);
    return [nextLabel(p), explainKey(p)];
  };
  it("BO-08 T18 fits the state, the tries and an order already over", () => {
    expect(step({ status: "taken", next_action: null, attempts: 0 })).toEqual([null, "receive"]);
    expect(step({ status: "lost", next_action: null, attempts: 0 })).toEqual([null, "found"]);
    expect(step({ status: "in_transit", next_action: null })).toEqual([null, "none"]);
    expect(step({ status: "at_depot", next_action: "newAttempt", attempts: 0 })).toEqual([
      "firstDelivery",
      "firstDelivery",
    ]);
    expect(step({ status: "at_depot", next_action: "newAttempt", attempts: 1 })).toEqual([
      "newAttempt",
      "newAttempt",
    ]);
    expect(step({ status: "at_depot", next_action: "decideReturn", attempts: 0 })).toEqual([
      "decideReturn",
      "orderOver",
    ]);
    expect(step({ status: "delivery_failed", next_action: "decideReturn", attempts: 2 })).toEqual([
      "decideReturn",
      "decideReturn",
    ]);
  });
});

describe("parcelActions", () => {
  it("R208 no weighing once the order is over (the API answers notWeighable)", () => {
    expect(
      parcelActions(parcel({ status: "at_depot", order_status: "lost" }), "operations", "me").weigh,
    ).toBe(false);
  });

  it.each([
    ["taken", ["declareLoss", "receive", "weigh"]],
    ["at_depot", ["declareLoss", "returnIt", "weigh"]],
    ["delivery_failed", ["declareLoss", "retry", "returnIt", "weigh"]],
    ["returning", ["declareLoss", "handBack"]],
    ["in_transit", ["declareLoss"]],
    ["lost", ["found"]],
    ["handed_over", []],
    ["to_collect", []],
  ] as const)("DR10 DR11 Operations on a %s parcel: %j", (status, expected) => {
    expect(on({ status })).toEqual(expected);
  });
  it("T18 R501 offers no new try after the last one", () => {
    expect(on({ attempts: 2 })).not.toContain("retry");
    expect(on({ attempts: 2 })).toContain("returnIt");
    expect(on({ attempts: 2, attempts_max: 3 })).toContain("retry");
  });
  it.each(["customer_service", "management", "accountant", "cashier"] as const)(
    "DR10 DR11 the %s gets no action",
    (role) => {
      expect(on({}, role)).toEqual([]);
    },
  );
  it("DR10 DR11 the admin does the depot work but declares no loss", () => {
    expect(on({ status: "taken" }, "admin")).toEqual(["receive", "weigh"]);
  });
  it("DR11 only Operations validates, and never the person who declared", () => {
    const open = { loss_declaration: declaration("other") };
    expect(on(open)).toContain("validate:allowed");
    expect(on(open)).not.toContain("declareLoss");
    expect(on({ loss_declaration: declaration("me") })).toContain("validate:sameActor");
    expect(on(open, "agent")).not.toContain("validate:allowed");
  });
  it("DR11 a validated declaration leaves nothing open", () => {
    const closed = { status: "at_depot" as const, loss_declaration: declaration("a", "b") };
    expect(on(closed)).toContain("declareLoss");
  });
  it("DR08 an unanswered delivery offer can be taken back, not an accepted one", () => {
    const mission = (status: "proposed" | "accepted") => ({
      status: "at_depot" as const,
      delivery_mission: { mission_id: ID, status, driver_name: "Sami T." },
    });
    expect(on(mission("proposed"), "logistics")).toContain("removeOffer");
    expect(on(mission("accepted"), "logistics")).not.toContain("removeOffer");
    expect(on(mission("proposed"), "agent")).not.toContain("removeOffer");
  });
});

describe("WA5 a parcel to recover from a driver who disappeared", () => {
  const recover_from = { driver_id: ID, name: "Sami Trabelsi" };
  const flagged = (status: ParcelDetail["status"]) =>
    ({ status, recover_from, next_action: "recover" }) as const;

  it.each([
    ["taken", ["declareLoss", "receive"]],
    ["delivery_failed", ["declareLoss", "receive"]],
    ["returning", ["declareLoss", "receive"]],
  ] as const)("DR10 %s: only its arrival or its loss: %j", (status, expected) => {
    expect(on(flagged(status))).toEqual(expected);
  });
  it("R501 even with no try left, the parcel comes back first", () => {
    expect(on({ ...flagged("delivery_failed"), attempts: 2 })).toEqual(["declareLoss", "receive"]);
  });
  it("has its own tab and its own next step", () => {
    expect(queueTab(new URLSearchParams("file=to_recover"))).toBe("to_recover");
    const p = parcel(flagged("delivery_failed"));
    expect([nextLabel(p), explainKey(p)]).toEqual(["recover", "recover"]);
  });
  it("sends the state the person saw", async () => {
    const seen: Seen[] = [];
    await receiveParcel(client(200, {}, seen), ID, "returning");
    expect(seen.map((s) => s.body)).toEqual([{ from: "returning" }]);
  });
  it("409 toRecover is a refusal", async () => {
    expect(await receiveParcel(client(409, conflict("toRecover")), ID)).toEqual({
      status: "refused",
      reason: "toRecover",
    });
  });
});

describe("the reads", () => {
  const counts = { undelivered: 1, returning: 0, at_depot: 0, lost_damaged: 0 };
  it("DR09 asks for one tab and its cursor", async () => {
    const seen: Seen[] = [];
    const body = { items: [], next_cursor: "c2", counts };
    expect(await fetchParcelQueue(client(200, body, seen), "returning", "c1")).toEqual({
      status: "ok",
      items: [],
      counts,
      nextCursor: "c2",
    });
    expect(seen[0]!.url).toBe("/v1/parcels?queue=returning&cursor=c1");
  });
  it("maps 400, 401, 403, 500 and a cut", async () => {
    const statusOf = async (status: number) =>
      (await fetchParcelQueue(client(status), "at_depot")).status;
    expect(await statusOf(400)).toBe("rejected");
    expect(await statusOf(401)).toBe("unauthorized");
    expect(await statusOf(403)).toBe("forbidden");
    expect(await statusOf(500)).toBe("unavailable");
    expect((await fetchParcelQueue(cut(), "at_depot")).status).toBe("unavailable");
  });
  it("BO-08 searches by what was scanned", async () => {
    const seen: Seen[] = [];
    await searchParcels(client(200, { items: [], next_cursor: null }, seen), "fg-7k4m-2qxp");
    expect(seen[0]!.url).toBe("/v1/parcels?q=fg-7k4m-2qxp");
  });
  it("reads one parcel; an id that is not a uuid is not asked", async () => {
    const seen: Seen[] = [];
    expect((await fetchParcel(client(404, {}, seen), ID)).status).toBe("notFound");
    expect((await fetchParcel(client(200, {}, seen), "x")).status).toBe("notFound");
    expect(seen.map((s) => s.url)).toEqual([`/v1/parcels/${ID}`]);
  });
  it("DR07 reads the offers", async () => {
    const seen: Seen[] = [];
    await fetchOffers(client(200, { items: [], next_cursor: null }, seen));
    expect(seen[0]!.url).toBe("/v1/dispatch/offers");
  });
});

describe("the actions send their body", () => {
  it("receive, found, weigh, hand back, declare, validate", async () => {
    const seen: Seen[] = [];
    const api = client(200, {}, seen);
    await receiveParcel(api, ID);
    await foundParcel(api, ID);
    await weighParcel(api, ID, "at_depot", 2500);
    await handBackParcel(api, ID, "none", "");
    await handBackParcel(api, ID, "gofast", "  Mauvaise adresse saisie ");
    await declareLoss(api, ID, "returning", " Introuvable ");
    await validateLoss(api, ID, "returning");
    expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([
      ["POST", `/v1/parcels/${ID}/depot`, { from: "taken" }],
      ["POST", `/v1/parcels/${ID}/found`, { from: "lost" }],
      ["POST", `/v1/parcels/${ID}/weight`, { from: "at_depot", weight_g: 2500 }],
      ["POST", `/v1/parcels/${ID}/hand-back`, { from: "returning", fault: "none" }],
      [
        "POST",
        `/v1/parcels/${ID}/hand-back`,
        { from: "returning", fault: "gofast", reason: "Mauvaise adresse saisie" },
      ],
      ["POST", `/v1/parcels/${ID}/loss-declarations`, { from: "returning", reason: "Introuvable" }],
      ["POST", `/v1/loss-declarations/${ID}/validate`, { from: "returning" }],
    ]);
  });
  it("sends nothing without the reason that is required", async () => {
    const seen: Seen[] = [];
    const api = client(200, {}, seen);
    expect((await handBackParcel(api, ID, "gofast", "  ")).status).toBe("rejected");
    expect((await declareLoss(api, ID, "taken", "")).status).toBe("rejected");
    expect(seen).toEqual([]);
  });
});

describe("the answers", () => {
  const answer = async (status: number, body: unknown = {}) =>
    receiveParcel(client(status, body), ID);
  it.each([
    "staleFrom",
    "notReceivable",
    "pickupOpen",
    "notWeighable",
    "notReturning",
    "notLost",
    "notLostable",
    "alreadyDeclared",
    "alreadyValidated",
  ])("409 %s is a refusal", async (reason) => {
    expect(await answer(409, conflict(reason))).toEqual({ status: "refused", reason });
  });
  it("409 busy, a 500 and a cut wrote nothing that is known: the same click again", async () => {
    expect((await answer(409, conflict("busy", "request"))).status).toBe("unavailable");
    expect((await answer(500)).status).toBe("unavailable");
    expect((await receiveParcel(cut(), ID)).status).toBe("unavailable");
  });
  it("409 with a reason the screen does not know is still a refusal", async () => {
    expect(await answer(409, conflict("new"))).toEqual({ status: "refused", reason: "other" });
  });
  it("403 SAME_ACTOR is told apart from a refused role", async () => {
    expect((await answer(403, conflict("x", "x", "SAME_ACTOR"))).status).toBe("sameActor");
    expect((await answer(403, conflict("x", "x", "ACCESS_DENIED"))).status).toBe("forbidden");
  });
  it.each([
    [400, "rejected"],
    [422, "rejected"],
    [401, "unauthorized"],
    [404, "notFound"],
  ])("%d is %s", async (status, expected) => {
    expect((await answer(status)).status).toBe(expected);
  });
});

describe("removeOffer (DR08, #443)", () => {
  it("DELETE with from=proposed and the key of the attempt", async () => {
    const seen: Seen[] = [];
    await removeOffer(client(200, {}, seen), "k1", ID);
    expect(seen[0]!.method).toBe("DELETE");
    expect(seen[0]!.url).toBe(`/v1/dispatch/assignments?mission_id=${ID}&from=proposed`);
    expect(seen[0]!.headers.get("Idempotency-Key")).toBe("k1");
  });
  it.each(["staleFrom", "notUnassignable"])("409 %s is a refusal", async (reason) => {
    expect(await removeOffer(client(409, conflict(reason)), "k", ID)).toEqual({
      status: "refused",
      reason,
    });
  });
  it("409 KEY_REUSED keeps its own answer", async () => {
    const body = conflict("x", "x", "KEY_REUSED");
    expect((await removeOffer(client(409, body), "k", ID)).status).toBe("keyReused");
  });
});

describe("returnParcel from the depot (BOR6)", () => {
  it("sends the state the screen saw", async () => {
    const seen: Seen[] = [];
    await returnParcel(client(200, {}, seen), ID, "Refus", "at_depot");
    expect(seen[0]!.body).toEqual({ from: "at_depot", reason: "Refus" });
  });
});

describe("LIV-07 R401 agent validation by phone", () => {
  const request = (over: Partial<NonNullable<ParcelDetail["agent_validation"]>> = {}) => ({
    request_id: ID,
    requested_at: "2026-12-23T08:00:00Z",
    driver_name: "Sami T.",
    validated_at: null,
    validated_by_name: null,
    used_at: null,
    open: true,
    ...over,
  });
  const validated = { validated_at: "2026-12-23T08:05:00Z", open: false };
  const mission = { mission_id: ID, status: "arrived" as const, driver_name: "Sami T." };
  const live = { status: "in_transit" as const, delivery_mission: mission };

  it.each([
    ["no request", { ...live, agent_validation: null }, null],
    ["open", { ...live, agent_validation: request() }, "waiting"],
    ["validated, mission live", { ...live, agent_validation: request(validated) }, "validated"],
    [
      "used",
      {
        status: "handed_over" as const,
        agent_validation: request({ ...validated, used_at: "2026-12-23T08:09:00Z" }),
      },
      "used",
    ],
    ["closed, never validated", { ...live, agent_validation: request({ open: false }) }, "over"],
    [
      "validated, then the delivery failed",
      { status: "delivery_failed" as const, agent_validation: request(validated) },
      "lapsed",
    ],
    [
      "validated, mission no longer arrived",
      { status: "in_transit" as const, agent_validation: request(validated) },
      "lapsed",
    ],
  ])("%s", (_, over, expected) => {
    expect(agentValidationState(parcel(over))).toBe(expected);
  });

  it("the next action card does not say there is nothing to do while the driver waits", () => {
    expect(explainKey(parcel({ ...live, next_action: null, agent_validation: request() }))).toBe(
      "awaitValidation",
    );
    expect(
      explainKey(parcel({ ...live, next_action: null, agent_validation: request(validated) })),
    ).toBe("none");
  });

  it("R209 only the agent, operations and the admin may validate", () => {
    const may = BACKOFFICE_ROLES.filter(canValidateDelivery);
    expect([...may].sort()).toEqual(["admin", "agent", "operations"]);
  });

  it("POSTs the request the person saw, with no key", async () => {
    const seen: Seen[] = [];
    expect(await validateDelivery(client(200, {}, seen), ID, "r-1")).toEqual({ status: "ok" });
    expect(seen.map((s) => [s.method, s.url, s.body])).toEqual([
      ["POST", `/v1/parcels/${ID}/delivery-validation`, { request_id: "r-1" }],
    ]);
    expect(seen[0]!.headers.get("Idempotency-Key")).toBeNull();
  });

  it("409 requestOver is a refusal, a cut is unavailable", async () => {
    expect(await validateDelivery(client(409, conflict("requestOver")), ID, "r")).toEqual({
      status: "refused",
      reason: "requestOver",
    });
    expect((await validateDelivery(cut(), ID, "r")).status).toBe("unavailable");
  });
});

describe("PRO-06 BO-08 DR10: printing a label", () => {
  it("DR10: operations, agent, logistics and admin may print", () => {
    expect(BACKOFFICE_ROLES.filter(canPrintLabels).sort()).toEqual([
      "admin",
      "agent",
      "logistics",
      "operations",
    ]);
  });

  it("BO-08: a parcel on its way to the recipient has a label to print, if it has a barcode", () => {
    const barcode = "FG-7K4M-2QXP-1";
    expect(isLabelPrintable({ status: "at_depot", barcode })).toBe(true);
    expect(isLabelPrintable({ status: "at_depot", barcode: "" })).toBe(false);
    for (const status of ["returning", "handed_over", "returned", "lost", "canceled"] as const)
      expect(isLabelPrintable({ status, barcode }), status).toBe(false);
  });

  it("R901: the download address, for an order or one parcel of it", () => {
    expect(labelsHref("o-1", "ar", "thermal")).toBe(
      "/v1/parcel-labels?order_id=o-1&lang=ar&format=thermal",
    );
    expect(labelsHref("o-1", "fr", "a6", "p-1")).toBe(
      "/v1/parcel-labels?order_id=o-1&parcel_id=p-1&lang=fr&format=a6",
    );
  });
});

describe("R208 RA9: the price a merchant has to accept", () => {
  it("R208 RA9: the queue is a tab of the address", () => {
    expect(queueTab(new URLSearchParams("file=price_answer"))).toBe("price_answer");
  });

  it("R208 RA9: a refused price is explained as such, not as an order that is over", () => {
    const step = {
      next_action: "decideReturn" as const,
      attempts: 0,
      attempts_max: 2,
      status: "at_depot" as const,
    };
    const price = {
      status: "refused" as const,
      previous_total_millimes: 9500,
      total_millimes: 14_500,
      asked_at: "2026-12-21T14:00:00Z",
      answered_at: "2026-12-22T08:00:00Z",
    };
    expect(explainKey({ ...step, weight_price: price })).toBe("priceRefused");
    expect(explainKey({ ...step, weight_price: null })).toBe("orderOver");
    expect(explainKey({ ...step, next_action: "awaitMerchant" })).toBe("awaitMerchant");
    // another parcel was refused: this one waits; one not received yet goes to the depot first; no try left: the return is proposed
    expect(explainKey({ ...step, next_action: "awaitMerchant", weight_price: price })).toBe(
      "priceRefusedOther",
    );
    expect(explainKey({ ...step, status: "taken", weight_price: price })).toBe("priceRefusedTaken");
    expect(explainKey({ ...step, attempts: 2, weight_price: price })).toBe("decideReturn");
  });
});
