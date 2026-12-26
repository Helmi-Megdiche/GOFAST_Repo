import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { messages } from "@fastgo/i18n";
import { createApiClient } from "./api";
import {
  ASSIGN_REFUSALS,
  DRIVER_REASONS,
  actionsOf,
  approvalOf,
  assign,
  assignBody,
  atRefusalAlert,
  AUTO_REASONS,
  AUTO_STATE_TONE,
  autoLine,
  mapPauseAnswer,
  mapResumeAnswer,
  chosenName,
  distanceOf,
  fetchChoices,
  formatKm,
  reasonTone,
  isInformation,
  fetchDrivers,
  fetchQueue,
  dropsKey,
  isFinal,
  mapAssignAnswer,
  REASON_MAX,
  refusalKeyOf,
  refusalMessageKey,
  zoneOf,
  type DispatchDriver,
} from "./dispatch";

// 26c-4 BO-06 BO-07 DR07 DR08 R301 R302 R304 R305: the answers of the dispatch routes as the screen reads them.
const O = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0a01";
const D = "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";
const answering = (status: number, body: unknown = { error: { code: "X", fields: [] } }) => {
  const seen: { line: string; key: string | null; body: string }[] = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const url = new URL(request.url);
      seen.push({
        line: `${request.method} ${url.pathname}${url.search}`,
        key: request.headers.get("idempotency-key"),
        body: await request.clone().text(),
      });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};
const err = (code: string, fields: { name: string; reason: string }[]) => ({
  error: { code, message: "x", fields, trace_id: "t" },
});
const driver = (over: Partial<DispatchDriver>): DispatchDriver => ({
  driver_id: D,
  name: "Sami T.",
  phone: "+21620123456",
  on_duty: true,
  last_seen_at: null,
  device_platform: null,
  active_missions: 0,
  distance_m: null,
  distance_precision: null,
  vehicle_kind: "moto",
  position_at: null,
  cash: null,
  eligible: true,
  reasons: ["onDuty", "free"],
  ...over,
});

describe("BO-06 fetchQueue", () => {
  it("sends zone, service and cursor as the contract names them", async () => {
    const { client, seen } = answering(200, { items: [], next_cursor: null });
    await fetchQueue(client, { zone: O, service: "express", cursor: "c1" });
    expect(seen[0]?.line).toBe(`GET /v1/dispatch/queue?zone=${O}&service=express&cursor=c1`);
  });
  it("200, 400, 401, 403 and a cut", async () => {
    const queue = {
      items: [],
      next_cursor: null,
      counts: { waiting: 0, drivers_on_run: 0, drivers_available: 0 },
      refusals_alert_after: 3,
    };
    expect(await fetchQueue(answering(200, queue).client, {})).toEqual({ status: "ok", queue });
    expect(await fetchQueue(answering(400).client, {})).toEqual({ status: "rejected" });
    expect(await fetchQueue(answering(401).client, {})).toEqual({ status: "unauthorized" });
    expect(await fetchQueue(answering(403).client, {})).toEqual({ status: "forbidden" });
    expect(await fetchQueue(answering(500).client, {})).toEqual({ status: "unavailable" });
    const cut = createApiClient({
      baseUrl: "http://localhost",
      fetch: () => Promise.reject(new Error("cut")),
    });
    expect(await fetchQueue(cut, {})).toEqual({ status: "unavailable" });
  });
});

describe("BO-06 fetchDrivers", () => {
  it("asks for the order and returns the items", async () => {
    const { client, seen } = answering(200, { items: [driver({})] });
    const answer = await fetchDrivers(client, O);
    expect(seen[0]?.line).toBe(`GET /v1/dispatch/drivers?order_id=${O}`);
    expect(answer.status === "ok" && answer.drivers.length).toBe(1);
  });
  it("409 is notAssignable, 404 and a bad id are notFound with no call, 403 is forbidden", async () => {
    expect(await fetchDrivers(answering(409).client, O)).toEqual({ status: "notAssignable" });
    expect(await fetchDrivers(answering(404).client, O)).toEqual({ status: "notFound" });
    const { client, seen } = answering(200);
    expect(await fetchDrivers(client, "nope")).toEqual({ status: "notFound" });
    expect(seen).toEqual([]);
    expect(await fetchDrivers(answering(403).client, O)).toEqual({ status: "forbidden" });
  });
});

