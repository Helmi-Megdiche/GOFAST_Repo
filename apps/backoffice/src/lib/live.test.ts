import { describe, expect, it } from "vitest";
import {
  ALERT_KINDS,
  CASH_ALERT_KINDS,
  LIVE_EVENTS,
  addAlert,
  alertNames,
  alertNumber,
  alertTarget,
  backoffDelay,
  createSeen,
  liveUrl,
  parseAlert,
  parseAlertUpdate,
  parseFrame,
  type LiveAlert,
} from "./live";

const ID = "7c1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e09";
const alert = (over: Partial<LiveAlert> = {}): LiveAlert => ({
  alert_id: "a1",
  kind: "missionRefusals",
  rule: "R303",
  recipient_role: "logistics",
  driver_id: null,
  order_id: ID,
  tracking_number: "FG-AB12-CD34",
  created_at: "2026-12-18T10:00:00Z",
  ...over,
});

describe("alert kinds", () => {
  it("T40 R210: the confirmation alert is read, and leads to its order", () => {
    expect(ALERT_KINDS).toContain("confirmationWaiting");
    const waiting = alert({ kind: "confirmationWaiting", rule: "R210", recipient_role: "agent" });
    expect(parseAlert({ ...waiting })).toEqual(waiting);
    expect(alertTarget(waiting, "agent")).toEqual({ kind: "order", path: `/commandes/${ID}` });
  });

  it("R501 reads an attemptsExhausted alert and leads to its order", () => {
    expect(ALERT_KINDS).toContain("attemptsExhausted");
    const failed = alert({ kind: "attemptsExhausted", rule: "R501", recipient_role: "agent" });
    expect(parseAlert({ ...failed })).toEqual(failed);
    expect(alertTarget(failed, "agent")).toEqual({ kind: "order", path: `/commandes/${ID}` });
  });

  it("LIV-07 R401 an agentValidationRequested alert leads to the parcels to validate", () => {
    expect(ALERT_KINDS).toContain("agentValidationRequested");
    const asked = alert({
      kind: "agentValidationRequested",
      rule: "R401",
      recipient_role: "agent",
    });
    expect(parseAlert({ ...asked })).toEqual(asked);
    expect(alertTarget(asked, "agent")).toEqual({
      kind: "parcels",
      path: "/colis?file=agent_validation",
    });
    // A role without the parcels screen keeps the usual rule.
    expect(alertTarget(asked, "accountant")).toBeNull();
  });
});

describe("RA7 the kept list", () => {
  it("WA5 parcels to recover: the tab of the parcels, else the driver", () => {
    const alert = { kind: "parcelsToRecover" as const, order_id: null, driver_id: ID };
    expect(alertTarget(alert, "logistics")).toEqual({
      kind: "recover",
      path: "/colis?file=to_recover",
    });
    expect(alertTarget(alert, "accountant")).toBeNull();
  });

  it("reads alert.updated, and only a well formed one", () => {
    expect(LIVE_EVENTS).toContain("alert.updated");
    expect(LIVE_EVENTS).toContain("dispatch.pause");
    expect(LIVE_EVENTS).toContain("claim.changed");
    const data = { alert_id: ID, state: "handled", recipient_role: "agent" };
    expect(parseAlertUpdate(data)).toEqual({ alert_id: ID, state: "handled" });
    expect(parseAlertUpdate({ ...data, state: "closed" })).toBeNull();
    expect(parseAlertUpdate({ ...data, alert_id: 4 })).toBeNull();
  });
  it("R407 reads a proofMissing alert and leads to its order", () => {
    expect(ALERT_KINDS).toContain("proofMissing");
    const missing = alert({ kind: "proofMissing", rule: "R407", recipient_role: "agent" });
    expect(parseAlert({ ...missing })).toEqual(missing);
    expect(alertTarget(missing, "agent")).toEqual({ kind: "order", path: `/commandes/${ID}` });
  });
  it("leads a count or a gap to the cash screen, a ceiling to the driver, and to the cash screen without that right", () => {
    const gap = alert({ kind: "cashGap", order_id: null, tracking_number: null, driver_id: ID });
    expect(alertTarget(gap, "accountant")).toEqual({ kind: "cash", path: "/caisses" });
    expect(alertTarget(gap, "management")).toEqual({ kind: "cash", path: "/caisses" });
    const ceiling = { ...gap, kind: "ceilingWarn" as const };
    expect(alertTarget(ceiling, "logistics")).toEqual({ kind: "driver", path: `/livreurs/${ID}` });
    expect(alertTarget(ceiling, "accountant")).toEqual({ kind: "cash", path: "/caisses" });
    expect(alertTarget(gap, "customer_service")).not.toEqual({ kind: "cash", path: "/caisses" });
  });
  it("leads a TTN alert to the invoices when nothing better may be opened", () => {
    const down = alert({ kind: "ttnDown", order_id: null, tracking_number: null });
    expect(alertTarget(down, "accountant")).toEqual({ kind: "invoices", path: "/factures" });
    expect(alertTarget(down, "logistics")).toBeNull();
  });
  it.each(["ttnRejected", "ttnCreditNoteRejected", "ttnDuplicate", "ttnLookupRefused"] as const)(
    "R604 a %s of a monthly invoice (no order) leads to the invoices",
    (kind) => {
      const none = alert({ kind, rule: "R604", order_id: null, tracking_number: null });
      expect(parseAlert({ ...none })).toEqual(none);
      expect(alertTarget(none, "accountant")).toEqual({ kind: "invoices", path: "/factures" });
    },
  );
});

