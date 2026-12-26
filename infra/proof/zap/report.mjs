// From ZAP's raw report to a summary with no evidence, body, query value or attack string (ZC4, #235).
// Usage: node report.mjs one <role> <workdir> <outdir> | node report.mjs all <outdir> [--accepted <file>]
// `all` exits 0 (complete, nothing to act on), 1 (a High, or a Medium not accepted), 3 (incomplete; wins over 1).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { judge } from "./gate.mjs";
import { QUICK_MINUTES } from "./plan.mjs";
import { ROLES } from "./spec.mjs";

const RISKS = ["Informational", "Low", "Medium", "High"];
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

const pageRoute = (path) =>
  path
    .split("/")
    .map((s) => (s === "" || /^[a-z-]{1,40}$/.test(s) ? s : ":x"))
    .join("/");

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

export function findings(raw, origin, ops) {
  const out = new Map();
  for (const alert of (raw.site ?? []).flatMap((s) => s.alerts ?? [])) {
    const rule = String(alert.alertRef ?? alert.pluginid);
    for (const instance of alert.instances ?? []) {
      const place = placeOf(instance, origin, ops);
      if (!place) continue; // MUT-refused
      let f = out.get(rule);
      if (!f) {
        f = {
          rule,
          plugin: String(alert.pluginid),
          name: String(alert.name ?? alert.alert).slice(0, 200),
          risk: RISKS[Number(alert.riskcode)] ?? "High",
          confidence: Number(alert.confidence),
          cwe: Number(alert.cweid) || null,
          places: [],
          count: 0,
        };
        out.set(rule, f);
      }
      f.count++;
      if (
        !f.places.some(
          (p) => p.method === place.method && p.route === place.route && p.param === place.param,
        )
      )
        f.places.push(place);
    }
  }
  return [...out.values()];
}

export function incomplete(role, { raw, stats, ready, ops }) {
  const why = [];
  if (!raw) why.push("no ZAP report");
  if (!ready?.ok) why.push(`the gate did not start: ${ready?.reason ?? "no answer"}`);
  if (!stats) return [...why, "no gate statistics"];
  if (!stats.session.start || !stats.session.end)
    why.push("the session was not good at the start and at the end"); // MUT-end
  const sum = (key) => Object.values(stats.ops).reduce((n, o) => n + (o[key] ?? 0), 0);
  if (role !== "visitor" && sum("401")) why.push("a signed-in request was answered 401"); // MUT-401
  if (stats.upstreamErrors) why.push("the server did not answer some requests");
  if (!sum("2xx")) why.push("no allowed API operation answered 2xx");
  if (role !== "partner" && !stats.pages.ok) why.push("no page loaded");
  const missed = ops.filter((o) => !stats.ops[o.operationId]).length;
  if (missed * 2 > ops.length)
    why.push(`${missed} of ${ops.length} API operations were never requested`); // MUT-half
  if (sum("429") > stats.requests * 0.05)
    why.push("more than 5 % of the requests were rate limited");
  return why;
}

/** Our own finding: under a scan the API must refuse, never fail. */
function serverErrors(stats, ops) {
  const places = ops
    .filter((o) => stats?.ops[o.operationId]?.["5xx"])
    .map((o) => ({ method: o.method, route: o.path, param: "" }));
  if (!places.length) return [];
  return [
    {
      rule: "gofast-5xx",
      plugin: "gofast-5xx",
      name: "The API answered a server error (5xx)",
      risk: "Medium",
      confidence: 3,
      cwe: 755,
      places,
      count: ops.reduce((n, o) => n + (stats.ops[o.operationId]?.["5xx"] ?? 0), 0),
    },
  ];
}

