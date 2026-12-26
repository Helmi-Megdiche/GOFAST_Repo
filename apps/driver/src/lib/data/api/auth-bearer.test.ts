import type { HttpOptions, HttpResponse } from "@capacitor/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEVICE_ID_KEY } from "../device-id";
import { createApiAuth } from "./auth";
import { OFFLINE_OPEN_MS, createOfflineCopy } from "./offline-copy";
import { createNativeFetch as createSharedFetch } from "@fastgo/native/native-fetch";
import { createSessionToken } from "@fastgo/native/session-token";
import { memoryVault } from "@fastgo/native/testing";
import { isPublicRoute } from "./public-routes";

const createNativeFetch = (options: Parameters<typeof createSharedFetch>[0]) =>
  createSharedFetch({ isPublicRoute, ...options });
const ORIGIN = "https://api.test";
const DEVICE = "11111111-1111-4111-8111-111111111111";
const DRIVER = "22222222-2222-4222-8222-222222222222";
const PIN = "4821";
const CODE = "990011";
const me = {
  driver_id: DRIVER,
  first_name: "Sami",
  on_duty: false,
  manager_phone: null,
  pin_changed_at: null,
};
const session = { driverId: DRIVER, firstName: "Sami", deviceId: DEVICE, managerPhone: null };
const registration = { phone: "+21620000000", code: CODE, pin: PIN };

type Answer = { status: number; data?: unknown; headers?: Record<string, string> };
type Handler = (route: string, options: HttpOptions) => Answer | Promise<Answer>;

const lost = () => {
  throw new Error("SocketTimeoutException");
};
const created = (token: unknown) => ({ status: 201, data: { ...me, session_token: token } });
const errorBody = (name: string, reason: string) => ({
  error: { code: "X", message: "x", fields: [{ name, reason }], trace_id: "t" },
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A phone: the adapter on the native fetch, a fake native HTTP and the given vault. */
function phone(handler: Handler, kept = memoryVault(), offline = memoryVault()) {
  const request = vi.fn(async (options: HttpOptions): Promise<HttpResponse> => {
    const answer = await handler(`${options.method} ${new URL(options.url).pathname}`, options);
    return {
      url: options.url,
      data: "",
      headers: { "Content-Type": "application/json" },
      ...answer,
    };
  });
  const tokens = createSessionToken({ vault: kept.vault, deviceId: () => DEVICE });
  const auth = createApiAuth({
    baseUrl: ORIGIN,
    fetch: createNativeFetch({ origin: ORIGIN, http: { request }, token: () => tokens.current() }),
    locale: () => "fr",
    serverNow: () => Date.now(),
    transport: () => "bearer",
    tokens,
    copy: createOfflineCopy({
      vault: offline.vault,
      deviceId: () => DEVICE,
      now: () => Date.now(),
    }),
  });
  const calls = () =>
    request.mock.calls.map(([o]) => ({
      route: `${o.method} ${new URL(o.url).pathname}`,
      bearer: (o.headers as Record<string, string>).Authorization,
    }));
  return { auth, tokens, request, calls, state: kept.state, kept, offline };
}
const held = (token = "tok-1") => memoryVault({ token, deviceId: DEVICE });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(DEVICE_ID_KEY, DEVICE);
});
afterEach(() => vi.restoreAllMocks());

describe("LIV-01 A1b sign-in with a bearer token", () => {
  it("LIV-01 A1b asks for transport bearer and keeps the token in the vault, not in the session", async () => {
    const p = phone(() => created("tok-1"));
    expect(await p.auth.signIn(PIN)).toEqual({ ok: true, session });
    expect(JSON.parse(p.request.mock.calls[0]![0].data as string)).toEqual({
      device_id: DEVICE,
      pin: PIN,
      transport: "bearer",
    });
    expect(p.calls()).toEqual([{ route: "POST /v1/driver/sessions", bearer: undefined }]);
    expect(p.state.stored).toEqual({ token: "tok-1", deviceId: DEVICE });
    expect(p.auth.currentSession()).toEqual(session);
  });

  it.each([null, "", 4, undefined])(
    "LIV-01 A1b a 201 with session_token %j is unavailable",
    async (token) => {
      const p = phone(() => created(token));
      expect(await p.auth.signIn(PIN)).toEqual({ ok: false, reason: "unavailable" });
      expect(p.auth.currentSession()).toBeNull();
      expect(p.state.stored).toBeNull();
    },
  );

  it("LIV-01 A1b a lost answer is unavailable: no older session is asked for", async () => {
    const p = phone(() => lost(), held());
    expect(await p.auth.signIn(PIN)).toEqual({ ok: false, reason: "unavailable" });
    expect(p.calls()).toHaveLength(1);
    expect(p.state.stored).not.toBeNull();
  });

  it("LIV-01 A1b ends an older token afterwards, without delaying the sign-in", async () => {
    const answer = deferred<Answer>();
    const p = phone(
      (route) => (route.startsWith("DELETE") ? answer.promise : created("tok-2")),
      held(),
    );
    expect(await p.auth.signIn(PIN)).toEqual({ ok: true, session });
    await vi.waitFor(() =>
      expect(p.calls()).toContainEqual({ route: "DELETE /v1/sessions", bearer: "Bearer tok-1" }),
    );
    answer.resolve({ status: 401 });
    await new Promise((r) => setTimeout(r));
    expect(p.tokens.current()).toBe("tok-2");
    expect(p.auth.currentSession()).toEqual(session);
  });

  it("LIV-01 A1b a wrong PIN keeps the older token; 404 wipes it", async () => {
    const wrong = phone(
      () => ({ status: 401, data: errorBody("pin", "invalidCredentials") }),
      held(),
    );
    expect(await wrong.auth.signIn(PIN)).toEqual({ ok: false, reason: "wrong" });
    expect(wrong.state.stored).not.toBeNull();
    const gone = phone(() => ({ status: 404 }), held());
    expect(await gone.auth.signIn(PIN)).toEqual({ ok: false, reason: "unknownDevice" });
    expect(gone.state.stored).toBeNull();
    expect(gone.tokens.current()).toBeNull();
  });
});

