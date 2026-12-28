import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isPublicRoute } from "./public-routes";

const here = import.meta.dirname;
const contract = path.resolve(here, "../../../../../../packages/contract");
const openapi = readFileSync(path.join(contract, "openapi.yaml"), "utf8");

const files = new Map<string, string>(
  [...openapi.matchAll(/^ {2}(\/v1\/\S+):\n {4}\$ref: (\S+)/gm)].map((m) => [m[1]!, m[2]!]),
);
const code = readdirSync(here)
  .filter((name) => name.endsWith(".ts") && !name.includes(".test.") && !name.startsWith("fake-"))
  .map((name) => readFileSync(path.join(here, name), "utf8"))
  .join("\n")
  // Comments name paths too.
  .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");

const calls = [
  ...[...code.matchAll(/\.(GET|POST|PUT|PATCH|DELETE)\(\s*"(\/v1\/[^"]+)"/g)].map((m) => ({
    method: m[1]!,
    route: m[2]!,
  })),
  // The native positions adapter does not use the typed client.
  { method: "POST", route: "/v1/positions" },
  // #32: lib/error-reports.ts writes its request by hand.
  { method: "POST", route: "/v1/client-errors" },
];

/** The yaml block of one operation. */
function operation(method: string, route: string): string {
  const file = files.get(route);
  if (!file) throw new Error(`${route} is not in openapi.yaml`);
  const blocks = readFileSync(path.join(contract, file), "utf8").split(/^(?=[a-z]+:$)/m);
  const found = blocks.find((block) => block.startsWith(`${method.toLowerCase()}:`));
  if (!found) throw new Error(`${method} ${route} is not in ${file}`);
  return found;
}

describe("LIV-01 A1b the routes of the app accept the bearer token", () => {
  it("LIV-01 A1b every /v1 path written in the adapters is checked here", () => {
    const written = new Set([...code.matchAll(/["`}](\/v1\/[\w/{}-]+)["`]/g)].map((m) => m[1]!));
    expect(written.size).toBeGreaterThan(10);
    for (const route of written) expect(calls.map((c) => c.route)).toContain(route);
  });

  it.each(calls)("LIV-01 A1b $method $route", ({ method, route }) => {
    const block = operation(method, route);
    if (isPublicRoute(method, route.replace(/\{[^}]+\}/g, "x")))
      expect(block).toContain("security: []");
    else expect(block).toMatch(/security:.*driverBearer/);
  });
});
