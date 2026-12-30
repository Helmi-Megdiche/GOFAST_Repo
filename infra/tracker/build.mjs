#!/usr/bin/env node
// Builds the delivery tracker page (one static index.html) from files of this repo and from GitHub.
// Nothing on the page is typed as a percentage: every figure is counted here.
//   docs/spec/fonctionnalites.md  the cahier's features and their lot
//   docs/spec/recette.md          the acceptance matrix (status of each row)
//   docs/tracker.json             records: state of each feature, the slices, what waits on whom
//   GitHub (optional)             open and merged pull requests
// Usage: node infra/tracker/build.mjs --out <dir> [--github <snapshot.json>] [--now <ISO date>]
// With GITHUB_TOKEN and GITHUB_REPOSITORY set, pull requests are read from the API.
// A record that does not fit the cahier (unknown feature, feature with no state, bad state) stops the build.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");

export const FEATURE_STATES = ["done", "partial", "todo"];
export const SLICE_STATES = ["done", "todo", "blocked"];
export const RECETTE_STATUSES = ["Covered", "Partial", "Not covered", "Blocked"];
/** A merged PR names a slice that the records do not show as done: flagged after this many hours. */
export const RECORD_GRACE_HOURS = 12;
/** The records are older than the last merge by more than this, or this many pull requests merged since: the page says they may be behind. */
export const BEHIND_HOURS = 12;
export const BEHIND_MERGES = 10;
/** The "waits on" list is kept by hand: after this many days without a check the page says so. */
export const WAITING_DAYS = 3;

const SECTION_NAMES = {
  "Site public": "Public site",
  Commande: "Ordering",
  "Suivi et destinataire": "Tracking and recipient",
  "Espace client": "Client space",
  Commerçants: "Merchants",
  "Back-office": "Back office",
  "Application client Android": "Client Android app",
  "Application livreur": "Driver app",
  Finance: "Finance",
  "Gestion interne": "Internal management",
};

/** Cells of one Markdown table row. A pipe written as `\|` stays inside its cell. */
function cells(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());
}

/** The cahier's features: id, French text, lot (L1, L2 or L3) and section. */
export function parseFeatures(md) {
  const out = [];
  let section = "";
  for (const line of md.split(/\r?\n/)) {
    const h = /^## (.+)$/.exec(line);
    if (h) {
      section = h[1].trim();
      continue;
    }
    if (!/^\|\s*[A-Z]{2,4}-\d{2}\s*\|/.test(line)) continue;
    const c = cells(line);
    const lot = /^(L[123])\b/.exec(c[c.length - 1]);
    if (!lot) throw new Error(`fonctionnalites.md: no lot on ${c[0]}`);
    out.push({ id: c[0], text: c[1], lot: lot[1], section });
  }
  if (out.length === 0) throw new Error("fonctionnalites.md: no feature row found");
  return out;
}

/** The acceptance matrix: one entry per T, DR, EX and CC row with its status. */
export function parseRecette(md) {
  const out = [];
  for (const line of md.split(/\r?\n/)) {
    const m = /^\|\s*((T|DR|EX|CC)\d+)\s*\|/.exec(line);
    if (!m) continue;
    const c = cells(line);
    // Columns: ID, scenario, level, priority, gate, PR, status, evidence. A scenario can hold a pipe
    // inside code, so the status is the first cell after the PR column that names a status.
    const cell = c
      .slice(5)
      .find((x) => RECETTE_STATUSES.some((s) => x === s || x.startsWith(`${s} (`)));
    if (!cell) throw new Error(`recette.md: no status on ${m[1]}`);
    const status = RECETTE_STATUSES.find((s) => cell === s || cell.startsWith(`${s} (`));
    out.push({ id: m[1], group: m[2], status });
  }
  const ids = new Set(out.map((r) => r.id));
  if (ids.size !== out.length) throw new Error("recette.md: a row id appears twice");
  if (out.length === 0) throw new Error("recette.md: no matrix row found");
  return out;
}

