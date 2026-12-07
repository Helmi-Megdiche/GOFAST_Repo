import { describe, expect, it } from "vitest";
import { createApiClient, signOutStaff } from "./api";

// GH-25 25b S1: DELETE /v1/sessions. A sign-out that did not happen on the server must not look like one (the session cookie would still work,
// and the next GET /v1/me would sign the person back in). 401 means there was no session: already signed out.
const answering = (status: number) => {
  const seen: Array<{ method: string; url: string }> = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      seen.push({ method: request.method, url: new URL(request.url, "http://localhost").pathname });
      return new Response(status === 204 ? null : JSON.stringify({ error: { code: "X" } }), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};

describe("signOutStaff: true only when the server session is gone", () => {
  it.each([
    [204, true],
    [200, true],
    [401, true], // no session any more: the same as signed out
    [403, false],
    [500, false],
    [503, false],
  ])("DELETE /v1/sessions answering %i gives %s", async (status, expected) => {
    const { client, seen } = answering(status);
    expect(await signOutStaff(client)).toBe(expected);
    expect(seen).toEqual([{ method: "DELETE", url: "/v1/sessions" }]);
  });

  it("a network error (the fetch rejects) is not a sign-out", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("network down");
      },
    });
    expect(await signOutStaff(client)).toBe(false);
  });

  it("a timeout is not a sign-out", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      timeoutMs: 20,
      fetch: (request) =>
        new Promise((_resolve, reject) =>
          request.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    });
    expect(await signOutStaff(client)).toBe(false);
  });
});
