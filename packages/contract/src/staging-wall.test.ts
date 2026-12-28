import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * WA1 (LIV-01): behind the staging password, Caddy lets the Android driver app's own calls through when STAGING_DRIVER_APP=open
 * (infra/compose/Caddyfile, snippet `wall_open`; `pnpm bundle` runs first). The lists there are written by hand: this test
 * holds them to the contract. Caddy's own behaviour is tested in infra/compose/waf.test.sh.
 * WA9 (APP-01): the same for the Android customer app's calls with its staging pass (snippet `wall_client`, website host).
 */

type Operation = { id: string; method: string; path: string; security: string; roles: string[] };
type Auth = "bearer" | "none";
type Matcher = { auth: Auth; method: string | null; path: RegExp };

const read = (url: URL) => readFileSync(fileURLToPath(url), "utf8").replace(/\r\n/g, "\n");

// The five `not` blocks of `@wall`, line by line. `<path>` is the list this test reads. Any other shape fails: update both.
const BROWSER = "header !Sec-Fetch-Site";
// Caddy's proxy drops a header that `Connection` names, after the wall read it.
const CONNECTION =
  '!{header.Connection}.matches("(?i)(^|,)[[:blank:]]*(authorization|sec-websocket-protocol)[[:blank:]]*(,|$)")';
const BEARER = `expression \`{header.Authorization}.matches("^Bearer [A-Za-z0-9_-]{1,100}$") && ${CONNECTION}\``;
const PATH = 'vars_regexp {path} "<path>"';
const SHAPE = [
  [BROWSER, BEARER, PATH],
  [BROWSER, BEARER, "method DELETE", PATH],
  [BROWSER, "header !Authorization", "method GET", PATH],
  [BROWSER, "header !Authorization", "method POST", PATH],
  [
    "method GET",
    PATH,
    "header Upgrade websocket",
    "header Origin https://localhost",
    `expression \`{header.Sec-WebSocket-Protocol}.matches("^fastgo[.]live[.]v1, ?fastgo[.]bearer[.][A-Za-z0-9_-]{1,100}$") && ${CONNECTION}\``,
  ],
];