const pct = (n, d) => (d === 0 ? 0 : Math.round((100 * n) / d));
const count = (list, key) => {
  const o = {};
  for (const x of list) o[x[key]] = (o[x[key]] ?? 0) + 1;
  return o;
};
const hoursBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 36e5;
/** A slice id that is safe to look for in a PR title: two letters or more, then digits (MER3, INV9, LIVE1). */
const titleNames = (title, id) =>
  /^[A-Z]{2,}\d+$/.test(id) && new RegExp(`\\b${id}\\b`).test(title);

/**
 * Everything the page shows, counted from the inputs.
 * github is null when the API was not read: the page then says so, and shows no PR list.
 */
export function compute({ tracker, featuresMd, recetteMd, github, meta }) {
  const problems = [];
  const unrecorded = [];

  // --- Whole cahier: the lot comes from the cahier, the state from the records.
  const features = parseFeatures(featuresMd).map((f) => ({
    ...f,
    lot: tracker.lotOverrides?.[f.id] ?? f.lot,
  }));
  const known = new Set(features.map((f) => f.id));
  for (const id of Object.keys(tracker.features)) {
    if (!known.has(id)) throw new Error(`tracker.json: feature ${id} is not in fonctionnalites.md`);
    if (!FEATURE_STATES.includes(tracker.features[id].state))
      throw new Error(`tracker.json: feature ${id} has state "${tracker.features[id].state}"`);
  }
  for (const id of Object.keys(tracker.lotOverrides ?? {}))
    if (!known.has(id))
      throw new Error(`tracker.json: lotOverrides names ${id}, not in fonctionnalites.md`);
  for (const [id, lot] of Object.entries(tracker.lotOverrides ?? {}))
    if (!/^L[123]$/.test(lot))
      throw new Error(`tracker.json: lotOverrides gives ${id} lot "${lot}"`);
  for (const f of features)
    if (!tracker.features[f.id]) throw new Error(`tracker.json: feature ${f.id} has no state`);
  // A wrong date would blank the page, and one in the future would silence its warning.
  const checked = tracker.waitingCheckedOn ?? "";
  const time = /^\d{4}-\d{2}-\d{2}$/.test(checked) ? Date.parse(checked) : NaN;
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== checked)
    throw new Error("tracker.json: waitingCheckedOn must be a date such as 2026-12-30");
  // One day of margin: Tunis is ahead of UTC.
  if (time > Date.parse(meta.builtAt) + 24 * 36e5)
    throw new Error(`tracker.json: waitingCheckedOn ${checked} is in the future`);
  const withState = (f) => ({
    id: f.id,
    lot: f.lot,
    text: f.text,
    name: tracker.features[f.id].name ?? f.text,
    state: tracker.features[f.id].state,
    note: tracker.features[f.id].note ?? "",
  });
  const tally = (list) => {
    const c = count(list, "state");
    const done = c.done ?? 0;
    const partial = c.partial ?? 0;
    const todo = c.todo ?? 0;
    return { done, partial, todo, total: list.length, pct: pct(done + partial / 2, list.length) };
  };
  const sections = [];
  for (const f of features) {
    let s = sections.find((x) => x.key === f.section);
    if (!s)
      sections.push(
        (s = { key: f.section, name: SECTION_NAMES[f.section] ?? f.section, features: [] }),
      );
    s.features.push(withState(f));
  }
  for (const s of sections) Object.assign(s, tally(s.features));
  const cahier = {
    ...tally(features.map(withState)),
    lots: ["L1", "L2", "L3"].map((lot) => ({
      lot,
      ...tally(features.filter((f) => f.lot === lot).map(withState)),
    })),
    sections,
  };

  // --- Slices, by group. "running" is read from GitHub: an open PR whose title names the slice.
  const groupIds = new Set(tracker.groups.map((g) => g.id));
  const seen = new Set();
  for (const s of tracker.slices) {
    if (seen.has(s.id)) throw new Error(`tracker.json: slice ${s.id} appears twice`);
    seen.add(s.id);
    if (!groupIds.has(s.group))
      throw new Error(`tracker.json: slice ${s.id} is in unknown group "${s.group}"`);
    if (!SLICE_STATES.includes(s.state))
      throw new Error(`tracker.json: slice ${s.id} has state "${s.state}"`);
  }
  const open = github?.open ?? [];
  const merged = github?.merged ?? [];
  const mergedNumbers = new Set(merged.map((p) => p.number));
  const slices = tracker.slices.map((s) => {
    const openPrs = open.filter((p) => titleNames(p.title, s.id)).map((p) => p.number);
    const named = merged.filter((p) => titleNames(p.title, s.id));
    // Started: an open PR names it, or a part of it (often the contract) is already merged.
    const running =
      s.state === "todo" && (openPrs.length > 0 || named.length > 0 || s.prs.length > 0);
    if (github && s.state === "done") {
      const notMerged = s.prs.filter((n) => !mergedNumbers.has(n));
      if (notMerged.length > 0)
        problems.push(
          `${s.id} is recorded as merged, but #${notMerged.join(", #")} is not a merged pull request.`,
        );
    }
    // Merged work the record does not list. Its age is checked in the browser: builds only happen at merges.
    const missing = named.filter((p) => !s.prs.includes(p.number));
    if (github && s.state !== "done" && openPrs.length === 0 && missing.length > 0)
      unrecorded.push({
        text: `${s.id}: ${missing.map((p) => `#${p.number}`).join(", ")} merged, nothing open, and the record does not list it (still "${s.state}").`,
        mergedAt: missing
          .map((p) => p.mergedAt)
          .sort()
          .pop(),
      });
    return { ...s, note: s.note ?? "", shown: running ? "running" : s.state, openPrs };
  });
  const groups = tracker.groups.map((g) => {
    const list = slices.filter((s) => s.group === g.id);
    const c = count(list, "shown");
    return {
      id: g.id,
      title: g.title,
      jan15: g.jan15 === true,
      unsplit: g.unsplit ?? "",
      done: c.done ?? 0,
      running: c.running ?? 0,
      blocked: c.blocked ?? 0,
      todo: c.todo ?? 0,
      total: list.length,
      pct: pct(c.done ?? 0, list.length),
      slices: list,
    };
  });
  const j = groups.filter((g) => g.jan15).flatMap((g) => g.slices);
  const jan15 = {
    done: j.filter((s) => s.state === "done").length,
    total: j.length,
    left: j.filter((s) => s.state !== "done"),
  };
  jan15.pct = pct(jan15.done, jan15.total);

  // --- Acceptance matrix.
  const rows = parseRecette(recetteMd);
  const byStatus = (list) => {
    const c = count(list, "status");
    return Object.fromEntries(RECETTE_STATUSES.map((s) => [s, c[s] ?? 0]));
  };
  const proofIds = tracker.serverProofRows ?? [];
  for (const id of proofIds)
    if (!rows.some((r) => r.id === id))
      throw new Error(`tracker.json: serverProofRows names ${id}, not in recette.md`);
  const proofRows = rows.filter((r) => proofIds.includes(r.id));
  const recette = {
    total: rows.length,
    ...byStatus(rows),
    pct: pct(rows.filter((r) => r.status === "Covered").length, rows.length),
    groups: ["T", "DR", "EX", "CC"].map((g) => {
      const list = rows.filter((r) => r.group === g);
      return { group: g, total: list.length, ...byStatus(list) };
    }),
    serverProof: {
      ids: proofIds,
      covered: proofRows.filter((r) => r.status === "Covered").length,
      total: proofRows.length,
    },
  };

  // --- Are the records behind the code?
  const lastMergeAt =
    merged
      .map((p) => p.mergedAt)
      .sort()
      .pop() ?? null;
  const mergedSinceRecords =
    meta.trackerUpdatedAt === null
      ? 0
      : merged.filter((p) => hoursBetween(meta.trackerUpdatedAt, p.mergedAt) > 1 / 60).length;
  const behind =
    lastMergeAt !== null && meta.trackerUpdatedAt !== null
      ? hoursBetween(meta.trackerUpdatedAt, lastMergeAt) > BEHIND_HOURS ||
        mergedSinceRecords >= BEHIND_MERGES
      : false;

  return {
    meta: {
      ...meta,
      lastMergeAt,
      behind,
      mergedSinceRecords,
      github: github !== null,
    },
    dates: { delivery: tracker.delivery },
    jan15,
    cahier,
    recette,
    groups,
    running: open.map((p) => ({
      ...p,
      slices: slices.filter((s) => s.openPrs.includes(p.number)).map((s) => s.id),
    })),
    merged: [...merged].sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).slice(0, 10),
    waiting: tracker.waiting,
    waitingCheckedOn: tracker.waitingCheckedOn,
    waitingDays: WAITING_DAYS,
    problems,
    unrecorded,
    graceHours: RECORD_GRACE_HOURS,
  };
}

