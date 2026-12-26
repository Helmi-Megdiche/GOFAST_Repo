import { describe, expect, it } from "vitest";
import { loadContractChecker } from "./check";

const contract = loadContractChecker();

const catalog = {
  offers: [
    {
      code: "express",
      from_price_millimes: 15_000,
      packaging_price_millimes: null,
      cutoff_time: null,
    },
  ],
  parcel_types: [{ code: "small", max_weight_g: null, max_side_cm: null }],
  forbidden_objects: null,
  extras: [{ code: "fragile", fee_millimes: 1_100 }],
  terms: {
    quote_validity_minutes: 15,
    claim_report_delay_hours: 48,
    claim_answer_hours: 48,
    promise_express_hours: 12,
    promise_standard_days: 1,
  },
  zones: [],
};
const error = (code: string) => ({ error: { code, message: "x", fields: [], trace_id: "tr-1" } });

describe("mock-vs-contract check (#183 change 2)", () => {
  it("accepts an answer the API gives", () => {
    expect(
      contract.problems({ method: "GET", url: "/v1/services", status: 200, body: catalog }),
    ).toEqual([]);
  });

  it("takes absolute URLs, queries and a trailing slash", () => {
    expect(
      contract.problems({
        method: "get",
        url: "http://localhost:3200/v1/services/?lang=fr",
        status: 200,
        body: catalog,
      }),
    ).toEqual([]);
  });

  it("refuses a route the contract does not have", () => {
    expect(contract.problems({ method: "GET", url: "/v1/nope", status: 200, body: {} })).toEqual([
      "GET /v1/nope → 200: no such route in the contract",
    ]);
  });

  it("refuses a method the route does not have", () => {
    expect(contract.problems({ method: "DELETE", url: "/v1/services", status: 204 })[0]).toMatch(
      /no such route/,
    );
  });

  it("refuses a status the operation never answers", () => {
    expect(
      contract.problems({ method: "GET", url: "/v1/services", status: 418, body: {} })[0],
    ).toMatch(/never answers 418 \(contract lists /);
  });

  it("refuses a body that does not match the schema, naming the field", () => {
    const [problem] = contract.problems({
      method: "GET",
      url: "/v1/services",
      status: 200,
      body: { ...catalog, offers: [{ ...catalog.offers[0], from_price_millimes: "15" }] },
    });
    expect(problem).toMatch(/body\/offers\/0\/from_price_millimes must be integer/);
  });

  it("refuses a missing body when the contract expects one", () => {
    expect(contract.problems({ method: "GET", url: "/v1/services", status: 200 })).toEqual([
      "GET /v1/services → 200: the contract expects a JSON body, none sent",
    ]);
  });

  it("checks error bodies too: an error without trace_id is refused", () => {
    expect(
      contract.problems({
        method: "GET",
        url: "/v1/me",
        status: 401,
        body: { error: { code: "AUTH_REQUIRED" } },
      }).length,
    ).toBeGreaterThan(0);
    expect(
      contract.problems({
        method: "GET",
        url: "/v1/me",
        status: 401,
        body: error("AUTH_REQUIRED"),
      }),
    ).toEqual([]);
  });

  it("matches path parameters", () => {
    expect(contract.operationFor("POST", "/v1/orders/abc-123/cancel")).toBe(
      "POST /v1/orders/{id}/cancel",
    );
    expect(contract.operationFor("GET", "/v1/orders")).toBe("GET /v1/orders");
  });

  it("assert throws one error listing the problems", () => {
    expect(() => contract.assert({ method: "GET", url: "/v1/nope", status: 200 })).toThrow(
      /Fake answer not allowed by the contract:\n {2}GET \/v1\/nope/,
    );
  });
});