/** The four matchers of plain calls (the fifth is the live channel, which is not in the contract). */
function wallMatchers(caddyfile: string): Matcher[] {
  const snippet = /^\(wall_open\) \{\n([\s\S]*?)\n\}$/m.exec(caddyfile)?.[1];
  const wall =
    snippet && /^\t@wall \{\n([\s\S]*?)\n\t\}\n\tbasic_auth @wall \{$/m.exec(snippet)?.[1];
  if (!wall)
    throw new Error("Caddyfile: (wall_open) with `@wall` and `basic_auth @wall` not found");
  const blocks = [...wall.matchAll(/^\t\tnot \{\n([\s\S]*?)\n\t\t\}$/gm)].map((m) =>
    m[1]!.split("\n").map((line) => line.trim()),
  );
  const paths: string[] = [];
  const shape = blocks.map((lines) =>
    lines.map((line) => {
      const path = /^vars_regexp \{path\} "(.+)"$/.exec(line)?.[1];
      if (path === undefined) return line;
      paths.push(path);
      return PATH;
    }),
  );
  const outside = wall.replace(/^\t\tnot \{\n[\s\S]*?\n\t\t\}$/gm, "").trim();
  if (JSON.stringify(shape) !== JSON.stringify(SHAPE) || outside !== "")
    throw new Error(`Caddyfile: the shape of @wall changed: ${JSON.stringify(shape)} ${outside}`);
  if (paths[4] !== "^/v1/live$") throw new Error(`Caddyfile: the live path changed: ${paths[4]}`);
  return SHAPE.slice(0, 4).map((lines, i) => ({
    auth: lines.includes(BEARER) ? "bearer" : "none",
    method: lines.find((line) => line.startsWith("method "))?.slice("method ".length) ?? null,
    path: new RegExp(paths[i]!),
  }));
}

/** The first block of `wall_client`: the API calls with the pass. Its path list and its staff exclusion, read from the Caddyfile. */
function clientWall(caddyfile: string): { path: RegExp; staff: string[] } {
  const snippet = /^\(wall_client\) \{\n([\s\S]*?)\n\}$/m.exec(caddyfile)?.[1];
  const block = snippet && /^\t\tnot \{\n([\s\S]*?)\n\t\t\}$/m.exec(snippet)?.[1];
  const lines = block?.split("\n").map((line) => line.trim()) ?? [];
  const PASS = `expression \`{env.STAGING_CLIENT_PASS}.matches("^[0-9a-f]{64}$") && {header.X-Gofast-Staging-Pass} == {env.STAGING_CLIENT_PASS} && ${CONNECTION}\``;
  const path = /^vars_regexp \{uri\} "(.+)"$/.exec(lines[2] ?? "")?.[1];
  const staff = /^not path (.+)$/.exec(lines[3] ?? "")?.[1];
  if (lines.length !== 4 || lines[0] !== BROWSER || lines[1] !== PASS || !path || !staff)
    throw new Error(`Caddyfile: the shape of (wall_client) changed: ${JSON.stringify(lines)}`);
  return { path: new RegExp(path), staff: staff.split(" ") };
}

const SAMPLES: Record<string, string> = { day: "2026-12-01" };
const sample = (path: string) =>
  path.replace(
    /\{(\w+)\}/g,
    (_, name: string) => SAMPLES[name] ?? "11111111-2222-4333-8444-555555555555",
  );

const caddyfile = () => read(new URL("../../../infra/compose/Caddyfile", import.meta.url));

function contractOperations(): Operation[] {
  const spec = parse(read(new URL("../dist/openapi.bundled.yaml", import.meta.url))) as {
    security: unknown;
    paths: Record<string, Record<string, Record<string, unknown>>>;
  };
  return Object.entries(spec.paths).flatMap(([path, item]) =>
    Object.entries(item)
      .filter(([, op]) => typeof op.operationId === "string")
      .map(([method, op]) => ({
        id: op.operationId as string,
        method: method.toUpperCase(),
        path,
        security: JSON.stringify(op.security ?? spec.security),
        roles: (op["x-roles"] ?? []) as string[],
      })),
  );
}

describe("WA1 LIV-01: the staging wall's open list follows the contract", () => {
  let matchers: Matcher[] = [];
  let operations: Operation[] = [];

  beforeAll(() => {
    matchers = wallMatchers(caddyfile());
    operations = contractOperations();
  });

  const passes = (op: Operation, auth: Auth) =>
    matchers.some(
      (m) =>
        m.auth === auth &&
        (m.method === null || m.method === op.method) &&
        m.path.test(sample(op.path)),
    );
  const ids = (list: Operation[]) => list.map((op) => op.id).sort();
  const driverBearer = (op: Operation) => op.security.includes("driverBearer");

  it("every operation that takes a driver's bearer passes with one", () => {
    const driver = operations.filter(driverBearer);
    expect(driver.length).toBeGreaterThan(20);
    expect(ids(driver.filter((op) => !passes(op, "bearer")))).toEqual([]);
  });

  it("nothing else passes with a bearer, so no public or guest operation does", () => {
    const through = operations.filter((op) => passes(op, "bearer"));
    expect(ids(through.filter((op) => !driverBearer(op)))).toEqual([]);
    expect(
      ids(through.filter((op) => op.roles.some((r) => r === "public" || r === "guest"))),
    ).toEqual([]);
  });

  it("without a token, only the calls of the first launch, the PIN and the error report pass", () => {
    expect(ids(operations.filter((op) => passes(op, "none")))).toEqual([
      "createDriverSession",
      "getDriverDevice",
      "registerDriverPhone",
      "reportClientError",
      "sendDriverRegistrationCode",
    ]);
  });

  it("customer-bearer-only, partner-key and staff operations are refused", () => {
    const others = [
      operations.filter((op) => op.security.includes("customerBearer") && !driverBearer(op)),
      operations.filter((op) => op.security.includes("partnerKey")),
      operations.filter((op) => op.path.startsWith("/v1/staff")),
    ];
    for (const group of others) {
      expect(group.length).toBeGreaterThan(0);
      expect(ids(group.filter((op) => passes(op, "bearer") || passes(op, "none")))).toEqual([]);
    }
  });
});

describe("WA9 APP-01: the customer app's staging pass opens what the app can call, and never /v1/staff", () => {
  let wall: ReturnType<typeof clientWall>;
  let operations: Operation[] = [];

  beforeAll(() => {
    wall = clientWall(caddyfile());
    operations = contractOperations();
  });

  // Caddy's `path`: without a `*` the exact path, with a final `/*` everything below; case is ignored.
  const excluded = (path: string) =>
    wall.staff.some((p) =>
      p.endsWith("/*")
        ? path.toLowerCase().startsWith(p.slice(0, -1).toLowerCase())
        : path.toLowerCase() === p.toLowerCase(),
    );
  const passes = (path: string) => wall.path.test(path) && !excluded(path);
  const staffPath = (op: Operation) => /^\/v1\/staff(\/|$)/.test(op.path);
  const refused = (list: Operation[]) =>
    list.filter((op) => !passes(sample(op.path))).map((op) => op.id);

  it("every operation that takes a customer's bearer passes", () => {
    const customer = operations.filter((op) => op.security.includes("customerBearer"));
    expect(customer.length).toBeGreaterThan(10);
    expect(refused(customer)).toEqual([]);
  });

  it("every public or guest operation outside /v1/staff passes, with or without a query", () => {
    const open = operations.filter(
      (op) => !staffPath(op) && op.roles.some((r) => r === "public" || r === "guest"),
    );
    expect(open.length).toBeGreaterThan(10);
    expect(refused(open)).toEqual([]);
    expect(open.filter((op) => !passes(`${sample(op.path)}?a=b%20c`))).toEqual([]);
  });

  it("no /v1/staff path passes, in any case", () => {
    const staff = operations.filter(staffPath);
    expect(staff.length).toBeGreaterThan(0);
    const through = staff.filter((op) =>
      [sample(op.path), sample(op.path).replace("staff", "Staff")].some(passes),
    );
    expect(through.map((op) => op.id)).toEqual([]);
    expect(passes("/v1/staff")).toBe(false);
  });
});