/** The page: the template with the model put in as JSON (`<` escaped, so no text can close the script). */
export function render(template, model) {
  if (!template.includes("__MODEL__")) throw new Error("template.html: __MODEL__ marker missing");
  return template.replace("__MODEL__", () => JSON.stringify(model).replace(/</g, "\\u003c"));
}

/** Only branches of this repository: a stranger's fork PR must not put text or a state on the page. */
export const fromRepo = (p, repo) => p.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();

/** Open pull requests and the merged ones, read from the GitHub REST API. */
export async function readGithub(repo, token, pages = 10) {
  const get = async (path) => {
    const r = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });
    if (!r.ok) throw new Error(`GitHub ${path}: ${r.status}`);
    return r.json();
  };
  const slim = (p) => ({
    number: p.number,
    title: p.title,
    draft: p.draft === true,
    url: p.html_url,
    updatedAt: p.updated_at,
    mergedAt: p.merged_at,
  });
  const open = (await get("pulls?state=open&per_page=100"))
    .filter((p) => fromRepo(p, repo))
    .map(slim);
  const merged = [];
  for (let page = 1; page <= pages; page += 1) {
    const list = await get(`pulls?state=closed&per_page=100&page=${page}`);
    merged.push(...list.filter((p) => p.merged_at).map(slim));
    if (list.length < 100) break;
  }
  return { open, merged };
}

