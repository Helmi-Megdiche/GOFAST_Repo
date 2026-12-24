import { describe, expect, it } from "vitest";
import { createApiClient } from "./client";
import { AuthRequiredError, ServerError } from "./errors";
import { createApiPush } from "./push";
import { pushPort } from "../data";

function api(status: number, body?: unknown) {
  const calls: { method: string; path: string; body: string }[] = [];
  const port = createApiPush(
    createApiClient({
      baseUrl: "http://api.test",
      clearSessionOn401: false,
      fetch: async (request) => {
        calls.push({
          method: request.method,
          path: new URL(request.url).pathname,
          body: await request.text(),
        });
        return new Response(body === undefined ? null : JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      },
    }),
  );
  return { port, calls };
}

const PATH = "/v1/me/push-subscriptions";
const body = { endpoint: "https://push.example.test/a", keys: { p256dh: "p", auth: "a" } };

describe("push port", () => {
  it("is the api adapter under the account flag, unavailable on the mock", async () => {
    expect(pushPort("auth,orders,pricing,account").available).toBe(true);
    const mock = pushPort("");
    expect(mock.available).toBe(false);
    expect(await mock.publicKey()).toBeNull();
  });

  it("reads the key, null when off or refused", async () => {
    expect(await api(200, { public_key: "k" }).port.publicKey()).toBe("k");
    expect(await api(200, { public_key: null }).port.publicKey()).toBeNull();
    expect(await api(403, {}).port.publicKey()).toBeNull();
  });

  it("sends the subscription and the endpoint in the body", async () => {
    const posted = api(204);
    await posted.port.save(body);
    expect(posted.calls).toEqual([{ method: "POST", path: PATH, body: JSON.stringify(body) }]);
    const removed = api(204);
    await removed.port.remove(body.endpoint);
    expect(removed.calls).toEqual([
      { method: "DELETE", path: PATH, body: JSON.stringify({ endpoint: body.endpoint }) },
    ]);
  });

  it("throws on a refusal", async () => {
    await expect(api(401, {}).port.save(body)).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(api(503, {}).port.save(body)).rejects.toBeInstanceOf(ServerError);
    await expect(api(500, {}).port.publicKey()).rejects.toBeInstanceOf(ServerError);
    await expect(api(400, {}).port.remove("x")).rejects.toBeInstanceOf(ServerError);
  });
});
