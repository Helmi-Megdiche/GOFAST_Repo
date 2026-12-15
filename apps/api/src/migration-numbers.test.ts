import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Migration numbers (process change, GH-process): a new migration takes a number above the highest on main.
// Two open PRs that both took the next free number used to clash only at merge time.
// (a) no two versioned files share a number. (b) a file that is not on main has a number above main's highest.
// (b) needs the ref origin/main. Without it (a shallow clone with no main) it is skipped with a visible reason.

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const dir = "apps/api/migrations";
const VERSIONED = /^(\d{4})_.+\.sql$/;

const onDisk = readdirSync(join(root, dir)).filter((f) => VERSIONED.test(f));

function baseFiles(): string[] | null {
  try {
    const out = execFileSync("git", ["ls-tree", "--name-only", "origin/main", `${dir}/`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split("\n")
      .filter(Boolean)
      .map((f) => f.slice(dir.length + 1));
  } catch {
    return null;
  }
}

const base = baseFiles();
const baseVersioned = (base ?? []).filter((f) => VERSIONED.test(f));
const number = (f: string) => Number(VERSIONED.exec(f)![1]);

describe("migration numbers: no duplicates, and above main", () => {
  it("migration numbers: the folder holds versioned files (a search that finds none proves nothing)", () => {
    expect(onDisk.length).toBeGreaterThan(0);
  });

  it("migration numbers: no two versioned files share a number", () => {
    const byNumber = new Map<number, string[]>();
    for (const f of onDisk) byNumber.set(number(f), [...(byNumber.get(number(f)) ?? []), f]);
    const clashes = [...byNumber.entries()].filter(([, files]) => files.length > 1);
    expect(clashes).toEqual([]);
  });

  const check = base === null || baseVersioned.length === 0 ? it.skip : it;
  // The name carries the reason when it is skipped, so a skip is never silent.
  check(
    base === null
      ? "migration numbers: a new file is above main's highest (SKIPPED: ref origin/main is missing, fetch it)"
      : baseVersioned.length === 0
        ? "migration numbers: a new file is above main's highest (SKIPPED: origin/main lists no versioned files)"
        : "migration numbers: a file that is not on main has a number above main's highest",
    () => {
      const highest = Math.max(...baseVersioned.map(number));
      const added = onDisk.filter((f) => !baseVersioned.includes(f));
      const tooLow = added.filter((f) => number(f) <= highest);
      expect(tooLow, `highest on origin/main is ${highest}`).toEqual([]);
    },
  );
});
