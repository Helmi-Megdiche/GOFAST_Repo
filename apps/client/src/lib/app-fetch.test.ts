import { expect, it, vi } from "vitest";
import { createAppFetch, isPublicRoute } from "./app-fetch";

it.each([
  ["GET", "/v1/captcha-challenges"],
  ["POST", "/v1/contact-requests"],
  ["POST", "/v1/client-errors"],
])("APP-06 FE-06 %s %s is public: the contact form is never tied to an account", async (m, p) => {
  expect(isPublicRoute(m, p)).toBe(true);
  const send = vi.fn(async () => new Response(null, { status: 401 }));
  const clear = vi.fn(async () => {});
  const fetch = createAppFetch({ tokens: { current: () => "tok-1", clear }, send });
  const request = new Request(`https://api.example${p}`, { method: m });
  await fetch(request);
  expect(request.headers.get("authorization")).toBeNull();
  expect(clear).not.toHaveBeenCalled();
});

it.each([
  ["GET", "/v1/contact-requests"],
  ["POST", "/v1/captcha-challenges"],
  ["POST", "/v1/claims"],
])("APP-06 %s %s gets the token", (method, path) => {
  expect(isPublicRoute(method, path)).toBe(false);
});

const closing = (method: string, path: string, status: number, own?: string) => {
  const clear = vi.fn(async () => {});
  const fetch = createAppFetch({
    tokens: { current: () => "tok-2", clear },
    send: async () => new Response(null, { status }),
  });
  const headers: Record<string, string> = own ? { Authorization: `Bearer ${own}` } : {};
  return { clear, answer: fetch(new Request(`https://api.example${path}`, { method, headers })) };
};

it("APP-06 R105 a closed account's token leaves the vault before the answer is given", async () => {
  let wiped!: () => void;
  const clear = vi.fn(() => new Promise<void>((resolve) => (wiped = resolve)));
  const fetch = createAppFetch({
    tokens: { current: () => "tok-1", clear },
    send: async () => new Response(null, { status: 204 }),
  });
  let answered = false;
  const answer = fetch(new Request("https://api.example/v1/me", { method: "DELETE" })).then((r) => {
    answered = true;
    return r.status;
  });
  await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
  await Promise.resolve();
  expect(answered).toBe(false);
  wiped();
  expect(await answer).toBe(204);
});

it.each([
  ["GET", "/v1/me", 204, undefined],
  ["DELETE", "/v1/sessions", 204, undefined],
  ["DELETE", "/v1/me", 200, undefined],
  ["DELETE", "/v1/me", 409, undefined],
  ["DELETE", "/v1/me", 204, "tok-1"],
] as const)("APP-06 %s %s %i (token %s) keeps the token", async (method, path, status, own) => {
  const { clear, answer } = closing(method, path, status, own);
  await answer;
  expect(clear).not.toHaveBeenCalled();
});
