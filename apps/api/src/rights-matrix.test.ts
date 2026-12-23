import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PATH_METADATA } from "@nestjs/common/constants.js";
import { beforeAll, describe, expect, it } from "vitest";
import { routesOf } from "./http/routes.ts";
import { loadOperations } from "./http/spec.ts";
import {
  CAHIER_TO_CONTRACT,
  DR_ROLES,
  EX_ROLES,
  EXTRA_ROLES,
  KNOWN_FINDINGS,
  NO_ROW,
  NO_SESSION_ROLES,
  PENDING_ROLES,
  POST_READS,
  ROWS,
  SIGNED_IN_ROLES,
  cahierRoles,
  mappedOperations,
  rowRoles,
} from "./int/rights-matrix.ts";

// GH-54 T29 (unit, no database): keeps the rights matrix data true. The calls themselves are in int/rights-matrix.int.test.ts.

const here = dirname(fileURLToPath(import.meta.url));
const recette = readFileSync(join(here, "../../../docs/spec/recette.md"), "utf8").replace(
  /\r\n/g,
  "\n",
);
const operations = loadOperations();

/** The DR and EX rows of recette.md: id to its letters, as written ("Dir V, Ops V"). */
function parseRecette(text: string = recette): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  for (const line of text.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    if (!/^(DR|EX)\d\d$/.test(cells[1] ?? "")) continue;
    const scenario = cells[2] ?? "";
    const [head = ""] = scenario.split(/; (?:every other role gets 403|out of scope gets 404)/);
    const letters = head.slice(head.lastIndexOf(": ") + 2);
    const parsed: Record<string, string> = {};
    for (const part of letters.split(", ")) {
      const [role, letter, extra] = part.split(" ");
      if (!role || !letter || extra !== undefined)
        throw new Error(`${cells[1]}: cannot read "${part}"`);
      parsed[role] = letter;
    }
    out.set(cells[1]!, parsed);
  }
  return out;
}

describe("T29 the matrix data is the cahier's (recette.md)", () => {
  const parsed = parseRecette();

  it("recette.md has 36 DR and 17 EX rows, and the data has exactly those, in order", () => {
    expect([...parsed.keys()].filter((k) => k.startsWith("DR"))).toHaveLength(36);
    expect([...parsed.keys()].filter((k) => k.startsWith("EX"))).toHaveLength(17);
    expect(ROWS.map((r) => r.id)).toEqual([...parsed.keys()]);
  });

  it.each(ROWS.map((r) => [r.id, r] as const))(
    "%s: letters equal the row of recette.md",
    (id, row) => {
      expect(row.letters).toEqual(parsed.get(id));
    },
  );

  it("every letter belongs to the cahier's key, and every role is a known one", () => {
    for (const row of ROWS) {
      const known = row.id.startsWith("DR") ? DR_ROLES : EX_ROLES;
      for (const [role, letter] of Object.entries(row.letters)) {
        expect(known as readonly string[], `${row.id} ${role}`).toContain(role);
        expect(
          row.id.startsWith("DR") ? ["D", "G", "A", "V"] : ["V", "M"],
          `${row.id} ${role}`,
        ).toContain(letter);
      }
    }
  });

  it("a row has routes or says what blocks it; a row with routes names what is missing or nothing", () => {
    for (const row of ROWS) {
      if (row.operations.length === 0) expect(row.blockedBy, row.id).toBeTruthy();
      else expect(row.blockedBy, row.id).toBeUndefined();
    }
  });

  it("RV-12: the parser can fail (a letter changed in a line of recette.md is seen, M3)", () => {
    const line = recette.split("\n").find((l) => l.startsWith("| DR03 |"))!;
    expect(line).toContain("Ops V,");
    const changed = parseRecette(recette.replace(line, line.replace("Ops V,", "Ops G,")));
    expect(changed.get("DR03")).toEqual({ ...parsed.get("DR03"), Ops: "G" });
    expect(ROWS.find((r) => r.id === "DR03")!.letters).not.toEqual(changed.get("DR03"));
    // a line that cannot be read is an error, not a silent skip
    expect(() => parseRecette(line.replace("Ops V,", "Ops,"))).toThrow(/DR03: cannot read/);
  });
});

