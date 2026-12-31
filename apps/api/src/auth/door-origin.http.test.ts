import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  type Type,
} from "@nestjs/common";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { Operation } from "../http/operation.ts";
import {
  type Actor,
  type Credentials,
  PartnerKeys,
  SessionResolver,
  ShopifyTokens,
} from "../http/session.ts";

// SEC5 (R102, T60): a write is accepted from the origin of the door it came through, over HTTP with the real guards. Caddy writes the
// door and passes the Host on (infra/compose/waf.test.sh proves both); every caller of the API is played here with what it sends.

const SITE = "https://gofast.example";
const DRIVER = "https://driver.gofast.example";
const VPN = "https://bo.gofast.example:18444";
const TUNNEL = "https://localhost:18444";
const UUID = "11111111-1111-4111-8111-111111111111";

/** Stand-ins bound to real operationIds of the contract. */
@Controller("v1")
class StubController {
  @Get("me")
  @HttpCode(200)
  @Operation("getMe")
  me() {
    return {};
  }
  @Patch("me")
  @HttpCode(200)
  @Operation("updateMe")
  rename(@Body() _: unknown) {
    return {};
  }
  @Delete("me")
  @HttpCode(204)
  @Operation("closeMe")
  close(@Body() _: unknown) {}
  @Post("me/closing-codes")
  @HttpCode(202)
  @Operation("createMyClosingCode")
  closingCode() {
    return {};
  }
  @Post("team-invitations/accept")
  @HttpCode(201)
  @Operation("acceptTeamInvitation")
  join(@Body() _: unknown) {
    return {};
  }
  @Post("sessions/google")
  @HttpCode(201)
  @Operation("createGoogleSession")
  google(@Body() _: unknown) {
    return {};
  }
  @Delete("sessions")
  @HttpCode(204)
  @Operation("deleteSession")
  signOut() {}
  @Post("sessions")
  @HttpCode(201)
  @Operation("createSession")
  signIn(@Body() _: unknown) {
    return {};
  }
  @Post("staff/sessions")
  @HttpCode(201)
  @Operation("createStaffSession")
  staffSignIn(@Body() _: unknown) {
    return {};
  }
  @Post("dispatch/pauses")
  @HttpCode(201)
  @Operation("pauseAutoDispatch")
  pause() {
    return {};
  }
  @Post("phone-checks")
  @HttpCode(202)
  @Operation("createPhoneCheck")
  code(@Body() _: unknown) {
    return {};
  }
  @Post("missions/:id/accept")
  @HttpCode(200)
  @Operation("acceptMission")
  accept(@Param("id") _: string) {
    return {};
  }
  @Delete("partner/webhooks/:id")
  @HttpCode(204)
  @Operation("deletePartnerWebhook")
  partner(@Param("id") _: string) {}
  @Delete("shopify/connection")
  @HttpCode(204)
  @Operation("disconnectShopifyShop")
  shop() {}
  @Post("shopify/webhooks")
  @HttpCode(200)
  @Operation("receiveShopifyWebhook")
  hook(@Body() _: unknown) {
    return {};
  }
  @Patch("recipient-links/:token")
  @HttpCode(200)
  @Operation("updateRecipientLink")
  recipient(@Param("token") _: string, @Body() _body: unknown) {
    return {};
  }
  @Post("offer-opt-outs/:token")
  @HttpCode(204)
  @Operation("oneClickOfferOptOut")
  optOut(@Param("token") _: string) {}
}
/** The session is the name of its role, in the cookie or as the bearer. */
class FakeSessions extends SessionResolver {
  override async resolve({ cookies, bearer }: Credentials): Promise<Actor | null> {
    const role = bearer ?? cookies.session;
    return role ? { accountId: role, userId: role, role: role as Actor["role"] } : null;
  }
}
class Keys extends PartnerKeys {
  override async resolve(authorization: string | undefined): Promise<Actor | null> {
    return authorization === "Bearer key"
      ? { accountId: "m", userId: "m", role: "merchant" }
      : null;
  }
}
class Shop extends ShopifyTokens {
  override async resolve(authorization: string | undefined) {
    return authorization === "Bearer shop" ? { shop: "demo.myshopify.com" } : null;
  }
}

