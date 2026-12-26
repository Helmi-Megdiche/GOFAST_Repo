import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiAuth } from "./auth";
import { createApiClient } from "./client";
import { DEVICE_ID_KEY } from "../device-id";
import { createServerClock } from "../../server-clock";

const DEVICE = "11111111-1111-4111-8111-111111111111";
const DRIVER = "22222222-2222-4222-8222-222222222222";
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);
const PIN = "4821";

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const errorBody = (code: string, fields: { name: string; reason: string }[] = []) => ({
  error: { code, message: "x", fields, trace_id: "t1" },
});
const me = {
  driver_id: DRIVER,
  first_name: "Sami",
  on_duty: false,
  manager_phone: null,
  pin_changed_at: null,
};
const signedIn = { ...me, session_token: null };

type Fetch = (request: Request) => Promise<Response>;

function setup(
  handler: Fetch,
  options: {
    transport?: "cookie" | "bearer";
    onServerTime?: (iso: string) => void;
    serverNow?: () => number;
  } = {},
) {
  const fetchImpl = vi.fn(handler);
  const auth = createApiAuth({
    fetch: fetchImpl,
    baseUrl: "http://d.test",
    locale: () => "fr",
    serverNow: options.serverNow ?? (() => Date.now()),
    transport: () => options.transport ?? "cookie",
    onServerTime: options.onServerTime,
  });
  return { auth, fetchImpl };
}
const bodyOf = async (request: Request) => JSON.parse(await request.clone().text()) as unknown;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(DEVICE_ID_KEY, DEVICE);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

describe("deviceStatus (GET /v1/driver/devices/{device_id})", () => {
  it("200: known, first name and no lock", async () => {
    const { auth, fetchImpl } = setup(async () =>
      json(200, { first_name: "Sami", locked_until: null }),
    );
    expect(await auth.deviceStatus()).toEqual({
      known: true,
      driver: { firstName: "Sami" },
      lockedUntil: null,
    });
    const request = fetchImpl.mock.calls[0]![0];
    expect(request.method).toBe("GET");
    expect(new URL(request.url).pathname).toBe(`/v1/driver/devices/${DEVICE}`);
  });

  it("200 with locked_until: the lock as epoch ms", async () => {
    const until = new Date(T0 + 600_000).toISOString();
    const { auth } = setup(async () => json(200, { first_name: "Sami", locked_until: until }));
    expect(await auth.deviceStatus()).toMatchObject({ known: true, lockedUntil: T0 + 600_000 });
  });

  it("404 (unknown or revoked, the same answer): known false", async () => {
    const { auth } = setup(async () => json(404, errorBody("NOT_FOUND")));
    expect(await auth.deviceStatus()).toEqual({ known: false });
  });

  it("429: known, locked until now + Retry-After", async () => {
    const { auth } = setup(async () =>
      json(429, errorBody("TOO_MANY_ATTEMPTS"), { "retry-after": "90" }),
    );
    expect(await auth.deviceStatus()).toEqual({
      known: true,
      driver: { firstName: "" },
      lockedUntil: T0 + 90_000,
    });
  });

  it("anything else, or a lost answer, rejects: never answered as an unknown device (RV-28)", async () => {
    await expect(
      setup(async () => json(500, errorBody("INTERNAL_ERROR"))).auth.deviceStatus(),
    ).rejects.toThrow();
    await expect(
      setup(async () => json(400, errorBody("VALIDATION_FAILED"))).auth.deviceStatus(),
    ).rejects.toThrow();
    const cut = setup(async (): Promise<Response> => {
      throw new TypeError("fetch failed");
    });
    await expect(cut.auth.deviceStatus()).rejects.toThrow();
  });
});