describe("T29 every cahier role has a contract code, except the pending ones", () => {
  const contractRoles = new Set([
    ...(SIGNED_IN_ROLES as readonly string[]),
    ...Object.keys(NO_SESSION_ROLES),
    "public",
  ]);

  it("each role written in recette.md maps to a contract code, or is in PENDING_ROLES with its issue", () => {
    const written = new Set(ROWS.flatMap((r) => Object.keys(r.letters)));
    for (const role of written) {
      const code = CAHIER_TO_CONTRACT[role];
      expect(code, `${role} has no mapping`).toBeDefined();
      if (contractRoles.has(code!))
        expect(PENDING_ROLES[role], `${role} is pending but has a code`).toBeUndefined();
      else
        expect(
          PENDING_ROLES[role],
          `${role} (${code}) has no contract code and is not pending`,
        ).toBeGreaterThan(0);
    }
    expect(Object.keys(PENDING_ROLES)).toEqual([]); // #227: `hr` has its code since ADM5
  });

  it("every x-roles code of the contract is a role the matrix signs in as (a new role must get a column)", () => {
    const seen = new Set([...operations.values()].flatMap((o) => o.roles as string[]));
    for (const role of seen) expect(contractRoles.has(role), role).toBe(true);
    for (const role of SIGNED_IN_ROLES) expect(seen.has(role), role).toBe(true);
    // a caller with no session has no column to sign in as: it names the operations it reaches, and the contract agrees
    for (const [role, ids] of Object.entries(NO_SESSION_ROLES))
      for (const id of ids)
        expect(operations.get(id)?.roles as string[], `${id} ${role}`).toContain(role);
  });
});

