import { describe, expect, it, vi } from "vitest";
import { createShopifyApi, ShopifyApiError, ShopifyUnavailableError } from "./api";

const SHOP = { shop: "demo.myshopify.com", connection: null, settings: null };
const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function harness(response: () => Response) {
  const seen: Request[] = [];
  let n = 0;
  const api = createShopifyApi({
    locale: "fr",
    idToken: async () => `token-${++n}`,
    baseUrl: "http://site.test",
    fetch: async (request) => {
      seen.push(request.clone());
      return response();
    },
  });
  return { api, seen };
}

describe("PRO-08 the page's calls", () => {
  it("sends a fresh ID token with each call and never a cookie", async () => {
    const { api, seen } = harness(() => answer(200, SHOP));
    await api.getShop();
    await api.connect("fg_test_x");
    expect(seen.map((r) => r.headers.get("Authorization"))).toEqual([
      "Bearer token-1",
      "Bearer token-2",
    ]);
    expect(seen.map((r) => r.credentials)).toEqual(["omit", "omit"]);
    expect(seen.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "GET /v1/shopify/shop",
      "PUT /v1/shopify/connection",
    ]);
    expect(await seen[1]!.json()).toEqual({ api_key: "fg_test_x" });
  });

  it("gives the status and the field of a refusal", async () => {
    const { api } = harness(() =>
      answer(422, {
        error: {
          code: "RULE_REFUSED",
          message: "x",
          trace_id: "t",
          fields: [{ name: "api_key", reason: "unknownKey" }],
        },
      }),
    );
    const error = await api.connect("k").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShopifyApiError);
    expect(error).toMatchObject({ status: 422, reason: "api_key:unknownKey" });
  });

  it("calls nothing without a token, and does not wait for one for ever", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn();
    const api = createShopifyApi({ locale: "fr", idToken: () => new Promise(() => {}), fetch });
    const call = expect(api.getShop()).rejects.toBeInstanceOf(ShopifyUnavailableError);
    await vi.advanceTimersByTimeAsync(10_000);
    await call;
    expect(fetch).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
