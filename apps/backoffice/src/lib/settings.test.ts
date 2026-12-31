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
  formatTime,
  isKeptSetting,
  refuseSettingChange,
  withdrawState,
  withdrawSettingChange,
  CHANGE_VIEWS,
  parseKgToGrams,
  parseSettingTexts,
  parseSettingPlace,
  splitPoint,
  fetchAllPending,
  groupSettings,
  parseSettingValue,
  pendingFor,
  settingRefusalOf,
  type Setting,
  type SettingChange,
  aboveCeiling,
} from "./settings";

const setting = (name: string, over: Partial<Setting> = {}): Setting => ({
  setting: name as Setting["setting"],
  unit: "count",
  value: 3,
  texts: null,
  point: null,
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
  texts_before: null,
  texts_after: null,
  point_before: null,
  point_after: null,
  status: "pending",
  outdated: false,
  requested_by: "acc-admin",
  requested_by_name: "Admin Test",
  requested_at: "2026-12-01T08:00:00Z",
  approved_by: null,
  approved_by_name: null,
  approved_at: null,
  closed_by: null,
  closed_by_name: null,
  closed_at: null,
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
  it("R803 GH-239: the claims cap has its own card, after the alerts", () => {
    const groups = groupSettings([
      setting("promise_express_hours"),
      setting("claims_per_hour"),
      setting("driver_alerts_window_hours"),
    ]);
    expect(groups.map((g) => [g.group, g.items.map((s) => s.setting)])).toEqual([
      ["alerts", ["driver_alerts_window_hours"]],
      ["claims", ["claims_per_hour"]],
      ["promise", ["promise_express_hours"]],
    ]);
  });
  it("ZA3 the four delivery settings have their own card, in this order", () => {
    const groups = groupSettings(
      [
        "code_value_threshold_millimes",
        "claims_per_hour",
        "depot_keeping_hours",
        "delivery_attempts_max",
        "recipient_answer_hours",
      ].map((name) => setting(name)),
    );
    expect(groups.map((g) => [g.group, g.items.map((s) => s.setting)])).toEqual([
      [
        "delivery",
        [
          "delivery_attempts_max",
          "recipient_answer_hours",
          "depot_keeping_hours",
          "code_value_threshold_millimes",
        ],
      ],
      ["claims", ["claims_per_hour"]],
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
  it("R205 R208 R801 R802 R804 ZA4: the price card, and the claim values on the claims card", () => {
    const price = [
      "quote_validity_minutes",
      "weight_tolerance_flat_g",
      "weight_tolerance_flat_up_to_g",
      "weight_tolerance_percent",
    ];
    const claims = [
      "claim_report_delay_hours",
      "claim_flat_cap_millimes",
      "claim_reopen_days",
      "claim_answer_hours",
      "claims_per_hour",
    ];
    const groups = groupSettings([...claims, ...price].reverse().map((name) => setting(name)));
    expect(groups.map((g) => [g.group, g.items.map((s) => s.setting)])).toEqual([
      ["price", price],
      ["claims", claims],
    ]);
    expect([...price, ...claims].filter(isKeptSetting)).toEqual([...price, ...claims.slice(0, -1)]);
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
  it("ZA4: a refused or withdrawn request is final; only the asker withdraws, outdated too", () => {
    for (const status of ["refused", "withdrawn"] as const) {
      expect(changeState(change({ status, outdated: false }))).toBe(status);
      expect(approveState(change({ status }), "acc-management")).toBe("none");
      expect(withdrawState(change({ status }), "acc-admin")).toBe(false);
    }
    expect(withdrawState(change(), "acc-admin")).toBe(true);
    expect(withdrawState(change({ outdated: true }), "acc-admin")).toBe(true);
    expect(withdrawState(change(), "acc-other-admin")).toBe(false);
    expect(withdrawState(change({ status: "approved" }), "acc-admin")).toBe(false);
  });
  it("R805 ZA4: refuse and withdraw post to their routes with the key", async () => {
    const seen: string[] = [];
    const client = createApiClient({
      baseUrl: "http://x",
      fetch: async (request) => {
        seen.push(`${new URL(request.url).pathname} ${request.headers.get("Idempotency-Key")}`);
        return Response.json(change());
      },
    });
    await refuseSettingChange(client, "c1", "k1");
    await withdrawSettingChange(client, "c1", "k2");
    expect(seen).toEqual([
      "/v1/setting-changes/c1/refuse k1",
      "/v1/setting-changes/c1/withdraw k2",
    ]);
  });
  it("ZA4: every state has a view", () => {
    expect(CHANGE_VIEWS).toEqual(["pending", "approved", "closed", "all"]);
    expect(changesQuery("closed")).toEqual({ status: ["refused", "withdrawn"] });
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

describe("FE-02 FE-03 times, weights and texts", () => {
  const rules = { nullable: true, minimum: 0, maximum: 1439, current: null };
  const value = (text: string, unit: string, over: object = {}) =>
    parseSettingValue(text, false, { ...rules, unit, ...over }, "fr");

  it("FE-02: reads a time typed as HH:MM, in Latin or Arabic-Indic digits", () => {
    for (const text of ["7:30", "07:30", " ٠٧:٣٠ "])
      expect(value(text, "time")).toEqual({ ok: true, value: 450 });
    expect(value("23:59", "time")).toEqual({ ok: true, value: 1439 });
    expect(value("00:00", "time")).toEqual({ ok: true, value: 0 });
    for (const text of ["24:00", "7:60", "730", "7h30", "7:5"])
      expect(value(text, "time")).toEqual({ ok: false, error: "invalidTime" });
    expect(formatTime(450)).toBe("07:30");
  });

  it("FE-03: reads kilograms to whole grams without a float", () => {
    expect(parseKgToGrams("2,5")).toBe(2500);
    expect(parseKgToGrams("0.1")).toBe(100);
    expect(parseKgToGrams("٠٫٥")).toBe(500);
    expect(parseKgToGrams("999.9")).toBe(999_900);
    for (const text of ["0,05", "0,25", "1,0005", "-1", "2kg", ""])
      expect(parseKgToGrams(text)).toBeNull();
    const grams = { minimum: 100, maximum: 999_900 };
    expect(value("0", "grams", grams)).toEqual({ ok: false, error: "bounds" });
    expect(value("1000", "grams", grams)).toEqual({ ok: false, error: "bounds" });
  });

  it("FE-02 FE-03: reads nothing set", () => {
    expect(displayValue(null, "time")).toEqual({ kind: "toSet" });
    expect(displayValue(null, "texts")).toEqual({ kind: "toSet" });
    expect(displayValue(null, "grams")).toEqual({ kind: "noLimit" });
    expect(displayValue(null, "centimeters")).toEqual({ kind: "noLimit" });
    expect(displayValue(450, "time")).toEqual({ kind: "time", hhmm: "07:30" });
  });

  it("FE-03: a text needs the three languages, 1000 characters at most, and a change", () => {
    const current = { fr: "Armes", ar: "أسلحة", en: "Weapons" };
    const parse = (over: Partial<typeof current>, off = false) =>
      parseSettingTexts({ ...current, ...over }, off, { nullable: true, current });
    expect(parse({})).toEqual({ ok: false, error: "unchanged" });
    expect(parse({ fr: " Armes " })).toEqual({ ok: false, error: "unchanged" });
    expect(parse({ ar: "  " })).toEqual({ ok: false, error: "textsRequired", lang: "ar" });
    expect(parse({ en: "a".repeat(1001) })).toEqual({
      ok: false,
      error: "textsTooLong",
      lang: "en",
    });
    expect(parse({ en: "a".repeat(1000) })).toMatchObject({ ok: true });
    expect(parse({}, true)).toEqual({ ok: true, texts: null });
    expect(
      parseSettingTexts({ fr: "", ar: "", en: "" }, true, { nullable: true, current: null }),
    ).toEqual({ ok: false, error: "unchanged" });
  });
});

describe("AL20: the number drivers call", () => {
  const rules = {
    unit: "phone",
    nullable: true,
    minimum: 21_600_000_000,
    maximum: 21_699_999_999,
    current: null,
  };
  const value = (text: string, off = false, over: object = {}) =>
    parseSettingValue(text, off, { ...rules, ...over }, "fr");

  it("reads a Tunisian number, however typed, to its digits", () => {
    for (const text of ["71 234 567", "+216 71 234 567", "0021671234567", "٧١٢٣٤٥٦٧"])
      expect(value(text), text).toEqual({ ok: true, value: 21_671_234_567 });
    for (const text of ["71 234 56", "+33 1 23 45 67 89", "abc"])
      expect(value(text), text).toEqual({ ok: false, error: "invalidPhone" });
    expect(value("")).toEqual({ ok: false, error: "required" });
  });

  it("takes the number away, and refuses the one in force", () => {
    expect(value("", true, { current: 21_671_234_567 })).toEqual({ ok: true, value: null });
    expect(value("71234567", false, { current: 21_671_234_567 })).toEqual({
      ok: false,
      error: "unchanged",
    });
  });

  it("shows the number, or that it is to set, on the dispatch card", () => {
    expect(displayValue(21_671_234_567, "phone")).toEqual({
      kind: "phone",
      phone: "+21671234567",
    });
    expect(displayValue(null, "phone")).toEqual({ kind: "toSet" });
    expect(groupSettings([setting("driver_manager_phone")]).map((g) => g.group)).toEqual([
      "dispatch",
    ]);
  });
});

describe("FE-12: the head office, an address and a point", () => {
  const draft = { fr: " Rue A ", ar: "نهج أ", en: "A Street", lat: "36.80650", lng: "10.18150" };
  const address = { fr: "Rue A", ar: "نهج أ", en: "A Street" };
  const point = { lat: 36.8065, lng: 10.1815 };
  const none = { texts: null, point: null };
  const parse = (over: object, off = false, current: typeof none | object = none) =>
    parseSettingPlace(
      { ...draft, ...over },
      off,
      current as Parameters<typeof parseSettingPlace>[2],
    );

  it("FE-12: sends the trimmed address and the point; commas and Arabic-Indic digits are read", () => {
    expect(parse({})).toEqual({ ok: true, texts: address, point });
    expect(parse({ lat: "36,80650", lng: " ١٠٫١٨١٥ " })).toEqual({
      ok: true,
      texts: address,
      point,
    });
    expect(parse({ lat: "36.80650, 10.18150", lng: "" })).toEqual({
      ok: true,
      texts: address,
      point,
    });
  });

  it("FE-12: every language, one line of at most 300 characters, and a point in degrees", () => {
    expect(parse({ ar: "  " })).toEqual({ ok: false, error: "addressRequired", field: "ar" });
    expect(parse({ en: "x".repeat(301) })).toEqual({
      ok: false,
      error: "addressTooLong",
      field: "en",
    });
    expect(parse({ fr: "Rue A\n1000 Tunis" })).toMatchObject({
      texts: { fr: "Rue A 1000 Tunis" },
    });
    expect(parse({ lat: "" })).toEqual({ ok: false, error: "pointRequired", field: "lat" });
    expect(parse({ lng: "" })).toEqual({ ok: false, error: "pointRequired", field: "lng" });
    for (const lat of ["x", "91", "-90.1", "36.8.1"])
      expect(parse({ lat }), lat).toEqual({ ok: false, error: "pointInvalid", field: "lat" });
    expect(parse({ lng: "181" })).toEqual({ ok: false, error: "pointInvalid", field: "lng" });
  });

  it("FE-12: a point outside Tunisia, such as a swapped pair, is refused", () => {
    const outside = { ok: false, error: "pointOutside" };
    expect(parse({ lat: "10.18150", lng: "36.80650" })).toEqual({ ...outside, field: "lat" });
    expect(parse({ lng: "2.35" })).toEqual({ ...outside, field: "lng" });
  });

  it("FE-12: the same place is unchanged; taking away needs a place in force", () => {
    const current = { texts: address, point };
    expect(parse({}, false, current)).toEqual({ ok: false, error: "unchanged" });
    expect(parse({ lat: "36.81" }, false, current)).toMatchObject({ ok: true });
    expect(parse({}, true, current)).toEqual({ ok: true, texts: null, point: null });
    expect(parse({}, true)).toEqual({ ok: false, error: "unchanged" });
  });

  it("FE-12: splits a pasted pair, and nothing else", () => {
    expect(splitPoint("36.80650, 10.18150")).toEqual({ lat: "36.80650", lng: "10.18150" });
    expect(splitPoint(" 36.8 10.1 ")).toEqual({ lat: "36.8", lng: "10.1" });
    expect(splitPoint("-33.9;18.4")).toEqual({ lat: "-33.9", lng: "18.4" });
    for (const one of ["36,80650", "36.80650", "36.8, x", ""]) expect(splitPoint(one)).toBeNull();
  });

  it("FE-12: the card of the head office, shown as to set until it has a value", () => {
    expect(groupSettings([setting("head_office", { unit: "place" })]).map((g) => g.group)).toEqual([
      "office",
    ]);
    expect(displayValue(null, "place")).toEqual({ kind: "toSet" });
  });
});

describe("R207 a surcharge amount and its ceiling", () => {
  it("is refused above the ceiling, from either side, when both are known", () => {
    expect(aboveCeiling({ side: "amount", other: 2000 }, 5000)).toBe(true);
    expect(aboveCeiling({ side: "amount", other: 2000 }, 2000)).toBe(false);
    expect(aboveCeiling({ side: "ceiling", other: 5000 }, 2000)).toBe(true);
    expect(aboveCeiling({ side: "amount", other: null }, 5000)).toBe(false);
  });

  it("has its own words for the API's reason, on a request and on an approval", () => {
    const body = { error: { code: "RULE_REFUSED", fields: [{ reason: "amountAboveCeiling" }] } };
    expect(settingRefusalOf(422, body)).toBe("amountAboveCeiling");
  });
});
