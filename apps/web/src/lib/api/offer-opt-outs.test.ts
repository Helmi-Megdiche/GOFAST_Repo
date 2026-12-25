import { describe, expect, it, vi } from "vitest";
import { createApiOfferOptOut } from "./offer-opt-outs";
import { createApiClient } from "./client";

// BO-18 (YB1): POST /v1/offer-opt-outs, the way out of a campaign message.

const TOKEN = "Fx7kM2qPzR9tLw3NvB8cYa";
const answering = (answer: () => Response) => {
  const fetch = vi.fn(async (_request: Request) => answer());
  const port = createApiOfferOptOut(createApiClient({ baseUrl: "http://api.test", fetch }));
  return { port, fetch };
};
const refusal = (status: number) => () =>
  new Response(JSON.stringify({ error: { code: "X", fields: [] } }), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("BO-18 createApiOfferOptOut", () => {
  it("sends the token alone and says done on 204", async () => {
    const { port, fetch } = answering(() => new Response(null, { status: 204 }));
    await expect(port.stop(TOKEN)).resolves.toBe("done");
    const request = fetch.mock.calls[0]![0];
    expect(new URL(request.url).pathname).toBe("/v1/offer-opt-outs");
    expect(request.method).toBe("POST");
    await expect(request.json()).resolves.toEqual({ token: TOKEN });
  });
  it.each([
    [400, "unknown"],
    [404, "unknown"],
    [429, "wait"],
    [500, "unavailable"],
    [503, "unavailable"],
  ] as const)("reads %i as %s", async (status, expected) => {
    await expect(answering(refusal(status)).port.stop(TOKEN)).resolves.toBe(expected);
  });
  it("says unavailable, never throws, when the network is cut", async () => {
    const { port } = answering(() => {
      throw new TypeError("cut");
    });
    await expect(port.stop(TOKEN)).resolves.toBe("unavailable");
  });
  it("sends nothing for a token no message can carry", async () => {
    const { port, fetch } = answering(() => new Response(null, { status: 204 }));
    await expect(port.stop("short")).resolves.toBe("unknown");
    expect(fetch).not.toHaveBeenCalled();
  });
});