describe("LIV-01 A1b restore", () => {
  it("LIV-01 A1b no token: no request", async () => {
    const p = phone(() => ({ status: 200, data: me }));
    expect(await p.auth.restore()).toBeNull();
    expect(p.request).not.toHaveBeenCalled();
  });

  it("LIV-01 A1b the token survives a restart", async () => {
    const first = phone(() => created("tok-1"));
    await first.auth.signIn(PIN);
    const second = phone(() => ({ status: 200, data: me }), first.kept);
    expect(await second.auth.restore()).toEqual(session);
    expect(second.calls()).toEqual([{ route: "GET /v1/driver/session", bearer: "Bearer tok-1" }]);
  });

  it("LIV-01 A1b 401 (revoked, expired, other device) wipes the token and the session", async () => {
    let status = 200;
    const p = phone(() => ({ status, data: status === 200 ? me : "" }), held());
    expect(await p.auth.restore()).toEqual(session);
    const changed = vi.fn();
    p.auth.subscribe(changed);
    status = 401;
    expect(await p.auth.restore()).toBeNull();
    expect(p.state.stored).toBeNull();
    expect(p.tokens.current()).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Answer]>([
    ["a lost answer", lost],
    ["a 500", () => ({ status: 500 })],
  ])("LIV-01 A1b %s changes nothing", async (_name, failure) => {
    let fail = false;
    const p = phone(() => (fail ? failure() : { status: 200, data: me }), held());
    await p.auth.restore();
    fail = true;
    expect(await p.auth.restore()).toEqual(session);
    expect(p.tokens.current()).toBe("tok-1");
    expect(p.state.stored).not.toBeNull();
  });

  it("LIV-01 A1b the 401 of an old token does not kill the new session", async () => {
    const answer = deferred<Answer>();
    const p = phone(
      (route) => (route === "GET /v1/driver/session" ? answer.promise : created("tok-2")),
      held(),
    );
    const old = p.auth.restore();
    await vi.waitFor(() => expect(p.request).toHaveBeenCalledTimes(1));
    await p.auth.signIn(PIN);
    answer.resolve({ status: 401 });
    expect(await old).toEqual(session);
    expect(p.tokens.current()).toBe("tok-2");
    expect(p.state.stored).toEqual({ token: "tok-2", deviceId: DEVICE });
  });

  it("LIV-01 A1b a late 200 does not bring back a signed-out session", async () => {
    const answer = deferred<Answer>();
    const p = phone(
      (route) => (route === "GET /v1/driver/session" ? answer.promise : { status: 204 }),
      held(),
    );
    const old = p.auth.restore();
    await vi.waitFor(() => expect(p.request).toHaveBeenCalledTimes(1));
    await p.auth.signOut();
    answer.resolve({ status: 200, data: me });
    expect(await old).toBeNull();
  });
});

describe("LIV-01 A1b sign-out, device lookup and registration", () => {
  it.each([204, 401])("LIV-01 A1b sign-out answered %i wipes token and session", async (status) => {
    const p = phone(
      (route) => (route.startsWith("GET") ? { status: 200, data: me } : { status }),
      held(),
    );
    await p.auth.restore();
    expect(await p.auth.signOut()).toEqual({ ok: true });
    expect(p.calls()[1]).toEqual({ route: "DELETE /v1/sessions", bearer: "Bearer tok-1" });
    expect(p.state.stored).toBeNull();
    expect(p.tokens.current()).toBeNull();
    expect(p.auth.currentSession()).toBeNull();
  });

  it.each<[string, () => Answer]>([
    ["a lost answer", lost],
    ["a 500", () => ({ status: 500 })],
  ])("LIV-01 A1b sign-out with %s keeps both (RV-31)", async (_name, failure) => {
    const p = phone(
      (route) => (route.startsWith("GET") ? { status: 200, data: me } : failure()),
      held(),
    );
    await p.auth.restore();
    expect(await p.auth.signOut()).toEqual({ ok: false });
    expect(p.tokens.current()).toBe("tok-1");
    expect(p.state.stored).not.toBeNull();
    expect(p.auth.currentSession()).toEqual(session);
  });

  it("LIV-01 A1b the device lookup sends no token; 404 wipes it", async () => {
    let status = 200;
    const p = phone(() => ({ status, data: { first_name: "Sami", locked_until: null } }), held());
    await p.tokens.load();
    expect(await p.auth.deviceStatus()).toMatchObject({ known: true });
    expect(p.tokens.current()).toBe("tok-1");
    status = 404;
    expect(await p.auth.deviceStatus()).toEqual({ known: false });
    expect(p.calls().map((c) => c.bearer)).toEqual([undefined, undefined]);
    expect(p.state.stored).toBeNull();
  });

  it("LIV-01 A1b the SMS code is asked without the token", async () => {
    const p = phone(
      () => ({ status: 202, data: { resend_at: "2026-12-23T10:00:00.000Z" } }),
      held(),
    );
    await p.tokens.load();
    expect(await p.auth.sendRegistrationCode(registration.phone)).toMatchObject({ ok: true });
    expect(p.calls()[0]!.bearer).toBeUndefined();
  });

  it.each<[string, Handler]>([
    ["201", () => ({ status: 201, data: {} })],
    [
      "a lost answer found by the lookup",
      (route) => (route.startsWith("GET") ? { status: 200, data: {} } : lost()),
    ],
  ])("LIV-01 A1b a registration (%s) wipes any token", async (_name, handler) => {
    const p = phone(handler, held());
    expect(await p.auth.registerPhone(registration)).toEqual({ ok: true });
    expect(p.state.stored).toBeNull();
    expect(p.tokens.current()).toBeNull();
  });

  it("LIV-01 A1b a refused registration keeps the token", async () => {
    const p = phone(() => ({ status: 500 }), held());
    await p.auth.registerPhone(registration);
    expect(p.state.stored).not.toBeNull();
  });
});

describe("LIV-01 A1b secrets", () => {
  it("LIV-01 A1b the PIN, SMS code and token reach no storage, console, error or session object", async () => {
    const spies = (["log", "info", "warn", "error", "debug", "trace"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    );
    const writes = [vi.spyOn(localStorage, "setItem"), vi.spyOn(sessionStorage, "setItem")];
    const indexed = typeof indexedDB === "undefined" ? null : vi.spyOn(indexedDB, "open");
    const seen: unknown[] = [];
    let mode = "ok";
    const p = phone((route) => {
      if (mode === "lost") return lost();
      if (mode === "fail") return { status: 500 };
      if (route === "POST /v1/driver/sessions") return created("secret-token");
      if (route.startsWith("DELETE")) return { status: 204 };
      return { status: 201, data: me };
    });
    await p.auth.registerPhone(registration);
    seen.push(await p.auth.signIn(PIN), p.auth.currentSession());
    for (mode of ["fail", "lost"]) {
      seen.push(await p.auth.signIn(PIN), await p.auth.restore(), await p.auth.signOut());
      seen.push(await p.auth.registerPhone(registration));
      seen.push(await p.auth.deviceStatus().catch((e: Error) => `${e.message} ${e.stack}`));
    }
    mode = "ok";
    seen.push(await p.auth.signOut());
    const dump = JSON.stringify([
      seen,
      ...spies.map((s) => s.mock.calls),
      ...writes.map((s) => s.mock.calls),
      { ...localStorage },
      { ...sessionStorage },
    ]);
    for (const secret of ["secret-token", PIN, CODE]) expect(dump).not.toContain(secret);
    expect(indexed?.mock.calls ?? []).toEqual([]);
  });
});

describe("#575 bearer signOut when the session is over before its answer", () => {
  it("#575 a 401 read ended it before the 204: ok, and the token is gone", async () => {
    const answer = deferred<Answer>();
    let ended = false;
    const p = phone((route) => {
      if (route === "DELETE /v1/sessions") return answer.promise;
      return ended ? { status: 401 } : { status: 200, data: me };
    }, held());
    await p.auth.restore();
    const out = p.auth.signOut();
    await vi.waitFor(() => expect(p.calls()).toHaveLength(2));
    ended = true;
    await p.auth.restore();
    answer.resolve({ status: 204 });
    expect(await out).toEqual({ ok: true });
    expect(p.tokens.current()).toBeNull();
  });
});

describe("LIV-10 #612 closed and reopened without network", () => {
  afterEach(() => vi.useRealTimers());

  async function reopened(handler: Handler) {
    const first = phone(() => created("tok-1"));
    await first.auth.signIn(PIN);
    return phone(handler, first.kept, first.offline);
  }

  it("LIV-10 #612 the session comes back when the server cannot be reached", async () => {
    const p = await reopened(() => lost());
    expect(await p.auth.restore()).toEqual(session);
    expect(p.auth.currentSession()).toEqual(session);
  });

  it("LIV-10 #612 a 503 is like a lost answer", async () => {
    const p = await reopened(() => ({ status: 503 }));
    expect(await p.auth.restore()).toEqual(session);
  });

  it("LIV-10 #612 a 403 is an answer: the copy opens nothing", async () => {
    const p = await reopened(() => ({ status: 403 }));
    expect(await p.auth.restore()).toBeNull();
  });

  it.each(["restore", "signOut"] as const)(
    "LIV-10 #612 with no token left, %s empties a copy an earlier wipe missed",
    async (call) => {
      const first = phone(() => created("tok-1"));
      await first.auth.signIn(PIN);
      const p = phone(() => lost(), memoryVault(), first.offline);
      await p.auth[call]();
      expect(p.offline.state.stored).toBeNull();
    },
  );

  it("LIV-10 #612 a later 401 ends it and empties both vaults", async () => {
    let online = false;
    const p = await reopened(() => (online ? { status: 401 } : lost()));
    await p.auth.restore();
    online = true;
    expect(await p.auth.restore()).toBeNull();
    expect(p.state.stored).toBeNull();
    expect(p.offline.state.stored).toBeNull();
  });

  it("LIV-10 #612 a slow wipe after a 401 does not take the copy of the next sign-in", async () => {
    let ended = false;
    const p = await reopened((route) =>
      route.startsWith("POST") ? created("tok-2") : ended ? { status: 401 } : lost(),
    );
    ended = true;
    const gate = deferred<void>();
    const clear = p.kept.vault.clear;
    const clearing = vi.fn(async () => {
      await gate.promise;
      return clear();
    });
    p.kept.vault.clear = clearing;
    const restoring = p.auth.restore();
    await vi.waitFor(() => expect(clearing).toHaveBeenCalled());
    const signing = p.auth.signIn(PIN);
    await vi.waitFor(() => expect(p.tokens.current()).toBe("tok-2"));
    gate.resolve();
    await Promise.all([restoring, signing]);
    const next = phone(() => lost(), p.kept, p.offline);
    expect(await next.auth.restore()).toEqual(session);
  });

  it("LIV-10 #612 a sign-out empties the copy", async () => {
    const p = await reopened((route) =>
      route.startsWith("DELETE") ? { status: 204 } : { status: 200, data: me },
    );
    await p.auth.restore();
    expect(p.offline.state.stored).not.toBeNull();
    expect(await p.auth.signOut()).toEqual({ ok: true });
    expect(p.offline.state.stored).toBeNull();
  });

  it("LIV-10 #612 a removed phone (404) empties the copy", async () => {
    const p = await reopened(() => ({ status: 404 }));
    expect(await p.auth.deviceStatus()).toEqual({ known: false });
    expect(p.offline.state.stored).toBeNull();
  });

  it("LIV-10 #612 the copy of another token opens nothing", async () => {
    const first = phone(() => created("tok-1"));
    await first.auth.signIn(PIN);
    const p = phone(() => lost(), held("tok-9"), first.offline);
    expect(await p.auth.restore()).toBeNull();
  });

  it("LIV-10 #612 after 12 h the server has to be asked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T08:00:00Z"));
    const p = await reopened(() => lost());
    vi.setSystemTime(Date.now() + OFFLINE_OPEN_MS);
    expect(await p.auth.restore()).toBeNull();
  });

  it("LIV-10 #612 a sign-out while the copy is read does not bring the session back", async () => {
    const first = phone(() => created("tok-1"));
    await first.auth.signIn(PIN);
    const gate = deferred<void>();
    const read = first.offline.vault.read;
    const reading = vi.fn(async () => {
      await gate.promise;
      return read();
    });
    first.offline.vault.read = reading;
    const p = phone(
      (route) => (route.startsWith("DELETE") ? { status: 204 } : lost()),
      first.kept,
      first.offline,
    );
    const restoring = p.auth.restore();
    await vi.waitFor(() => expect(reading).toHaveBeenCalled());
    const out = p.auth.signOut();
    gate.resolve();
    expect(await out).toEqual({ ok: true });
    expect(await restoring).toBeNull();
    expect(p.auth.currentSession()).toBeNull();
  });
});