describe("DR08 BO-07 mapAssignAnswer", () => {
  it("201 is created", () => {
    const assignment = {
      mission_id: D,
      order_id: O,
      driver_id: D,
      kind: "pickup",
      status: "proposed",
    };
    expect(mapAssignAnswer(201, assignment)).toEqual({ status: "created", assignment });
  });
  it("409 busy is retried, not shown as a refusal", () => {
    expect(
      mapAssignAnswer(409, err("STATE_CONFLICT", [{ name: "request", reason: "busy" }])),
    ).toEqual({ status: "busy" });
  });
  it("409 notAssignable and alreadyAssigned, 422 notADriver and every driver rule", () => {
    expect(
      mapAssignAnswer(409, err("STATE_CONFLICT", [{ name: "order_id", reason: "notAssignable" }])),
    ).toEqual({ status: "refused", reason: "notAssignable" });
    expect(
      mapAssignAnswer(
        409,
        err("STATE_CONFLICT", [{ name: "order_id", reason: "alreadyAssigned" }]),
      ),
    ).toEqual({ status: "refused", reason: "alreadyAssigned" });
    expect(
      mapAssignAnswer(422, err("RULE_REFUSED", [{ name: "driver_id", reason: "notADriver" }])),
    ).toEqual({ status: "refused", reason: "notADriver" });
    for (const reason of ASSIGN_REFUSALS)
      expect(mapAssignAnswer(422, err("RULE_REFUSED", [{ name: "driver_id", reason }]))).toEqual({
        status: "refused",
        reason,
      });
  });
  it("an unknown reason is a generic refusal, never the server text", () => {
    expect(
      mapAssignAnswer(422, err("RULE_REFUSED", [{ name: "driver_id", reason: "newRule" }])),
    ).toEqual({ status: "refused", reason: "unknown" });
  });
  it("other statuses", () => {
    expect(mapAssignAnswer(409, err("KEY_REUSED", []))).toEqual({ status: "keyReused" });
    expect(mapAssignAnswer(400, err("VALIDATION_FAILED", []))).toEqual({ status: "invalid" });
    expect(mapAssignAnswer(401, null)).toEqual({ status: "unauthorized" });
    expect(mapAssignAnswer(403, null)).toEqual({ status: "forbidden" });
    expect(mapAssignAnswer(404, null)).toEqual({ status: "notFound" });
    expect(mapAssignAnswer(500, null)).toEqual({ status: "unavailable" });
  });
  it("only busy and a lost answer keep the key", () => {
    expect(isFinal({ status: "busy" })).toBe(false);
    expect(isFinal({ status: "unavailable" })).toBe(false);
    expect(isFinal({ status: "refused", reason: "offDuty" })).toBe(true);
    expect(isFinal(mapAssignAnswer(500, null))).toBe(false);
  });
  it("RV-39 only a created assignment or a rule refusal drops the key; 400, 403, 404 and KEY_REUSED keep it", () => {
    expect(dropsKey(mapAssignAnswer(201, {}))).toBe(true);
    expect(dropsKey({ status: "refused", reason: "offDuty" })).toBe(true);
    for (const status of [400, 403, 404, 500])
      expect(dropsKey(mapAssignAnswer(status, null))).toBe(false);
    expect(dropsKey(mapAssignAnswer(409, err("KEY_REUSED", [])))).toBe(false);
    expect(dropsKey({ status: "busy" })).toBe(false);
    expect(dropsKey({ status: "unavailable" })).toBe(false);
  });
});

describe("DR08 assign", () => {
  it("sends the key in the header and the body as given, again the same on a retry", async () => {
    const { client, seen } = answering(
      409,
      err("STATE_CONFLICT", [{ name: "request", reason: "busy" }]),
    );
    const body = assignBody({ orderId: O, driverId: D, via: "phone", reason: " appelé " });
    await assign(client, "key-1", body);
    await assign(client, "key-1", body);
    expect(seen[0]?.key).toBe("key-1");
    expect(seen[1]).toEqual(seen[0]);
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
      order_id: O,
      driver_id: D,
      via: "phone",
      reason: "appelé",
    });
  });
  it("a cut is unavailable", async () => {
    const cut = createApiClient({
      baseUrl: "http://localhost",
      fetch: () => Promise.reject(new Error("cut")),
    });
    expect(await assign(cut, "k", assignBody({ orderId: O, driverId: D, via: "app" }))).toEqual({
      status: "unavailable",
    });
  });
});

