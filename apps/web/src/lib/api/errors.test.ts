import { describe, expect, it } from "vitest";
import { NetworkError, fieldNamesOf, mapOrderFailure, traceIdOf } from "./errors";

const body = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "Texte du serveur", fields, trace_id: "tr-1" },
});

describe("mapOrderFailure: ErrorBody to the existing UI errors", () => {
  const table: [number, string, { name: string; reason: string }[], string][] = [
    [409, "KEY_REUSED", [], "idempotencyConflict"],
    [410, "QUOTE_EXPIRED", [], "quoteExpired"],
    [422, "RULE_REFUSED", [{ name: "departure", reason: "outOfZone" }], "outOfZone"],
    [
      422,
      "RULE_REFUSED",
      [{ name: "phone_check_id", reason: "phoneRequired" }],
      "phoneNotVerified",
    ],
    [
      422,
      "RULE_REFUSED",
      [{ name: "accepted_total_millimes", reason: "quoteChanged" }],
      "quoteExpired",
    ],
    [404, "NOT_FOUND", [], "quoteExpired"],
    [422, "RULE_REFUSED", [{ name: "quote_id", reason: "quoteChanged" }], "quoteExpired"],
    [422, "RULE_REFUSED", [{ name: "sender.slot", reason: "quoteChanged" }], "quoteExpired"],
    [422, "RULE_REFUSED", [{ name: "sender.address", reason: "addressMismatch" }], "quoteExpired"],
    [422, "RULE_REFUSED", [{ name: "fragile", reason: "priceUnavailable" }], "quoteExpired"],
    [
      422,
      "RULE_REFUSED",
      [{ name: "payment_mode", reason: "contractRequired" }],
      "paymentNotAllowed",
    ],
    // SEC3 R104: the same reason on another field is not about the payment on account.
    [422, "RULE_REFUSED", [{ name: "account", reason: "contractRequired" }], "contractLimit"],
    [
      422,
      "RULE_REFUSED",
      [{ name: "parcel.cod_millimes", reason: "contractRequired" }],
      "codNeedsContract",
    ],
    [
      422,
      "RULE_REFUSED",
      [{ name: "account", reason: "tooManyUnconfirmed" }],
      "tooManyUnconfirmed",
    ],
    [
      422,
      "RULE_REFUSED",
      [{ name: "recipient.phone", reason: "tooManyToRecipient" }],
      "tooManyToRecipient",
    ],
    [
      422,
      "RULE_REFUSED",
      [{ name: "freight_payer_accepted", reason: "freightPayerRequired" }],
      "freightPayerNotAccepted",
    ],
    // GH-182 R605: the API's reason and the mock's are one name, one message.
    [422, "RULE_REFUSED", [{ name: "payment_mode", reason: "returnFeeDue" }], "returnFeeDue"],
    // BOR8: a suspended customer, signed in or a guest.
    [422, "RULE_REFUSED", [{ name: "account", reason: "accountSuspended" }], "accountSuspended"],
    [422, "RULE_REFUSED", [{ name: "sender.slot", reason: "slotInvalid" }], "slotPast"],
    [422, "RULE_REFUSED", [{ name: "parcel.parcels", reason: "tooManyParcels" }], "orderInvalid"],
    [422, "RULE_REFUSED", [{ name: "x", reason: "newReason" }], "orderInvalid"],
    [400, "VALIDATION_FAILED", [{ name: "sender.name", reason: "required" }], "orderInvalid"],
    [403, "ACCESS_DENIED", [], "accountNotAllowed"],
    // CMD-03: the phone has a full account.
    [422, "RULE_REFUSED", [{ name: "sender.phone", reason: "accountExists" }], "accountExists"],
    [422, "RULE_REFUSED", [{ name: "recipient.phone", reason: "accountExists" }], "orderInvalid"],
  ];
  it.each(table)("%i %s %j gives %s", (status, code, fields, expected) => {
    expect(mapOrderFailure(status, body(code, fields))).toEqual({
      kind: "refused",
      error: expected,
    });
  });

  it("an answer that may hide a created order is a server error (no server text)", () => {
    const failed = mapOrderFailure(500, body("INTERNAL_ERROR"));
    expect(failed).toEqual({ kind: "server", traceId: "tr-1" });
    expect(JSON.stringify(failed)).not.toContain("Texte du serveur");
    expect(mapOrderFailure(409, body("STATE_CONFLICT"))).toMatchObject({ kind: "server" });
    // A 404 that is not the contract's body (a wrong route) proves nothing.
    expect(mapOrderFailure(404, "<html></html>")).toEqual({ kind: "server", traceId: null });
  });

  it("401 asks for sign-in, 429 is too many attempts", () => {
    expect(mapOrderFailure(401, body("AUTH_REQUIRED"))).toEqual({ kind: "signIn" });
    expect(mapOrderFailure(429, body("TOO_MANY_ATTEMPTS"))).toEqual({ kind: "tooManyAttempts" });
  });

  it("an answer that is not an ErrorBody is a server error without trace id", () => {
    expect(mapOrderFailure(502, "<html>bad gateway</html>")).toEqual({
      kind: "server",
      traceId: null,
    });
  });

  it("keeps the trace id for the error screen or the log", () => {
    expect(traceIdOf(body("INTERNAL_ERROR"))).toBe("tr-1");
    expect(traceIdOf(undefined)).toBeNull();
  });

  it("NetworkError keeps its name", () => {
    expect(new NetworkError().name).toBe("NetworkError");
  });
});

describe("fieldNamesOf: the form inputs a 400 points at (GH-20 20-e)", () => {
  it("returns the field names in order, without duplicates", () => {
    const fields = [
      { name: "text", reason: "required" },
      { name: "label", reason: "required" },
      { name: "text", reason: "maxLength" },
    ];
    expect(fieldNamesOf(body("VALIDATION_FAILED", fields))).toEqual(["text", "label"]);
  });

  it("is empty for a body without fields or a value that is not an error body", () => {
    expect(fieldNamesOf(body("VALIDATION_FAILED"))).toEqual([]);
    expect(fieldNamesOf(undefined)).toEqual([]);
    expect(fieldNamesOf("oops")).toEqual([]);
  });
});
