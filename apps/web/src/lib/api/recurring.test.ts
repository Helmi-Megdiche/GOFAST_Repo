import { describe, expect, it } from "vitest";
import type { Session } from "../data/session";
import { createApiClient } from "./client";
import { NetworkError, ServerError } from "./errors";
import { createApiRecurring } from "./recurring";

const session = {} as Session;
const ID = "00000000-0000-4000-8000-000000000001";
const price = { quoteId: ID, acceptedTotalMillimes: 12_750, freightPayerAccepted: true };
const refusal = (code: string, reason?: string) => ({
  error: {
    code,
    fields: reason ? [{ name: reason === "answerLost" ? "request" : "x", reason }] : [],
    trace_id: "t",
  },
});
const port = (status: number, body: unknown, seen: Request[] = []) =>
  createApiRecurring(
    createApiClient({
      baseUrl: "http://api.test",
      clearSessionOn401: false,
      fetch: async (request) => {
        seen.push(request);
        return new Response(JSON.stringify(body), { status });
      },
    }),
  );

describe("CMD-11 the recurring orders on the API", () => {
  it("CMD-11 R202: a yes sends its Idempotency-Key, the quote and the accepted total", async () => {
    const seen: Request[] = [];
    const answer = await port(201, { tracking_number: "FG-5A1C-0158" }, seen).orderDay(
      session,
      ID,
      "2026-11-05",
      price,
      "key-1",
    );
    expect(answer).toEqual({ status: "ok", value: "FG-5A1C-0158" });
    expect(seen[0]!.url).toBe(`http://api.test/v1/recurring-orders/${ID}/days/2026-11-05/order`);
    expect(seen[0]!.headers.get("Idempotency-Key")).toBe("key-1");
    expect(await seen[0]!.json()).toEqual({
      quote_id: ID,
      accepted_total_millimes: 12_750,
      freight_payer_accepted: true,
    });
  });

  it.each([
    [410, refusal("QUOTE_EXPIRED"), { status: "requote" }],
    [404, refusal("NOT_FOUND"), { status: "requote" }],
    [422, refusal("RULE_REFUSED", "quoteChanged"), { status: "requote" }],
    [422, refusal("RULE_REFUSED", "addressMismatch"), { status: "requote" }],
    [422, refusal("RULE_REFUSED", "returnFeeDue"), { status: "refused", reason: "returnFeeDue" }],
    [409, refusal("STATE_CONFLICT", "notWaiting"), { status: "conflict" }],
    [429, refusal("TOO_MANY_ATTEMPTS"), { status: "refused", reason: "dailyLimit" }],
    [
      422,
      {
        error: { code: "RULE_REFUSED", fields: [{ name: "promo_code", reason: "notRepeatable" }] },
      },
      { status: "refused", reason: "promoNotRepeatable" },
    ],
  ])("CMD-11 R205: a %i is read as written nothing", async (status, body, expected) => {
    expect(await port(status, body).orderDay(session, ID, "2026-11-05", price, "k")).toEqual(
      expected,
    );
  });

  it("CMD-11 R202: a lost answer and a server fault throw, so the key is kept", async () => {
    await expect(
      port(409, refusal("STATE_CONFLICT", "answerLost")).orderDay(
        session,
        ID,
        "2026-11-05",
        price,
        "k",
      ),
    ).rejects.toThrow(NetworkError);
    await expect(
      port(500, refusal("INTERNAL_ERROR")).orderDay(session, ID, "2026-11-05", price, "k"),
    ).rejects.toThrow(ServerError);
  });
});
