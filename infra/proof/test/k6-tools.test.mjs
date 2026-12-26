// Tests of the load test's plan, verdict and k6 script (ZC5, #235). No k6, no network: the script runs against stubbed k6 modules.
// Run: node --test infra/proof/test/k6-tools.test.mjs
// RV-12: each guard line has a twin, a copy with that guard broken, which MUST fail the checks. Fake values only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as planModule from "../k6/plan.mjs";
import * as reportModule from "../k6/report.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const K6 = join(HERE, "..", "k6");
const REPO = join(HERE, "..", "..", "..");
const source = (name) => readFileSync(join(K6, name), "utf8");
const TMP = mkdtempSync(join(tmpdir(), "k6-tools-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

const FIGURES = { orders_per_hour: "600", minutes: "2", p95_ms: "5000" };

// ---- the plan ----
function planChecks({ plan, CEILINGS, MIX, LIMITS, MOST_PER_MINUTE }) {
  const p = plan(FIGURES);
  assert.deepEqual(CEILINGS, { orders_per_hour: 600, minutes: 60, p95_ms: 60000 });
  assert.deepEqual(MIX, { site: 5, quote: 3, order: 1, tracking: 10, staff: 5 });
  assert.deepEqual(
    Object.fromEntries(Object.entries(p.scenarios).map(([k, s]) => [k, s.expected])),
    { site: 100, quote: 60, order: 20, tracking: 200, staff: 100 },
  );
  assert.deepEqual(p.scenarios.site.options, {
    executor: "constant-arrival-rate",
    exec: "site",
    rate: 3000,
    timeUnit: "1h",
    duration: "2m",
    preAllocatedVUs: 25,
    maxVUs: 25,
    gracefulStop: "35s",
  });
  assert.equal(p.scenarios.order.options.maxVUs, 5);
  for (const name of Object.keys(FIGURES)) {
    for (const bad of [undefined, "", "0", "-1", "1.5", "1e3", "abc", " 5"])
      assert.throws(() => plan({ ...FIGURES, [name]: bad }), /whole number/, `${name}=${bad}`);
  }
  assert.throws(() => plan({ ...FIGURES, orders_per_hour: "601" }), /ceiling of 600/);
  assert.throws(() => plan({ ...FIGURES, minutes: "61" }), /ceiling of 60/);
  assert.throws(() => plan({ ...FIGURES, p95_ms: "60001" }), /ceiling of 60000/);
  assert.equal(plan({ ...FIGURES, minutes: "60", p95_ms: "60000" }).minutes, 60);
  assert.throws(() => plan({ ...FIGURES, minutes: "1" }), /10 orders, fewer than 20/);
  assert.throws(() => plan({ ...FIGURES, orders_per_hour: "19", minutes: "60" }), /19 orders/);
  assert.equal(
    plan({ ...FIGURES, orders_per_hour: "20", minutes: "60" }).scenarios.order.expected,
    20,
  );
  // the limit per address, reached only with a raised ceiling: 660 an hour is 110 tracking calls a minute
  const raised = { ...CEILINGS, orders_per_hour: 10000 };
  assert.equal(plan({ ...FIGURES, orders_per_hour: "660" }, raised).orders_per_hour, 660);
  assert.throws(
    () => plan({ ...FIGURES, orders_per_hour: "661" }, raised),
    /tracking would pass 110/,
  );
  assert.equal(MOST_PER_MINUTE, 110);
  for (const name of Object.keys(LIMITS))
    assert.ok((CEILINGS.orders_per_hour * MIX[name]) / 60 <= 110);
}

test("plan", () => planChecks(planModule));

test("the api's limits are still what the plan counts on", () => {
  const read = (f) => readFileSync(join(REPO, "apps/api/src", f), "utf8");
  const per = /perIp: \{ limit: 120, windowMs: 60_000 \}/;
  assert.match(
    read("orders/orders.service.ts").split("TRACKING_LIMITS = {")[1].split("} as const")[0],
    per,
  );
  assert.match(
    read("pricing/pricing.service.ts").split("PRICING_LIMITS = {")[1].split("} as const")[0],
    per,
  );
  assert.deepEqual(planModule.LIMITS, { tracking: 120, quote: 120 });
});

// ---- the verdict ----
const PLAN = planModule.plan(FIGURES);
function good() {
  const metrics = {};
  const count = (n) => ({ values: { count: n } });
  for (const op of PLAN.operations) {
    metrics[`t_${op}`] = { values: { med: 10, "p(95)": 100, max: 200 } };
    metrics[`ok_${op}`] = count(20);
    metrics[`refused_${op}`] = count(0);
    metrics[`error_${op}`] = count(0);
  }
  for (const [name, s] of Object.entries(PLAN.scenarios))
    for (const c of ["began", "ran"]) metrics[`${c}_${name}`] = count(s.expected - 1);
  Object.assign(metrics, {
    load_ms: { values: { value: 120000 } },
    orders_left: count(0),
    setup_done: count(1),
    teardown_done: count(1),
  });
  return { metrics };
}
const INCOMPLETE = [
  ["k6 failed", (s) => s, 105, /k6 ended with exit 105/],
  ["no summary", () => null, 0, /no summary/],
  ["a summary without metrics", () => ({}), 0, /no summary/],
  [
    "a refused answer",
    (s) => ((s.metrics.refused_quote.values.count = 1), s),
    0,
    /quote: 1 refused/,
  ],
  [
    "an operation never ok",
    (s) => ((s.metrics.ok_home.values.count = 0), s),
    0,
    /home: no answer was ok/,
  ],
  [
    "a dropped iteration",
    (s) => ((s.metrics.dropped_iterations = { values: { count: 1 } }), s),
    0,
    /1 iterations were dropped/,
  ],
  [
    "an iteration cut before its end",
    (s) => ((s.metrics.began_order.values.count = 20), s),
    0,
    /order: 1 iterations were cut before their end/,
  ],
  [
    "a short scenario",
    (s) => ((s.metrics.began_order.values.count = s.metrics.ran_order.values.count = 18), s),
    0,
    /order: 18 iterations ended of 20/,
  ],
  ["a short run", (s) => ((s.metrics.load_ms.values.value = 119999), s), 0, /shorter than asked/],
  [
    "orders left",
    (s) => ((s.metrics.orders_left.values.count = 2), s),
    0,
    /2 orders are left open/,
  ],
  [
    "setup not finished",
    (s) => ((s.metrics.setup_done.values.count = 0), s),
    0,
    /setup did not finish/,
  ],
  [
    "teardown not finished",
    (s) => ((s.metrics.teardown_done.values.count = 0), s),
    0,
    /teardown did not finish/,
  ],
];
function verdictChecks({ verdict, swept, leftOpen }) {
  const judge = (summary, k6rc = 0) => verdict({ k6rc, summary, plan: PLAN });
  assert.deepEqual(
    [judge(good()).result, judge(good()).exit, judge(good()).reasons],
    ["PASS", 0, []],
  );
  for (const [name, change, rc, reason] of INCOMPLETE) {
    const v = judge(change(good()), rc);
    assert.equal(v.exit, 3, name);
    assert.match(v.reasons.join("\n"), reason, name);
  }
  // every expected number: absent, it is incomplete, never a zero
  for (const metric of Object.keys(good().metrics)) {
    const s = good();
    delete s.metrics[metric];
    assert.equal(judge(s).exit, 3, `without ${metric}`);
    assert.match(judge(s).reasons.join("\n"), new RegExp(`has no ${metric} `), metric);
  }
  const slow = good();
  slow.metrics.t_tracking.values["p(95)"] = 5001;
  assert.equal(judge(slow).exit, 1);
  assert.match(judge(slow).reasons[0], /tracking: p95 5001 ms is above 5000 ms/);
  slow.metrics.t_tracking.values["p(95)"] = 5000;
  assert.equal(judge(slow).exit, 0);
  const errors = good();
  errors.metrics.error_staffList.values.count = 3;
  assert.equal(judge(errors).exit, 1);
  assert.match(judge(errors).reasons[0], /staffList: 3 errors/);
  errors.metrics.refused_home.values.count = 1; // incomplete wins, and the errors are still listed
  assert.equal(judge(errors).exit, 3);
  assert.match(judge(errors).reasons.join("\n"), /staffList: 3 errors/);

  assert.equal(swept(0, good()), true);
  assert.equal(swept(105, good()), false);
  const unlisted = good();
  unlisted.metrics.teardown_done.values.count = 0;
  assert.equal(swept(0, unlisted), false);
  assert.equal(leftOpen(unlisted), null);
  const left = good();
  left.metrics.orders_left.values.count = 1;
  assert.equal(swept(0, left), false);
  assert.equal(swept(0, null), false);
}
test("verdict", () => verdictChecks(reportModule));

test("summary.md: the result first, the figures, no address", () => {
  const v = reportModule.verdict({ k6rc: 0, summary: good(), plan: PLAN });
  const md = reportModule.markdown(v, { plan: PLAN, target: "local", before: "7", commit: "abc" });
  assert.equal(md.split("\n")[0], "# Load test result: PASS");
  for (const part of [
    "Target: local. Scripts at commit abc.",
    "A local run tests the scripts, it is never the evidence.",
    "600 orders an hour, 2 minutes, p95 at most 5000 ms",
    "PROVISIONAL, ours, not GOFAST's",
    "before the run: 7 ",
    "| home | 20 | 0 | 0 | 10 | 100 | 200 |",
    "This plan: 100.",
    "This plan: 30.",
  ])
    assert.ok(md.includes(part), part);
  assert.doesNotMatch(md, /https?:|localhost|\b\d+\.\d+\.\d+\.\d+\b/);
  const staging = reportModule.markdown(v, {
    plan: PLAN,
    target: "staging",
    before: "7",
    commit: "abc",
  });
  assert.doesNotMatch(staging, /local run/);
});

test("a report that cannot be written is incomplete, not node's own exit 1", () => {
  const dir = mkdtempSync(join(TMP, "full-"));
  mkdirSync(join(dir, "raw"));
  mkdirSync(join(dir, "result.json")); // writing it fails, as on a full disk
  writeFileSync(join(dir, "summary.md"), "# Load test result: PASS"); // a half-written one
  writeFileSync(join(dir, "raw", "summary.json"), JSON.stringify(good()));
  const args = ["run", dir, "0", JSON.stringify(PLAN), "local", "7", "abc"];
  const exit = (file) => spawnSync(process.execPath, [file, ...args], { encoding: "utf8" }).status;
  assert.equal(exit(join(K6, "report.mjs")), 3);
  assert.equal(existsSync(join(dir, "summary.md")), false);
  // twin: without the catch it would read as "too slow"
  const broken = source("report.mjs").replace("process.exitCode = 3;", "throw e;");
  mkdirSync(join(dir, "twin"));
  writeFileSync(join(dir, "twin", "plan.mjs"), source("plan.mjs"));
  writeFileSync(join(dir, "twin", "report.mjs"), broken);
  assert.equal(exit(join(dir, "twin", "report.mjs")), 1);
});

// ---- the k6 script, against stubs ----
const SCRIPT = source("script.js");
/** Loads the script with stubbed k6 modules. `answer(method, path, request)` plays the server. */
function load(text, { config = {}, answer }) {
  const added = {};
  const calls = [];
  class Metric {
    constructor(name) {
      this.name = name;
    }
    add(v) {
      (added[this.name] ||= []).push(v);
    }
  }
  const reply = (method, url, body, params) => {
    const path = url.replace(/^(SITE|BO)/, "");
    calls.push({ method, url, path, body: body && JSON.parse(body), params });
    const r = answer(method, path, calls.at(-1));
    return {
      status: r.status,
      headers: r.headers || {},
      timings: { blocked: 6, connecting: 2, tls_handshaking: 3, duration: 5 },
      json: () => r.body,
    };
  };
  const http = {
    request: reply,
    get: (url, params) => reply("GET", url, null, params),
    CookieJar: class {},
  };
  const C = {
    staging: false,
    site: { origin: "SITE" },
    backoffice: { origin: "BO" },
    hosts: {},
    plan: PLAN,
    basic: null,
    agent: "session=agent",
    customers: Array.from({ length: 20 }, (_, i) => `session=c${i}`),
    ...config,
  };
  const body = text.replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const run = new Function(
    "http",
    "encoding",
    "exec",
    "Counter",
    "Gauge",
    "Trend",
    "open",
    "crypto",
    `${body}\nreturn { options, setup, site, quote, order, tracking, staff, sweep, teardown };`,
  );
  const script = run(
    http,
    { b64encode: (s) => `b64(${s})` },
    { scenario: { iterationInTest: 0 } },
    Metric,
    Metric,
    Metric,
    () => JSON.stringify(C),
    { randomUUID: () => "uuid" },
  );
  const total = (name) => (added[name] || []).reduce((a, b) => a + b, 0);
  return { script, calls, added, total };
}
const server = (method, path, call) => {
  if (path.startsWith("/fr?q=")) return { status: 403 };
  if (path === "/") return { status: 401, headers: { "X-Robots-Tag": "noindex, nofollow" } };
  if (path === "/v1/services")
    return {
      status: 200,
      body: {
        zones: [
          { id: "z1", governorate: "Tunis" },
          { id: "z2", governorate: "Tunis" },
        ],
      },
    };
  if (path === "/v1/quotes") return { status: 201, body: { id: "q", total_millimes: 1 } };
  if (method === "POST" && path === "/v1/orders")
    return { status: 201, body: { id: "o", tracking_number: "n" } };
  if (path.startsWith("/v1/orders?"))
    return { status: 200, body: { items: [], next_cursor: null } };
  return { status: 200, body: { status: "canceled", id: "o", items: [] } };
};
function scriptChecks(text) {
  // the staging gate: the password must be asked, noindex said, before any credential is used
  const staging = { staging: true, basic: "u:p" };
  for (const root of [
    { status: 200, headers: { "X-Robots-Tag": "noindex" } },
    { status: 401, headers: {} },
  ]) {
    const s = load(text, {
      config: staging,
      answer: (m, p, c) => (p === "/" ? root : server(m, p, c)),
    });
    assert.throws(() => s.script.setup(), /does not say it is staging/);
    assert.equal(s.calls.length, 1);
    assert.equal(s.calls[0].params.headers, undefined);
  }
  const s = load(text, { config: staging, answer: server });
  const data = s.script.setup();
  assert.equal(data.orders.length, 10);
  assert.equal(s.total("setup_done"), 1);
  assert.equal(s.total("teardown_done"), 0);
  // setup is not timed; every counter exists from the start
  assert.deepEqual(
    Object.keys(s.added).filter((k) => k.startsWith("t_")),
    [],
  );
  for (const op of PLAN.operations) assert.deepEqual(s.added[`refused_${op}`], [0]);
  // the firewall must refuse its one address, else nothing is ordered
  for (const status of [200, 404, 0]) {
    const off = load(text, {
      answer: (m, p, c) => (p.startsWith("/fr?q=") ? { status } : server(m, p, c)),
    });
    assert.throws(() => off.script.setup(), /the firewall is not on/);
    assert.equal(off.calls.length, 1);
  }
  s.calls.length = 0;
  s.script.site();
  s.script.order(data);
  s.script.staff(data);
  for (const c of s.calls) {
    assert.equal(c.params.redirects, 0);
    assert.equal(c.params.headers.Origin, c.url.startsWith("BO") ? "BO" : "SITE");
    assert.equal(
      c.params.headers.Authorization,
      c.url.startsWith("BO") ? undefined : "Basic b64(u:p)",
    );
    assert.doesNotMatch(c.params.tags.name, /[/0-9]/);
  }
  assert.equal(s.calls.find((c) => c.path === "/v1/services").params.headers.Cookie, undefined);
  assert.equal(s.total("began_order"), 1);
  assert.equal(s.total("ran_order"), 1);
  assert.equal(s.total("t_home"), 11); // the connection counts, once
  assert.equal(s.total("ok_orderCancel"), 1);
  // refused and error are told apart; a 2xx without the expected body is an error
  for (const [status, body, refused, error] of [
    [401, {}, 1, 0],
    [403, {}, 1, 0],
    [429, {}, 1, 0],
    [500, {}, 0, 1],
    [0, null, 0, 1],
    [200, {}, 0, 1],
  ]) {
    const one = load(text, { answer: () => ({ status, body }) });
    one.script.tracking({ orders: [{ number: "n" }] });
    assert.deepEqual(
      [one.total("refused_tracking"), one.total("error_tracking"), one.total("ok_tracking")],
      [refused, error, 0],
      `${status}`,
    );
    assert.equal(one.total("ran_tracking"), 1);
  }
  // teardown: every page of the 20 customers is cancelled, and what stays is counted
  const open = new Map();
  const teardown = (answer) => {
    const t = load(text, { answer });
    t.script.teardown({ startedAt: Date.now() - 1000 });
    return t;
  };
  let t = teardown((m, p, c) => {
    const who = c.params.headers.Cookie;
    if (m === "POST") return (open.set(who, (open.get(who) || 0) + 1), { status: 200, body: {} });
    const done = open.get(who) || 0;
    if (done) return { status: 200, body: { items: [], next_cursor: null } };
    const second = p.includes("cursor=next");
    return {
      status: 200,
      body: { items: [{ id: second ? "b" : "a" }], next_cursor: second ? null : "next" },
    };
  });
  assert.equal(open.size, 20);
  assert.equal(
    [...open.values()].every((n) => n === 2),
    true,
  );
  assert.deepEqual([t.total("orders_left"), t.total("teardown_done")], [0, 1]);
  t = teardown((m) =>
    m === "POST"
      ? { status: 500, body: {} }
      : { status: 200, body: { items: [{ id: "a" }], next_cursor: null } },
  );
  assert.deepEqual([t.total("orders_left"), t.total("teardown_done")], [20, 1]);
  t = teardown(() => ({ status: 500, body: {} }));
  assert.equal(t.total("teardown_done"), 0);
  // a sweep has no plan: the same cancelling, no scenario of the load
  const sweep = load(text, { config: { plan: null }, answer: server });
  assert.deepEqual(Object.keys(sweep.script.options.scenarios), ["sweep"]);
  assert.equal(sweep.script.setup(), null);
  sweep.script.sweep();
  assert.equal(sweep.total("teardown_done"), 1);
}
test("script.js against stubs", () => scriptChecks(SCRIPT));

test("script.js: no URL, no TLS skip, the fixed options", () => {
  assert.doesNotMatch(SCRIPT, /[a-z]+:\/\//i);
  assert.doesNotMatch(SCRIPT, /insecureSkipTLSVerify|tlsAuth|tlsVersion/);
  assert.match(SCRIPT, /userAgent: "GOFAST-load-test"/);
  assert.match(SCRIPT, /maxRedirects: 0/);
  assert.match(SCRIPT, /timeout: "30s"/);
  assert.match(SCRIPT, /hosts: C\.hosts/);
});

test("no figure has a default anywhere", () => {
  assert.match(source("load.sh"), /PER_HOUR=""; MINUTES=""; P95=""/);
  for (const name of ["plan.mjs", "report.mjs", "script.js", "load.sh"])
    assert.doesNotMatch(
      source(name),
      /(orders_per_hour|minutes|p95_ms|PER_HOUR|MINUTES|P95)\s*(\?\?|\|\||:-)/,
      name,
    );
});

// ---- twins: each broken copy must fail the checks ----
const TWINS = {
  "plan.mjs": [
    ["whole", "refuse(`${name} must be a whole number above 0`)", "0"],
    ["ceiling", "refuse(`${name} is above the ceiling", "(`"],
    ["few", "if (orders < MIN_ORDERS)", "if (false)"],
    ["limit", "> MOST_PER_MINUTE)", "> Infinity)"],
  ],
  "report.mjs": [
    ["rc", "if (k6rc !== 0)", "if (false)"],
    ["nosummary", 'incomplete.push("no summary from k6, or it cannot be read")', "0"],
    ["missing", "incomplete.push(`the summary has no", "(`"],
    ["refused", "if (o.refused > 0)", "if (false)"],
    ["nook", "if (o.ok === 0)", "if (false)"],
    ["errors", "if (o.errors > 0)", "if (false)"],
    ["slow", "o.p95 > plan.p95_ms)", "o.p95 > Infinity)"],
    ["dropped", "if (dropped > 0)", "if (false)"],
    ["cut", "ran !== began", "false"],
    ["short", "ran < s.expected - 1", "false"],
    ["time", "loadMs < plan.minutes * 60000", "false"],
    ["left", "if (left > 0)", "if (false)"],
    ["setup", 'read("setup_done", "count") === 0', "false"],
    ["teardown", 'read("teardown_done", "count") === 0', "false"],
    ["unknown", 'num(summary, "teardown_done", "count") > 0', "true"],
    ["swept", "leftOpen(summary) === 0", "true"],
  ],
  "script.js": [
    ["refusal", "r.status === 401 || r.status === 403 || r.status === 429", "false"],
    ["gate", "if (!noindex || r.status !== 401)", "if (false)"],
    ["firewall", "if (r.status !== 403)", "if (false)"],
    ["unlisted", "complete = false;", "complete = true;"],
  ],
};

test("every guard mark has a twin", () => {
  for (const [file, twins] of Object.entries(TWINS)) {
    const marks = [...source(file).matchAll(/\/\/ MUT-([a-z0-9]+)/g)].map((m) => m[1]);
    assert.deepEqual(twins.map((t) => t[0]).sort(), marks.sort(), file);
  }
});

for (const [file, twins] of Object.entries(TWINS)) {
  for (const [name, from, to] of twins) {
    test(`twin ${file} ${name} fails the checks`, async () => {
      const text = source(file);
      assert.equal(text.split(from).length, 2, "the twin's text must be there once");
      const broken = text.replace(from, () => to);
      if (file === "script.js")
        return assert.throws(() => scriptChecks(broken), assert.AssertionError);
      // beside plan.mjs's copy, so the report's import still works
      writeFileSync(join(TMP, "plan.mjs"), source("plan.mjs"));
      const copy = join(TMP, `${name}-${file}`);
      writeFileSync(copy, broken);
      const module = await import(pathToFileURL(copy).href); // a syntax error fails the test: a twin must load
      const checks = file === "plan.mjs" ? planChecks : verdictChecks;
      assert.throws(() => checks(module), assert.AssertionError);
    });
  }
}
