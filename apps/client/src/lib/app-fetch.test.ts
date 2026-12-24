import { expect, it, vi } from "vitest";
import { createAppFetch, isPublicRoute } from "./app-fetch";

it.each([
  ["GET", "/v1/captcha-challenges"],
  ["POST", "/v1/contact-requests"],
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
