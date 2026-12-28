import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { Redis } from "../auth/redis.ts";
import type { SessionResolver } from "../http/session.ts";
import { startLiveGateway } from "../live/gateway.ts";
import { startErrorLog, stopErrorLog } from "./app-errors.ts";

// #32 (WC11): an upgrade that fails in an unexpected way is answered 500, and nothing else wrote it.
describe("#32 the live channel", () => {
  it("writes the failure of an upgrade", async () => {
    const written: string[] = [];
    startErrorLog("ws", { write: (text) => written.push(text) });
    const server = createServer();
    const gateway = startLiveGateway({
      server,
      sessions: {
        resolve: () => Promise.reject(new Error("Fatma Ben Ali")),
      } as unknown as SessionResolver,
      redisSub: {
        status: "ready",
        on: () => undefined,
        subscribe: async () => undefined,
      } as unknown as Redis,
      allowedOrigins: [],
      cookieName: "session",
      staffAccess: "any",
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const client = new WebSocket(`ws://127.0.0.1:${port}/v1/live`, [
      "fastgo.live.v1",
      "fastgo.bearer.fake-token",
    ]);
    await new Promise<void>((done) => client.on("error", () => done()));
    await gateway.close();
    server.close();
    stopErrorLog();
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0]!)).toMatchObject({ app: "ws" });
    expect(written[0]).not.toContain("Fatma");
  });
});