describe("BO-07 assignBody", () => {
  it("an app offer has no reason, an empty reason is not sent, a long one is cut at the contract's 500", () => {
    expect(assignBody({ orderId: O, driverId: D, via: "app", reason: "x" })).toEqual({
      order_id: O,
      driver_id: D,
      via: "app",
    });
    expect(assignBody({ orderId: O, driverId: D, via: "phone", reason: "  " })).toEqual({
      order_id: O,
      driver_id: D,
      via: "phone",
    });
    expect(
      assignBody({ orderId: O, driverId: D, via: "phone", reason: "a".repeat(600) }).reason,
    ).toHaveLength(500);
  });
});

describe("R302 R304 R305 actionsOf", () => {
  it("an eligible driver gets the offer and the phone assignment", () => {
    expect(actionsOf(driver({}))).toEqual({ offer: true, call: false, phone: true });
  });
  it("callOnly and positionLost: Call and phone assignment, no offer", () => {
    for (const reason of ["callOnly", "positionLost"] as const)
      expect(actionsOf(driver({ eligible: false, reasons: ["onDuty", reason] }))).toEqual({
        offer: false,
        call: true,
        phone: true,
      });
  });
  it("a driver blocked by another rule gets nothing", () => {
    for (const reason of [
      "offDuty",
      "notAvailable",
      "zoneNotCovered",
      "noVehicle",
      "insuranceExpired",
      "inspectionExpired",
      "cashCeiling",
      "cashNotRemitted",
    ] as const)
      expect(actionsOf(driver({ eligible: false, reasons: [reason] }))).toEqual({
        offer: false,
        call: false,
        phone: false,
      });
    expect(
      actionsOf(driver({ eligible: false, reasons: ["callOnly", "insuranceExpired"] })).phone,
    ).toBe(false);
  });
});

const cash = {
  segment: "b2b",
  held_millimes: 380_000,
  committed_millimes: 20_000,
  to_collect_millimes: 48_500,
  ceiling_millimes: 400_000,
} as const;
const over = (reasons: DispatchDriver["reasons"]) => driver({ eligible: false, cash, reasons });

describe("R304 D8 approvalOf", () => {
  it("the logistics manager approves a driver over the ceiling, by the app or by phone", () => {
    expect(approvalOf(over(["onDuty", "free", "cashCeiling"]), "logistics")).toEqual({
      kind: "approve",
      offer: true,
      call: false,
      cash,
    });
  });
  it("callOnly and positionLost: the phone approval only, with the call link", () => {
    for (const reason of ["callOnly", "positionLost"] as const)
      expect(approvalOf(over(["cashCeiling", reason]), "logistics")).toEqual({
        kind: "approve",
        offer: false,
        call: true,
        cash,
      });
  });
  it("the other roles that assign get the note, with or without the figures (admin reads none)", () => {
    expect(approvalOf(over(["cashCeiling"]), "operations")).toEqual({ kind: "managerOnly" });
    expect(approvalOf(driver({ eligible: false, reasons: ["cashCeiling"] }), "admin")).toEqual({
      kind: "managerOnly",
    });
  });
  it("a role that cannot assign, or no role, gets nothing", () => {
    expect(approvalOf(over(["cashCeiling"]), "agent")).toBeNull();
    expect(approvalOf(over(["cashCeiling"]), null)).toBeNull();
  });
  it("any other blocking reason, cashNotRemitted included, has no approval", () => {
    for (const other of [
      "cashNotRemitted",
      "offDuty",
      "notAvailable",
      "zoneNotCovered",
      "noVehicle",
      "insuranceExpired",
      "inspectionExpired",
    ] as const)
      for (const role of ["logistics", "operations"] as const)
        expect(approvalOf(over(["cashCeiling", other]), role), other).toBeNull();
  });
  it("no ceiling reason, no approval; no figures, no approval to send", () => {
    expect(approvalOf(driver({ cash }), "logistics")).toBeNull();
    expect(approvalOf(over(["callOnly"]), "logistics")).toBeNull();
    expect(
      approvalOf(driver({ eligible: false, reasons: ["cashCeiling"] }), "logistics"),
    ).toBeNull();
  });
});

