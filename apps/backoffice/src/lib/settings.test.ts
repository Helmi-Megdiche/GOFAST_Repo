import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  approveState,
  canApproveChange,
  canAskChange,
  canReadSettings,
  changeState,
  changesQuery,
  displayValue,
  fetchAllPending,
  groupSettings,
  parseSettingValue,
  pendingFor,
  settingRefusalOf,
  type Setting,
  type SettingChange,
} from "./settings";

const setting = (name: string, over: Partial<Setting> = {}): Setting => ({
  setting: name as Setting["setting"],
  unit: "count",
  value: 3,
  nullable: false,
  minimum: 1,
  maximum: 10,
  changed_at: null,
  changed_by: null,
  ...over,
});
const change = (over: Partial<SettingChange> = {}): SettingChange => ({
  id: "c1",
  setting: "cash_ceiling_b2b_millimes",
  unit: "millimes",
  contract_id: null,
  company_id: null,
  company_name: null,
  value_before: 1,
  value_after: 2,
  status: "pending",
  outdated: false,
  requested_by: "acc-admin",
  requested_by_name: "Admin Test",
  requested_at: "2026-12-01T08:00:00Z",
  approved_by: null,
  approved_by_name: null,
  approved_at: null,
  ...over,
});
const error = (code: string, reason?: string) => ({
  error: { code, fields: reason ? [{ name: "x", reason }] : [] },
});

describe("DR34 rights on the settings", () => {
  it("lets management approve and admin ask", () => {
    expect([canReadSettings("admin"), canAskChange("admin"), canApproveChange("admin")]).toEqual([
      true,
      true,
      false,
    ]);
    expect([
      canReadSettings("management"),
      canAskChange("management"),
      canApproveChange("management"),
    ]).toEqual([true, false, true]);
    expect(canReadSettings("operations")).toBe(false);
  });
});

describe("DR34 the cards of A33", () => {
  it("groups the settings and keeps the unknown ones in a last card", () => {
    const groups = groupSettings([
      setting("promise_express_hours"),
      setting("brand_new_setting"),
      setting("cash_warn_percent"),
      setting("confirm_alert_express_minutes"),
    ]);
    expect(groups.map((g) => [g.group, g.items.map((s) => s.setting)])).toEqual([
      ["cash", ["cash_warn_percent"]],
      ["alerts", ["confirm_alert_express_minutes"]],
      ["promise", ["promise_express_hours"]],
      ["other", ["brand_new_setting"]],
    ]);
  });
  it("R702 GH-466: the driver's answer delay sits in the cash card, after the handover cut-off", () => {
    const groups = groupSettings([
      setting("cash_answer_hours"),
      setting("cash_handover_cutoff_hour"),
    ]);
    expect(groups.map((g) => [g.group, g.items.map((s) => s.setting)])).toEqual([
      ["cash", ["cash_handover_cutoff_hour", "cash_answer_hours"]],
    ]);
  });
  it("R212 R504 R505 BO-13: the four fees have their own card, after the thresholds", () => {
    const groups = groupSettings(
      [
        "travel_fee_millimes",
        "return_fee_millimes",
        "promise_express_hours",
        "retry_fee_millimes",
        "proof_distance_alert_m",
        "cancel_fee_millimes",
      ].map((name) => setting(name, { unit: "millimes" })),
    );
    expect(groups.map((g) => [g.group, g.items.map((s) => s.setting)])).toEqual([
      ["risk", ["proof_distance_alert_m"]],
      [
        "fees",
        ["cancel_fee_millimes", "retry_fee_millimes", "return_fee_millimes", "travel_fee_millimes"],
      ],
      ["promise", ["promise_express_hours"]],
    ]);
  });
  it("BO-15 XA6: the dispatch settings have their own card, after the fees", () => {
    const groups = groupSettings([
      setting("driver_presence_seconds"),
      setting("mission_refusals_alert"),
      setting("mission_offer_seconds"),
      setting("auto_dispatch_lead_minutes"),
      setting("travel_fee_millimes"),
      setting("driver_alerts_escalate_count"),
    ]);
    expect(groups.map((g) => [g.group, g.items.map((s) => s.setting)])).toEqual([
      ["fees", ["travel_fee_millimes"]],
      [
        "dispatch",
        [
          "auto_dispatch_lead_minutes",
          "mission_offer_seconds",
          "mission_refusals_alert",
          "driver_presence_seconds",
        ],
      ],
      ["alerts", ["driver_alerts_escalate_count"]],
    ]);
  });
  it("R209 BO-05: the two values of the refusals are on the risk card", () => {
    const groups = groupSettings([
      setting("auto_confirm_refusals_days", { unit: "days" }),
      setting("auto_confirm_refusals_count", { unit: "count" }),
    ]);
    expect(groups.map((g) => [g.group, g.items.map((s) => s.setting)])).toEqual([
      ["risk", ["auto_confirm_refusals_count", "auto_confirm_refusals_days"]],
    ]);
  });
  it("GES-02 XA5: the five document periods have their own card, in months", () => {
    const groups = groupSettings(
      [
        "document_vehicle_months",
        "document_driver_months",
        "document_contract_months",
        "document_customer_months",
        "document_order_months",
      ].map((name) => setting(name, { unit: "months" })),
    );
    expect(groups.map((g) => [g.group, g.items.map((s) => s.setting)])).toEqual([
      [
        "documents",
        [
          "document_order_months",
          "document_customer_months",
          "document_contract_months",
          "document_driver_months",
          "document_vehicle_months",
        ],
      ],
    ]);
    expect(displayValue(18, "months")).toEqual({ kind: "months", n: 18 });
    expect(displayValue(null, "months")).toEqual({ kind: "toSet" });
  });
  it("shows each unit, whole minutes as minutes, null as off", () => {
    expect(displayValue(null, "millimes")).toEqual({ kind: "off" });
    expect(displayValue(120, "seconds")).toEqual({ kind: "minutes", n: 2 });
    expect(displayValue(120, "seconds", true)).toEqual({ kind: "seconds", n: 120 });
    expect(displayValue(2500, "millimes")).toEqual({ kind: "money", millimes: 2500 });
    expect(displayValue(120, "seconds")).toEqual({ kind: "minutes", n: 2 });
    expect(displayValue(90, "seconds")).toEqual({ kind: "seconds", n: 90 });
    expect(displayValue(20, "hour")).toEqual({ kind: "hour", n: 20 });
    expect(displayValue(15, "minutes")).toEqual({ kind: "minutes", n: 15 });
    expect(displayValue(4, "furlongs")).toEqual({ kind: "number", n: 4 });
  });
});

