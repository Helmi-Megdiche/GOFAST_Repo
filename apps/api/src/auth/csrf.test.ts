import type { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPERATION } from "../http/operation.ts";
import { loadOperations } from "../http/spec.ts";
import { cookieNameFor, sessionCookieOptions } from "./sessions.ts";
import { CsrfGuard } from "./csrf.ts";

const OPERATIONS_MAP = loadOperations();
/** GH-192: the session openers are the contract's (`x-opens-session: true`), never a list kept in the guard. */
const SESSION_OPENERS = [...OPERATIONS_MAP.values()]
  .filter((o) => o.opensSession)
  .map((o) => o.operationId)
  .sort();
const guard = new CsrfGuard(
  { cookieName: "session", allowedOrigins: ["https://gofast.example"] },
  new Reflector(),
  OPERATIONS_MAP,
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
    const g = new CsrfGuard(
      { cookieName: "session", allowedOrigins: [] },
      new Reflector(),
      OPERATIONS_MAP,
    );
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
    it("the openers are the six routes of the contract's flag, the driver's cookie transport has its own", () => {
      expect(SESSION_OPENERS).toEqual([
        "acceptTeamInvitation",
        "createAccount",
        "createGoogleSession",
        "createOrder",
        "createSession",
        "createStaffSession",
      ]);
      const driver = OPERATIONS_MAP.get("createDriverSession");
      expect(driver?.opensSession).toBe(false);
      expect(driver?.opensSessionByCookieTransport).toBe(true);
    });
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
    it.each([...SESSION_OPENERS])(
      "%s: a missing content type or a multipart body is refused, even with no content-length (GH-27 rule never opens a session)",
      (op) => {
        expect(() =>
          run(noCookie({ "content-type": undefined, "content-length": undefined }), op),
        ).toThrow(expect.objectContaining({ code: denied.code }));
        const multipart = {
          ...noCookie({ "content-type": "multipart/form-data; boundary=x" }),
          uploads: [],
        };
        expect(() => run(multipart, op)).toThrow(expect.objectContaining({ code: denied.code }));
        const withCookie = {
          ...post({}, { "content-type": "multipart/form-data; boundary=x" }),
          uploads: [],
        };
        expect(() => run(withCookie, op)).toThrow(expect.objectContaining({ code: denied.code }));
      },
    );
    it("GH-27: a multipart contact form with a cookie and an allowed Origin passes; a foreign Origin or a non-multipart route does not", () => {
      const form = { "content-type": "multipart/form-data; boundary=x" };
      expect(run({ ...post({}, form), uploads: [] }, "createContactRequest")).toBe(true);
      expect(() =>
        run(
          { ...post({}, { ...form, origin: "https://evil.example" }), uploads: [] },
          "createContactRequest",
        ),
      ).toThrow(expect.objectContaining({ code: denied.code }));
      // the multipart parser only sets `uploads` on a route whose contract takes one
      expect(() => run(post({}, form), "createQuote")).toThrow(
        expect.objectContaining({ code: denied.code }),
      );
    });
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

/**
 * GH-192 (supervisor round 1, S2): fails closed. Every place that sets a session cookie must be a handler whose operation the contract
 * flags `x-opens-session`; a new opener, or a renamed operationId, turns this red instead of staying open to login CSRF.
 */
describe("GH-192: every handler that sets the session cookie is flagged in the contract", () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? files(join(dir, e.name))
        : /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name)
          ? [join(dir, e.name)]
          : [],
    );
  /** Handlers (the text from one `@Operation("id")` to the next) that call `setCookie`. */
  const setters: { file: string; id: string }[] = [];
  const strays: string[] = [];
  for (const f of files(src)) {
    const text = readFileSync(f, "utf8");
    if (!text.includes("setCookie(")) continue;
    const parts = text.split(/@Operation\("/);
    // A private helper that wraps `setCookie` (AuthController.setSession) counts as a call of its own name.
    const head = parts[0]!;
    const helpers = [...head.matchAll(/private (\w+)\([^)]*\)[^{]*\{[^}]*setCookie\(/g)].map(
      (m) => m[1]!,
    );
    if (/setCookie\(/.test(head) && helpers.length === 0) strays.push(f);
    const calls = new RegExp(`\\b(setCookie|${helpers.join("|") || "$^"})\\(`);
    for (const part of parts.slice(1)) {
      if (calls.test(part.split(/\n\s{2}@(?:Get|Post|Put|Patch|Delete)\(/)[0] ?? part))
        setters.push({ file: f, id: part.slice(0, part.indexOf('"')) });
    }
  }
  /** Every flagged operation has a handler now. */
  const NOT_YET_HANDLED = new Set<string>();

  it("finds the handlers it is meant to find (the walk is not empty)", () => {
    expect(setters.map((s) => s.id).sort()).toEqual(
      expect.arrayContaining(["createSession", "createDriverSession"]),
    );
  });
  it("no setCookie call sits outside an @Operation handler", () => expect(strays).toEqual([]));
  it.each(setters.map((s) => [s.id, s] as const))("%s sets the cookie and is flagged", (id) => {
    const op = OPERATIONS_MAP.get(id);
    expect(op, `${id} is not in the contract`).toBeDefined();
    expect(op!.opensSession || op!.opensSessionByCookieTransport, `${id} sets a cookie`).toBe(true);
  });
  it("every flagged operation has a handler that sets the cookie, or is listed as not yet handled", () => {
    const handled = new Set(setters.map((s) => s.id));
    for (const o of OPERATIONS_MAP.values())
      if (o.opensSession || o.opensSessionByCookieTransport)
        expect(
          handled.has(o.operationId) || NOT_YET_HANDLED.has(o.operationId),
          o.operationId,
        ).toBe(true);
    for (const id of NOT_YET_HANDLED)
      expect(handled.has(id), `${id} is handled now: drop it from the list`).toBe(false);
  });
});

describe("APP-01: CsrfGuard and the client app's bearer", () => {
  const bearer = { authorization: "Bearer abc_DEF-123" };
  const noOrigin = { method: "POST", cookies: {}, headers: { ...bearer } };
  it("lets the app place an order without an Origin: its request carries a bearer, not a cookie", () => {
    expect(run(noOrigin, "createOrder")).toBe(true);
  });
  it("keeps the rule for every other shape of a session opener", () => {
    const denied = expect.objectContaining({ code: "ACCESS_DENIED" });
    for (const headers of [{}, { authorization: "Basic abc" }, { authorization: "Bearer " }])
      expect(() => run({ ...noOrigin, headers }, "createOrder")).toThrow(denied);
    expect(() => run(noOrigin, "createSession")).toThrow(denied);
  });
});