describe("R604 the document of a TTN alert", () => {
  const rejected = alert({
    kind: "ttnRejected",
    rule: "R604",
    order_id: null,
    tracking_number: null,
  });
  it("reads document_number: a string, null or missing", () => {
    for (const data of [
      { ...rejected, document_number: "FAC-2026-0000001" },
      { ...rejected, document_number: null },
      { ...rejected },
    ])
      expect(parseAlert({ ...data })).toEqual(data);
    expect(parseAlert({ ...rejected, document_number: 4 })).toBeNull();
  });
  it.each(["ttnRejected", "ttnCreditNoteRejected", "ttnDuplicate", "ttnLookupRefused"] as const)(
    "%s names its document, else the order, else a dash",
    (kind) => {
      const of = (document_number: string | null, tracking_number: string | null) =>
        alertNumber({ kind, document_number, tracking_number });
      expect(of("AV-2026-0000001", "FG-AB12-CD34")).toBe("AV-2026-0000001");
      expect(of(null, "FG-AB12-CD34")).toBe("FG-AB12-CD34");
      expect(of(null, null)).toBe("–");
    },
  );
  it("any other kind names its order", () => {
    expect(
      alertNumber({
        kind: "proofFar",
        document_number: "FAC-2026-0000001",
        tracking_number: "FG-AB12-CD34",
      }),
    ).toBe("FG-AB12-CD34");
  });
});

describe("liveUrl", () => {
  it("is ws on http and wss on https, on the same host", () => {
    expect(liveUrl({ protocol: "http:", host: "127.0.0.1:3300" })).toBe(
      "ws://127.0.0.1:3300/v1/live",
    );
    expect(liveUrl({ protocol: "https:", host: "bo.example.tn" })).toBe(
      "wss://bo.example.tn/v1/live",
    );
  });
});

describe("backoffDelay", () => {
  it("doubles from 1 s and stops at 30 s (no jitter at random=1)", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map((n) => backoffDelay(n, () => 1))).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000,
    ]);
  });
  it("jitters between half and all of the base, never above 30 s", () => {
    expect(backoffDelay(2, () => 0)).toBe(2000);
    expect(backoffDelay(9, () => 0)).toBe(15000);
    for (let n = 0; n < 12; n++) expect(backoffDelay(n)).toBeLessThanOrEqual(30000);
  });
});

describe("parseFrame", () => {
  const at = "2026-12-18T10:00:00Z";
  it("reads the four kinds", () => {
    expect(parseFrame(JSON.stringify({ type: "ready", at, heartbeat_seconds: 25 }))).toEqual({
      type: "ready",
      heartbeatSeconds: 25,
    });
    expect(parseFrame(JSON.stringify({ type: "heartbeat", at }))).toEqual({ type: "heartbeat" });
    expect(parseFrame(JSON.stringify({ type: "resync", at }))).toEqual({ type: "resync" });
    expect(
      parseFrame(
        JSON.stringify({ type: "event", id: "e1", name: "order.status", at, data: { a: 1 } }),
      ),
    ).toEqual({ type: "event", id: "e1", name: "order.status", data: { a: 1 } });
  });
  it.each([
    ["binary", new ArrayBuffer(2)],
    ["not json", "{"],
    ["an array", "[]"],
    ["no type", JSON.stringify({ at: "x" })],
    ["unknown type", JSON.stringify({ type: "boom", at: "x" })],
    ["no at", JSON.stringify({ type: "heartbeat" })],
    ["ready without a beat", JSON.stringify({ type: "ready", at: "x" })],
    ["ready with 0 s", JSON.stringify({ type: "ready", at: "x", heartbeat_seconds: 0 })],
    ["event without id", JSON.stringify({ type: "event", name: "a.b", at: "x", data: {} })],
    [
      "event with data null",
      JSON.stringify({ type: "event", id: "1", name: "a.b", at: "x", data: null }),
    ],
  ])("rejects %s", (_n, raw) => {
    expect(parseFrame(raw)).toBeNull();
  });
});