describe("CC3 the request of a change", () => {
  const money = {
    unit: "millimes",
    nullable: false,
    minimum: 0,
    maximum: 100_000_000,
    current: 1000,
  };
  it("reads money in millimes and integers with any digits", () => {
    expect(parseSettingValue("2,5", false, money, "fr")).toEqual({ ok: true, value: 2500 });
    const n = { ...money, unit: "count", minimum: 1, maximum: 10, current: 3, nullable: true };
    expect(parseSettingValue("٧", false, n, "ar")).toEqual({ ok: true, value: 7 });
    expect(parseSettingValue("", true, n, "fr")).toEqual({ ok: true, value: null });
  });
  it("refuses empty, unreadable, out of bounds and unchanged values", () => {
    expect(parseSettingValue("", false, money, "fr")).toEqual({ ok: false, error: "required" });
    expect(parseSettingValue("1.2.3", false, money, "fr")).toEqual({ ok: false, error: "invalid" });
    expect(parseSettingValue("1", false, money, "fr")).toEqual({ ok: false, error: "unchanged" });
    const n = { ...money, unit: "count", minimum: 1, maximum: 10, current: 3 };
    expect(parseSettingValue("11", false, n, "fr")).toEqual({ ok: false, error: "bounds" });
    expect(parseSettingValue("2.5", false, n, "fr")).toEqual({ ok: false, error: "invalid" });
    expect(parseSettingValue("", true, n, "fr")).toEqual({ ok: false, error: "required" });
  });
});

describe("DR34 CC3 the requests list", () => {
  it("says whether a request is pending, outdated or approved, and who may approve", () => {
    expect(changeState(change())).toBe("pending");
    expect(changeState(change({ outdated: true }))).toBe("outdated");
    expect(changeState(change({ status: "approved" }))).toBe("approved");
    expect(approveState(change(), "acc-management")).toBe("approvable");
    expect(approveState(change(), "acc-admin")).toBe("own");
    expect(approveState(change({ outdated: true }), "acc-management")).toBe("outdated");
    expect(approveState(change({ status: "approved" }), "acc-management")).toBe("none");
  });
  it("builds the query of each view", () => {
    expect(changesQuery("pending")).toEqual({ status: ["pending"] });
    expect(changesQuery("approved")).toEqual({ status: ["approved"] });
    expect(changesQuery("all")).toEqual({});
  });
  it("finds the waiting request of a setting, not an outdated one", () => {
    const list = [
      change({ id: "old", outdated: true }),
      change({ id: "c", contract_id: "k1", setting: "credit_limit_millimes" }),
      change({ id: "live" }),
    ];
    expect(pendingFor(list, "cash_ceiling_b2b_millimes")?.id).toBe("live");
    expect(pendingFor(list, "credit_limit_millimes", "k1")?.id).toBe("c");
    expect(pendingFor(list, "credit_limit_millimes", "k2")).toBeUndefined();
  });
  it("walks every page of the pending requests", async () => {
    const client = createApiClient({
      baseUrl: "http://x",
      fetch: async (request) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        return Response.json(
          cursor
            ? { items: [change({ id: "b" })], next_cursor: null }
            : { items: [change({ id: "a" })], next_cursor: "2" },
        );
      },
    });
    const answer = await fetchAllPending(client);
    expect(answer.status === "ok" && answer.items.map((c) => c.id)).toEqual(["a", "b"]);
  });
  it("names the refusals", () => {
    expect(settingRefusalOf(403, error("SAME_ACTOR", "requestedBySelf"))).toBe("sameActor");
    expect(settingRefusalOf(422, error("RULE_REFUSED", "unchanged"))).toBe("unchanged");
    expect(settingRefusalOf(409, error("STATE_CONFLICT", "outdated"))).toBe("outdated");
    expect(settingRefusalOf(409, error("STATE_CONFLICT", "notApproved"))).toBe("notApproved");
    expect(settingRefusalOf(400, error("VALIDATION_FAILED", "invalid"))).toBe("invalid");
    expect(settingRefusalOf(503, {})).toBeNull();
  });
});
