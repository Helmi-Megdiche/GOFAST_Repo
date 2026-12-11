import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createApp } from "../app.ts";
import { type Actor, SessionResolver } from "../http/session.ts";
import { PricingController } from "./pricing.controller.ts";
import { type Ctx, PricingService } from "./pricing.service.ts";

// GH-161 point 5: the public routes that cost a lookup count a signed-in caller by account. The controller reads the session
// (the guard does not, the routes are public) and hands the account to the service.
const seen: Ctx[] = [];
const ACCOUNT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
class Sessions extends SessionResolver {
  fail = false;
  override async resolve(cookies: Record<string, string | undefined>): Promise<Actor | null> {
    if (this.fail) throw new Error("redis is down");
    return cookies.fg_session === "good"
      ? { accountId: ACCOUNT, userId: ACCOUNT, role: "individual" }
      : null;
  }
}
const sessions = new Sessions();
let app: NestFastifyApplication;
beforeAll(async () => {
  app = await createApp(
    { trustProxy: false },
    {
      controllers: [PricingController],
      sessions,
      providers: [
        {
          provide: PricingService,
          useValue: {
            createZoneCheck: async (_b: unknown, ctx: Ctx) => {
              seen.push(ctx);
              return {
                status: "out_of_zone",
                zone_id: null,
                zone_name: null,
                services: [],
                reason: "outOfZone",
              };
            },
          },
        },
      ],
    },
  );
});
afterAll(() => app.close());

const call = (cookie?: string) =>
  app.inject({
    method: "POST",
    url: "/v1/zone-checks",
    payload: { zone_id: "11111111-1111-4111-8111-111111111111" },
    headers: cookie ? { cookie } : {},
  });

describe("the account reaches the service", () => {
  it("is passed when a session is signed in, and absent when nobody is", async () => {
    seen.length = 0;
    expect((await call("fg_session=good")).statusCode).toBe(200);
    expect((await call()).statusCode).toBe(200);
    expect(seen[0]?.accountId).toBe(ACCOUNT);
    expect(seen[1]?.accountId).toBeUndefined();
  });

  it("falls back to the address when the session store fails: a public route does not break", async () => {
    sessions.fail = true;
    seen.length = 0;
    expect((await call("fg_session=good")).statusCode).toBe(200);
    expect(seen[0]?.accountId).toBeUndefined();
    sessions.fail = false;
  });
});