let app: NestFastifyApplication;
beforeAll(async () => {
  app = await createApp(
    { trustProxy: false },
    {
      controllers: [StubController as Type],
      providers: [
        { provide: PartnerKeys, useValue: new Keys() },
        { provide: ShopifyTokens, useValue: new Shop() },
      ],
      sessions: new FakeSessions(),
      csrf: { cookieName: "session", allowedOrigins: [SITE, DRIVER, VPN, TUNNEL] },
      staffAccess: "backoffice",
    },
  );
});
afterAll(() => app?.close());

type Door = "site" | "driver" | "vpn" | "tunnel";
const DOORS = { site: SITE, driver: DRIVER, vpn: VPN, tunnel: TUNNEL };
/** A request as it leaves Caddy: the Host of the site it matched, and the door. */
const at = (door: Door, headers: Record<string, string> = {}) => ({
  host: DOORS[door].slice("https://".length),
  "x-gofast-door": door === "site" || door === "driver" ? "public" : door,
  ...headers,
});
type Call = [method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object];
const send = async ([method, url, payload]: Call, headers: Record<string, string>) =>
  (await app.inject({ method, url, payload, headers })).statusCode;

const RENAME: Call = ["PATCH", "/v1/me", { name: "Test Fake" }];
const PAUSE: Call = ["POST", "/v1/dispatch/pauses"];
const ACCEPT: Call = ["POST", `/v1/missions/${UUID}/accept`];
const SIGN_IN: Call = ["POST", "/v1/sessions", { identifier: "+21620123456", password: "x" }];
const STAFF_SIGN_IN: Call = [
  "POST",
  "/v1/staff/sessions",
  { identifier: "a@b.tn", password: "password-x", code: "123456" },
];
const CODE: Call = ["POST", "/v1/phone-checks", { phone: "+21620111222", purpose: "signUp" }];
const JOIN_CODE: Call = [
  "POST",
  "/v1/phone-checks",
  { phone: "+21620111222", purpose: "teamJoin" },
];
const JOIN: Call = [
  "POST",
  "/v1/team-invitations/accept",
  {
    invitation_id: UUID,
    phone: "+21620111222",
    phone_check_id: UUID,
    password: "password-x",
    locale: "fr",
    terms_accepted: true,
  },
];
const GOOGLE: Call = ["POST", "/v1/sessions/google", { credential: "fake" }];
const CLOSE: Call = ["DELETE", "/v1/me", { password: "password-x" }];
const CLOSING_CODE: Call = ["POST", "/v1/me/closing-codes"];
const SIGN_OUT: Call = ["DELETE", "/v1/sessions"];