/** "none", "finished", or "cut": ZAP stops an active scan at its time limit and calls it a success. */
export function activeState(log, plan) {
  const limit = plan?.jobs?.find((j) => j.type === "activeScan")?.parameters.maxScanDurationInMins;
  if (!limit) return "none";
  const t = /Job activeScan finished, time taken: (\d+):(\d\d):(\d\d)/.exec(log ?? "");
  if (!t) return "not run";
  return Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]) >= limit * 60 - 5
    ? "cut"
    : "finished"; // MUT-cut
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
  const why = incomplete(role, { raw, stats, ready, ops });
  if (!spec) why.push("no API description");
  const plan = readJson(join(work, "plan.yaml"));
  const log = join(work, "zap.log");
  const active = activeState(existsSync(log) ? readFileSync(log, "utf8") : "", plan);
  const limit = plan?.jobs?.find((j) => j.type === "activeScan")?.parameters.maxScanDurationInMins;
  // the quick level is a sample and is always cut; the full one must reach its end
  if (active === "not run" || (active === "cut" && limit > QUICK_MINUTES))
    why.push(active === "cut" ? "the active scan was cut at its time limit" : "no active scan ran");
  return {
    role,
    complete: why.length === 0,
    why,
    waf: stats?.waf ?? ready?.waf ?? "unknown",
    requests: stats?.requests ?? 0,
    pages: stats?.pages ?? { requests: 0, ok: 0, distinct: 0 },
    active,
    ops: {
      total: ops.length,
      reached: ops.filter((o) => stats?.ops[o.operationId]).length,
      answered: ops.filter((o) => stats?.ops[o.operationId]?.["2xx"]).length,
    },
    statuses: stats?.ops ?? {},
    refused: stats?.refused ?? {},
    refusedHosts: stats?.refusedHosts ?? {},
    findings: [
      ...(raw && spec ? findings(raw, spec.servers[0].url, ops) : []),
      ...serverErrors(stats, ops),
    ],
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

export function merge(reports, accepted) {
  const grouped = new Map();
  for (const report of reports) {
    for (const f of report.findings) {
      const key = `${f.rule} ${f.risk}`;
      const g = grouped.get(key) ?? { ...f, roles: [], places: [], count: 0 };
      grouped.set(key, g);
      g.roles.push(report.role);
      g.count += f.count;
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
          (a.rule === f.rule || a.rule === f.plugin) && (a.place === "*" || a.place === p.route),
      );
    f.accepted = f.risk !== "High" && f.places.every(covered); // MUT-high
  }
  const failed = list.some((f) => f.risk === "High" || (f.risk === "Medium" && !f.accepted));
  const exit = !reports.length || reports.some((r) => !r.complete) ? 3 : failed ? 1 : 0; // MUT-exit
  return { exit, roles: reports.map(({ findings: _, statuses: __, ...r }) => r), findings: list };
}

export function markdown({ exit, roles, findings: list }) {
  const cell = (s) => String(s).replaceAll("|", "\\|").replaceAll("\n", " ");
  const row = (...cells) => `| ${cells.map(cell).join(" | ")} |`;
  const lines = [
    "# ZAP scan summary",
    "",
    `Result: ${{ 0: "pass", 1: "findings to act on", 3: "incomplete" }[exit]}`,
    "",
    row(
      "Role",
      "Requests",
      "Pages loaded",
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
        r.pages.ok,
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
          row("Risk", "Rule", "Name", "Roles", "Places (first 5)", "Accepted"),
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
        }`,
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
    } else if (command === "all" && rest.length === 1) {
      const [out] = rest;
      const reports = ROLES.map((r) => join(out, `${r}.json`))
        .filter((f) => existsSync(f))
        .map((f) => JSON.parse(readFileSync(f, "utf8")));
      const summary = merge(reports, checkAccepted(JSON.parse(readFileSync(acceptedFile, "utf8"))));
      writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 1));
      writeFileSync(join(out, "summary.md"), markdown(summary));
      process.exitCode = summary.exit;
    } else {
      console.error("usage: report.mjs one <role> <workdir> <outdir> | all <outdir>");
      process.exit(64);
    }
  } catch (e) {
    console.error(`report: ${e.message}`);
    process.exit(3);
  }
}
