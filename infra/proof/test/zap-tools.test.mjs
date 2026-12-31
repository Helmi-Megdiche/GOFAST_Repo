// node --test infra/proof/test/zap-tools.test.mjs : spec, plan and report, and routes.json over the real contract
// (bundle it first: pnpm --filter @fastgo/contract bundle).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { judge } from "../zap/gate.mjs";
import { plan } from "../zap/plan.mjs";
import { checkAccepted, incomplete, jobState, merge } from "../zap/report.mjs";
import { loadContract, loadRoutes, ROLES, roleOps, roleSpec } from "../zap/spec.mjs";

const contract = loadContract();
const routes = loadRoutes();
const dir = mkdtempSync(join(tmpdir(), "zap-tools-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const ORIGIN = "https://localhost:18443";
const UUID = "5a0c0000-0000-4000-8000-000000000201";
const run = (script, ...args) =>
  spawnSync(
    process.execPath,
    [fileURLToPath(new URL(`../zap/${script}`, import.meta.url)), ...args],
    { encoding: "utf8" },
  );

const everyOp = Object.entries(contract.paths).flatMap(([path, item]) =>
  ["get", "put", "post", "delete", "patch"]
    .filter((m) => item[m])
    .map((m) => ({ operationId: item[m].operationId, method: m.toUpperCase(), path })),
);
const SENDING = [
  "createOrder",
  "createPhoneCheck",
  "sendCustomerPhoneCode",
  "createMyEmailCheck",
  "createMyClosingCode",
  "createContactRequest",
  "inviteTeamMember",
  "createCampaign",
  "createStaffUser",
  "resendStaffInvitation",
  "sendDriverRegistrationCode",
  "createPasswordReset",
  "createSession",
  "deleteSession",
  "createStaffSession",
  "createDriverSession",
  "createAccount",
  "closeMe",
  "updateRecipientLink",
  "createDriverApplication",
  "createPartnerOrder",
  "createWebhook",
];

test("routes.json names real operations, each with a reason", () => {
  const ids = new Set(everyOp.map((o) => o.operationId));
  for (const entry of [...routes.writes, ...routes.skip, ...routes.limited]) {
    assert.ok(ids.has(entry.operationId), entry.operationId);
    assert.ok(entry.why.length > 20, entry.operationId);
  }
  for (const id of SENDING) assert.ok(ids.has(id), id);
});

test("over the real contract: no sending route, only the listed writes, nothing else reachable", () => {
  const writes = new Set(routes.writes.map((w) => w.operationId));
  const skip = new Set(routes.skip.map((w) => w.operationId));
  const allowedWrites = new Set();
  for (const role of ROLES) {
    const ops = roleOps(contract, routes, role);
    assert.ok(ops.length > 0, role);
    for (const o of ops) {
      assert.equal(
        SENDING.includes(o.operationId) || skip.has(o.operationId),
        false,
        `${role} ${o.operationId}`,
      );
      if (o.method !== "GET") allowedWrites.add(o.operationId);
    }
    // through the gate's matcher, every contract route is allowed exactly when it is one of the role's ops
    for (const o of everyOp) {
      const verdict = judge(o.method, o.path.replace(/\{\w+\}/g, UUID), ops);
      const listed = ops.some((a) => a.operationId === o.operationId);
      if (listed) assert.equal(verdict.op?.operationId, o.operationId, `${role} ${o.operationId}`);
      // a GET may fit a template of the role (/tickets/queue fits /tickets/{id}): the server's role check answers then
      else if (o.method !== "GET" || skip.has(o.operationId))
        assert.equal(verdict.ok, false, `${role} ${o.method} ${o.path}`);
    }
  }
  assert.deepEqual([...allowedWrites].sort(), [...writes].sort());
  assert.deepEqual(
    roleOps(contract, routes, "partner").map((o) => o.path.startsWith("/v1/partner/")),
    [true, true, true],
  );
  assert.throws(() => roleOps(contract, routes, "root"));
});

test("spec: the allowed operations only, no security, one server, an example for every path parameter", () => {
  const ids = { "/v1/me/addresses/{id}": UUID };
  const spec = roleSpec(contract, routes, "individual", ORIGIN, ids);
  assert.deepEqual(spec.servers, [{ url: ORIGIN }]);
  assert.equal("security" in spec, false);
  const listed = Object.entries(spec.paths).flatMap(([path, item]) =>
    Object.entries(item).map(([m, o]) => [path, m, o]),
  );
  assert.equal(listed.length, roleOps(contract, routes, "individual").length);
  for (const [path, , o] of listed) {
    assert.equal("security" in o, false);
    for (const name of path.match(/\{\w+\}/g) ?? [])
      assert.ok(o.parameters.find((p) => p.in === "path" && `{${p.name}}` === name).example, path);
  }
  assert.equal(
    spec.paths["/v1/me/addresses/{id}"].patch.parameters.find((p) => p.in === "path").example,
    UUID,
  );
  assert.ok(spec.components.schemas);

  const out = join(dir, "spec.json");
  writeFileSync(join(dir, "ids.json"), JSON.stringify(ids));
  assert.equal(run("spec.mjs", "spec", "individual", ORIGIN, join(dir, "ids.json"), out).status, 0);
  assert.equal(JSON.parse(readFileSync(out)).openapi, contract.openapi);
  assert.equal(JSON.parse(run("spec.mjs", "ops", "partner").stdout).length, 3);
  assert.equal(run("spec.mjs", "ops", "root").status, 2);
});

test("spec: every value sent first is one the contract accepts, and no cursor", () => {
  const need = createRequire(new URL("../../../packages/contract/package.json", import.meta.url));
  const ajv = new (need("ajv/dist/2020").default)({ strict: false });
  need("ajv-formats").default(ajv);
  ajv.addSchema({ $id: "c", components: contract.components });
  const local = (node) => JSON.parse(JSON.stringify(node).replaceAll('"$ref":"#/', '"$ref":"c#/'));
  const valid = (schema, value, what) =>
    assert.ok(ajv.validate(local(schema), value), `${what}: ${ajv.errorsText()}`);
  let checked = 0;
  for (const role of ROLES)
    for (const [path, item] of Object.entries(roleSpec(contract, routes, role, ORIGIN).paths))
      for (const [method, op] of Object.entries(item)) {
        for (const p of op.parameters ?? []) {
          assert.notEqual(p.name, "cursor");
          assert.equal("examples" in p, false);
          valid(p.schema, p.example, `${op.operationId} ${p.name}`);
          checked++;
        }
        if (method === "get") continue;
        const body = routes.writes.find((w) => w.operationId === op.operationId).body;
        const { example } = op.requestBody.content["application/json"];
        assert.deepEqual(example, body);
        valid(
          contract.paths[path][method].requestBody.content["application/json"].schema,
          body,
          op.operationId,
        );
      }
  assert.ok(checked > 100);
});

test("plan: one scope, seeds per surface, rules only when active", () => {
  const types = (p) => p.jobs.map((j) => j.type);
  const passive = plan("individual", ORIGIN, "site", "none");
  assert.deepEqual(passive.env.contexts[0].includePaths, ["^https://localhost:18443(/.*)?$"]);
  assert.equal(passive.env.parameters.failOnError, true);
  assert.deepEqual(
    passive.jobs
      .find((j) => j.type === "requestor")
      .requests.map((r) => r.url.slice(ORIGIN.length)),
    ["/fr", "/ar", "/en", "/sitemap.xml", "/fr/compte"],
  );
  assert.equal(types(passive).includes("activeScan"), false);
  assert.deepEqual(types(plan("partner", ORIGIN, "backoffice", "none")), [
    "passiveScan-config",
    "openapi",
    "passiveScan-wait",
    "report",
  ]);
  // at any limit ZAP silently stops the rule
  for (const level of ["none", "quick", "full"]) {
    const { parameters } = plan("admin", ORIGIN, "backoffice", level).jobs[0];
    assert.equal(parameters.maxAlertsPerRule, 0);
  }
  const quick = plan("admin", ORIGIN, "backoffice", "quick");
  assert.deepEqual(
    quick.jobs.find((j) => j.type === "activeScan").policyDefinition.rules.map((r) => r.id),
    [40012, 40018, 40022, 6, 90019, 90020],
  );
  assert.equal(
    quick.jobs.find((j) => j.type === "activeScan").policyDefinition.defaultThreshold,
    "off",
  );
  const config = quick.jobs.find((j) => j.type === "activeScan-config");
  assert.deepEqual(
    [config.inputVectors.httpHeaders.enabled, config.inputVectors.cookieData.enabled],
    [false, false],
  );
  assert.equal(
    plan("driver", ORIGIN, "driver", "full").jobs.find((j) => j.type === "activeScan").parameters
      .maxScanDurationInMins,
    180,
  );
  assert.deepEqual(
    plan("driver", ORIGIN, "driver", "full").jobs.find((j) => j.type === "activeScan")
      .policyDefinition.rules,
    [{ id: 40026, threshold: "off" }],
    "the only rule left out, named in zap.md",
  );
  assert.throws(() => plan("driver", ORIGIN, "elsewhere", "none"));
  assert.equal(
    run("plan.mjs", "driver", ORIGIN, "driver", "none", join(dir, "plan.yaml")).status,
    0,
  );
});

const instance = (method, path, param = "") => ({
  method,
  uri: ORIGIN + path,
  param,
  attack: "SECRET-attack",
  evidence: "SECRET-evidence",
  otherinfo: "SECRET-other",
  response: "SECRET-body",
});
const alert = (rule, risk, instances) => ({
  pluginid: rule,
  alertRef: rule,
  name: `rule ${rule}`,
  riskcode: String(risk),
  confidence: "2",
  cweid: "79",
  instances,
});
const goodStats = () => {
  const ops = Object.fromEntries(
    roleOps(contract, routes, "individual").map((o) => [o.operationId, { "2xx": 1 }]),
  );
  return {
    role: "individual",
    waf: "passing",
    requests: 100,
    refused: { host: 1, method: 0, route: 2, page: 0 },
    refusedHosts: { "evil.test:443": 1 },
    ops,
    pages: { requests: 3, ok: 3, distinct: 3, limited: 0, failed: 0, failedPaths: [] },
    unavailable: 0,
    upstreamErrors: 0,
    session: { start: true, end: true },
  };
};

const TOOK = (job, t) => `Job ${job} finished, time taken: ${t}\n`;
const BEFORE = TOOK("spider", "00:01:00") + TOOK("passiveScan-wait", "00:00:05");

/** `report.mjs one` then `all`, over a work directory made of these parts. */
function report({
  alerts = [],
  stats = goodStats(),
  ready = { ok: true, waf: "passing" },
  raw = true,
  accepted = [],
  level = "none",
  log = BEFORE,
  asked = "individual",
  failed = "",
  name = ORIGIN,
} = {}) {
  const work = mkdtempSync(join(dir, "work-"));
  const out = join(work, "out");
  mkdirSync(join(work, "raw"));
  mkdirSync(out);
  writeFileSync(
    join(work, "spec.json"),
    JSON.stringify(roleSpec(contract, routes, "individual", ORIGIN)),
  );
  if (raw)
    writeFileSync(
      join(work, "raw", "raw.json"),
      JSON.stringify({ site: [{ "@name": name, alerts }] }),
    );
  if (stats) writeFileSync(join(work, "gate-stats.json"), JSON.stringify(stats));
  writeFileSync(join(work, "ready.json"), JSON.stringify(ready));
  writeFileSync(join(work, "plan.yaml"), JSON.stringify(plan("individual", ORIGIN, "site", level)));
  writeFileSync(join(work, "zap.log"), log);
  writeFileSync(join(work, "accepted.json"), JSON.stringify(accepted));
  assert.equal(run("report.mjs", "one", "individual", work, out).status, 0);
  const all = run(
    "report.mjs",
    "all",
    out,
    asked,
    failed,
    "Target: local.",
    "--accepted",
    join(work, "accepted.json"),
  );
  const read = (f) => readFileSync(join(out, f), "utf8");
  return {
    status: all.status,
    stderr: all.stderr,
    one: () => JSON.parse(read("individual.json")),
    text: () => read("individual.json") + read("summary.json") + read("summary.md"),
    md: () => read("summary.md"),
  };
}

test("report: places only, nothing quoted, refused requests dropped", () => {
  const got = report({
    alerts: [
      alert("10021", 1, [
        instance("GET", `/v1/me/addresses?q=SECRET-query`, "q"),
        instance("GET", "/fr/d/SECRET-token_123", "SECRET attack"),
        instance("GET", `/v1/me/recipients#SECRET`),
      ]),
      alert("40012", 3, [
        instance("GET", "/v1/users"),
        instance("POST", "/v1/orders"),
        instance("GET", "/stats/x"),
        { method: "GET", uri: "https://evil.test/v1/me" },
        instance("GET", "/fr/../v1/users"),
      ]),
    ],
  });
  assert.equal(got.status, 0);
  assert.equal(got.text().includes("SECRET"), false);
  const [finding, ...others] = got.one().findings;
  assert.equal(others.length, 0, "a High on refused requests only is not a finding");
  assert.equal(finding.count, 3);
  assert.match(got.md(), /left out: 5/);
  assert.deepEqual(
    finding.places.map((p) => `${p.route} ${p.param}`),
    ["/v1/me/addresses q", "/fr/d/:x :x", "/v1/me/recipients "],
  );
  assert.match(got.md(), /evil\.test:443 \(1\)/);
  assert.match(got.md(), /\| Low \| 10021 \|/);
});

test("report: exit codes, and what may be accepted", () => {
  const medium = [alert("10038", 2, [instance("GET", "/fr"), instance("GET", "/v1/me")])];
  const entry = (place, rule = "10038") => ({
    rule,
    place,
    reason: "why",
    by: "lead",
    date: "2026-12-26",
  });
  assert.equal(report({ alerts: medium }).status, 1);
  assert.equal(report({ alerts: medium, accepted: [entry("*")] }).status, 0);
  assert.equal(
    report({ alerts: medium, accepted: [entry("/fr")] }).status,
    1,
    "every place must be accepted",
  );
  assert.equal(report({ alerts: medium, accepted: [entry("/fr"), entry("/v1/me")] }).status, 0);
  const many = [alert("10038", 2, Array(4).fill(instance("GET", "/fr")))];
  assert.equal(report({ alerts: many, accepted: [entry("/fr")] }).status, 1, "places are a sample");
  assert.equal(report({ alerts: many, accepted: [entry("*")] }).status, 0);
  const two = [1, 2].map((risk) => alert("90022", risk, [instance("GET", "/fr")]));
  for (const alerts of [two, two.toReversed()]) {
    const got = report({ alerts });
    assert.equal(got.status, 1, "the higher risk of a rule counts, in any order");
    assert.match(got.md(), /\| Medium \| 90022/);
  }
  const high = report({
    alerts: [alert("40012", 3, [instance("GET", "/fr")])],
    accepted: [entry("*", "40012")],
  });
  assert.equal(high.status, 1);
  assert.match(high.md(), /\| High \| 40012 \|.*\| no \|/, "a High is never accepted");
  assert.equal(report({ alerts: medium, raw: false }).status, 3);
  assert.equal(
    report({ alerts: medium, stats: { ...goodStats(), upstreamErrors: 1 } }).status,
    3,
    "incomplete wins",
  );
  for (const field of ["rule", "place", "reason", "by", "date"])
    assert.throws(() => checkAccepted([{ ...entry("*"), [field]: "" }]), new RegExp(field));
  const bad = report({ accepted: [{ rule: "1" }] });
  assert.equal(bad.status, 3);
  assert.match(bad.stderr, /entry 1 has no place/);
  assert.equal(merge([], []).exit, 3, "no role report at all");
});

test("report: every way a run is incomplete", () => {
  const why = (change, more = {}) => {
    const stats = goodStats();
    change(stats);
    const got = report({ stats, ...more });
    assert.equal(got.status, 3);
    return got.one().why.join("; ");
  };
  assert.equal(report().status, 0);
  assert.match(
    why(() => {}, { raw: false }),
    /no ZAP report/,
  );
  assert.match(
    why(() => {}, { stats: null }),
    /no gate statistics/,
  );
  assert.match(
    why(() => {}, { ready: { ok: false, reason: "x" } }),
    /did not start: x/,
  );
  assert.match(
    why((s) => (s.session.start = false)),
    /session/,
  );
  assert.match(
    why((s) => (s.session.end = false)),
    /session/,
  );
  assert.match(
    why((s) => (s.ops.getMe = { "4xx": 1, 401: 1 })),
    /answered 401/,
  );
  assert.match(
    why((s) => (s.upstreamErrors = 2)),
    /did not answer/,
  );
  assert.match(
    why((s) => Object.keys(s.ops).forEach((k) => (s.ops[k] = { "4xx": 1 }))),
    /2xx/,
  );
  assert.match(
    why((s) => (s.pages.ok = 0)),
    /no page/,
  );
  assert.match(
    why((s) => (s.ops = Object.fromEntries(Object.entries(s.ops).slice(0, 10)))),
    /20 of 30 .*never requested: \w+, /,
  );
  assert.match(
    why((s) => (s.ops.getMe["429"] = 6)),
    /rate limited/,
  );
});

test("report: a job that did not run, or was cut at its limit, is incomplete", () => {
  const active = (t) => BEFORE + TOOK("activeScan", t);
  assert.equal(report({ level: "full" }).status, 3);
  assert.equal(report({ level: "full", log: active("03:00:01") }).status, 3);
  const done = report({ level: "full", log: active("02:10:00") });
  assert.equal(done.status, 0);
  assert.equal(done.one().active, "finished");
  const quick = report({ level: "quick", log: active("00:02:00") });
  assert.equal(quick.status, 0, "the quick level is a sample");
  assert.match(quick.md(), /\| cut \|/);
  assert.match(
    quick.md(),
    /Result: pass, no finding in what was scanned \(a quick sample, not evidence\)/,
  );
  assert.match(done.md(), /Result: pass, no finding in what was scanned\n/);
  // a quick run says so whatever was cut: nothing, or the page search only
  const short = TOOK("activeScan", "00:01:20");
  const cutSearch = TOOK("spider", "00:02:00") + TOOK("passiveScan-wait", "00:00:05") + short;
  for (const log of [BEFORE + short, cutSearch])
    assert.match(
      report({ level: "quick", log }).md(),
      /Result: pass, no finding in what was scanned \(a quick sample, not/,
    );
  const wait = TOOK("passiveScan-wait", "00:00:05");
  assert.equal(report({ log: wait }).status, 3, "no spider");
  assert.equal(report({ log: TOOK("spider", "00:10:00") + wait }).status, 3);
  const slow = TOOK("spider", "00:01:00") + TOOK("passiveScan-wait", "00:05:00");
  assert.match(report({ log: slow }).one().why.join(), /reading of the answers was cut/);
  assert.equal(jobState("", null, "activeScan"), "none");
  // ZAP drops a rule at a limit per rule and still says that the scan finished
  const text = JSON.stringify(plan("individual", ORIGIN, "site", "full"));
  assert.equal(text.includes("maxRuleDurationInMins"), false);
});

test("report: a role that left no report, or whose run broke, is in the summary as incomplete", () => {
  const missing = report({ asked: "individual,admin", failed: "admin" });
  assert.equal(missing.status, 3);
  assert.match(missing.md(), /Result: incomplete/);
  assert.match(missing.md(), /\| admin \|.*no: the run of this role did not go to its end/);
  assert.match(missing.md(), /Target: local\./);
  assert.match(
    missing.md(),
    /Scanned: 1 of 2 roles to the end, 100 requests, 3 pages loaded of 3, API operations by role: 30 answered 2xx of 30\./,
  );
  assert.equal(report({ asked: "individual,admin" }).status, 3, "even when nobody said it failed");
  const broke = report({ failed: "individual" });
  assert.equal(broke.status, 3);
  assert.match(broke.md(), /\| individual \|.*no: the run/);
});

test("report: a ZAP report that does not name the site is incomplete, a default port is the same site", () => {
  assert.match(report({ name: "https://other.test" }).one().why.join(), /does not name/);
  const base = { stats: goodStats(), ready: { ok: true }, ops: [], origin: "https://a.test" };
  const why = (raw) => incomplete("individual", { ...base, raw });
  assert.deepEqual(why({ site: [{ "@name": "https://a.test" }] }), []);
  assert.deepEqual(why({ site: [{ "@name": "https://a.test:443" }] }), []);
  assert.equal(why({ site: [] }).length, 1);
  assert.equal(why({}).length, 1);
});

test("report: apps that were down, throttled routes and an attack that did nothing are incomplete", () => {
  const change = (edit) => {
    const stats = goodStats();
    edit(stats);
    return report({ stats });
  };
  const down = change((s) => {
    Object.assign(s.pages, { requests: 4000, ok: 1, failed: 3999, failedPaths: ["/fr/compte"] });
    s.unavailable = 3999;
  });
  assert.equal(down.status, 3);
  assert.match(down.md(), /1 of 4000/);
  assert.match(down.one().why.join(), /was down for 3999 requests/);
  assert.equal(change((s) => (s.pages.limited = 1)).status, 3);
  const throttled = change((s) => {
    s.requests = 5000;
    s.ops.getMe = { "2xx": 1, "4xx": 15, 429: 8 };
  });
  assert.equal(change((s) => (s.ops.getMe = { "4xx": 2, 429: 2 })).status, 3, "only refusals");
  assert.match(throttled.one().why.join(), /mostly rate limited: getMe/);
  const page500 = change((s) =>
    Object.assign(s.pages, { failed: 1, failedPaths: ["/fr/compte/:x"] }),
  );
  assert.equal(page500.status, 1);
  assert.match(page500.md(), /gofast-5xx .*GET \/fr\/compte\/:x/);
  const idle = { level: "full", log: BEFORE + TOOK("activeScan", "00:00:00") };
  assert.equal(report(idle).status, 3);
  assert.equal(report({ alerts: [alert("40012", 3, [])] }).status, 1, "an alert with no place");
});

test("report: a route that limits wrong codes on purpose does not make the visitor incomplete", () => {
  const ops = roleOps(contract, routes, "visitor");
  assert.deepEqual(
    routes.limited.map((r) => r.operationId),
    ["getTracking", "getRecipientLink", "getRecipientLinkDriver"],
  );
  const why = (id) =>
    incomplete("visitor", {
      raw: { site: [{ "@name": ORIGIN }] },
      origin: ORIGIN,
      ready: { ok: true },
      ops,
      stats: {
        ...goodStats(),
        ops: {
          ...Object.fromEntries(ops.map((o) => [o.operationId, { "2xx": 1 }])),
          [id]: { "4xx": 90, 429: 80 },
        },
      },
    });
  for (const { operationId } of routes.limited) assert.deepEqual(why(operationId), []);
  assert.match(why("createQuote").join(), /mostly rate limited: createQuote/);
});

test("report: a server error is a finding, with the operation it came from", () => {
  const stats = goodStats();
  stats.ops.getMe["5xx"] = 2;
  const got = report({ stats });
  assert.equal(got.status, 1);
  assert.match(got.md(), /\| Medium \| gofast-5xx \|.*GET \/v1\/me /);
  const all = roleOps(contract, routes, "individual").length;
  assert.match(got.md(), new RegExp(`${all} of ${all} \\(${all}\\)`));
  assert.equal(got.one().statuses.getMe["5xx"], 2);
});
