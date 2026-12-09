import { describe, expect, it } from "vitest";
import { profilePort } from "@/lib/data";
import { featureAvailable, type AccountFeature } from "./feature-available";

/** Screens with no API route yet. The address book left this list in 20-e (8 routes under /v1/me). */
const HIDDEN: AccountFeature[] = ["email", "invoices", "claims"];
const FEATURES: AccountFeature[] = [...HIDDEN, "addressBook"];

/** GH-20 (20-d, RV-28): with `account` on, a screen without an API route is hidden, not filled with mock data. */
describe("feature gate", () => {
  it.each(HIDDEN)(
    "%s is off on the api adapter (the screen says so, children never mount)",
    (f) => {
      expect(featureAvailable(profilePort("auth,orders,pricing,account", "fr"), f)).toBe(false);
    },
  );

  it("addressBook is on the api adapter (20-e: it has its routes)", () => {
    expect(featureAvailable(profilePort("auth,orders,pricing,account", "fr"), "addressBook")).toBe(
      true,
    );
  });

  it.each(FEATURES)("%s is on on the mock adapter (flag off: nothing changes)", (f) => {
    expect(featureAvailable(profilePort("", "fr"), f)).toBe(true);
    expect(featureAvailable(profilePort(undefined, "fr"), f)).toBe(true);
  });
});
