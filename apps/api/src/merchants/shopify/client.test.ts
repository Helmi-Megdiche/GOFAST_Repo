import { generateKeyPairSync } from "node:crypto";
import { decodeProtectedHeader, jwtVerify } from "jose";
import { describe, expect, it, vi } from "vitest";
import { ShopifyClient, ShopifyError } from "./client.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const SHOP = "boutique.myshopify.com";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Call = { url: string; init: RequestInit };
function setup(graphql: (n: number) => Response, now = () => 1_800_000_000_000) {
  const calls: Call[] = [];
  let tokens = 0;
  let queries = 0;
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    if (String(url).endsWith("/admin/oauth/access_token"))
      return json({ access_token: `shpat_secret_${++tokens}`, expires_in: 3600 });
    return graphql(++queries);
  });
  const client = new ShopifyClient({
    clientId: "client-fake",
    keyId: "kid-1",
    privateKey: pem,
    fetch: fetcher,
    now,
  });
  const tokenCalls = () => calls.filter((c) => c.url.endsWith("access_token"));
  return { client, calls, tokenCalls };
}
const ok = () => json({ data: { order: null } });
const failure = async (p: Promise<unknown>) =>
  ((await p.catch((e: unknown) => e)) as ShopifyError).kind;

describe("PRO-08 the client of Shopify", () => {
  it("PRO-08 asks one token with a signed assertion, shares it, and renews it 5 min early", async () => {
    let at = 1_800_000_000_000;
    const { client, calls, tokenCalls } = setup(ok, () => at);
    await Promise.all([client.graphql(SHOP, "q", {}), client.graphql(SHOP, "q", {})]);
    expect(tokenCalls()).toHaveLength(1);
    const form = new URLSearchParams(String(tokenCalls()[0]!.init.body));
    expect(tokenCalls()[0]!.url).toBe(`https://${SHOP}/admin/oauth/access_token`);
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("client_assertion_type")).toBe(
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    );
    const assertion = form.get("client_assertion")!;
    expect(decodeProtectedHeader(assertion)).toMatchObject({ alg: "RS256", kid: "kid-1" });
    const { payload } = await jwtVerify(assertion, publicKey, { currentDate: new Date(at) });
    expect(payload).toMatchObject({
      iss: "client-fake",
      sub: "client-fake",
      aud: tokenCalls()[0]!.url,
    });
    expect(payload.exp! - payload.iat!).toBe(60);
    const query = calls.find((c) => c.url.endsWith("graphql.json"))!;
    expect(query.url).toBe(`https://${SHOP}/admin/api/2026-10/graphql.json`);
    expect(new Headers(query.init.headers).get("x-shopify-access-token")).toBe("shpat_secret_1");
    expect(query.init.redirect).toBe("error");
    at += 54 * 60_000;
    await client.graphql(SHOP, "q", {});
    expect(tokenCalls()).toHaveLength(1);
    at += 2 * 60_000;
    await client.graphql(SHOP, "q", {});
    expect(tokenCalls()).toHaveLength(2);
    expect(
      new Set(
        tokenCalls().map((c) => new URLSearchParams(String(c.init.body)).get("client_assertion")),
      ).size,
    ).toBe(2);
  });

  it("PRO-08 after a 401 drops the token and tries once more only", async () => {
    const once = setup((n) => (n === 1 ? json({}, 401) : ok()));
    await once.client.graphql(SHOP, "q", {});
    expect(once.tokenCalls()).toHaveLength(2);
    const always = setup(() => json({}, 401));
    expect(await failure(always.client.graphql(SHOP, "q", {}))).toBe("failed");
    expect(always.calls).toHaveLength(4);
  });

  it.each([
    ["THROTTLED", json({ errors: [{ extensions: { code: "THROTTLED" } }] }), "throttled"],
    ["429", json({}, 429), "throttled"],
    ["ACCESS_DENIED", json({ errors: [{ extensions: { code: "ACCESS_DENIED" } }] }), "access"],
    ["another error", json({ errors: [{ message: "secret detail" }] }), "failed"],
    [
      "user errors",
      json({ data: { fulfillmentCreate: { userErrors: [{ message: "Sami Test" }] } } }),
      "failed",
    ],
    ["an answer over 1 MB", new Response("x".repeat(1_048_577)), "failed"],
    ["a 500", json({}, 500), "failed"],
  ])("PRO-08 reads %s, with nothing of the answer in the error", async (_, answer, kind) => {
    const { client } = setup(() => answer);
    const error = (await client.graphql(SHOP, "q", {}).catch((e: unknown) => e)) as ShopifyError;
    expect(error).toBeInstanceOf(ShopifyError);
    expect(error.kind).toBe(kind);
    expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/secret|Sami|shpat/);
  });
});
