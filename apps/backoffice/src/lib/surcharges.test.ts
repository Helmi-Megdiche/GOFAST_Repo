import { describe, expect, it } from "vitest";
import {
  canSwitchSurcharge,
  isComplete,
  surchargeRefusalOf,
  surchargeValues,
  type Surcharge,
} from "./surcharges";

const night: Surcharge = {
  code: "night",
  active: false,
  amount_millimes: 1000,
  ceiling_millimes: 2000,
  start_hour: 20,
  end_hour: null,
};

describe("DR15 R207 surcharges", () => {
  it("lets operations and admin switch", () => {
    expect(canSwitchSurcharge("operations")).toBe(true);
    expect(canSwitchSurcharge("admin")).toBe(true);
    expect(canSwitchSurcharge("management")).toBe(false);
  });
  it("is complete only with an amount, a ceiling and, at night, both hours", () => {
    expect(isComplete(night)).toBe(false);
    expect(isComplete({ ...night, end_hour: 6 })).toBe(true);
    expect(isComplete({ ...night, code: "rain", start_hour: null })).toBe(true);
    expect(isComplete({ ...night, code: "rain", ceiling_millimes: null })).toBe(false);
  });
  it("names the setting of each value", () => {
    expect(surchargeValues(night).map((v) => [v.setting, v.unit, v.value])).toEqual([
      ["night_surcharge_millimes", "millimes", 1000],
      ["night_ceiling_millimes", "millimes", 2000],
      ["night_start_hour", "hour", 20],
      ["night_end_hour", "hour", null],
    ]);
    expect(surchargeValues({ ...night, code: "rain" })).toHaveLength(2);
  });
  it("R207 names the incomplete refusal", () => {
    const body = { error: { code: "RULE_REFUSED", fields: [{ reason: "surchargeIncomplete" }] } };
    expect(surchargeRefusalOf(422, body)).toBe("incomplete");
    expect(surchargeRefusalOf(403, {})).toBe("forbidden");
    expect(surchargeRefusalOf(500, {})).toBeNull();
  });
});
