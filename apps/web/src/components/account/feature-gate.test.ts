import { describe, expect, it } from "vitest";
import { profilePort } from "@/lib/data";
import { featureAvailable, type AccountFeature } from "./feature-available";

/** Screens with no API route yet. The address book left this list in 20-e, the claims in ESP-06 (GH-33, /v1/tickets). */
const HIDDEN: AccountFeature[] = ["email", "invoices"];
const FEATURES: AccountFeature[] = [...HIDDEN, "addressBook", "claims"];

/** GH-20 (20-d, RV-28): with `account` on, a screen without an API route is hidden, not filled with mock data. */
describe("feature gate", () => {
  it.each(HIDDEN)(
    "%s is off on the api adapter (the screen says so, children never mount)",
    (f) => {
      expect(featureAvailable(profilePort("auth,orders,pricing,account", "fr"), f)).toBe(false);
    },
  );

  it.each(["addressBook", "claims"] as const)(
    "%s is on the api adapter (it has its routes)",
    (f) => {
      expect(featureAvailable(profilePort("auth,orders,pricing,account", "fr"), f)).toBe(true);
    },
  );

  it.each(FEATURES)("%s is on on the mock adapter (flag off: nothing changes)", (f) => {
    expect(featureAvailable(profilePort("", "fr"), f)).toBe(true);
    expect(featureAvailable(profilePort(undefined, "fr"), f)).toBe(true);
  });
});
