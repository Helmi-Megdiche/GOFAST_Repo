import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * WA1 (LIV-01): behind the staging password, Caddy lets the Android driver app's own calls through when STAGING_DRIVER_APP=open
 * (infra/compose/Caddyfile, snippet `wall_open`; `pnpm bundle` runs first). The lists there are written by hand: this test
 * holds them to the contract. Caddy's own behaviour is tested in infra/compose/waf.test.sh.
 */

type Operation = { id: string; method: string; path: string; security: string; roles: string[] };
type Auth = "bearer" | "none";
type Matcher = { auth: Auth; method: string | null; path: RegExp };

const read = (url: URL) => readFileSync(fileURLToPath(url), "utf8").replace(/\r\n/g, "\n");

// The five `not` blocks of `@wall`, line by line. `<path>` is the list this test reads. Any other shape fails: update both.
const BROWSER = "header !Sec-Fetch-Site";
const BEARER = 'header_regexp Authorization "^Bearer [A-Za-z0-9_-]{1,100}$"';
const NO_BASIC = 'not header_regexp Authorization "(?i)^basic"';
const PATH = 'vars_regexp {path} "<path>"';
const SHAPE = [
  [BROWSER, BEARER, NO_BASIC, PATH],
  [BROWSER, BEARER, NO_BASIC, "method DELETE", PATH],
  [BROWSER, "header !Authorization", "method GET", PATH],
  [BROWSER, "header !Authorization", "method POST", PATH],
  [
    "method GET",
    PATH,
    "header Upgrade websocket",
    "header Origin https://localhost",
    'header_regexp Sec-WebSocket-Protocol "^fastgo\\.live\\.v1, ?fastgo\\.bearer\\.[A-Za-z0-9_-]{1,100}$"',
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

const SAMPLES: Record<string, string> = { day: "2026-12-01" };
const sample = (path: string) =>
  path.replace(
    /\{(\w+)\}/g,
    (_, name: string) => SAMPLES[name] ?? "11111111-2222-4333-8444-555555555555",
  );

describe("WA1 LIV-01: the staging wall's open list follows the contract", () => {
  let matchers: Matcher[] = [];
  let operations: Operation[] = [];

  beforeAll(() => {
    matchers = wallMatchers(read(new URL("../../../infra/compose/Caddyfile", import.meta.url)));
    const spec = parse(read(new URL("../dist/openapi.bundled.yaml", import.meta.url))) as {
      security: unknown;
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    operations = Object.entries(spec.paths).flatMap(([path, item]) =>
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

  it("without a token, only the four calls of the first launch and the PIN pass", () => {
    expect(ids(operations.filter((op) => passes(op, "none")))).toEqual([
      "createDriverSession",
      "getDriverDevice",
      "registerDriverPhone",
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