describe("R304 D8 the approval request and its answers", () => {
  it("assignBody sends the trimmed reason and the total read, never as `reason`", () => {
    for (const via of ["app", "phone"] as const)
      expect(
        assignBody({
          orderId: O,
          driverId: D,
          via,
          reason: "ignored",
          approval: { reason: "  Client régulier ", cash },
        }),
      ).toEqual({
        order_id: O,
        driver_id: D,
        via,
        cash_approval: { reason: "Client régulier", total_millimes: 448_500 },
      });
    expect(
      assignBody({
        orderId: O,
        driverId: D,
        via: "app",
        approval: { reason: "a".repeat(600), cash },
      }).cash_approval?.reason,
    ).toHaveLength(500);
  });
  it("201 keeps cash_approved, and 422 cashApprovalOutdated is a final refusal", () => {
    expect(mapAssignAnswer(201, { cash_approved: true })).toMatchObject({
      status: "created",
      assignment: { cash_approved: true },
    });
    const answer = mapAssignAnswer(
      422,
      err("RULE_REFUSED", [{ name: "cash_approval", reason: "cashApprovalOutdated" }]),
    );
    expect(answer).toEqual({ status: "refused", reason: "cashApprovalOutdated" });
    expect([isFinal(answer), dropsKey(answer)]).toEqual([true, true]);
  });
});

describe("R303 atRefusalAlert", () => {
  it("flags at the threshold of the API and never with a null threshold", () => {
    expect(atRefusalAlert(3, 3)).toBe(true);
    expect(atRefusalAlert(2, 3)).toBe(false);
    expect(atRefusalAlert(9, null)).toBe(false);
  });
});

describe("the texts of the reasons, in fr, ar and en", () => {
  for (const locale of ["fr", "ar", "en"] as const) {
    it(`${locale}: every reason of the contract has a label`, () => {
      const labels = messages[locale].backoffice.dispatch.reasons as Record<string, string>;
      const codes = [...DRIVER_REASONS, ...AUTO_REASONS];
      for (const reason of codes) expect(labels[reason], reason).toBeTruthy();
      expect(Object.keys(labels).sort()).toEqual([...codes].sort());
    });
    it(`${locale}: every refusal of an assignment has a sentence`, () => {
      const sentences = messages[locale].backoffice.dispatch.refusals as Record<string, string>;
      for (const r of ASSIGN_REFUSALS) expect(sentences[r], r).toBeTruthy();
      for (const answer of [
        { status: "busy" },
        { status: "unavailable" },
        { status: "forbidden" },
        { status: "notFound" },
        { status: "invalid" },
        { status: "keyReused" },
        { status: "refused", reason: "unknown" },
      ] as const)
        expect(sentences[refusalKeyOf(answer)], answer.status).toBeTruthy();
    });
    it(`${locale}: every vehicle of the contract has a name`, () => {
      const vehicles = messages[locale].backoffice.dispatch.drivers.vehicles;
      expect(Object.keys(vehicles).sort()).toEqual([
        "moto",
        "scooter",
        "utilitaire_leger",
        "voiture",
      ]);
    });
  }
});

describe("RV-07 the reason limit", () => {
  it("is the maxLength of StaffReason in the contract", () => {
    const yaml = readFileSync(
      new URL("../../../../packages/contract/schemas/dispatch.yaml", import.meta.url),
      "utf8",
    );
    const block = yaml.slice(yaml.indexOf("StaffReason:"));
    expect(Number(/maxLength:\s*(\d+)/.exec(block)?.[1])).toBe(REASON_MAX);
  });
});

describe("R501 R503 a delivery to make again", () => {
  const departure = { zone_id: "d", zone_name: "Lac 2" };
  const arrival = { zone_id: "a", zone_name: "Bardo" };

  it("R302 is covered in the recipient's zone, a pickup in the pickup zone", () => {
    expect(zoneOf({ leg: "delivery", departure, arrival })).toBe(arrival);
    expect(zoneOf({ leg: "pickup", departure, arrival })).toBe(departure);
  });

  it("has its own sentence for each refusal that speaks of the pickup, in the three languages", () => {
    for (const key of ["notAssignable", "alreadyAssigned", "zoneNotCovered"] as const) {
      expect(refusalMessageKey(key, "pickup")).toBe(key);
      expect(refusalMessageKey(key, "delivery")).toBe(`${key}Delivery`);
      for (const locale of ["fr", "ar", "en"] as const)
        expect(messages[locale].backoffice.dispatch.refusals).toHaveProperty(`${key}Delivery`);
    }
    expect(refusalMessageKey("offDuty", "delivery")).toBe("offDuty");
  });
});

