// The verdict of a load run (ZC5, #235). A cut, throttled or refused run never reads as a pass: a missing number is incomplete.
//   node report.mjs run <dir> <k6 exit> <plan json> <target> <orders before> <commit>   writes summary.md and result.json
//   node report.mjs sweep <dir> <k6 exit>
// Exit codes: 0 pass   1 too slow or errors   3 incomplete
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LIMITS, MIX } from "./plan.mjs";

const num = (summary, metric, key) => {
  const v = summary?.metrics?.[metric]?.values?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

export function verdict({ k6rc, summary, plan }) {
  const incomplete = [];
  const failed = [];
  const operations = [];
  if (k6rc !== 0) incomplete.push(`k6 ended with exit ${k6rc}`); // MUT-rc
  if (!summary?.metrics) {
    incomplete.push("no summary from k6, or it cannot be read"); // MUT-nosummary
    return { result: "INCOMPLETE", exit: 3, reasons: incomplete, operations };
  }
  const read = (metric, key) => {
    const v = num(summary, metric, key);
    if (v === null) incomplete.push(`the summary has no ${metric} ${key}`); // MUT-missing
    return v;
  };
  for (const op of plan.operations) {
    const o = {
      name: op,
      ok: read(`ok_${op}`, "count"),
      refused: read(`refused_${op}`, "count"),
      errors: read(`error_${op}`, "count"),
      median: read(`t_${op}`, "med"),
      p95: read(`t_${op}`, "p(95)"),
      max: read(`t_${op}`, "max"),
    };
    operations.push(o);
    if (o.refused > 0) incomplete.push(`${op}: ${o.refused} refused (401, 403 or 429)`); // MUT-refused
    if (o.ok === 0) incomplete.push(`${op}: no answer was ok`); // MUT-nook
    if (o.errors > 0) failed.push(`${op}: ${o.errors} errors`); // MUT-errors
    if (o.p95 !== null && o.p95 > plan.p95_ms)
      failed.push(`${op}: p95 ${Math.round(o.p95)} ms is above ${plan.p95_ms} ms`); // MUT-slow
  }
  // k6 has this one only when it dropped something
  const dropped = num(summary, "dropped_iterations", "count") ?? 0;
  if (dropped > 0) incomplete.push(`${dropped} iterations were dropped`); // MUT-dropped
  for (const [name, s] of Object.entries(plan.scenarios)) {
    const ran = read(`ran_${name}`, "count");
    const began = read(`began_${name}`, "count");
    if (ran !== null && began !== null && ran !== began)
      incomplete.push(`${name}: ${began - ran} iterations were cut before their end`); // MUT-cut
    if (ran !== null && ran < s.expected - 1)
      incomplete.push(`${name}: ${ran} iterations ended of ${s.expected}`); // MUT-short
  }
  const loadMs = read("load_ms", "value");
  if (loadMs !== null && loadMs < plan.minutes * 60000)
    incomplete.push("the run was shorter than asked"); // MUT-time
  const left = read("orders_left", "count");
  if (left > 0) incomplete.push(`${left} orders are left open`); // MUT-left
  if (read("setup_done", "count") === 0) incomplete.push("the setup did not finish"); // MUT-setup
  if (read("teardown_done", "count") === 0) incomplete.push("the teardown did not finish"); // MUT-teardown

  const result = incomplete.length ? "INCOMPLETE" : failed.length ? "FAIL" : "PASS";
  const exit = { INCOMPLETE: 3, FAIL: 1, PASS: 0 }[result];
  return { result, exit, reasons: [...incomplete, ...failed], operations };
}

// null: not every list answered, so the number left is not known.
export const leftOpen = (summary) =>
  num(summary, "teardown_done", "count") > 0 ? num(summary, "orders_left", "count") : null; // MUT-unknown

export function swept(k6rc, summary) {
  return k6rc === 0 && leftOpen(summary) === 0; // MUT-swept
}

export function markdown(v, { plan, target, before, commit }) {
  const show = (x) => (x === null ? "missing" : String(Math.round(x)));
  const perMinute = (name) => Math.round((plan.orders_per_hour * MIX[name]) / 60);
  return [
    `# Load test result: ${v.result}`,
    "",
    ...(v.reasons.length ? [...v.reasons.map((r) => `- ${r}`), ""] : []),
    `- Target: ${target}. Scripts at commit ${commit}.`,
    ...(target === "local" ? ["- A local run tests the scripts, it is never the evidence."] : []),
    `- Figures: ${plan.orders_per_hour} orders an hour, ${plan.minutes} minutes, p95 at most ${plan.p95_ms} ms.`,
    `- Mix per order (PROVISIONAL, ours, not GOFAST's): ${Object.entries(MIX)
      .map(([k, n]) => `${k} ${n}`)
      .join(", ")}.`,
    `- Orders in the database before the run: ${before} (the back-office list was measured on that many).`,
    "",
    "| Operation | Calls | Refused | Errors | Median ms | p95 ms | Max ms |",
    "|---|---|---|---|---|---|---|",
    ...v.operations.map((o) => {
      const parts = [o.ok, o.refused, o.errors];
      const calls = parts.includes(null) ? null : parts[0] + parts[1] + parts[2];
      return `| ${[o.name, calls, o.refused, o.errors, o.median, o.p95, o.max]
        .map((x, i) => (i === 0 ? x : show(x)))
        .join(" | ")} |`;
    }),
    "",
    "The firewall was on (tried at the start). Limits a run meets:",
    "",
    `- Public tracking: ${LIMITS.tracking} a minute per address. This plan: ${perMinute("tracking")}.`,
    `- Public quotes: ${LIMITS.quote} a minute per address. This plan: ${perMinute("quote")}.`,
    "",
  ].join("\n");
}

const load = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

function main() {
  const [mode, dir, rc, planText, target, before, commit] = process.argv.slice(2);
  const k6rc = /^[0-9]+$/.test(rc ?? "") ? Number(rc) : -1;
  const summary = load(join(dir, "raw", "summary.json"));
  if (mode === "sweep") {
    const left = leftOpen(summary);
    console.log(`k6: sweep: orders left open: ${left ?? "unknown"}`);
    process.exitCode = swept(k6rc, summary) ? 0 : 3;
  } else {
    const plan = JSON.parse(planText);
    const v = verdict({ k6rc, summary, plan });
    const { orders_per_hour, minutes, p95_ms } = plan;
    const figures = { orders_per_hour, minutes, p95_ms };
    writeFileSync(
      join(dir, "result.json"),
      `${JSON.stringify({ ...v, target, commit, figures, orders_before: Number(before) }, null, 2)}\n`,
    );
    writeFileSync(join(dir, "summary.md"), markdown(v, { plan, target, before, commit }));
    console.log([`k6: ${v.result}`, ...v.reasons.map((r) => `  ${r}`)].join("\n"));
    process.exitCode = v.exit;
  }
}

if (process.argv[1]?.endsWith("report.mjs")) {
  try {
    main();
  } catch (e) {
    // node's own exit for a crash is 1, which here says "too slow": a report that could not be written is incomplete
    console.error(`k6: the report could not be written (${e.code ?? e.name})`);
    process.exitCode = 3;
    // no half-written "PASS" for a person to read
    if (process.argv[2] === "run")
      rmSync(join(process.argv[3], "summary.md"), { force: true, recursive: true });
  }
}
