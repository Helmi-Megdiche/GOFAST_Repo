import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryVault } from "@fastgo/native/testing";
import { createSessionToken } from "@fastgo/native/session-token";
import { DEVICE_ID_KEY } from "../device-id";
import { createApiAuth } from "./auth";
import { createOfflineCopy } from "./offline-copy";

// AL20 (LIV-01): the PIN change and the manager's number on the API adapter.

const DEVICE = "11111111-1111-4111-8111-111111111111";
const DRIVER = "22222222-2222-4222-8222-222222222222";
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);
const PIN = { current: "2468", next: "9753" };
const PHONE = "+21620000000";
const BEFORE = "2026-12-01T08:00:00Z";
const AFTER = "2026-12-15T10:00:00Z";

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const refused = (status: number, name = "request", reason = "invalid") =>
  json(status, { error: { code: "X", message: "x", fields: [{ name, reason }], trace_id: "t" } });
const noContent = () => new Response(null, { status: 204 });
const lost = () => {
  throw new TypeError("cut");
};
const me = (over: Record<string, unknown> = {}) => ({
  driver_id: DRIVER,
  first_name: "Sami",
  on_duty: false,
  manager_phone: PHONE,
  pin_changed_at: BEFORE,
  ...over,
});

type Handler = () => Response | Promise<Response>;

function setup(transport: "cookie" | "bearer" = "cookie") {
  const routes: { put: Handler; session: Handler } = {
    put: noContent,
    session: () => json(200, me()),
  };
  const calls: { method: string; path: string; body: string }[] = [];
  const kept = memoryVault();
  const tokens = createSessionToken({ vault: memoryVault().vault, deviceId: () => DEVICE });
  const copy = createOfflineCopy({ vault: kept.vault, deviceId: () => DEVICE, now: () => T0 });
  const auth = createApiAuth({
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      calls.push({
        method: request.method,
        path,
        body: await request.clone().text(),
      });
      if (request.method === "POST" && path === "/v1/driver/sessions")
        return json(201, { ...me(), session_token: transport === "bearer" ? "tok-1" : null });
      if (path === "/v1/driver/pin") return routes.put();
      return routes.session();
    },
    baseUrl: "http://d.test",
    locale: () => "fr",
    serverNow: () => T0,
    transport: () => transport,
    copy,
    ...(transport === "bearer"
      ? {
          tokens,
        }
      : {}),
  });
  const reads = () => calls.filter((c) => c.path === "/v1/driver/session").length;
  return { auth, routes, calls, kept, tokens, copy, reads };
}