function git(args) {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

async function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i === -1 ? null : argv[i + 1];
  };
  const out = arg("--out");
  if (!out)
    throw new Error("usage: build.mjs --out <dir> [--github <snapshot.json>] [--now <ISO date>]");
  const read = (p) => readFileSync(join(ROOT, p), "utf8");
  const repo = process.env.GITHUB_REPOSITORY ?? "Helmi-Megdiche/GOFAST_Repo";
  let github = null;
  if (arg("--github")) github = JSON.parse(readFileSync(arg("--github"), "utf8"));
  else if (process.env.GITHUB_TOKEN) github = await readGithub(repo, process.env.GITHUB_TOKEN);
  const model = compute({
    tracker: JSON.parse(read("docs/tracker.json")),
    featuresMd: read("docs/spec/fonctionnalites.md"),
    recetteMd: read("docs/spec/recette.md"),
    github,
    meta: {
      repo,
      builtAt: arg("--now") ?? new Date().toISOString(),
      sha: git(["rev-parse", "HEAD"]),
      trackerUpdatedAt: git([
        "log",
        "-1",
        "--first-parent",
        "--format=%cI",
        "--",
        "docs/tracker.json",
      ]),
    },
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, "index.html"),
    render(readFileSync(join(HERE, "template.html"), "utf8"), model),
  );
  writeFileSync(join(out, ".nojekyll"), "");
  for (const p of model.problems) console.log(`record to check: ${p}`);
  console.log(
    `15 Jan ${model.jan15.done}/${model.jan15.total} slices, cahier ${model.cahier.pct}% ` +
      `(${model.cahier.done} built, ${model.cahier.partial} partly, ${model.cahier.todo} not started), ` +
      `recette ${model.recette.Covered}/${model.recette.total} covered`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
