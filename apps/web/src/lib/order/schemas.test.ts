import { describe, expect, it } from "vitest";
import {
  parcelSchema,
  parcelWeightsG,
  parseCount,
  parseWeightG,
  newPasswordSchema,
  signUpSchema,
} from "./schemas";

describe("parcel count and weights (PR 1b)", () => {
  it("accepts 1 to 10 parcels, in Latin or Arabic-Indic digits, and nothing else", () => {
    expect(["1", "5", "10", "٣"].map(parseCount)).toEqual([1, 5, 10, 3]);
    for (const bad of ["", "0", "11", "99", "1.5", "-1", "abc", "010"]) {
      expect(parseCount(bad), bad).toBeNull();
    }
  });

  it("reads a weight in whole grams without a float", () => {
    expect(parseWeightG("2,5")).toBe(2_500);
    expect(parseWeightG("0.1")).toBe(100);
    expect(parseWeightG("٢")).toBe(2_000);
    expect(parseWeightG("2,55")).toBeNull();
    expect(parseWeightG("0")).toBeNull();
  });

  it("needs one readable weight for each of the first `count` parcels", () => {
    expect(parcelWeightsG("3", ["1", "2,5", "4"])).toEqual([1_000, 2_500, 4_000]);
    expect(parcelWeightsG("2", ["1", "2", "not read"])).toEqual([1_000, 2_000]);
    expect(parcelWeightsG("3", ["1", "2"])).toBeNull();
    expect(parcelWeightsG("2", ["1", "x"])).toBeNull();
    expect(
      parcelWeightsG(
        "11",
        Array.from({ length: 11 }, () => "1"),
      ),
    ).toBeNull();
  });

  it("the form shows the error under the weight of the parcel that is wrong", () => {
    const result = parcelSchema("fr").safeParse({
      type: "small",
      count: "3",
      weights: ["1", "", "2"],
      content: "Livres",
      declaredValue: "",
      fragile: false,
      packaging: false,
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.map((issue) => [issue.path.join("."), issue.message])).toEqual([
      ["weights.1", "weightInvalid"],
    ]);
  });
});

describe("sign-up: the merchant's invoice fields (PRO-01, FIN-01)", () => {
  const values = {
    kind: "merchant",
    name: "Boutique Test",
    phone: "20 123 456",
    email: "",
    password: "motdepasse-ok",
    terms: true,
    taxNumber: "",
    billingAddress: "",
  };
  const paths = (over: Record<string, unknown>) =>
    signUpSchema.safeParse({ ...values, ...over }).error?.issues.map((i) => i.path.join(".")) ?? [];

  it("PRO-01: both are optional, and a valid tax number passes", () => {
    expect(paths({})).toEqual([]);
    expect(paths({ taxNumber: " 1234567A/M/000 ", billingAddress: "5 rue Exemple" })).toEqual([]);
  });

  it("PRO-01: an invalid tax number is refused on its field, with the other errors", () => {
    expect(paths({ taxNumber: "ABC" })).toEqual(["taxNumber"]);
    expect(paths({ taxNumber: "ABC", name: "" }).sort()).toEqual(["name", "taxNumber"]);
  });

  it("PRO-01: a customer is never blocked by a hidden merchant value", () => {
    expect(paths({ kind: "customer", taxNumber: "ABC" })).toEqual([]);
  });
});

describe("SEC4 R101: a new password on the sign-up and reset forms", () => {
  const values = {
    kind: "customer",
    name: "Test Client",
    phone: "20 123 456",
    email: "prenom.nomtest@example.tn",
    password: "motdepasse-ok",
    terms: true,
    taxNumber: "",
    billingAddress: "",
  };
  const said = (over: Record<string, unknown>) =>
    signUpSchema.safeParse({ ...values, ...over }).error?.issues.map((i) => i.message) ?? [];

  it("the length first, then what is easy to guess, the own phone and e-mail name included", () => {
    expect(said({})).toEqual([]);
    expect(said({ password: "court" })).toEqual(["passwordTooShort"]);
    for (const password of ["1234567890", "aaaaaaaaaa", "+21620123456", "prenom.nomtest"]) {
      expect(said({ password }), password).toEqual(["passwordTooEasy"]);
    }
  });

  it("the own phone is said with the other errors of the form", () => {
    expect(said({ password: "+21620123456", terms: false }).sort()).toEqual([
      "passwordTooEasy",
      "termsRequired",
    ]);
  });

  it("the reset form knows the password alone", () => {
    const message = (password: string) =>
      newPasswordSchema.safeParse({ password }).error?.issues[0]?.message;
    expect(message("motdepasse-ok")).toBeUndefined();
    expect(message("court")).toBe("passwordTooShort");
    expect(message("1234567890")).toBe("passwordTooEasy");
  });
});