async function signedIn(transport: "cookie" | "bearer" = "cookie") {
  const s = setup(transport);
  await s.auth.signIn(PIN.current);
  return s;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(DEVICE_ID_KEY, DEVICE);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe("AL20 manager_phone", () => {
  it("is in the session, only in the +216 form", async () => {
    for (const [sent, read] of [
      [PHONE, PHONE],
      [null, null],
      [undefined, null],
      ["20000000", null],
      ["+33612345678", null],
      ["+21620000000\n", null],
      [21620000000, null],
    ] as const) {
      const s = setup();
      s.routes.session = () => json(200, me({ manager_phone: sent }));
      expect((await s.auth.restore())?.managerPhone).toBe(read);
    }
  });

  it("a read that changes only the number reaches the screens and the offline copy", async () => {
    const s = await signedIn();
    const listener = vi.fn();
    s.auth.subscribe(listener);
    await s.auth.restore();
    expect(listener).not.toHaveBeenCalled();
    s.routes.session = () => json(200, me({ manager_phone: "+21698000000" }));
    await s.auth.restore();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(s.auth.currentSession()?.managerPhone).toBe("+21698000000");
    await vi.waitFor(() => expect(JSON.stringify(s.kept.state.stored)).toContain("+21698000000"));
  });
});

describe("AL20 changePin: PUT /v1/driver/pin", () => {
  it("204: ok, the two PINs only in the body, the session and the copy stay", async () => {
    for (const transport of ["cookie", "bearer"] as const) {
      const s = await signedIn(transport);
      expect(await s.auth.changePin(PIN)).toEqual({ ok: true });
      const put = s.calls.find((c) => c.path === "/v1/driver/pin")!;
      expect(put.method).toBe("PUT");
      expect(JSON.parse(put.body)).toEqual({ current_pin: "2468", new_pin: "9753" });
      expect(s.auth.currentSession()).not.toBeNull();
      expect(s.tokens.current()).toBe(transport === "bearer" ? "tok-1" : null);
      expect(s.kept.state.stored).not.toBeNull();
      // Read again, best effort, for pin_changed_at.
      expect(s.reads()).toBe(1);
      const stores = [JSON.stringify(localStorage), JSON.stringify(s.kept.state.stored)].join();
      // whole values: a random id of the session can hold the same four digits
      expect(stores).not.toMatch(/(?<![\w.-])2468(?![\w.-])/);
      expect(stores).not.toMatch(/(?<![\w.-])9753(?![\w.-])/);
      expect(JSON.stringify(s.auth.currentSession())).not.toContain(BEFORE);
      expect(stores).not.toContain(BEFORE);
      localStorage.removeItem("fg.driver.cookie");
    }
  });

  it.each([
    ["422 current_pin wrong", () => refused(422, "current_pin", "wrong"), "wrong"],
    ["422 new_pin unchanged", () => refused(422, "new_pin", "unchanged"), "unchanged"],
    ["422 of another field", () => refused(422, "other", "wrong"), "unavailable"],
    ["400", () => refused(400, "new_pin"), "badFormat"],
    ["409", () => refused(409, "request", "busy"), "busy"],
    ["403", () => refused(403), "unavailable"],
    ["429 without Retry-After", () => refused(429), "unavailable"],
  ] as const)("%s: %s", async (_name, answer, reason) => {
    const s = await signedIn();
    s.routes.put = answer;
    expect(await s.auth.changePin(PIN)).toEqual({ ok: false, reason });
    expect(s.auth.currentSession()).not.toBeNull();
    expect(s.reads()).toBe(0);
  });

  it("429 with Retry-After: locked until the server's time plus it", async () => {
    const s = await signedIn();
    s.routes.put = () => json(429, {}, { "retry-after": "900" });
    expect(await s.auth.changePin(PIN)).toEqual({
      ok: false,
      reason: "locked",
      lockedUntil: T0 + 900_000,
    });
  });

  it("401: signedOut, the session is over", async () => {
    for (const transport of ["cookie", "bearer"] as const) {
      const s = await signedIn(transport);
      s.routes.put = () => refused(401);
      expect(await s.auth.changePin(PIN)).toEqual({ ok: false, reason: "signedOut" });
      expect(s.auth.currentSession()).toBeNull();
      expect(s.tokens.current()).toBeNull();
    }
  });

  it("401 that answers an older token leaves the new one", async () => {
    const s = await signedIn("bearer");
    s.routes.put = async () => {
      await s.tokens.set("tok-2");
      return refused(401);
    };
    expect((await s.auth.changePin(PIN)).ok).toBe(false);
    expect(s.tokens.current()).toBe("tok-2");
    expect(s.auth.currentSession()).not.toBeNull();
  });
});

describe("AL20 changePin: a lost answer asks GET /v1/driver/session once", () => {
  const answers: [string, Handler][] = [
    ["network", lost],
    ["503", () => refused(503)],
  ];
  for (const transport of ["cookie", "bearer"] as const) {
    for (const [name, put] of answers) {
      it(`${name}, ${transport}: pin_changed_at moved is ok, the same is unknown`, async () => {
        const s = await signedIn(transport);
        s.routes.put = put;
        expect(await s.auth.changePin(PIN)).toEqual({ ok: false, reason: "unknown" });
        expect(s.reads()).toBe(1);
        // A later read of the session gives the value to compare with again.
        await s.auth.restore();
        s.routes.session = () => json(200, me({ pin_changed_at: AFTER }));
        expect(await s.auth.changePin(PIN)).toEqual({ ok: true });
        expect(s.reads()).toBe(3);
      });
    }
  }

  it("never changed before (null) then a date: ok", async () => {
    const s = setup();
    s.routes.session = () => json(200, me({ pin_changed_at: null }));
    await s.auth.restore();
    s.routes.put = lost;
    s.routes.session = () => json(200, me({ pin_changed_at: AFTER }));
    expect(await s.auth.changePin(PIN)).toEqual({ ok: true });
  });

  it("no value known (an answer without the field, or opened from the copy): unknown", async () => {
    const s = setup();
    s.routes.session = () => json(200, me({ pin_changed_at: undefined }));
    await s.auth.restore();
    s.routes.put = lost;
    s.routes.session = () => json(200, me({ pin_changed_at: AFTER }));
    expect(await s.auth.changePin(PIN)).toEqual({ ok: false, reason: "unknown" });
  });

  it("no answer to the read either: unknown", async () => {
    const s = await signedIn();
    s.routes.put = lost;
    s.routes.session = lost;
    expect(await s.auth.changePin(PIN)).toEqual({ ok: false, reason: "unknown" });
    expect(s.auth.currentSession()).not.toBeNull();
  });

  it("the read says 401: signedOut", async () => {
    const s = await signedIn();
    s.routes.put = lost;
    s.routes.session = () => refused(401);
    expect(await s.auth.changePin(PIN)).toEqual({ ok: false, reason: "signedOut" });
  });

  it("after a change whose re-read was lost, the next lost answer is not taken for a success", async () => {
    const s = await signedIn();
    s.routes.session = lost;
    expect(await s.auth.changePin(PIN)).toEqual({ ok: true });
    s.routes.put = lost;
    s.routes.session = () => json(200, me({ pin_changed_at: AFTER }));
    expect(await s.auth.changePin(PIN)).toEqual({ ok: false, reason: "unknown" });
  });
});
