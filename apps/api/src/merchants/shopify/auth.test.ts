import { SignJWT, UnsecuredJWT } from "jose";
import { describe, expect, it } from "vitest";
import { shopOfToken, webhookSigned } from "./auth.ts";
import { createHmac } from "node:crypto";

const app = { clientId: "client-fake", clientSecret: "secret-fake-secret-fake-secret-fake" };
const NOW = new Date("2027-03-03T09:00:00Z");
const seconds = Math.floor(NOW.getTime() / 1000);
const claims = (over: Record<string, unknown> = {}) => ({
  iss: "https://boutique.myshopify.com/admin",
  dest: "https://boutique.myshopify.com",
  aud: app.clientId,
  nbf: seconds - 5,
  exp: seconds + 55,
  ...over,
});
const sign = (over: Record<string, unknown> = {}, secret = app.clientSecret, alg = "HS256") =>
  new SignJWT(claims(over)).setProtectedHeader({ alg }).sign(new TextEncoder().encode(secret));
const shop = async (token: string | Promise<string>) =>
  shopOfToken(`Bearer ${await token}`, app, NOW);

describe("PRO-08 the ID token of the Shopify page", () => {
  it("PRO-08 gives the shop of a good token, with 10 s of clock tolerance", async () => {
    expect(await shop(sign())).toBe("boutique.myshopify.com");
    expect(await shop(sign({ exp: seconds - 5 }))).toBe("boutique.myshopify.com");
    expect(await shop(sign({ nbf: seconds + 5 }))).toBe("boutique.myshopify.com");
  });

  it.each([
    ["another secret", sign({}, "another-secret-another-secret-another")],
    ["another algorithm", sign({}, app.clientSecret, "HS512")],
    ["no algorithm", Promise.resolve(new UnsecuredJWT(claims()).encode())],
    ["another app", sign({ aud: "other" })],
    ["expired", sign({ exp: seconds - 11 })],
    ["not yet", sign({ nbf: seconds + 11 })],
    ["no expiry", sign({ exp: undefined })],
    ["another shop in iss", sign({ iss: "https://other.myshopify.com/admin" })],
    [
      "a dest that is no shop",
      sign({ dest: "https://evil.example", iss: "https://evil.example/admin" }),
    ],
    ["a dest with a path", sign({ dest: "https://boutique.myshopify.com/x" })],
  ])("PRO-08 refuses %s", async (_, token) => {
    expect(await shop(token)).toBeNull();
  });

  it("PRO-08 refuses no header and another scheme", async () => {
    expect(await shopOfToken(undefined, app, NOW)).toBeNull();
    expect(await shopOfToken(`Basic ${await sign()}`, app, NOW)).toBeNull();
  });

  it("PRO-08 checks the signature of an event over its raw bytes", () => {
    const raw = Buffer.from('{"id": 1}');
    const good = createHmac("sha256", app.clientSecret).update(raw).digest("base64");
    expect(webhookSigned(raw, good, app.clientSecret)).toBe(true);
    expect(webhookSigned(Buffer.from('{"id":1}'), good, app.clientSecret)).toBe(false);
    expect(webhookSigned(raw, undefined, app.clientSecret)).toBe(false);
    expect(webhookSigned(raw, "abc", app.clientSecret)).toBe(false);
    expect(webhookSigned(undefined, good, app.clientSecret)).toBe(false);
  });
});
