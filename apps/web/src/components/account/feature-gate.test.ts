import { describe, expect, it } from "vitest";
import { profilePort } from "@/lib/data";
import { featureAvailable, type AccountFeature } from "./feature-available";

const FEATURES: AccountFeature[] = ["email", "addressBook", "invoices", "claims"];

/** GH-20 (20-d, RV-28): with `account` on, a screen is shown only when the API has its route. */
describe("feature gate", () => {
  it.each(FEATURES)("%s is on the api adapter (it has its routes)", (f) => {
    expect(featureAvailable(profilePort("auth,orders,pricing,account", "fr"), f)).toBe(true);
  });

  it.each(FEATURES)("%s is on on the mock adapter (flag off: nothing changes)", (f) => {
    expect(featureAvailable(profilePort("", "fr"), f)).toBe(true);
    expect(featureAvailable(profilePort(undefined, "fr"), f)).toBe(true);
  });
});