describe("T29 the contract's x-roles equal what the letters allow", () => {
  const mapped = mappedOperations();
  const rolesOf = (id: string) => [...((operations.get(id)?.roles ?? []) as string[])].sort();

  it.each([...mapped.keys()])("%s is in the contract", (id) => {
    expect(operations.has(id)).toBe(true);
  });

  it("the differences are exactly KNOWN_FINDINGS (a new one fails, a fixed one must be taken off the list)", () => {
    const found: string[] = [];
    for (const id of mapped.keys()) {
      const cahier = cahierRoles(id);
      const contract = rolesOf(id);
      for (const role of cahier)
        if (!contract.includes(role)) found.push(`${id} ${role} allowedButRefused`);
      for (const role of contract)
        if (!cahier.includes(role)) found.push(`${id} ${role} refusedButAllowed`);
    }
    const known = KNOWN_FINDINGS.map((f) => `${f.operation} ${f.role} ${f.direction}`);
    expect(found.sort()).toEqual(known.sort());
  });

  it("a finding has a reason and names a mapped operation", () => {
    for (const f of KNOWN_FINDINGS) {
      expect(f.reason.length, `${f.operation} ${f.role}`).toBeGreaterThan(10);
      expect(mapped.has(f.operation), f.operation).toBe(true);
    }
  });

  it("S4: a finding's reason cites its issue (a number, or #NEW-<route> until the lead files it), never issue 229 (the false finding of listDevices)", () => {
    for (const f of KNOWN_FINDINGS) {
      expect(f.reason, `${f.operation} ${f.role}`).toMatch(/#(\d+|NEW-[\w-]+)/);
      expect(f.reason, `${f.operation} ${f.role}`).not.toContain(`#${229}`);
    }
  });

  it("S2: KNOWN_FINDINGS never holds an access outside rights (a role the cahier refuses and the contract lets in is fixed before merge, in its own PR)", () => {
    expect(KNOWN_FINDINGS.filter((f) => f.direction === "refusedButAllowed")).toEqual([]);
  });

  it("an extra role names a mapped operation and a reason", () => {
    for (const [id, extras] of Object.entries(EXTRA_ROLES)) {
      expect(mapped.has(id), id).toBe(true);
      for (const e of extras) expect(e.reason.length).toBeGreaterThan(10);
    }
  });

  it("S3 MER1: EXTRA_ROLES holds exactly the driver's own phones (cahier p.60) and the merchant's own contract, balance (PRO-05) and labels (PRO-06), nothing else", () => {
    const roles = Object.fromEntries(
      Object.entries(EXTRA_ROLES).map(([id, extras]) => [id, extras.map((e) => e.role)]),
    );
    expect(roles).toEqual({
      listDevices: ["driver"],
      deleteDevice: ["driver"],
      listContracts: ["merchant"],
      getCreditBalance: ["merchant"],
      getParcelLabels: ["merchant"],
    });
  });

  it("S1: a letter filter narrows one operation: validating a loss is Ops D alone, declaring it is D, G or A", () => {
    expect(cahierRoles("validateLoss")).toEqual(["operations"]);
    expect(cahierRoles("declareLoss")).toEqual(["agent", "logistics", "operations"]);
    // without the filter the same row would let Agt and Log validate (the contract's x-roles say Ops only)
    const dr11 = ROWS.find((r) => r.id === "DR11")!;
    expect(rowRoles(dr11, "write").sort()).toEqual(["agent", "logistics", "operations"]);
    expect(rowRoles(dr11, "write", ["D"])).toEqual(["operations"]);
    expect(rolesOf("validateLoss")).toEqual(["operations"]);
  });

  it("V alone never writes: a DR row whose only letters are V gives a write route no role", () => {
    for (const row of ROWS) {
      if (!row.id.startsWith("DR")) continue;
      const onlyV = Object.values(row.letters).every((l) => l === "V");
      if (onlyV) expect(rowRoles(row, "write"), row.id).toEqual([]);
    }
    const dr18 = ROWS.find((r) => r.id === "DR18")!;
    expect(rowRoles(dr18, "read")).toContain("management");
    expect(rowRoles(dr18, "write")).not.toContain("management");
  });
});

describe("T29 every route the API registers is in a row or in the short list of routes with no row", () => {
  async function registered(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const files = (readdirSync(here, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".controller.ts"))
      .sort();
    expect(files.length).toBeGreaterThan(3);
    const controllers: object[] = [];
    for (const f of files) {
      const mod = (await import(pathToFileURL(join(here, f)).href)) as Record<string, unknown>;
      for (const value of Object.values(mod))
        if (typeof value === "function" && Reflect.getMetadata(PATH_METADATA, value) !== undefined)
          controllers.push(value);
    }
    for (const r of routesOf(controllers)) out.set(r.id!, `${r.method} ${r.path}`);
    return out;
  }

  // Loading every controller is set-up, not the check: on a busy CI machine the first load alone passed the 5 s of a test.
  let routes: Map<string, string>;
  beforeAll(async () => {
    routes = await registered();
  }, 60_000);

  it("every registered operation is mapped by a row or listed in NO_ROW, and the two never overlap", async () => {
    expect(routes.size).toBeGreaterThan(30);
    const mapped = mappedOperations();
    const unplaced = [...routes]
      .filter(([id]) => !mapped.has(id) && !(id in NO_ROW))
      .map(([id, r]) => `${id} (${r})`);
    expect(unplaced, "add a DR or EX row (or a line of NO_ROW) for each").toEqual([]);
    expect(Object.keys(NO_ROW).filter((id) => mapped.has(id))).toEqual([]);
  });

  it("nothing in the data is stale: every mapped operation and every NO_ROW entry is registered today", async () => {
    expect([...mappedOperations().keys()].filter((id) => !routes.has(id))).toEqual([]);
    expect(Object.keys(NO_ROW).filter((id) => !routes.has(id))).toEqual([]);
  });

  it("every mapped operation's kind fits its method (a GET is a read; a quote POST is a read of the cahier)", async () => {
    for (const [id, { kinds }] of mappedOperations()) {
      const method = routes.get(id)!.split(" ")[0];
      if (method === "GET") expect([...kinds], id).toEqual(["read"]);
      if (["PATCH", "PUT", "DELETE"].includes(method!)) expect([...kinds], id).toEqual(["write"]);
    }
  });

  it("M1: the POST routes mapped as a read are exactly POST_READS (a new one is a decision, not a side effect)", async () => {
    const postReads = [...mappedOperations()]
      .filter(([id, { kinds }]) => routes.get(id)!.startsWith("POST ") && kinds.has("read"))
      .map(([id]) => id);
    expect(postReads.sort()).toEqual([...POST_READS].sort());
    for (const id of POST_READS)
      expect([...mappedOperations().get(id)!.kinds], id).toEqual(["read"]);
  });
});
