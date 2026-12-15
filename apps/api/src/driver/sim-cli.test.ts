import { describe, expect, it } from "vitest";
import {
  checkApiUrl,
  FAKE_REFUSAL_REASON,
  main,
  parseArgs,
  STAGING_API_HOSTS,
  type Clock,
  type Deps,
} from "./sim-cli.ts";

// LIV-01 LIV-02 LIV-03 GH-205 T-sim: unit tests of the staging test driver. A fake fetch, a fake pg client and a fake clock (RV-08):
// nothing here touches the network, the database or the real time.

const DEVICE = "22222222-2222-4222-8222-222222222222";
const M1 = "33333333-3333-4333-8333-333333333331";
const M2 = "33333333-3333-4333-8333-333333333332";
const PIN = "4821";
const TOKEN = "SESSION-TOKEN-do-not-log-0123456789";
const OK_ENV = {
  DRIVER_PIN: PIN,
  SIM_DEVICE_ID: DEVICE,
  SIM_API_URL: "http://localhost:4000",
  DATABASE_MIGRATOR_URL: "postgres://x@127.0.0.1:1/x",
};

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

const mission = (id: string, status = "proposed") => ({ id, status });
const signedIn = {
  status: 201,
  body: { driver_id: "d1", first_name: "Sami", on_duty: false, session_token: TOKEN },
};

