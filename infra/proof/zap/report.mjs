// From ZAP's raw report to a summary with no evidence, body, query value or attack string (ZC4, #235).
// Usage: node report.mjs one <role> <workdir> <outdir> | node report.mjs all <outdir> <roles> <failed roles> <run> [--accepted <file>]
// `all` exits 0 (complete, nothing to act on), 1 (a High, or a Medium not accepted), 3 (incomplete; wins over 1).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { judge, pageRoute } from "./gate.mjs";
import { QUICK_MINUTES } from "./plan.mjs";
import { loadRoutes, ROLES } from "./spec.mjs";

const RISKS = ["Informational", "Low", "Medium", "High"];
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/** Where an alert instance was, or null for a request the gate would have refused (ZAP only saw the gate's 403). */
function placeOf(instance, origin, ops) {
  let url;
  try {
    url = new URL(instance.uri);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  const method = /^[A-Z]{1,10}$/.test(instance.method) ? instance.method : "GET";
  // as sent: the URL parser would resolve dot segments before the gate's matcher sees them
  const target = instance.uri.replace(/^[a-z]+:\/\/[^/?#]*/i, "").split("#")[0] || "/";
  const verdict = judge(method, target, ops);
  if (!verdict.ok) return null;
  const param = !instance.param
    ? ""
    : /^[\w.[\]-]{1,40}$/.test(instance.param)
      ? instance.param
      : ":x";
  return { method, route: verdict.op?.path ?? pageRoute(url.pathname), param };
}

// ZAP lists about five instances of an alert that is everywhere: from four on, the places are a sample.
const SAMPLE = 4;

export function findings(raw, origin, ops) {
  const out = new Map();
  let dropped = 0;
  for (const alert of (raw.site ?? []).flatMap((s) => s.alerts ?? [])) {
    const rule = String(alert.alertRef ?? alert.pluginid);
    // an alert with no place is still an alert
    for (const instance of alert.instances?.length ? alert.instances : [null]) {
      const place = instance
        ? placeOf(instance, origin, ops)
        : { method: "GET", route: "(ZAP names no place)", param: "" };
      if (!place) {
        dropped++;
        continue; // MUT-refused
      }
      const key = `${rule} ${alert.riskcode}`; // one rule can report two risks
      let f = out.get(key);
      if (!f) {
        f = {
          rule,
          plugin: String(alert.pluginid),
          name: String(alert.name ?? alert.alert).slice(0, 200),
          risk: RISKS[Number(alert.riskcode)] ?? "High",
          confidence: Number(alert.confidence),
          cwe: Number(alert.cweid) || null,
          places: [],
          sampled: false,
          count: 0,
        };
        out.set(key, f);
      }
      f.sampled ||= (alert.instances?.length ?? 0) >= SAMPLE;
      f.count++;
      if (
        !f.places.some(
          (p) => p.method === place.method && p.route === place.route && p.param === place.param,
        )
      )
        f.places.push(place);
    }
  }
  return { list: [...out.values()], dropped };
}

/** ZAP names a site without its default port. */
const isOrigin = (name, origin) => URL.canParse(name) && new URL(name).origin === origin;

export function incomplete(role, { raw, origin, stats, ready, ops }) {
  const why = [];
  if (!raw) why.push("no ZAP report");
  else if (!raw.site?.some((s) => isOrigin(s["@name"], origin)))
    why.push("the ZAP report does not name the scanned site"); // MUT-site
  if (!ready?.ok) why.push(`the gate did not start: ${ready?.reason ?? "no answer"}`);
  if (!stats) return [...why, "no gate statistics"];
  if (!stats.session.start || !stats.session.end)
    why.push("the session was not good at the start and at the end"); // MUT-end
  const sum = (key) => Object.values(stats.ops).reduce((n, o) => n + (o[key] ?? 0), 0);
  if (role !== "visitor" && sum("401")) why.push("a signed-in request was answered 401"); // MUT-401
  if (stats.upstreamErrors) why.push("the server did not answer some requests");
  if (stats.unavailable)
    why.push(`an app behind the server was down for ${stats.unavailable} requests`); // MUT-down
  if (!sum("2xx")) why.push("no allowed API operation answered 2xx");
  if (role !== "partner" && !stats.pages.ok) why.push("no page loaded");
  const missed = ops.filter((o) => !stats.ops[o.operationId]).map((o) => o.operationId);
  if (missed.length)
    why.push(
      `${missed.length} of ${ops.length} API operations were never requested: ${missed.slice(0, 5).join(", ")}`,
    ); // MUT-missed
  const guarded = new Set(loadRoutes().limited.map((r) => r.operationId));
  const others = ops.filter((o) => !guarded.has(o.operationId));
  const refused = others.reduce((n, o) => n + (stats.ops[o.operationId]?.["429"] ?? 0), 0);
  if (refused > stats.requests * 0.05 || stats.pages.limited > stats.pages.requests * 0.05)
    why.push("more than 5 % of the requests were rate limited");
  // the "5 %" is of all requests: one route that mostly refused was still not tested
  const throttled = others.filter((o) => {
    const s = stats.ops[o.operationId] ?? {};
    const answers = ["2xx", "3xx", "4xx", "5xx"].reduce((n, k) => n + (s[k] ?? 0), 0);
    return s["429"] === answers || (s["429"] * 2 >= answers && s["429"] > 5);
  });
  if (throttled.length)
    why.push(
      `mostly rate limited: ${throttled
        .map((o) => o.operationId)
        .slice(0, 5)
        .join(", ")}`,
    );
  return why;
}

/** Our own finding: under a scan the API and the pages must refuse, never fail. */
function serverErrors(stats, ops) {
  const places = ops
    .filter((o) => stats?.ops[o.operationId]?.["5xx"])
    .map((o) => ({ method: o.method, route: o.path, param: "" }))
    .concat(
      (stats?.pages.failedPaths ?? []).map((p) => ({
        method: "GET",
        route: p,
        param: "",
      })),
    );
  if (!places.length) return [];
  return [
    {
      rule: "gofast-5xx",
      plugin: "gofast-5xx",
      name: "The API or a page answered a server error (5xx)",
      risk: "Medium",
      confidence: 3,
      cwe: 755,
      places,
      sampled: stats.pages.failedPaths.length >= 20,
      count: ops.reduce((n, o) => n + (stats.ops[o.operationId]?.["5xx"] ?? 0), stats.pages.failed),
    },
  ];
}

/** "none", "not run", "finished", or "cut": ZAP stops a job at its time limit and calls it a success. */
export function jobState(log, plan, type) {
  const { maxScanDurationInMins, maxDuration } =
    plan?.jobs?.find((j) => j.type === type)?.parameters ?? {};
  const limit = maxScanDurationInMins ?? maxDuration;
  if (!limit) return "none";
  const t = new RegExp(`Job ${type} finished, time taken: (\\d+):(\\d\\d):(\\d\\d)`).exec(
    log ?? "",
  );
  if (!t) return "not run";
  const seconds = Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]);
  if (type === "activeScan" && seconds < 5) return "not run"; // nothing to attack: far too short for one rule
  return seconds >= limit * 60 - 5 ? "cut" : "finished"; // MUT-cut
}

export function one(role, work) {
  const spec = readJson(join(work, "spec.json"));
  const ops = Object.entries(spec?.paths ?? {}).flatMap(([path, item]) =>
    Object.entries(item).map(([method, op]) => ({
      operationId: op.operationId,
      method: method.toUpperCase(),
      path,
    })),
  );
  const raw = readJson(join(work, "raw", "raw.json"));
  const stats = readJson(join(work, "gate-stats.json"));
  const ready = readJson(join(work, "ready.json"));
  const origin = spec?.servers[0].url;
  const why = incomplete(role, { raw, origin, stats, ready, ops });
  if (!spec) why.push("no API description");
  const plan = readJson(join(work, "plan.yaml"));
  if (!plan) why.push("no scan plan");
  const logFile = join(work, "zap.log");
  const log = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  const active = jobState(log, plan, "activeScan");
  const spider = jobState(log, plan, "spider");
  const quick =
    plan?.jobs?.find((j) => j.type === "activeScan")?.parameters.maxScanDurationInMins ===
    QUICK_MINUTES;
  for (const [name, state, sample] of [
    ["active scan", active, quick], // the quick level is a sample: cut is fine there
    ["page search", spider, quick],
    ["reading of the answers", jobState(log, plan, "passiveScan-wait"), false],
  ]) {
    if (state === "not run") why.push(`the ${name} did not run`);
    if (state === "cut" && !sample) why.push(`the ${name} was cut at its time limit`);
  }
  const found = raw && spec ? findings(raw, origin, ops) : { list: [], dropped: 0 };
  return {
    role,
    complete: why.length === 0,
    why,
    waf: stats?.waf ?? ready?.waf ?? "unknown",
    requests: stats?.requests ?? 0,
    pages: stats?.pages ?? { requests: 0, ok: 0, distinct: 0 },
    quick,
    active,
    spider,
    dropped: found.dropped,
    ops: {
      total: ops.length,
      reached: ops.filter((o) => stats?.ops[o.operationId]).length,
      answered: ops.filter((o) => stats?.ops[o.operationId]?.["2xx"]).length,
    },
    statuses: stats?.ops ?? {},
    refused: stats?.refused ?? {},
    refusedHosts: stats?.refusedHosts ?? {},
    findings: [...found.list, ...serverErrors(stats, ops)],
  };
}

export function checkAccepted(list) {
  if (!Array.isArray(list)) throw new Error("accepted.json is not a list");
  for (const [i, entry] of list.entries())
    for (const field of ["rule", "place", "reason", "by", "date"])
      if (typeof entry?.[field] !== "string" || !entry[field].trim())
        throw new Error(`accepted.json entry ${i + 1} has no ${field}`);
  return list;
}

/** The report of a role that was asked for and left none, or whose run broke. */
function broken(role, report) {
  const why = [...(report?.why ?? []), "the run of this role did not go to its end"];
  if (report) return { ...report, complete: false, why };
  return {
    role,
    complete: false,
    why,
    waf: "unknown",
    requests: 0,
    pages: { requests: 0, ok: 0, distinct: 0 },
    quick: false,
    active: "not run",
    spider: "not run",
    dropped: 0,
    ops: { total: 0, reached: 0, answered: 0 },
    statuses: {},
    refused: {},
    refusedHosts: {},
    findings: [],
  };
}

export function merge(reports, accepted, run = "") {
  const grouped = new Map();
  for (const report of reports) {
    for (const f of report.findings) {
      const key = `${f.rule} ${f.risk}`;
      const g = grouped.get(key) ?? { ...f, roles: [], places: [], count: 0 };
      grouped.set(key, g);
      g.roles.push(report.role);
      g.count += f.count;
      g.sampled ||= f.sampled;
      for (const p of f.places)
        if (
          !g.places.some((q) => q.method === p.method && q.route === p.route && q.param === p.param)
        )
          g.places.push(p);
    }
  }
  const list = [...grouped.values()].sort(
    (a, b) => RISKS.indexOf(b.risk) - RISKS.indexOf(a.risk) || a.rule.localeCompare(b.rule),
  );
  for (const f of list) {
    const covered = (p) =>
      accepted.some(
        (a) =>
          (a.rule === f.rule || a.rule === f.plugin) &&
          (a.place === "*" || (a.place === p.route && !f.sampled)), // MUT-sample
      );
    f.accepted = f.risk !== "High" && f.places.every(covered); // MUT-high
  }
  const failed = list.some((f) => f.risk === "High" || (f.risk === "Medium" && !f.accepted));
  const exit = !reports.length || reports.some((r) => !r.complete) ? 3 : failed ? 1 : 0; // MUT-exit
  const sample = reports.some((r) => r.quick); // few rules, and cuts are allowed
  return {
    exit,
    run,
    sample,
    roles: reports.map(({ findings: _, statuses: __, ...r }) => r),
    findings: list,
  };
}

export function markdown({ exit, run, sample, roles, findings: list }) {
  const cell = (s) => String(s).replaceAll("|", "\\|").replaceAll("\n", " ");
  const total = (of) => roles.reduce((n, r) => n + of(r), 0);
  const row = (...cells) => `| ${cells.map(cell).join(" | ")} |`;
  const lines = [
    "# ZAP scan summary",
    "",
    ...(run ? [run, ""] : []),
    `Result: ${{ 0: "pass, no finding in what was scanned", 1: "findings to act on", 3: "incomplete" }[exit]}${sample && exit !== 3 ? " (a quick sample, not evidence)" : ""}`,
    "",
    `Scanned: ${roles.filter((r) => r.complete).length} of ${roles.length} roles to the end, ${total((r) => r.requests)} requests, ${total((r) => r.pages.ok)} pages loaded of ${total((r) => r.pages.requests)}, API operations by role: ${total((r) => r.ops.answered)} answered 2xx of ${total((r) => r.ops.total)}.`,
    "",
    row(
      "Role",
      "Requests",
      "Pages loaded, of requests",
      "API operations reached (answered 2xx)",
      "Active scan",
      "Complete",
      "WAF",
    ),
    row("---", "---", "---", "---", "---", "---", "---"),
    ...roles.map((r) =>
      row(
        r.role,
        r.requests,
        `${r.pages.ok} of ${r.pages.requests}${r.spider === "cut" ? " (search cut)" : ""}`,
        `${r.ops.reached} of ${r.ops.total} (${r.ops.answered})`,
        r.active,
        r.complete ? "yes" : `no: ${r.why.join("; ")}`,
        r.waf,
      ),
    ),
    "",
    "## Findings",
    "",
    ...(list.length
      ? [
          row("Risk", "Rule", "Name", "Roles", "Places (first 5, ZAP lists a sample)", "Accepted"),
          row("---", "---", "---", "---", "---", "---"),
        ]
      : ["None."]),
    ...list.map((f) =>
      row(
        f.risk,
        f.rule,
        f.name,
        f.roles.join(", "),
        f.places
          .slice(0, 5)
          .map((p) => `${p.method} ${p.route}${p.param ? ` (${p.param})` : ""}`)
          .join(", "),
        f.accepted ? "yes" : "no",
      ),
    ),
    "",
    ...(roles.some((r) => r.role === "visitor")
      ? [
          `Refuse after a few wrong codes, so only their refusal is tested: ${loadRoutes()
            .limited.map((r) => r.operationId)
            .join(", ")}.`,
          "",
        ]
      : []),
    "## Refused by the gate",
    "",
    ...roles.map(
      (r) =>
        `- ${r.role}: ${
          Object.entries(r.refused)
            .map(([k, n]) => `${k} ${n}`)
            .join(", ") || "none"
        }${
          Object.keys(r.refusedHosts).length
            ? `; hosts: ${Object.entries(r.refusedHosts)
                .map(([h, n]) => `${h} (${n})`)
                .join(", ")}`
            : ""
        }${r.dropped ? `; alerts on refused requests, left out: ${r.dropped}` : ""}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--accepted");
  const acceptedFile = at < 0 ? new URL("accepted.json", import.meta.url) : args.splice(at, 2)[1];
  const [command, ...rest] = args;
  try {
    if (command === "one" && rest.length === 3 && ROLES.includes(rest[0])) {
      const [role, work, out] = rest;
      writeFileSync(join(out, `${role}.json`), JSON.stringify(one(role, work), null, 1));
    } else if (command === "all" && rest.length === 4) {
      const [out, asked, failed, run] = rest;
      const reports = asked.split(",").map((role) => {
        if (!ROLES.includes(role)) throw new Error("unknown role");
        const report = readJson(join(out, `${role}.json`));
        return report && !failed.split(",").includes(role) ? report : broken(role, report); // MUT-asked
      });
      const accepted = checkAccepted(JSON.parse(readFileSync(acceptedFile, "utf8")));
      const summary = merge(reports, accepted, run);
      writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 1));
      writeFileSync(join(out, "summary.md"), markdown(summary));
      process.exitCode = summary.exit;
    } else {
      console.error(
        "usage: report.mjs one <role> <workdir> <outdir> | all <outdir> <roles> <failed roles> <run>",
      );
      process.exit(64);
    }
  } catch (e) {
    console.error(`report: ${e.message}`);
    process.exit(3);
  }
}
