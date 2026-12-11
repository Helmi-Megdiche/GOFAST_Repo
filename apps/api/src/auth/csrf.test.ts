import type { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { describe, expect, it } from "vitest";
import { OPERATION } from "../http/operation.ts";
import { cookieNameFor, sessionCookieOptions } from "./sessions.ts";
import { CsrfGuard, SESSION_OPENERS } from "./csrf.ts";

const guard = new CsrfGuard(
  { cookieName: "session", allowedOrigins: ["https://gofast.example"] },
  new Reflector(),
);
/** A handler carrying the contract's operationId, as `@Operation` sets it. */
const handlerOf = (operationId?: string) => {
  const h = () => undefined;
  if (operationId) Reflect.defineMetadata(OPERATION, operationId, h);
  return h;
};
const run = (req: Record<string, unknown>, operationId?: string) =>
  guard.canActivate({
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => handlerOf(operationId),
  } as unknown as ExecutionContext);
const post = (over: Record<string, unknown> = {}, headers: Record<string, string> = {}) => ({
  method: "POST",
  cookies: { session: "abc" },
  headers: {
    origin: "https://gofast.example",
    "content-type": "application/json",
    "content-length": "10",
    ...headers,
  },
  ...over,
});

describe("CsrfGuard", () => {
  it("lets reads through", () =>
    expect(run({ method: "GET", cookies: { session: "a" }, headers: {} })).toBe(true));
  it("lets a write without a session cookie through (sign-in, sign-up)", () =>
    expect(run({ method: "POST", cookies: {}, headers: {} })).toBe(true));
  it("accepts an allowed origin with JSON", () => expect(run(post())).toBe(true));
  const denied = { code: "ACCESS_DENIED" };
  it("refuses a write with a cookie and a foreign origin", () =>
    expect(() => run(post({}, { origin: "https://evil.example" }))).toThrow(
      expect.objectContaining({ code: denied.code }),
    ));
  it("refuses a missing Origin", () => {
    const r = post();
    delete (r.headers as Record<string, string>).origin;
    expect(() => run(r)).toThrow(expect.objectContaining({ code: denied.code }));
  });
  it("refuses a form content type when there is a body", () =>
    expect(() => run(post({}, { "content-type": "application/x-www-form-urlencoded" }))).toThrow(
      expect.objectContaining({ code: denied.code }),
    ));
  it("accepts a DELETE with no body and no content type", () => {
    const r = post({ method: "DELETE" });
    delete (r.headers as Record<string, string>)["content-type"];
    delete (r.headers as Record<string, string>)["content-length"];
    expect(run(r)).toBe(true);
  });
  it("an empty allow-list refuses every write that has a cookie", () => {
    const g = new CsrfGuard({ cookieName: "session", allowedOrigins: [] }, new Reflector());
    expect(() =>
      g.canActivate({
        switchToHttp: () => ({ getRequest: () => post() }),
        getHandler: () => handlerOf(),
      } as unknown as ExecutionContext),
    ).toThrow(expect.objectContaining({ code: denied.code }));
  });

  describe("GH-192: a write that opens a session checks Origin and JSON even WITHOUT a cookie", () => {
    const noCookie = (headers: Record<string, string | undefined>) => {
      const r = post({ cookies: {} }, {});
      const h = r.headers as Record<string, string | undefined>;
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) delete h[k];
        else h[k] = v;
      }
      return r;
    };
    it("the four routes are the session openers of the contract", () =>
      expect([...SESSION_OPENERS].sort()).toEqual([
        "createAccount",
        "createGoogleSession",
        "createSession",
        "createStaffSession",
      ]));
    it.each([...SESSION_OPENERS])("%s: allowed Origin and JSON pass", (op) =>
      expect(run(noCookie({}), op)).toBe(true),
    );
    it.each([...SESSION_OPENERS])(
      "%s: no Origin, a foreign Origin, or a form body: 403 ACCESS_DENIED",
      (op) => {
        for (const headers of [
          { origin: undefined },
          { origin: "https://evil.example" },
          { "content-type": "application/x-www-form-urlencoded" },
          { "content-type": "text/plain" },
        ])
          expect(() => run(noCookie(headers), op), JSON.stringify(headers)).toThrow(
            expect.objectContaining({ code: denied.code }),
          );
      },
    );
    it("another public write without a cookie is still let through (createPhoneCheck, createQuote)", () => {
      for (const op of ["createPhoneCheck", "createQuote", undefined])
        expect(run(noCookie({ origin: undefined }), op)).toBe(true);
    });
  });
});

describe("cookie", () => {
  it("is __Host- in production and plain in development", () => {
    expect(cookieNameFor("production")).toBe("__Host-session");
    expect(cookieNameFor("development")).toBe("session");
  });
  it("is HttpOnly, Secure, Lax, Path=/, with no Domain", () => {
    const o = sessionCookieOptions(false);
    expect(o).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    expect(o.domain).toBeUndefined();
    // The cookie is set once, so it lasts as long as the session can (the 90-day cap); the server
    // enforces the sliding idle window.
    expect(o.maxAge).toBe(90 * 86400);
    expect(sessionCookieOptions(true).maxAge).toBe(12 * 3600);
  });
});