/** A fake fetch: `routes` maps "METHOD /path" to a reply, or to a function of the call number. */
function fakeApi(routes: Record<string, Reply | ((n: number) => Reply)>) {
  const calls: Call[] = [];
  const seen = new Map<string, number>();
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const key = `${method} ${url.pathname}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    calls.push({
      method,
      url: url.pathname + url.search,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const route = routes[key];
    if (!route)
      return new Response(JSON.stringify({ error: { code: "NOT_FOUND", fields: [] } }), {
        status: 404,
      });
    const r = typeof route === "function" ? route(n) : route;
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
      headers: { "content-type": "application/json", ...r.headers },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

function fakeClock(onSleep?: (totalMs: number) => void): Clock & { t: number } {
  const c = {
    t: Date.UTC(2026, 11, 15),
    now: () => c.t,
    sleep: async (ms: number) => {
      c.t += ms;
      onSleep?.(c.t);
    },
  };
  return c;
}

function harness(
  opts: {
    switchOn?: boolean;
    routes?: Record<string, Reply | ((n: number) => Reply)>;
    clock?: Clock;
    signal?: AbortSignal;
  } = {},
) {
  const api = fakeApi(opts.routes ?? {});
  const queries: string[] = [];
  let connected = 0;
  let closed = 0;
  const deps: Deps = {
    fetch: api.fetch,
    clock: opts.clock ?? fakeClock(),
    ...(opts.signal ? { signal: opts.signal } : {}),
    connect: async () => {
      connected += 1;
      return {
        query: async (text: string) => {
          queries.push(text);
          return { rows: opts.switchOn === false ? [] : [{ "?column?": 1 }] };
        },
        close: async () => {
          closed += 1;
        },
      };
    },
  };
  const lines: string[] = [];
  const out = { log: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  return {
    api,
    queries,
    lines,
    state: () => ({ connected, closed }),
    run: async (argv: string[], env: Record<string, string | undefined> = OK_ENV) => ({
      code: await main(argv, env, out, deps),
      text: lines.join("\n"),
    }),
  };
}

const signinOnly = { "POST /v1/driver/sessions": signedIn };

describe("GH-205 T-sim: parseArgs", () => {
  it("parses each command", () => {
    expect(parseArgs(["signin"])).toEqual({ kind: "signin" });
    expect(parseArgs(["duty", "on"])).toEqual({ kind: "duty", on: true });
    expect(parseArgs(["duty", "off"])).toEqual({ kind: "duty", on: false });
    expect(parseArgs(["missions"])).toEqual({ kind: "missions" });
    expect(parseArgs(["accept", M1])).toEqual({ kind: "accept", id: M1 });
    expect(parseArgs(["arrived", M1])).toEqual({ kind: "arrived", id: M1 });
    expect(parseArgs(["refuse", M1, "trop", "loin"])).toEqual({
      kind: "refuse",
      id: M1,
      reason: "trop loin",
    });
    expect(parseArgs(["run", "--policy", "accept"])).toEqual({
      kind: "run",
      policy: "accept",
      everyS: 5,
      forS: undefined,
    });
    expect(parseArgs(["run", "--policy", "ignore", "--every", "2", "--for", "60"])).toEqual({
      kind: "run",
      policy: "ignore",
      everyS: 2,
      forS: 60,
    });
  });

  it("refuses everything else, each case on its own", () => {
    for (const bad of [
      [],
      ["fly"],
      ["duty"],
      ["duty", "maybe"],
      ["accept"],
      ["accept", "not-a-uuid"],
      ["refuse", M1],
      ["refuse", M1, "   "],
      ["arrived", "x"],
      ["signin", "--pin", "1234"],
      ["run"],
      ["run", "--policy", "yes"],
      ["run", "--policy", "accept", "--every", "0"],
      ["run", "--policy", "accept", "--every", "abc"],
      ["run", "--policy", "accept", "--for", "-3"],
      ["run", "--policy", "accept", "--pin", "1234"],
      ["run", "--policy"],
    ])
      expect(() => parseArgs(bad), JSON.stringify(bad)).toThrow(/usage/);
  });
});

describe("GH-205 T-sim: the guards run before any network call", () => {
  it("refuses production, in NODE_ENV and in APP_ENV", async () => {
    for (const env of [{ NODE_ENV: "production" }, { APP_ENV: "production" }]) {
      const h = harness({ routes: signinOnly });
      const r = await h.run(["signin"], { ...OK_ENV, ...env });
      expect(r.code).toBe(1);
      expect(r.text).toMatch(/refuses NODE_ENV or APP_ENV production/);
      expect(h.state().connected).toBe(0);
      expect(h.api.calls).toHaveLength(0);
    }
  });

  it("needs DATABASE_MIGRATOR_URL", async () => {
    for (const v of [undefined, ""]) {
      const h = harness({ routes: signinOnly });
      const r = await h.run(["signin"], { ...OK_ENV, DATABASE_MIGRATOR_URL: v });
      expect(r.code).toBe(1);
      expect(r.text).toMatch(/DATABASE_MIGRATOR_URL/);
      expect(h.api.calls).toHaveLength(0);
    }
  });

  it("refuses when fastgo.staging_enrol is not on, reading the catalog for the current database", async () => {
    const h = harness({ switchOn: false, routes: signinOnly });
    const r = await h.run(["signin"]);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/fastgo\.staging_enrol/);
    expect(h.api.calls).toHaveLength(0);
    expect(h.queries).toHaveLength(1);
    const q = h.queries[0] ?? "";
    expect(q).toMatch(/pg_db_role_setting/);
    expect(q).toMatch(/current_database\(\)/);
    expect(q).toMatch(/setrole = 0/);
    expect(q).toMatch(/fastgo\.staging_enrol=on/);
    expect(h.state().closed).toBe(1);
  });

  it("refuses when the database cannot be reached, without printing the connection string", async () => {
    const h = harness({ routes: signinOnly });
    const deps: Deps = {
      fetch: h.api.fetch,
      clock: fakeClock(),
      connect: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    };
    const lines: string[] = [];
    const code = await main(
      ["signin"],
      OK_ENV,
      { log: (l) => lines.push(l), err: (l) => lines.push(l) },
      deps,
    );
    expect(code).toBe(1);
    expect(lines.join("\n")).not.toContain("postgres://");
    expect(h.api.calls).toHaveLength(0);
  });

  it("accepts loopback hosts and refuses every other host", () => {
    for (const ok of [
      "http://localhost:4000",
      "http://127.0.0.1:4000",
      "http://[::1]:4000",
      "https://localhost",
    ])
      expect(() => checkApiUrl(ok), ok).not.toThrow();
    for (const bad of [
      "https://api.gofast.tn",
      "https://gofast.tn",
      "https://api.gofast.example.com",
      "http://127.0.0.2:4000",
      "http://localhost.evil.example",
      "http://evil.example/localhost",
      "http://user:pw@localhost:4000",
      "ftp://localhost",
      "localhost:4000",
      "",
      "not a url",
    ])
      expect(() => checkApiUrl(bad), bad).toThrow(/SIM_API_URL/);
  });

  it("allows a host of STAGING_API_HOSTS only over https, and the list is empty until the staging server exists", () => {
    expect(STAGING_API_HOSTS).toEqual([]);
    const hosts = ["staging-api.example.test"];
    expect(() => checkApiUrl("https://staging-api.example.test", hosts)).not.toThrow();
    expect(() => checkApiUrl("http://staging-api.example.test", hosts)).toThrow(/https/);
    expect(() => checkApiUrl("https://staging-api.example.test.evil.test", hosts)).toThrow(
      /SIM_API_URL/,
    );
    expect(() => checkApiUrl("https://other.example.test", hosts)).toThrow(/SIM_API_URL/);
  });

  it("refuses a bad SIM_API_URL, a bad SIM_DEVICE_ID or a bad DRIVER_PIN before the database and the API", async () => {
    for (const patch of [
      { SIM_API_URL: "https://api.gofast.tn" },
      { SIM_API_URL: undefined },
      { SIM_DEVICE_ID: undefined },
      { SIM_DEVICE_ID: "nope" },
      { DRIVER_PIN: undefined },
      { DRIVER_PIN: "12a4" },
      { DRIVER_PIN: "12" },
    ]) {
      const h = harness({ routes: signinOnly });
      const r = await h.run(["signin"], { ...OK_ENV, ...patch });
      expect(r.code, JSON.stringify(patch)).toBe(1);
      expect(h.state().connected).toBe(0);
      expect(h.api.calls).toHaveLength(0);
      expect(r.text).not.toContain(PIN);
    }
  });

  it("refuses a bad command line before anything else", async () => {
    const h = harness({ routes: signinOnly });
    const r = await h.run(["fly"]);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/usage/);
    expect(h.state().connected).toBe(0);
  });
});

describe("GH-205 T-sim: single commands", () => {
  it("signin sends the device id, the PIN and transport bearer, and logs no secret", async () => {
    const h = harness({ routes: signinOnly });
    const r = await h.run(["signin"]);
    expect(r.code).toBe(0);
    expect(h.api.calls).toEqual([
      {
        method: "POST",
        url: "/v1/driver/sessions",
        headers: expect.objectContaining({ "content-type": "application/json" }),
        body: { device_id: DEVICE, pin: PIN, transport: "bearer" },
      },
    ]);
    expect(r.text).toMatch(/POST \/v1\/driver\/sessions.*201/);
    expect(r.text).toContain("d1");
    expect(r.text).not.toContain(TOKEN);
    expect(r.text).not.toContain(PIN);
  });

  it("every call after the sign-in carries the bearer token", async () => {
    const h = harness({
      routes: {
        ...signinOnly,
        "PUT /v1/driver/duty": {
          status: 200,
          body: { on_duty: true, since: "2026-12-15T09:00:00Z" },
        },
        "GET /v1/missions": {
          status: 200,
          body: { items: [], next_cursor: null, server_time: "2026-12-15T09:00:00Z" },
        },
      },
    });
    expect((await h.run(["duty", "on"])).code).toBe(0);
    expect((await h.run(["missions"])).code).toBe(0);
    const after = h.api.calls.filter((c) => c.url !== "/v1/driver/sessions");
    expect(after).toHaveLength(2);
    for (const c of after) expect(c.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(h.api.calls.find((c) => c.method === "PUT")?.body).toEqual({ on_duty: true });
  });

  it("accept, refuse and arrived call the contract routes", async () => {
    const h = harness({
      routes: {
        ...signinOnly,
        [`POST /v1/missions/${M1}/accept`]: { status: 200, body: mission(M1, "accepted") },
        [`POST /v1/missions/${M1}/refuse`]: { status: 200, body: { id: M1, status: "refused" } },
        [`POST /v1/missions/${M1}/events`]: { status: 200, body: mission(M1, "arrived") },
      },
    });
    expect((await h.run(["accept", M1])).code).toBe(0);
    expect((await h.run(["refuse", M1, "trop loin"])).code).toBe(0);
    expect((await h.run(["arrived", M1])).code).toBe(0);
    const calls = h.api.calls.filter((c) => c.url.startsWith("/v1/missions"));
    expect(calls.map((c) => c.url)).toEqual([
      `/v1/missions/${M1}/accept`,
      `/v1/missions/${M1}/refuse`,
      `/v1/missions/${M1}/events`,
    ]);
    expect(calls[0]?.body).toBeUndefined();
    expect(calls[1]?.body).toEqual({ reason: "trop loin" });
    const ev = calls[2]?.body as { event_id: string; occurred_at: string; type: string };
    expect(ev.type).toBe("arrived");
    expect(ev.event_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(ev.occurred_at).toISOString().replace(".000Z", "Z")).toBe(ev.occurred_at);
  });

  it("maps each status to one readable line and the exit code", async () => {
    const cases: [Reply, number, RegExp][] = [
      [{ status: 200, body: mission(M1, "accepted") }, 0, /200.*accepted/],
      [
        {
          status: 400,
          body: {
            error: { code: "VALIDATION_FAILED", fields: [{ name: "reason", reason: "tooShort" }] },
          },
        },
        1,
        /400.*VALIDATION_FAILED.*reason: tooShort/,
      ],
      [
        { status: 401, body: { error: { code: "AUTH_REQUIRED", fields: [] } } },
        1,
        /401.*AUTH_REQUIRED/,
      ],
      [
        { status: 403, body: { error: { code: "ACCESS_DENIED", fields: [] } } },
        1,
        /403.*ACCESS_DENIED/,
      ],
      [{ status: 404, body: { error: { code: "NOT_FOUND", fields: [] } } }, 1, /404.*NOT_FOUND/],
      [
        {
          status: 409,
          body: {
            error: { code: "STATE_CONFLICT", fields: [{ name: "status", reason: "expired" }] },
          },
        },
        1,
        /409.*STATE_CONFLICT.*status: expired/,
      ],
      [
        {
          status: 422,
          body: {
            error: { code: "RULE_REFUSED", fields: [{ name: "on_duty", reason: "offDuty" }] },
          },
        },
        1,
        /422.*RULE_REFUSED.*offDuty/,
      ],
      [
        {
          status: 429,
          headers: { "retry-after": "30" },
          body: { error: { code: "TOO_MANY_ATTEMPTS", fields: [] } },
        },
        1,
        /429.*TOO_MANY_ATTEMPTS.*retry after 30 s/,
      ],
      [
        { status: 500, body: { error: { code: "INTERNAL_ERROR", fields: [] } } },
        1,
        /500.*INTERNAL_ERROR/,
      ],
      [{ status: 502 }, 1, /502.*no JSON body/],
    ];
    for (const [reply, code, re] of cases) {
      const h = harness({ routes: { ...signinOnly, [`POST /v1/missions/${M1}/accept`]: reply } });
      const r = await h.run(["accept", M1]);
      expect(r.code, String(reply.status)).toBe(code);
      expect(r.text.split("\n").at(-1), String(reply.status)).toMatch(re);
      expect(r.text).not.toContain(TOKEN);
    }
  });

  it("a refused sign-in stops there, with the status and no PIN in the log", async () => {
    for (const status of [401, 404, 429]) {
      const h = harness({
        routes: {
          "POST /v1/driver/sessions": {
            status,
            body: { error: { code: "X", fields: [{ name: "pin", reason: "invalidCredentials" }] } },
          },
        },
      });
      const r = await h.run(["accept", M1]);
      expect(r.code).toBe(1);
      expect(h.api.calls).toHaveLength(1);
      expect(r.text).toContain(String(status));
      expect(r.text).not.toContain(PIN);
    }
  });

  it("a network failure is a line and exit 1, never the token", async () => {
    const h = harness({ routes: signinOnly });
    const failing: Deps = {
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
      clock: fakeClock(),
      connect: async () => ({ query: async () => ({ rows: [1] }), close: async () => undefined }),
    };
    const lines: string[] = [];
    const code = await main(
      ["signin"],
      OK_ENV,
      { log: (l) => lines.push(l), err: (l) => lines.push(l) },
      failing,
    );
    expect(code).toBe(1);
    expect(lines.join("\n")).toMatch(/network error.*fetch failed/);
    expect(h.api.calls).toHaveLength(0);
  });
});

describe("GH-205 T-sim: the run loop (fake clock, RV-08)", () => {
  const dutyRoutes = {
    ...signinOnly,
    "PUT /v1/driver/duty": (n: number): Reply => ({
      status: 200,
      body: { on_duty: n === 1, since: "2026-12-15T09:00:00Z" },
    }),
  };
  const list = (...items: unknown[]): Reply => ({
    status: 200,
    body: { items, next_cursor: null, server_time: "2026-12-15T09:00:00Z" },
  });
  const dutyBodies = (h: ReturnType<typeof harness>) =>
    h.api.calls.filter((c) => c.method === "PUT").map((c) => c.body);
  const decisions = (h: ReturnType<typeof harness>) =>
    h.api.calls.filter((c) => /\/(accept|refuse)$/.test(c.url));

  it("accept: goes on duty, accepts each new proposed offer once, goes off duty at the end", async () => {
    const h = harness({
      routes: {
        ...dutyRoutes,
        "GET /v1/missions": (n) =>
          n === 1
            ? list(mission(M1))
            : n === 2
              ? list(mission(M1), mission(M2))
              : list(mission(M1, "accepted"), mission(M2, "accepted")),
        [`POST /v1/missions/${M1}/accept`]: { status: 200, body: mission(M1, "accepted") },
        [`POST /v1/missions/${M2}/accept`]: { status: 200, body: mission(M2, "accepted") },
      },
    });
    const r = await h.run(["run", "--policy", "accept", "--every", "5", "--for", "20"]);
    expect(r.code).toBe(0);
    expect(decisions(h).map((c) => c.url)).toEqual([
      `/v1/missions/${M1}/accept`,
      `/v1/missions/${M2}/accept`,
    ]);
    expect(dutyBodies(h)).toEqual([{ on_duty: true }, { on_duty: false }]);
    expect(h.api.calls.at(-1)?.url).toBe("/v1/driver/duty");
    const polls = h.api.calls.filter((c) => c.method === "GET");
    expect(polls.length).toBe(4);
    for (const p of polls) expect(p.url).toMatch(/status=proposed/);
    expect(r.text).not.toContain(TOKEN);
    expect(r.text).not.toContain(PIN);
  });

  it("ignore: never calls accept or refuse, and the offer is left to expire (R303)", async () => {
    const h = harness({ routes: { ...dutyRoutes, "GET /v1/missions": list(mission(M1)) } });
    const r = await h.run(["run", "--policy", "ignore", "--every", "5", "--for", "15"]);
    expect(r.code).toBe(0);
    expect(decisions(h)).toHaveLength(0);
    expect(h.api.calls.filter((c) => c.url.includes("/events"))).toHaveLength(0);
    expect(r.text).toMatch(/ignor/i);
    expect(r.text.match(new RegExp(M1, "g"))?.length).toBe(1);
    expect(dutyBodies(h)).toEqual([{ on_duty: true }, { on_duty: false }]);
  });

  it("refuse: sends the fixed fake reason, once per offer", async () => {
    const h = harness({
      routes: {
        ...dutyRoutes,
        "GET /v1/missions": list(mission(M1)),
        [`POST /v1/missions/${M1}/refuse`]: { status: 200, body: { id: M1, status: "refused" } },
      },
    });
    const r = await h.run(["run", "--policy", "refuse", "--every", "5", "--for", "15"]);
    expect(r.code).toBe(0);
    const refusals = decisions(h);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.body).toEqual({ reason: FAKE_REFUSAL_REASON });
    expect(FAKE_REFUSAL_REASON).toBe("Test: refus simulé");
  });

  it("skips a mission that is not proposed, and a failed accept is logged and not retried", async () => {
    const h = harness({
      routes: {
        ...dutyRoutes,
        "GET /v1/missions": list(mission(M1, "accepted"), mission(M2)),
        [`POST /v1/missions/${M2}/accept`]: {
          status: 409,
          body: {
            error: { code: "STATE_CONFLICT", fields: [{ name: "status", reason: "expired" }] },
          },
        },
      },
    });
    const r = await h.run(["run", "--policy", "accept", "--every", "5", "--for", "15"]);
    expect(r.code).toBe(0);
    expect(decisions(h).map((c) => c.url)).toEqual([`/v1/missions/${M2}/accept`]);
    expect(r.text).toMatch(/409.*expired/);
  });

  it("Ctrl-C sends duty off and exits 0, without waiting for the end of --for", async () => {
    const ctl = new AbortController();
    const clock = fakeClock((t) => {
      if (t >= Date.UTC(2026, 11, 15) + 10_000) ctl.abort();
    });
    const h = harness({
      clock,
      signal: ctl.signal,
      routes: { ...dutyRoutes, "GET /v1/missions": list() },
    });
    const r = await h.run(["run", "--policy", "accept", "--every", "5", "--for", "3600"]);
    expect(r.code).toBe(0);
    expect(dutyBodies(h)).toEqual([{ on_duty: true }, { on_duty: false }]);
    expect(h.api.calls.filter((c) => c.method === "GET").length).toBeLessThan(5);
    expect(r.text).toMatch(/interrupted/i);
  });

  it("an abort before the loop starts still ends off duty", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const h = harness({
      signal: ctl.signal,
      routes: { ...dutyRoutes, "GET /v1/missions": list() },
    });
    const r = await h.run(["run", "--policy", "ignore", "--for", "60"]);
    expect(r.code).toBe(0);
    expect(dutyBodies(h).at(-1)).toEqual({ on_duty: false });
  });

  it("goes off duty even when a poll fails, and exits 1", async () => {
    const h = harness({
      routes: {
        ...dutyRoutes,
        "GET /v1/missions": {
          status: 500,
          body: { error: { code: "INTERNAL_ERROR", fields: [] } },
        },
      },
    });
    const r = await h.run(["run", "--policy", "accept", "--every", "5", "--for", "15"]);
    expect(r.code).toBe(1);
    expect(dutyBodies(h).at(-1)).toEqual({ on_duty: false });
  });

  it("an ended session (401) stops the run and does not loop on it", async () => {
    const h = harness({
      routes: {
        ...dutyRoutes,
        "GET /v1/missions": { status: 401, body: { error: { code: "AUTH_REQUIRED", fields: [] } } },
      },
    });
    const r = await h.run(["run", "--policy", "accept", "--every", "5", "--for", "3600"]);
    expect(r.code).toBe(1);
    expect(h.api.calls.filter((c) => c.method === "GET")).toHaveLength(1);
    expect(r.text).toMatch(/session ended/i);
  });

  it("duty on refused: no loop, no duty off", async () => {
    const h = harness({
      routes: {
        ...signinOnly,
        "PUT /v1/driver/duty": {
          status: 403,
          body: { error: { code: "ACCESS_DENIED", fields: [] } },
        },
      },
    });
    const r = await h.run(["run", "--policy", "accept", "--for", "15"]);
    expect(r.code).toBe(1);
    expect(h.api.calls.filter((c) => c.method === "GET")).toHaveLength(0);
  });

  it("follows the cursor of a long list", async () => {
    const h = harness({
      routes: {
        ...dutyRoutes,
        "GET /v1/missions": (n) =>
          n % 2 === 1
            ? {
                status: 200,
                body: {
                  items: [mission(M1)],
                  next_cursor: "c2",
                  server_time: "2026-12-15T09:00:00Z",
                },
              }
            : {
                status: 200,
                body: {
                  items: [mission(M2)],
                  next_cursor: null,
                  server_time: "2026-12-15T09:00:00Z",
                },
              },
        [`POST /v1/missions/${M1}/accept`]: { status: 200, body: mission(M1, "accepted") },
        [`POST /v1/missions/${M2}/accept`]: { status: 200, body: mission(M2, "accepted") },
      },
    });
    await h.run(["run", "--policy", "accept", "--every", "5", "--for", "5"]);
    expect(decisions(h)).toHaveLength(2);
    expect(h.api.calls.some((c) => c.url.includes("cursor=c2"))).toBe(true);
  });
});

describe("GH-205 T-sim: no PIN and no token in any log line, on every path", () => {
  it("holds for every command and policy, success and failure", async () => {
    const ok = (id: string) => ({ status: 200, body: mission(id, "accepted") });
    const fail: Reply = {
      status: 409,
      body: {
        error: {
          code: "STATE_CONFLICT",
          message: "x",
          fields: [{ name: "status", reason: "expired" }],
        },
      },
    };
    const argvs = [
      ["signin"],
      ["duty", "on"],
      ["duty", "off"],
      ["missions"],
      ["accept", M1],
      ["refuse", M1, "raison"],
      ["arrived", M1],
      ["run", "--policy", "accept", "--every", "5", "--for", "10"],
      ["run", "--policy", "refuse", "--every", "5", "--for", "10"],
      ["run", "--policy", "ignore", "--every", "5", "--for", "10"],
    ];
    for (const failing of [false, true]) {
      for (const argv of argvs) {
        const r = failing ? fail : ok(M1);
        const h = harness({
          routes: {
            ...signinOnly,
            "PUT /v1/driver/duty": failing
              ? fail
              : { status: 200, body: { on_duty: true, since: null } },
            "GET /v1/missions": {
              status: 200,
              body: {
                items: [mission(M1)],
                next_cursor: null,
                server_time: "2026-12-15T09:00:00Z",
              },
            },
            [`POST /v1/missions/${M1}/accept`]: r,
            [`POST /v1/missions/${M1}/refuse`]: r,
            [`POST /v1/missions/${M1}/events`]: r,
          },
        });
        const res = await h.run(argv);
        expect(res.text.length, argv.join(" ")).toBeGreaterThan(0);
        expect(res.text, argv.join(" ")).not.toContain(PIN);
        expect(res.text, argv.join(" ")).not.toContain(TOKEN);
      }
    }
  });

  it("scrubs a token that a server echoes inside an error body", async () => {
    const h = harness({
      routes: {
        ...signinOnly,
        [`POST /v1/missions/${M1}/accept`]: {
          status: 500,
          body: { error: { code: `INTERNAL_ERROR ${TOKEN}`, fields: [] } },
        },
      },
    });
    const r = await h.run(["accept", M1]);
    expect(r.text).not.toContain(TOKEN);
  });
});
