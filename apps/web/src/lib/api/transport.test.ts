import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient, setApiTransport } from "./client";

const ok = () => new Response("{}", { status: 200 });

afterEach(() => {
  setApiTransport(null);
  vi.unstubAllGlobals();
});

describe("APP-01 API transport seam", () => {
  it("APP-01 without it, a client uses the global fetch on its own base URL", async () => {
    const send = vi.fn(async (_request: Request) => ok());
    vi.stubGlobal("fetch", send);
    await createApiClient({ baseUrl: "https://web.test" }).GET("/v1/me");
    expect(send.mock.calls[0]![0].url).toBe("https://web.test/v1/me");
  });

  it("APP-01 once set, every client goes through it to its origin", async () => {
    const global = vi.fn();
    vi.stubGlobal("fetch", global);
    const send = vi.fn(async (_request: Request) => ok());
    setApiTransport({ baseUrl: "https://api.test", fetch: send });
    await createApiClient().GET("/v1/me");
    await createApiClient({ locale: "ar", timeoutMs: 5 }).GET("/v1/me");
    expect(send.mock.calls.map((call) => call[0].url)).toEqual([
      "https://api.test/v1/me",
      "https://api.test/v1/me",
    ]);
    expect(global).not.toHaveBeenCalled();
  });

  it("APP-01 a fetch and a base URL given to one client still win", async () => {
    setApiTransport({ baseUrl: "https://api.test", fetch: vi.fn() });
    const own = vi.fn(async (_request: Request) => ok());
    await createApiClient({ baseUrl: "https://own.test", fetch: own }).GET("/v1/me");
    expect(own.mock.calls[0]![0].url).toBe("https://own.test/v1/me");
  });
});
