import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { OrdersController } from "./orders.controller.ts";
import type { OrdersService, OrderCreate } from "./orders.service.ts";

// #181 review: once the guest's order is committed it is answered, even when the session cannot be opened (Redis down):
// no cookie, a log line, and the order. Before, the error made the interceptor forget the key while the order stayed.
describe("#181 guest order: the session is a bonus, the order is the answer", () => {
  const build = (open: () => Promise<string>) => {
    const service = {
      createAsGuest: vi.fn(async () => ({ order: { id: "o1" }, accountId: "light-1" })),
    } as unknown as OrdersService;
    const controller = new OrdersController(service, { cookieName: "session", open });
    const req = { actor: null, headers: {}, operation: undefined } as never;
    const reply = { setCookie: vi.fn() };
    return { controller, req, reply };
  };

  it("session opened: the cookie is set and the request now acts for the light account", async () => {
    const { controller, req, reply } = build(async () => "sess-1");
    const order = await controller.createOrder({} as OrderCreate, req, reply as never);
    expect(order).toEqual({ id: "o1" });
    expect(reply.setCookie).toHaveBeenCalledWith("session", "sess-1", expect.any(Object));
    expect((req as { actor: unknown }).actor).toEqual({
      userId: "light-1",
      accountId: "light-1",
      role: "individual",
    });
  });

  it("session store down: still the order, no cookie, one log line without the error's message", async () => {
    const { controller, req, reply } = build(async () => {
      throw new Error("redis down +21620111001");
    });
    const log = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const order = await controller.createOrder({} as OrderCreate, req, reply as never);
    expect(order).toEqual({ id: "o1" });
    expect(reply.setCookie).not.toHaveBeenCalled();
    expect(log.mock.calls).toHaveLength(1);
    expect(String(log.mock.calls[0]?.[0])).not.toContain("+216");
    log.mockRestore();
  });
});