describe("parseAlert and alertTarget", () => {
  it("accepts a whole alert and refuses an unknown kind or a bad id", () => {
    expect(parseAlert({ ...alert() })).not.toBeNull();
    expect(parseAlert({ ...alert(), kind: "nope" })).toBeNull();
    expect(parseAlert({ ...alert(), order_id: "x" })).toBeNull();
    expect(parseAlert({ ...alert(), order_id: undefined } as never)).toBeNull();
  });
  it("leads to the order, else the driver, else nowhere", () => {
    expect(alertTarget(alert({ driver_id: ID }), "logistics")).toEqual({
      kind: "order",
      path: `/commandes/${ID}`,
    });
    expect(alertTarget(alert({ order_id: null, driver_id: ID }), "logistics")).toEqual({
      kind: "driver",
      path: `/livreurs/${ID}`,
    });
    expect(alertTarget(alert({ order_id: null }), "logistics")).toBeNull();
    // DR19: the accountant (cashGap) gets no link to the driver page it cannot open; management (cashEscalated) may open it
    expect(alertTarget(alert({ order_id: null, driver_id: ID }), "accountant")).toBeNull();
    expect(alertTarget(alert({ order_id: null, driver_id: ID }), "management")?.kind).toBe(
      "driver",
    );
  });
});

describe("createSeen", () => {
  it("says false for a repeat and forgets the oldest past the cap", () => {
    const seen = createSeen(2);
    expect(seen.add("a")).toBe(true);
    expect(seen.add("a")).toBe(false);
    seen.add("b");
    seen.add("c");
    expect(seen.size).toBe(2);
    expect(seen.add("a")).toBe(true);
  });
});

describe("addAlert", () => {
  it("puts the newest first, keeps 5, and ignores the same id", () => {
    let list: LiveAlert[] = [];
    for (let i = 1; i <= 7; i++) list = addAlert(list, alert({ alert_id: `a${i}` }));
    expect(list.map((a) => a.alert_id)).toEqual(["a7", "a6", "a5", "a4", "a3"]);
    expect(addAlert(list, alert({ alert_id: "a5" })).map((a) => a.alert_id)).toEqual(
      list.map((a) => a.alert_id),
    );
  });
});

describe("BO-16 R804: a claim waiting for an answer", () => {
  const late = () =>
    alert({
      kind: "claimAnswerLate",
      rule: "R804",
      recipient_role: "customer_service",
      order_id: null,
      driver_id: null,
      tracking_number: null,
      ticket_ref: "T-2041",
    });
  it("BO-16 R804 reads the alert: ticket_ref a string, null or missing", () => {
    expect(ALERT_KINDS).toContain("claimAnswerLate");
    const without: Record<string, unknown> = { ...late() };
    delete without.ticket_ref;
    for (const data of [late(), { ...late(), ticket_ref: null }, without])
      expect(parseAlert({ ...data })).toEqual(data);
    expect(parseAlert({ ...late(), ticket_ref: 2041 })).toBeNull();
  });
  it("BO-16 R804 names the claim and leads to it, only for a role that opens claims", () => {
    expect(alertNumber(late())).toBe("T-2041");
    expect(alertNumber({ ...late(), ticket_ref: null })).toBe("–");
    expect(alertTarget(late(), "customer_service")).toEqual({
      kind: "claim",
      path: "/reclamations/T-2041",
    });
    expect(alertTarget(late(), "cashier")).toBeNull();
    expect(alertTarget({ ...late(), ticket_ref: null }, "customer_service")).toBeNull();
  });
});