describe("signIn (POST /v1/driver/sessions)", () => {
  it("201: sends the device id, the pin and transport cookie; keeps the session in memory only", async () => {
    const { auth, fetchImpl } = setup(async () => json(201, signedIn));
    const result = await auth.signIn(PIN);
    expect(result).toEqual({
      ok: true,
      session: { driverId: DRIVER, firstName: "Sami", deviceId: DEVICE, managerPhone: null },
    });
    expect(await bodyOf(fetchImpl.mock.calls[0]![0])).toEqual({
      device_id: DEVICE,
      pin: PIN,
      transport: "cookie",
    });
    expect(auth.currentSession()).toEqual({
      driverId: DRIVER,
      firstName: "Sami",
      deviceId: DEVICE,
      managerPhone: null,
    });
  });

  it("never writes the PIN, a token or the session to storage", async () => {
    const { auth } = setup(async () =>
      json(201, { ...signedIn, session_token: "secret-token-value" }),
    );
    await auth.signIn(PIN);
    const dump = JSON.stringify(Object.fromEntries(Object.entries(localStorage)));
    expect(dump).not.toContain(PIN);
    expect(dump).not.toContain("secret-token-value");
    expect(Object.keys(localStorage)).toEqual([DEVICE_ID_KEY]);
  });

  it("401 invalidCredentials on the pin: wrong, and an earlier session is untouched", async () => {
    const { auth } = setup(async () =>
      json(401, errorBody("AUTH_REQUIRED", [{ name: "pin", reason: "invalidCredentials" }])),
    );
    expect(await auth.signIn(PIN)).toEqual({ ok: false, reason: "wrong" });
    expect(auth.currentSession()).toBeNull();
  });

  it("401 without that field reason: unavailable", async () => {
    const { auth } = setup(async () => json(401, errorBody("AUTH_REQUIRED")));
    expect(await auth.signIn(PIN)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("429: locked until now + Retry-After", async () => {
    const { auth } = setup(async () =>
      json(429, errorBody("TOO_MANY_ATTEMPTS"), { "retry-after": "900" }),
    );
    expect(await auth.signIn(PIN)).toEqual({
      ok: false,
      reason: "locked",
      lockedUntil: T0 + 900_000,
    });
  });

  it("429 without a readable Retry-After: unavailable (no lock time is invented)", async () => {
    const { auth } = setup(async () => json(429, errorBody("TOO_MANY_ATTEMPTS")));
    expect(await auth.signIn(PIN)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("404: unknownDevice; 400: badFormat", async () => {
    expect(await setup(async () => json(404, errorBody("NOT_FOUND"))).auth.signIn(PIN)).toEqual({
      ok: false,
      reason: "unknownDevice",
    });
    expect(
      await setup(async () => json(400, errorBody("VALIDATION_FAILED"))).auth.signIn(PIN),
    ).toEqual({
      ok: false,
      reason: "badFormat",
    });
  });

  it("403, 500, an unreadable 201 and a lost answer: unavailable", async () => {
    for (const handler of [
      async () => json(403, errorBody("ACCESS_DENIED")),
      async () => json(500, errorBody("INTERNAL_ERROR")),
      async () => json(201, { nothing: true }),
      async (): Promise<Response> => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const { auth } = setup(handler);
      expect(await auth.signIn(PIN)).toEqual({ ok: false, reason: "unavailable" });
      expect(auth.currentSession()).toBeNull();
    }
  });
});

describe("N1: the PIN and the session never reach the console", () => {
  it("on every cookie path: 201, 401, 429, 500 and a lost answer", async () => {
    const spies = (["error", "warn", "log", "info", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    const answers = [
      async () => json(201, { ...signedIn, session_token: "secret-token-value" }),
      async () =>
        json(401, errorBody("AUTH_REQUIRED", [{ name: "pin", reason: "invalidCredentials" }])),
      async () => json(429, errorBody("TOO_MANY_ATTEMPTS"), { "retry-after": "900" }),
      async () => json(500, errorBody("INTERNAL_ERROR")),
      async (): Promise<Response> => {
        throw new TypeError("fetch failed");
      },
    ];
    for (const answer of answers) await setup(answer).auth.signIn(PIN);
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(logged).not.toContain(PIN);
    expect(logged).not.toContain("secret-token-value");
    spies.forEach((s) => s.mockRestore());
  });
});

describe("restore (GET /v1/driver/session)", () => {
  it("200: the session, kept in memory", async () => {
    const { auth, fetchImpl } = setup(async () => json(200, me));
    expect(auth.currentSession()).toBeNull();
    expect(await auth.restore()).toEqual({
      driverId: DRIVER,
      firstName: "Sami",
      deviceId: DEVICE,
      managerPhone: null,
    });
    expect(auth.currentSession()).toEqual({
      driverId: DRIVER,
      firstName: "Sami",
      deviceId: DEVICE,
      managerPhone: null,
    });
    expect(new URL(fetchImpl.mock.calls[0]![0].url).pathname).toBe("/v1/driver/session");
  });

  it("a stored copy is never trusted: with no answer from the server there is no session", async () => {
    localStorage.setItem(
      "fg.driver.session",
      JSON.stringify({ driverId: DRIVER, deviceId: DEVICE }),
    );
    const { auth } = setup(async (): Promise<Response> => {
      throw new TypeError("fetch failed");
    });
    expect(auth.currentSession()).toBeNull();
    expect(await auth.restore()).toBeNull();
    expect(auth.currentSession()).toBeNull();
  });

  it("401: null, and a session held in memory is cleared", async () => {
    let status = 201;
    const { auth } = setup(async (request) =>
      request.method === "POST"
        ? json(201, signedIn)
        : status === 200
          ? json(200, me)
          : json(401, errorBody("AUTH_REQUIRED")),
    );
    await auth.signIn(PIN);
    expect(auth.currentSession()).not.toBeNull();
    status = 401;
    expect(await auth.restore()).toBeNull();
    expect(auth.currentSession()).toBeNull();
  });

  it("a network error or a 5xx keeps what memory holds (RV-31: only the server drops a session)", async () => {
    let mode: "ok" | "cut" | "boom" = "ok";
    const { auth } = setup(async (request) => {
      if (request.method === "POST") return json(201, signedIn);
      if (mode === "cut") throw new TypeError("fetch failed");
      if (mode === "boom") return json(500, errorBody("INTERNAL_ERROR"));
      return json(200, me);
    });
    await auth.signIn(PIN);
    mode = "cut";
    expect((await auth.restore())?.driverId).toBe(DRIVER);
    mode = "boom";
    expect((await auth.restore())?.driverId).toBe(DRIVER);
    expect(auth.currentSession()?.driverId).toBe(DRIVER);
  });

  it("at app start a network error leaves no session", async () => {
    const { auth } = setup(async (): Promise<Response> => {
      throw new TypeError("fetch failed");
    });
    expect(await auth.restore()).toBeNull();
  });
});

describe("any 401 from a driver route clears the session", () => {
  it("a later 401 on another call ends the session in memory", async () => {
    const { auth } = setup(async (request) =>
      request.method === "POST" ? json(201, signedIn) : json(401, errorBody("AUTH_REQUIRED")),
    );
    await auth.signIn(PIN);
    await auth.restore();
    expect(auth.currentSession()).toBeNull();
  });
});

describe("signOut (DELETE /v1/sessions)", () => {
  const signedInAuth = async (answer: () => Promise<Response>) => {
    const made = setup(async (request) =>
      request.method === "DELETE" ? answer() : json(201, signedIn),
    );
    await made.auth.signIn(PIN);
    return made;
  };

  it("204: the driver leaves, memory is cleared, the device id stays", async () => {
    const { auth, fetchImpl } = await signedInAuth(async () => new Response(null, { status: 204 }));
    expect(await auth.signOut()).toEqual({ ok: true });
    const request = fetchImpl.mock.calls[1]![0];
    expect(request.method).toBe("DELETE");
    expect(new URL(request.url).pathname).toBe("/v1/sessions");
    expect(auth.currentSession()).toBeNull();
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBe(DEVICE);
  });

  it("401: the session was already over, so the driver leaves", async () => {
    const { auth } = await signedInAuth(async () => json(401, errorBody("AUTH_REQUIRED")));
    expect(await auth.signOut()).toEqual({ ok: true });
    expect(auth.currentSession()).toBeNull();
  });

  it("B1: a lost answer, a 403 and a 500 keep the session (the cookie may still be valid)", async () => {
    for (const answer of [
      async (): Promise<Response> => {
        throw new TypeError("fetch failed");
      },
      async () => json(403, errorBody("ACCESS_DENIED")),
      async () => json(500, errorBody("INTERNAL_ERROR")),
    ]) {
      const { auth } = await signedInAuth(answer);
      expect(await auth.signOut()).toEqual({ ok: false });
      expect(auth.currentSession()?.driverId).toBe(DRIVER);
      expect(localStorage.getItem(DEVICE_ID_KEY)).toBe(DEVICE);
    }
  });

  it("a retry after a lost answer can still sign out", async () => {
    let lost = true;
    const { auth } = await signedInAuth(async () => {
      if (lost) throw new TypeError("fetch failed");
      return new Response(null, { status: 204 });
    });
    expect(await auth.signOut()).toEqual({ ok: false });
    lost = false;
    expect(await auth.signOut()).toEqual({ ok: true });
    expect(auth.currentSession()).toBeNull();
  });
});

describe("subscribe (S5)", () => {
  it("notifies on sign-in, on a 401 from a driver route and on sign-out; stops after unsubscribe", async () => {
    let route: "ok" | "401" = "ok";
    const { auth } = setup(async (request) => {
      if (request.method === "POST") return json(201, signedIn);
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      return route === "ok" ? json(200, me) : json(401, errorBody("AUTH_REQUIRED"));
    });
    const listener = vi.fn();
    const off = auth.subscribe(listener);
    await auth.signIn(PIN);
    expect(listener).toHaveBeenCalledTimes(1);
    route = "401";
    await auth.restore();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(auth.currentSession()).toBeNull();
    route = "ok";
    await auth.restore();
    expect(listener).toHaveBeenCalledTimes(3);
    await auth.signOut();
    expect(listener).toHaveBeenCalledTimes(4);
    off();
    await auth.signIn(PIN);
    expect(listener).toHaveBeenCalledTimes(4);
  });
});

describe("S3: lock times are in server time", () => {
  const PHONE_AHEAD = 20 * 60_000;

  for (const [name, sign] of [
    ["+20 min", 1],
    ["-20 min", -1],
  ] as const) {
    it(`429 with a phone ${name} off: lockedUntil is server now + Retry-After`, async () => {
      vi.setSystemTime(T0 + sign * PHONE_AHEAD);
      const clock = createServerClock(() => Date.now());
      const serverNow = T0;
      const { auth } = setup(
        async () =>
          json(429, errorBody("TOO_MANY_ATTEMPTS"), {
            "retry-after": "900",
            date: new Date(serverNow).toUTCString(),
          }),
        { onServerTime: (iso) => clock.observe(iso), serverNow: () => clock.nowMs() },
      );
      expect(await auth.signIn(PIN)).toEqual({
        ok: false,
        reason: "locked",
        lockedUntil: T0 + 900_000,
      });
      expect(await auth.deviceStatus()).toMatchObject({ lockedUntil: T0 + 900_000 });
    });
  }

  it("200 locked_until is kept as the server wrote it", async () => {
    vi.setSystemTime(T0 + PHONE_AHEAD);
    const until = new Date(T0 + 600_000).toISOString();
    const { auth } = setup(async () => json(200, { first_name: "Sami", locked_until: until }));
    expect(await auth.deviceStatus()).toMatchObject({ lockedUntil: T0 + 600_000 });
  });
});

describe("S4: a sign-in whose answer was lost asks the server", () => {
  it("the session was created: restore finds it and the driver is signed in", async () => {
    const { auth, fetchImpl } = setup(async (request) => {
      if (request.method === "POST") throw new TypeError("fetch failed");
      return json(200, me);
    });
    expect(await auth.signIn(PIN)).toEqual({
      ok: true,
      session: { driverId: DRIVER, firstName: "Sami", deviceId: DEVICE, managerPhone: null },
    });
    expect(new URL(fetchImpl.mock.calls[1]![0].url).pathname).toBe("/v1/driver/session");
  });

  it("no session on the server (401) or still no answer: unavailable", async () => {
    for (const second of [
      async () => json(401, errorBody("AUTH_REQUIRED")),
      async (): Promise<Response> => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const { auth } = setup(async (request) => {
        if (request.method === "POST") throw new TypeError("fetch failed");
        return second();
      });
      expect(await auth.signIn(PIN)).toEqual({ ok: false, reason: "unavailable" });
      expect(auth.currentSession()).toBeNull();
    }
  });
});

describe("server clock", () => {
  it("the Date header of an answer reaches the server clock", async () => {
    const clock = createServerClock(() => T0);
    const { auth } = setup(
      async () =>
        json(
          200,
          { first_name: "Sami", locked_until: null },
          { date: "Tue, 15 Dec 2026 10:00:40 GMT" },
        ),
      { onServerTime: (iso) => clock.observe(iso) },
    );
    await auth.deviceStatus();
    expect(clock.offsetMs()).toBe(40_000);
  });
});

describe("GH-143: an answer after the driver who asked has left", () => {
  const next = {
    ...signedIn,
    driver_id: "33333333-3333-4333-8333-333333333333",
    first_name: "Next",
  };
  /** Sami's `restore`, answered with `late` once Sami is out and the next driver is in. */
  async function late(transport: "cookie", answer: () => Response) {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let reads = 0;
    let signIns = 0;
    const { auth } = setup(
      async (request) => {
        const { pathname } = new URL(request.url);
        if (request.method === "DELETE") return new Response(null, { status: 204 });
        if (pathname === "/v1/driver/sessions")
          return json(201, (signIns += 1) === 1 ? signedIn : next);
        reads += 1;
        await held;
        return answer();
      },
      { transport },
    );
    await auth.signIn(PIN);
    const asked = auth.restore();
    await vi.waitFor(() => expect(reads).toBe(1));
    await auth.signOut();
    await auth.signIn(PIN);
    release();
    await asked;
    return auth.currentSession();
  }

  it.each([
    ["200", () => json(200, me)],
    ["401", () => json(401, errorBody("AUTH_REQUIRED"))],
  ])("LIV-01 iPhone (cookie): a late %s leaves the next driver signed in", async (_, answer) => {
    expect(await late("cookie", answer)).toMatchObject({ firstName: "Next" });
  });
});

describe("#575 a sign-in makes the session reads asked before it void", () => {
  const other = { ...me, driver_id: "33333333-3333-4333-8333-333333333333", first_name: "Next" };
  const refused = () => json(401, errorBody("AUTH_REQUIRED"));

  /** A server whose first session read waits for `release`; later reads answer `after`. */
  function server(post: () => Promise<Response> = async () => json(201, signedIn)) {
    let release!: (answer: Response) => void;
    const first = new Promise<Response>((done) => (release = done));
    let reads = 0;
    const { auth, fetchImpl } = setup(async (request) => {
      if (request.method === "POST") return post();
      reads += 1;
      return reads === 1 ? first : json(200, me);
    });
    const ask = async () => {
      const asked = auth.restore();
      await vi.waitFor(() => expect(reads).toBe(1));
      return { asked };
    };
    return { auth, fetchImpl, ask, release };
  }

  it.each([
    ["401 while nobody was signed in", refused],
    ["200 for another driver", () => json(200, other)],
  ])("#575 LIV-01 a late %s leaves the driver signed in since", async (_, answer) => {
    const s = server();
    const { asked } = await s.ask();
    await s.auth.signIn(PIN);
    s.release(answer());
    await asked;
    expect(s.auth.currentSession()?.firstName).toBe("Sami");
  });

  it("#575 LIV-01 the same driver signing in again: an older read's late 401 changes nothing", async () => {
    const s = server();
    await s.auth.signIn(PIN);
    const { asked } = await s.ask();
    await s.auth.signIn(PIN);
    s.release(refused());
    await asked;
    expect(s.auth.currentSession()?.driverId).toBe(DRIVER);
  });

  it("#575 RV-35 after a lost sign-in answer whose read finds the session, an older read's late 401 does not end it", async () => {
    const s = server(async () => {
      throw new TypeError("fetch failed");
    });
    const { asked } = await s.ask();
    expect(await s.auth.signIn(PIN)).toMatchObject({ ok: true });
    s.release(refused());
    await asked;
    expect(s.auth.currentSession()?.driverId).toBe(DRIVER);
  });

  it("#575 a read that finds the session does not void a sign-in in flight", async () => {
    let answer!: (response: Response) => void;
    const posted = new Promise<Response>((done) => (answer = done));
    const { auth, fetchImpl } = setup(async (request) =>
      request.method === "POST" ? posted : json(200, me),
    );
    const signing = auth.signIn(PIN);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await auth.restore();
    answer(json(201, signedIn));
    expect(await signing).toMatchObject({ ok: true });
  });

  it("#575 another adapter's 401 asked before the sign-in does not even ask the server", async () => {
    const s = server();
    let release!: (answer: Response) => void;
    const answered = new Promise<Response>((done) => (release = done));
    const send = vi.fn(async () => answered);
    const onUnauthorized = vi.fn(() => void s.auth.restore());
    const client = createApiClient({ fetch: send, baseUrl: "http://d.test", onUnauthorized });
    const call = client.GET("/v1/driver/session").catch(() => {});
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    await s.auth.signIn(PIN);
    release(refused());
    await call;
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(s.auth.currentSession()?.driverId).toBe(DRIVER);
  });
});

describe("#575 signOut when the session is over before its answer", () => {
  /** A signed-in adapter whose DELETE waits for `release`; `restore` then answers `read`. */
  async function held(read: () => Response = () => json(401, errorBody("AUTH_REQUIRED"))) {
    let release!: (answer: Response) => void;
    const answer = new Promise<Response>((done) => (release = done));
    let deletes = 0;
    const { auth } = setup(async (request) => {
      if (request.method === "POST") return json(201, signedIn);
      if (request.method === "DELETE") {
        deletes += 1;
        return answer;
      }
      return read();
    });
    await auth.signIn(PIN);
    const out = auth.signOut();
    await vi.waitFor(() => expect(deletes).toBe(1));
    return { auth, out, release };
  }
  const gone = () => new Response(null, { status: 204 });

  it("#575 another request's 401 ended it before the 204: ok", async () => {
    const s = await held();
    await s.auth.restore();
    expect(s.auth.currentSession()).toBeNull();
    s.release(gone());
    expect(await s.out).toEqual({ ok: true });
  });

  it("#575 the same driver signed in again meanwhile: not ok, the session stays", async () => {
    const s = await held();
    await s.auth.signIn(PIN);
    s.release(gone());
    expect(await s.out).toEqual({ ok: false });
    expect(s.auth.currentSession()?.driverId).toBe(DRIVER);
  });

  it("#575 ended and signed in again meanwhile: not ok, the session stays", async () => {
    const s = await held();
    await s.auth.restore();
    await s.auth.signIn(PIN);
    s.release(gone());
    expect(await s.out).toEqual({ ok: false });
    expect(s.auth.currentSession()?.driverId).toBe(DRIVER);
  });

  it("#575 confirmed with no session in memory: a read still in flight does not bring it back", async () => {
    let release!: (answer: Response) => void;
    const read = new Promise<Response>((done) => (release = done));
    let reads = 0;
    const { auth } = setup(async (request) => {
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      reads += 1;
      return read;
    });
    const asked = auth.restore();
    await vi.waitFor(() => expect(reads).toBe(1));
    expect(await auth.signOut()).toEqual({ ok: true });
    release(json(200, me));
    await asked;
    expect(auth.currentSession()).toBeNull();
  });

  it("#575 RV-31 cut with no session in memory and nothing ended since: not ok, the cookie may still live", async () => {
    const { auth } = setup(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await auth.signOut()).toEqual({ ok: false });
  });
});