describe("SEC5 R102 T60: one origin per door", () => {
  it.each([
    ["the website, a customer", "site", "individual", RENAME, 200],
    ["the website, a person closing their account", "site", "individual", CLOSE, 204],
    ["the website, the code that closes an account", "site", "merchant", CLOSING_CODE, 202],
    ["the driver web app on iPhone", "driver", "driver", ACCEPT, 200],
    ["the back office on the VPN", "vpn", "operations", PAUSE, 201],
    ["the back office by the SSH tunnel", "tunnel", "operations", PAUSE, 201],
  ] as const)("SEC5 %s writes from its own origin only", async (_name, door, role, call, ok) => {
    for (const from of Object.keys(DOORS) as Door[])
      expect([
        from,
        await send(
          call as unknown as Call,
          at(door, { cookie: `session=${role}`, origin: DOORS[from] }),
        ),
      ]).toEqual([from, from === door ? ok : 403]);
    expect(await send(call as unknown as Call, at(door, { cookie: `session=${role}` }))).toBe(403);
  });

  it.each([
    ["the customer sign-in", "site", SIGN_IN, 201],
    ["the staff sign-in on the VPN", "vpn", STAFF_SIGN_IN, 201],
    ["the staff sign-in by the tunnel", "tunnel", STAFF_SIGN_IN, 201],
    ["a phone code of the website", "site", CODE, 202],
    ["the phone code of the join page", "site", JOIN_CODE, 202],
    ["joining a company", "site", JOIN, 201],
    ["the Google sign-in", "site", GOOGLE, 201],
  ] as const)("SEC5 %s, with no session yet, too", async (_name, door, call, ok) => {
    for (const from of Object.keys(DOORS) as Door[])
      expect([
        from,
        await send(call as unknown as Call, at(door, { origin: DOORS[from] })),
      ]).toEqual([from, from === door ? ok : 403]);
  });

  it("SEC5 a staff session does not write by a public door, whatever origin it names", async () => {
    for (const door of ["site", "driver"] as const)
      for (const origin of Object.values(DOORS))
        expect(await send(PAUSE, at(door, { cookie: "session=operations", origin }))).toBe(403);
  });

  it("SEC5 a customer's session does not write by the back office's doors; it is read there, and ended", async () => {
    for (const door of ["vpn", "tunnel"] as const) {
      const own = at(door, { cookie: "session=individual", origin: DOORS[door] });
      expect(await send(RENAME, own)).toBe(403);
      expect(await send(CLOSE, own)).toBe(403);
      // The back office reads who is signed in, and signs a customer out (no-role.tsx).
      expect(await send(["GET", "/v1/me"], own)).toBe(200);
      expect(await send(SIGN_OUT, own)).toBe(204);
      expect(await send(SIGN_OUT, { ...own, origin: SITE })).toBe(403);
    }
  });
});

describe("SEC5: the callers that are not a page of ours keep working", () => {
  it("SEC5 the Android apps: a bearer, no Origin, on the host of their door", async () => {
    expect(await send(RENAME, at("site", { authorization: "Bearer individual" }))).toBe(200);
    expect(await send(ACCEPT, at("driver", { authorization: "Bearer driver" }))).toBe(200);
    // before there is a token
    expect(await send(CODE, at("site"))).toBe(202);
  });

  it("SEC5 a merchant's API key and the WooCommerce plugin: a key, no Origin", async () => {
    const call: Call = ["DELETE", `/v1/partner/webhooks/${UUID}`];
    expect(await send(call, at("site", { authorization: "Bearer key" }))).toBe(204);
    expect(await send(call, at("site", { authorization: "Bearer wrong" }))).toBe(401);
  });

  it("SEC5 the Shopify page: its token, the website's origin, no cookie", async () => {
    const call: Call = ["DELETE", "/v1/shopify/connection"];
    expect(await send(call, at("site", { authorization: "Bearer shop", origin: SITE }))).toBe(204);
    expect(await send(call, at("site", { origin: SITE }))).toBe(401);
  });

  it("SEC5 a signed webhook, a recipient without an account, the one-click unsubscribe", async () => {
    expect(await send(["POST", "/v1/shopify/webhooks", {}], at("site"))).toBe(200);
    const link: Call = ["PATCH", `/v1/recipient-links/${"t".repeat(22)}`, { locale: "fr" }];
    expect(await send(link, at("site", { origin: SITE }))).toBe(200);
    const out = await app.inject({
      method: "POST",
      url: `/v1/offer-opt-outs/${"t".repeat(22)}`,
      payload: "List-Unsubscribe=One-Click",
      headers: at("site", { "content-type": "application/x-www-form-urlencoded" }),
    });
    expect(out.statusCode).toBe(204);
  });

  it("SEC5 with no Caddy in front (development), an origin of the list is enough", async () => {
    const headers = { host: "127.0.0.1:4000", cookie: "session=individual" };
    expect(await send(RENAME, { ...headers, origin: SITE })).toBe(200);
    expect(await send(RENAME, { ...headers, origin: "https://other.example" })).toBe(403);
  });
});
