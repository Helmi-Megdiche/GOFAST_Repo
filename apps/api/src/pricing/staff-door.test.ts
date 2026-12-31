import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { type Actor, SessionResolver } from "../http/session.ts";
import { PricingController } from "./pricing.controller.ts";
import type { PricingService } from "./pricing.service.ts";

class Signed extends SessionResolver {
  constructor(private readonly role: Actor["role"]) {
    super();
  }
  override async resolve(): Promise<Actor> {
    return { accountId: "acc", userId: "u", role: this.role };
  }
}

describe("T60 the public pricing routes read a session themselves", () => {
  const seenBy = async (door: string, role: Actor["role"] = "admin") => {
    let seen: unknown = "not called";
    const service = {
      listServices: async (actor: unknown) => void (seen = actor),
    } as unknown as PricingService;
    const controller = new PricingController(service, new Signed(role), "backoffice");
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

  it("SEC5 a merchant's session counts by the public door, and as a visitor's by the back office's", async () => {
    expect(await seenBy("public", "merchant")).toMatchObject({ role: "merchant" });
    for (const door of ["vpn", "tunnel"]) expect(await seenBy(door, "merchant")).toBeUndefined();
  });
});
