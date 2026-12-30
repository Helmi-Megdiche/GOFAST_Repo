// node --test infra/tracker/build.test.mjs   (run by .github/workflows/tracker.yml on every PR that touches the inputs)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  compute,
  parseFeatures,
  parseRecette,
  render,
  RECORD_GRACE_HOURS,
  fromRepo,
  BEHIND_HOURS,
  BEHIND_MERGES,
} from "./build.mjs";

const root = new URL("../../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
const real = () => ({
  tracker: JSON.parse(read("docs/tracker.json")),
  featuresMd: read("docs/spec/fonctionnalites.md"),
  recetteMd: read("docs/spec/recette.md"),
});
const meta = {
  repo: "o/r",
  builtAt: "2026-12-22T00:00:00Z",
  sha: "abc",
  trackerUpdatedAt: "2026-12-21T23:00:00+01:00",
};
const pr = (number, title, mergedAt = null) => ({
  number,
  title,
  draft: false,
  url: `u/${number}`,
  updatedAt: mergedAt ?? meta.builtAt,
  mergedAt,
});

const FEATURES = `## Site public
| ID | Fonction | Lot |
|---|---|---|
| FE-01 | Accueil | L1 |
| FE-02 | Offres | L1 |
| FE-03 | Colis | L1 |
| FE-08 | SEO | L1 |
| FE-10 | Simulateur | L2 |
## Finance
| ID | Fonction | Lot |
|---|---|---|
| BO-17 | Rapports | L1 pour les 3 premiers, L2 ensuite |
`;
const RECETTE = `| ID | Scenario | Level | Priority | Gate | PR | Status | Evidence |
|---|---|---|---|---|---|---|---|
| T01 | a | Unit | P1 | G3 | A | Covered | x |
| T02 | b with \`a | b\` code | Unit | P1 | G3 | A | Covered (API) | x |
| T57 | c | Manual | P1 | G3 | A | Blocked | x |
| DR01 | d | Unit | P1 | G3 | A | Partial | x |
| EX01 | e | Unit | P1 | G3 | A | Not covered | x |
`;
const small = () => ({
  delivery: "2027-01-15",
  lotOverrides: { "FE-08": "L2" },
  features: {
    "FE-01": { state: "done", name: "Home" },
    "FE-02": { state: "partial", name: "Offers" },
    "FE-03": { state: "todo", name: "Parcels" },
    "BO-17": { state: "todo", name: "Reports" },
    "FE-08": { state: "done", name: "SEO" },
    "FE-10": { state: "todo", name: "Simulator" },
  },
  groups: [
    { id: "jan15", title: "15 Jan", jan15: true },
    { id: "mer", title: "Merchants" },
    { id: "later", title: "Later", unsplit: "x" },
  ],
  slices: [
    { id: "S1", group: "jan15", title: "one", state: "done", prs: [10] },
    { id: "S13", group: "jan15", title: "staging", state: "blocked", prs: [] },
    { id: "MER3", group: "mer", title: "stop", state: "todo", prs: [] },
    { id: "MER4", group: "mer", title: "cod", state: "todo", prs: [] },
  ],
  serverProofRows: ["T57"],
  waitingCheckedOn: "2026-12-20",
  waiting: [{ on: "Helmi", what: "w", why: "y" }],
});
const run = (over = {}) =>
  compute({
    tracker: small(),
    featuresMd: FEATURES,
    recetteMd: RECETTE,
    github: { open: [], merged: [pr(10, "S1 x", "2026-12-20T00:00:00Z")] },
    meta,
    ...over,
  });

test('parseFeatures reads id, lot and section; "L1 pour les 3 premiers" is L1', () => {
  const f = parseFeatures(FEATURES);
  assert.equal(f.length, 6);
  assert.deepEqual(
    f.find((x) => x.id === "BO-17"),
    { id: "BO-17", text: "Rapports", lot: "L1", section: "Finance" },
  );
  assert.equal(f.find((x) => x.id === "FE-10").lot, "L2");
  assert.throws(() => parseFeatures("| FE-01 | x | later |"), /no lot on FE-01/);
});

test("parseRecette reads the status, also with a pipe in the scenario and a suffix", () => {
  const r = parseRecette(RECETTE);
  assert.deepEqual(
    r.map((x) => x.status),
    ["Covered", "Covered", "Blocked", "Partial", "Not covered"],
  );
  assert.deepEqual(
    r.map((x) => x.group),
    ["T", "T", "T", "DR", "EX"],
  );
  assert.throws(
    () => parseRecette("| T01 | a | Unit | P1 | G3 | A | Done | x |"),
    /no status on T01/,
  );
  assert.throws(
    () => parseRecette(RECETTE + "| T01 | a | Unit | P1 | G3 | A | Covered | x |\n"),
    /twice/,
  );
});

test("cahier: every lot counts, the override moves FE-08 to L2, a partly built feature counts for half", () => {
  const m = run();
  assert.deepEqual([m.cahier.done, m.cahier.partial, m.cahier.todo, m.cahier.total], [2, 1, 3, 6]);
  assert.equal(m.cahier.pct, 42); // (2 + 0.5) / 6
  assert.deepEqual(
    m.cahier.lots.map((l) => [l.lot, l.done, l.total]),
    [
      ["L1", 1, 4],
      ["L2", 1, 2],
      ["L3", 0, 0],
    ],
  );
  assert.deepEqual(
    m.cahier.sections.map((s) => [s.name, s.done, s.total]),
    [
      ["Public site", 2, 5],
      ["Finance", 0, 1],
    ],
  );
});

test("15 Jan: merged slices of the jan15 groups only", () => {
  const m = run();
  assert.deepEqual([m.jan15.done, m.jan15.total, m.jan15.pct], [1, 2, 50]);
  assert.deepEqual(
    m.jan15.left.map((s) => s.id),
    ["S13"],
  );
});

test("recette: counts by status and group, server proof rows", () => {
  const m = run();
  assert.deepEqual(
    [
      m.recette.Covered,
      m.recette.Partial,
      m.recette.Blocked,
      m.recette["Not covered"],
      m.recette.total,
    ],
    [2, 1, 1, 1, 5],
  );
  assert.equal(m.recette.pct, 40);
  assert.deepEqual(m.recette.serverProof, { ids: ["T57"], covered: 0, total: 1 });
  assert.equal(m.recette.groups.find((g) => g.group === "T").Covered, 2);
});

test("a slice is running when an open PR title names it; a one-letter id (S13) and a longer word (MER41) never match", () => {
  const m = run({
    github: {
      open: [pr(20, "MER3 PRO-05: the stop"), pr(21, "fix 13 things, S13 too, MER41")],
      merged: [pr(10, "x", "2026-12-20T00:00:00Z")],
    },
  });
  const mer = m.groups.find((g) => g.id === "mer");
  assert.deepEqual(
    mer.slices.map((s) => s.shown),
    ["running", "todo"],
  );
  assert.deepEqual([mer.done, mer.running, mer.todo], [0, 1, 1]);
  assert.deepEqual(
    m.running.map((p) => p.slices),
    [["MER3"], []],
  );
  assert.equal(m.groups.find((g) => g.id === "later").total, 0);
});

test("records to check: a slice recorded with an unmerged PR; merged work not recorded", () => {
  assert.deepEqual(run().problems, []);
  assert.match(
    run({ github: { open: [], merged: [] } }).problems[0],
    /S1 is recorded as merged, but #10/,
  );
  const merged = [pr(10, "S1", meta.builtAt), pr(30, "MER4 code", meta.builtAt)];
  const m = run({ github: { open: [], merged } });
  assert.match(
    m.unrecorded[0].text,
    /MER4: #30 merged, nothing open, and the record does not list it \(still "todo"\)/,
  );
  assert.equal(m.unrecorded[0].mergedAt, meta.builtAt);
  assert.equal(m.graceHours, RECORD_GRACE_HOURS);
  // A first part that the record lists is not flagged.
  const listed = small();
  listed.slices[3].prs = [30];
  assert.deepEqual(run({ tracker: listed, github: { open: [], merged } }).unrecorded, []);
  // A part is merged: the slice has started. With its next PR open, nothing is flagged.
  assert.equal(m.groups.find((g) => g.id === "mer").slices[1].shown, "running");
  assert.deepEqual(run({ github: { open: [pr(31, "MER4 screens")], merged } }).unrecorded, []);
});

test("a pull request from a fork is not from this repository", () => {
  assert.equal(fromRepo({ head: { repo: { full_name: "O/R" } } }, "o/r"), true);
  assert.equal(fromRepo({ head: { repo: { full_name: "x/r" } } }, "o/r"), false);
  assert.equal(fromRepo({ head: { repo: null } }, "o/r"), false);
});

test("the countdown counts calendar days in Tunis", () => {
  const src = /function daysTo[\s\S]*?(?=\s*\/\/ end daysTo)/.exec(
    read("infra/tracker/template.html"),
  )[0];
  const daysTo = new Function(`${src}; return daysTo;`)();
  const at = (iso) => daysTo("2027-01-08", Date.parse(iso));
  assert.equal(at("2026-12-22T00:51:00+01:00"), 17);
  assert.equal(at("2027-01-07T23:59:00+01:00"), 1);
  assert.equal(at("2027-01-08T00:01:00+01:00"), 0);
  assert.equal(at("2027-01-09T09:00:00+01:00"), -1);
});

test("behind: merges kept coming after the last record change, by time or by number", () => {
  const at = (h) => new Date(Date.parse(meta.trackerUpdatedAt) + h * 36e5).toISOString();
  const m = run({
    github: { open: [], merged: [pr(10, "S1", at(-5)), pr(11, "x", at(BEHIND_HOURS + 1))] },
  });
  assert.equal(m.meta.behind, true);
  assert.equal(m.meta.mergedSinceRecords, 1);
  assert.equal(
    run({ github: { open: [], merged: [pr(10, "S1", at(BEHIND_HOURS - 1))] } }).meta.behind,
    false,
  );
  const many = (n) => Array.from({ length: n }, (_, i) => pr(10 + i, "x", at(1)));
  const behind = (n) => run({ github: { open: [], merged: many(n) } }).meta.behind;
  assert.deepEqual([behind(BEHIND_MERGES - 1), behind(BEHIND_MERGES)], [false, true]);
});

test("without GitHub the page says so and no record is flagged", () => {
  const m = run({ github: null });
  assert.equal(m.meta.github, false);
  assert.deepEqual([m.problems, m.running, m.merged], [[], [], []]);
});

test("a record that does not fit the cahier stops the build", () => {
  const bad = (change, re) => {
    const t = small();
    change(t);
    assert.throws(() => run({ tracker: t }), re);
  };
  bad((t) => delete t.features["FE-03"], /feature FE-03 has no state/);
  bad((t) => delete t.features["FE-10"], /feature FE-10 has no state/);
  bad((t) => delete t.waitingCheckedOn, /waitingCheckedOn must be a date/);
  bad((t) => (t.waitingCheckedOn = "2026-13-45"), /waitingCheckedOn must be a date/);
  bad((t) => (t.waitingCheckedOn = "2027-12-30"), /waitingCheckedOn 2027-12-30 is in the future/);
  bad((t) => (t.lotOverrides["FE-08"] = "L4"), /lotOverrides gives FE-08 lot "L4"/);
  bad((t) => (t.features["XX-01"] = { state: "done" }), /feature XX-01 is not in fonctionnalites/);
  bad((t) => (t.features["FE-01"].state = "merged"), /feature FE-01 has state "merged"/);
  bad((t) => (t.lotOverrides["ZZ-09"] = "L2"), /lotOverrides names ZZ-09/);
  bad((t) => (t.slices[0].state = "running"), /slice S1 has state "running"/);
  bad((t) => (t.slices[1].id = "S1"), /slice S1 appears twice/);
  bad((t) => (t.slices[0].group = "nope"), /unknown group "nope"/);
  bad((t) => (t.serverProofRows = ["T99"]), /serverProofRows names T99/);
});

test('render escapes "<" so no text can close the script element', () => {
  const html = render("<script>__MODEL__</script>", { a: "</script><b>$&" });
  assert.equal(html, '<script>{"a":"\\u003c/script>\\u003cb>$&"}</script>');
  assert.throws(() => render("nothing", {}), /__MODEL__/);
});

test("the real files: 118 acceptance rows, every feature has a state, the page renders", () => {
  const files = real();
  const builtAt = `${files.tracker.waitingCheckedOn}T12:00:00Z`;
  const m = compute({ ...files, github: null, meta: { ...meta, builtAt } });
  assert.equal(m.recette.total, 118);
  assert.deepEqual(
    m.recette.groups.map((g) => g.total),
    [61, 36, 17, 4],
  );
  assert.equal(m.cahier.done + m.cahier.partial + m.cahier.todo, m.cahier.total);
  assert.equal(m.recette.serverProof.total, 5);
  assert.ok(m.jan15.total > 0);
  const html = render(read("infra/tracker/template.html"), m);
  assert.ok(!html.includes("__MODEL__"));
  assert.equal(html.split("</script>").length, 3);
});
