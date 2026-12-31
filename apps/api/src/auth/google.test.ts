import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { beforeAll, describe, expect, it } from "vitest";
import { GoogleTokenInvalid, GoogleUnavailable, JoseGoogleVerifier } from "./google.ts";

// GH-212 (R103, T07): the Google ID token check, against a local key set signed here (never Google's).
const CLIENT = "test-client.apps.googleusercontent.com";
const NOW = new Date("2026-12-13T12:00:00Z");
let keys: JWTVerifyGetKey;
let key: CryptoKey;
let other: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  const otherPair = await generateKeyPair("RS256");
  key = pair.privateKey;
  other = otherPair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  keys = createLocalJWKSet({ keys: [jwk] });
});

async function token(
  claims: Record<string, unknown> = {},
  opts: { key?: CryptoKey; kid?: string; iat?: Date; exp?: Date } = {},
): Promise<string> {
  const iat = opts.iat ?? new Date(NOW.getTime() - 60_000);
  return new SignJWT({
    iss: "https://accounts.google.com",
    aud: CLIENT,
    sub: "google-sub-1",
    email: "sami@example.tn",
    email_verified: true,
    name: "Sami Test",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: opts.kid ?? "k1" })
    .setIssuedAt(Math.floor(iat.getTime() / 1000))
    .setExpirationTime(
      Math.floor((opts.exp ?? new Date(NOW.getTime() + 3_600_000)).getTime() / 1000),
    )
    .sign(opts.key ?? key);
}

const verifier = () => new JoseGoogleVerifier([CLIENT], keys, () => NOW);

describe("GH-212 R103: the Google ID token check", () => {
  it("a good token gives the identity, its verified e-mail and name", async () => {
    expect(await verifier().verify(await token())).toEqual({
      sub: "google-sub-1",
      email: "sami@example.tn",
      name: "Sami Test",
      expiresAt: NOW.getTime() + 3_600_000,
    });
    expect((await verifier().verify(await token({ name: undefined }))).name).toBeNull();
  });

  it("SEC4 SEC8: the name follows the rule of a typed text; the identity and the e-mail stay as signed", async () => {
    const named = async (name: string) => verifier().verify(await token({ name }));
    expect(await named(" Sami\u202e\0 Test ")).toMatchObject({
      sub: "google-sub-1",
      email: "sami@example.tn",
      name: "Sami Test",
    });
    expect((await named("\u202e\0 ")).name).toBeNull();
    expect((await named("a".repeat(199) + "😀😀")).name).toBe("a".repeat(199) + "😀");
  });

  it.each([
    ["another audience", { aud: "someone-else" }],
    ["another issuer", { iss: "https://evil.example" }],
    ["an unverified e-mail", { email_verified: false }],
    ["e-mail_verified as a string", { email_verified: "true" }],
    ["no e-mail", { email: undefined }],
    ["an empty sub", { sub: "" }],
  ])("refuses %s", async (_why, claims) => {
    await expect(verifier().verify(await token(claims))).rejects.toBeInstanceOf(GoogleTokenInvalid);
  });

  it("refuses an expired token, another key, a token not signed with RS256, and garbage", async () => {
    const v = verifier();
    await expect(
      v.verify(await token({}, { exp: new Date(NOW.getTime() - 1000) })),
    ).rejects.toBeInstanceOf(GoogleTokenInvalid);
    await expect(v.verify(await token({}, { key: other }))).rejects.toBeInstanceOf(
      GoogleTokenInvalid,
    );
    const hs = await new SignJWT({ email: "sami@example.tn", email_verified: true })
      .setProtectedHeader({ alg: "HS256", kid: "k1" })
      .setIssuer("https://accounts.google.com")
      .setAudience(CLIENT)
      .setSubject("google-sub-1")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("x".repeat(32)));
    await expect(v.verify(hs)).rejects.toBeInstanceOf(GoogleTokenInvalid);
    const [h, p] = (await token()).split(".");
    await expect(v.verify(`${h}.${p}.`)).rejects.toBeInstanceOf(GoogleTokenInvalid);
    await expect(v.verify("not-a-token")).rejects.toBeInstanceOf(GoogleTokenInvalid);
  });

  it("when Google's keys cannot be fetched, the answer is 'unavailable', not 'invalid'", async () => {
    const down: JWTVerifyGetKey = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(
      new JoseGoogleVerifier([CLIENT], down, () => NOW).verify(await token()),
    ).rejects.toBeInstanceOf(GoogleUnavailable);
  });

  it("review S1: a key server answering 503, HTML or an empty key set is 'unavailable' (503), not 'invalid'", async () => {
    for (const [status, body] of [
      [503, "down"],
      [200, "<html></html>"],
      [200, "{}"],
    ] as const) {
      const server = createServer((_req, res) => {
        res.writeHead(status, {
          "content-type": body.startsWith("{") ? "application/json" : "text/html",
        });
        res.end(body);
      });
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
      const { port } = server.address() as AddressInfo;
      try {
        const v = new JoseGoogleVerifier(
          [CLIENT],
          new URL(`http://127.0.0.1:${port}/certs`),
          () => NOW,
        );
        await expect(v.verify(await token()), `${status} ${body}`).rejects.toBeInstanceOf(
          GoogleUnavailable,
        );
      } finally {
        await new Promise<void>((ok) => server.close(() => ok()));
      }
    }
  });

  it("a token whose key id is not in the key set is 'invalid', not 'unavailable'", async () => {
    await expect(verifier().verify(await token({}, { kid: "unknown" }))).rejects.toBeInstanceOf(
      GoogleTokenInvalid,
    );
  });

  it("plan OK note: a token issued in the future beyond 5 minutes is refused; within the skew it passes", async () => {
    await expect(
      verifier().verify(
        await token(
          {},
          { iat: new Date(NOW.getTime() + 301_000), exp: new Date(NOW.getTime() + 3_600_000) },
        ),
      ),
    ).rejects.toBeInstanceOf(GoogleTokenInvalid);
    expect(
      (await verifier().verify(await token({}, { iat: new Date(NOW.getTime() + 60_000) }))).sub,
    ).toBe("google-sub-1");
  });

  it("plan OK note: Google's keys are fetched once and cached, not once per request", async () => {
    let hits = 0;
    const pair = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    const server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address() as AddressInfo;
    try {
      const v = new JoseGoogleVerifier(
        [CLIENT],
        new URL(`http://127.0.0.1:${port}/certs`),
        () => NOW,
      );
      for (let i = 0; i < 3; i += 1)
        expect((await v.verify(await token({}, { key: pair.privateKey }))).sub).toBe(
          "google-sub-1",
        );
      expect(hits).toBe(1);
    } finally {
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });

  it("needs a client ID", () => {
    expect(() => new JoseGoogleVerifier([], keys)).toThrow(/client ID/);
  });
});