describe("GES-03 R302: a paper of a vehicle is ending", () => {
  const paper = {
    vehicle_id: "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c01",
    plate: "123 TU 4567",
    paper: "insurance",
    until: "2027-01-03",
  };
  const ending = (vehicle_paper: unknown = paper): Record<string, unknown> => ({
    ...alert({
      kind: "vehiclePaperEnding",
      rule: "R302",
      recipient_role: "logistics",
      order_id: null,
      driver_id: "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01",
      tracking_number: null,
    }),
    vehicle_paper,
  });
  it("GES-03 reads the alert, with the paper, a null or no `vehicle_paper` (older frames)", () => {
    const without: Record<string, unknown> = { ...ending() };
    delete without.vehicle_paper;
    for (const data of [ending(), ending({ ...paper, plate: null }), ending(null), without])
      expect(parseAlert({ ...data })).toEqual(data);
    for (const bad of [
      "123 TU 4567",
      { ...paper, vehicle_id: "1" },
      { ...paper, plate: 12 },
      { ...paper, paper: "licence" },
      { ...paper, until: "3 janv." },
    ])
      expect(parseAlert({ ...ending(bad) })).toBeNull();
  });
  it("GES-03 names the plate and opens the vehicle, not its driver, for the roles of DR19", () => {
    const data = parseAlert({ ...ending() })!;
    expect(alertNumber(data)).toBe("123 TU 4567");
    expect(alertTarget(data, "logistics")).toEqual({
      kind: "vehicle",
      path: `/flotte/${paper.vehicle_id}`,
    });
    expect(alertTarget(data, "cashier")).toBeNull();
    expect(alertNumber(parseAlert({ ...ending({ ...paper, plate: null }) })!)).toBe("–");
  });
});

describe("CASH_ALERT_KINDS (R701: what makes A22 read again)", () => {
  it("is the cash kinds of the alerts, and only them", () => {
    expect([...CASH_ALERT_KINDS].sort()).toEqual(
      [
        "cashCeiling",
        "cashCollectionGap",
        "cashEscalated",
        "cashGap",
        "cashNotRemitted",
        "ceilingWarn",
      ].sort(),
    );
    for (const kind of CASH_ALERT_KINDS) expect(ALERT_KINDS).toContain(kind);
  });
});

describe("parseAlert: created_at (shown on the notice)", () => {
  it("refuses a notice whose created_at is missing or is not a date", () => {
    for (const created_at of [undefined, null, 12, "", "yesterday", "2026-13-45T99:00:00Z"])
      expect(parseAlert({ ...alert(), created_at } as never), String(created_at)).toBeNull();
    expect(parseAlert({ ...alert(), created_at: "2026-12-18T10:00:00.123+01:00" })).not.toBeNull();
  });
});

describe("alertNames (#342): no two notices are named the same", () => {
  type Item = { alert_id: string; created_at: string; text: string };
  const item = (alert_id: string, created_at: string, text = "Caisse"): Item => ({
    alert_id,
    created_at,
    text,
  });
  const names = (items: Item[]) =>
    Object.fromEntries(
      alertNames(
        items,
        (a) => `${a.text}, ${a.created_at.slice(11, 16)}`,
        (name, rank) => `${name} (${rank})`,
      ),
    );

  it("leaves names that already differ, by their text or their time", () => {
    expect(
      names([
        item("c", "2026-12-18T10:05:00Z"),
        item("b", "2026-12-18T10:00:00Z", "Écart"),
        item("a", "2026-12-18T10:00:00Z"),
      ]),
    ).toEqual({ a: "Caisse, 10:00", b: "Écart, 10:00", c: "Caisse, 10:05" });
  });

  it("ranks the later ones of the same minute, counted from the oldest, whatever the order they arrived in", () => {
    // newest arrival first, as the tray holds them
    expect(
      names([
        item("first", "2026-12-18T10:00:01Z"),
        item("last", "2026-12-18T10:00:50Z"),
        item("middle", "2026-12-18T10:00:30Z"),
      ]),
    ).toEqual({
      first: "Caisse, 10:00",
      middle: "Caisse, 10:00 (2)",
      last: "Caisse, 10:00 (3)",
    });
  });

  it("at the very same instant, the one that arrived first is the oldest", () => {
    expect(
      names([item("second", "2026-12-18T10:00:00Z"), item("first", "2026-12-18T10:00:00Z")]),
    ).toEqual({ first: "Caisse, 10:00", second: "Caisse, 10:00 (2)" });
  });
});

describe("LIV-11 the alert of a driver who cannot work (R302)", () => {
  const driver_id = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d01";
  const data = {
    alert_id: "5f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b2003",
    kind: "driverUnavailable",
    rule: "R302",
    recipient_role: "logistics",
    driver_id,
    order_id: null,
    tracking_number: null,
    created_at: "2026-12-24T09:00:00Z",
  };

  it("LIV-11: is read, and leads Logistique to the driver's page", () => {
    const alert = parseAlert(data);
    expect(alert).not.toBeNull();
    expect(alertTarget(alert!, "logistics")).toEqual({
      kind: "driver",
      path: `/livreurs/${driver_id}`,
    });
  });
});
