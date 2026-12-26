import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { type Actor, SessionResolver } from "../http/session.ts";
import { PricingController } from "./pricing.controller.ts";
import type { PricingService } from "./pricing.service.ts";

class Staff extends SessionResolver {
  override async resolve(): Promise<Actor> {
    return { accountId: "acc", userId: "u", role: "admin" };
  }
}

describe("T60 the public pricing routes read a session themselves", () => {
  const seenBy = async (door: string) => {
    let seen: unknown = "not called";
    const service = {
      listServices: async (actor: unknown) => void (seen = actor),
    } as unknown as PricingService;
    const controller = new PricingController(service, new Staff(), "backoffice");
    await controller.listServices({
      ip: "127.0.0.1",
      id: "r",
      cookies: {},
      headers: { "x-gofast-door": door },
    } as unknown as FastifyRequest);
    return seen;
  };

  it("T60 a staff session by the public door counts as a visitor's", async () => {
    expect(await seenBy("public")).toBeUndefined();
  });

  it("T60 by the VPN it is the staff's", async () => {
    expect(await seenBy("vpn")).toMatchObject({ role: "admin" });
  });
});