describe("BO-15 XA6 automatic dispatch", () => {
  it("says off for null or absent, the start of the window at 0, else the lead", () => {
    expect(autoLine(null)).toEqual({ key: "off" });
    expect(autoLine(undefined)).toEqual({ key: "off" });
    expect(autoLine(0)).toEqual({ key: "atSlot" });
    expect(autoLine(30)).toEqual({ key: "before", minutes: 30 });
  });

  it("gives each state of the queue a tone, and a label in the three catalogs", () => {
    expect(AUTO_STATE_TONE.nobody).toBe("warning");
    for (const locale of ["fr", "ar", "en"] as const)
      expect(Object.keys(messages[locale].backoffice.dispatch.auto.state).sort()).toEqual(
        Object.keys(AUTO_STATE_TONE).sort(),
      );
  });

  it("GES-06 shows an approved leave as a warning that blocks nothing", () => {
    expect(reasonTone("onLeave")).toBe("warning");
    expect(isInformation("onLeave")).toBe(true);
    expect(ASSIGN_REFUSALS).not.toContain("onLeave");
    const driver = { eligible: true, reasons: ["onDuty", "free", "onLeave"] } as DispatchDriver;
    expect(actionsOf(driver)).toEqual({ offer: true, call: false, phone: true });
  });

  it("colours the two automatic reasons as blocking, like the other refusals", () => {
    expect(reasonTone("free")).toBe("success");
    expect(reasonTone("busy")).toBe("neutral");
    expect(reasonTone("offDuty")).toBe("danger");
    expect(AUTO_REASONS.map(reasonTone)).toEqual(["danger", "danger"]);
  });

  it("reads a distance only when both the figure and its precision are there", () => {
    expect(distanceOf({ distance_m: 1200, distance_precision: "pin" })).toEqual({
      precision: "pin",
      meters: 1200,
    });
    expect(distanceOf({ distance_m: 0, distance_precision: "zone" })).toEqual({
      precision: "zone",
      meters: 0,
    });
    expect(distanceOf({ distance_m: null, distance_precision: null })).toBeNull();
    expect(distanceOf({})).toBeNull();
  });

  it("writes kilometres with the decimal mark of the language, Latin digits in Arabic", () => {
    expect(formatKm(1200, "fr")).toBe("1,2");
    expect(formatKm(1200, "en")).toBe("1.2");
    expect(formatKm(1200, "ar")).toBe("1.2");
    expect(formatKm(3000, "fr")).toBe("3");
  });

  it("names the driver offered from the candidates, null when erased or nobody", () => {
    const candidates = [
      { driver_id: "a", name: "Sami T." },
      { driver_id: "b", name: null },
    ];
    expect(chosenName({ driver_id: "a", candidates } as never)).toBe("Sami T.");
    expect(chosenName({ driver_id: "b", candidates } as never)).toBeNull();
    expect(chosenName({ driver_id: null, candidates } as never)).toBeNull();
  });

  it("reads the choices of one order", async () => {
    const seen: string[] = [];
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetch: async (request: Request) => {
        seen.push(new URL(request.url).pathname + new URL(request.url).search);
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const id = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b1001";
    expect(await fetchChoices(client, id)).toEqual({ status: "ok", choices: [] });
    expect(seen).toEqual([`/v1/dispatch/choices?order_id=${id}`]);
    expect(await fetchChoices(client, "nope")).toEqual({ status: "notFound" });
    expect(seen).toHaveLength(1);
  });
});

describe("BO-15 ZA6 pause and resume of automatic dispatch", () => {
  const pause = { id: "p", paused_at: "2026-12-23T09:05:00Z", paused_by_name: null };
  const off = {
    error: {
      code: "STATE_CONFLICT",
      fields: [{ name: "auto_dispatch", reason: "autoDispatchOff" }],
    },
  };

  it("maps the answer of the pause", () => {
    expect(mapPauseAnswer(200, pause)).toEqual({ status: "paused", pause });
    expect(mapPauseAnswer(409, off)).toEqual({ status: "off" });
    expect(mapPauseAnswer(409, { error: { code: "STATE_CONFLICT" } })).toEqual({
      status: "unavailable",
    });
    expect(mapPauseAnswer(401, null)).toEqual({ status: "unauthorized" });
    expect(mapPauseAnswer(403, null)).toEqual({ status: "forbidden" });
    expect(mapPauseAnswer(500, null)).toEqual({ status: "unavailable" });
  });

  it("maps the answer of the resume", () => {
    expect(mapResumeAnswer(204)).toEqual({ status: "resumed" });
    expect(mapResumeAnswer(404)).toEqual({ status: "gone" });
    expect(mapResumeAnswer(401)).toEqual({ status: "unauthorized" });
    expect(mapResumeAnswer(403)).toEqual({ status: "forbidden" });
    expect(mapResumeAnswer(500)).toEqual({ status: "unavailable" });
  });

  it("is a warning on the row", () => {
    expect(AUTO_STATE_TONE.paused).toBe("warning");
  });
});
