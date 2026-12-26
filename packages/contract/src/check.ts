import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

/**
 * Mock-vs-contract check (#183 change 2). A fake `/v1` answer in a test (Playwright `route.fulfill`,
 * a fake fetch, a fake server) is checked against `openapi.yaml`: the route and method must exist,
 * the status must be one the operation lists, and the body must match that status's schema. An
 * answer the API never gives fails the test, so a mock cannot drift from the API unseen (#157).
 *
 * Node only (reads the bundled spec from disk). Test code imports it as `@fastgo/contract/check`;
 * the apps never do.
 */

/** One fake answer as the test sent it. `url` may be absolute or a path, with or without a query. */
export type FakeAnswer = {
  method: string;
  url: string;
  status: number;
  /** The parsed JSON body; `undefined` when the answer has no body. */
  body?: unknown;
};

export type ContractChecker = {
  /** Problems with this answer, empty when the contract allows it. Never throws. */
  problems(answer: FakeAnswer): string[];
  /** Throws one error listing every problem. */
  assert(answer: FakeAnswer): void;
  /** `METHOD /path/template` of the contract operation the URL matches, or null. */
  operationFor(method: string, url: string): string | null;
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
/**
 * Path of the bundled spec. Turbo bundles before `test` (`^bundle`), but a Playwright run or a cold
 * `pnpm --filter` run does not, so the file is built here when missing (same as the api test setup).
 * Found from the working directory, not `import.meta`: Playwright loads specs as CommonJS.
 */
export function bundledSpec(): string {
  const index = createRequire(join(process.cwd(), "noop.js")).resolve("@fastgo/contract");
  const root = join(dirname(index), "..");
  const bundle = join(root, "dist", "openapi.bundled.yaml");
  if (!existsSync(bundle)) execSync("pnpm bundle", { cwd: root, stdio: "inherit" });
  return bundle;
}

type Route = {
  key: string;
  pattern: RegExp;
  /** Literal segments win over `{param}` ones (`/v1/orders/summary` before `/v1/orders/{id}`). */
  literals: number;
  responses: Map<number, ValidateFunction | "none">;
};

export function loadContractChecker(specPath = bundledSpec()): ContractChecker {
  const spec = parse(readFileSync(specPath, "utf8")) as Json;
  // Ajv 2020, as the API uses: the contract pins error codes per status with `unevaluatedProperties`.
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateSchema: false });
  addFormats.default(ajv);
  ajv.addFormat("password", true);
  ajv.addSchema({ ...spec, $id: "spec" });
  const ptr = (...parts: string[]) =>
    "spec#/" + parts.map((p) => p.replaceAll("~", "~0").replaceAll("/", "~1")).join("/");
  const deref = (node: Json): { node: Json; at: string[] | null } =>
    typeof node.$ref === "string"
      ? {
          node: (node.$ref as string)
            .split("/")
            .slice(1)
            .reduce((n: Json, k: string) => n[k], spec) as Json,
          at: (node.$ref as string).split("/").slice(1),
        }
      : { node, at: null };

  const routes = new Map<string, Route[]>();
  for (const [path, item] of Object.entries<Json>(spec.paths)) {
    const segments = path.split("/");
    const pattern = new RegExp(
      "^" +
        segments
          .map((s) => (/^\{.+\}$/.test(s) ? "[^/]+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
          .join("/") +
        "$",
    );
    const literals = segments.filter((s) => s && !/^\{.+\}$/.test(s)).length;
    for (const method of METHODS) {
      const op = item[method] as Json | undefined;
      if (!op) continue;
      const responses = new Map<number, ValidateFunction | "none">();
      for (const [status, raw] of Object.entries<Json>(op.responses ?? {})) {
        const { node, at } = deref(raw);
        const where = at ?? ["paths", path, method, "responses", status];
        responses.set(
          Number(status),
          node.content?.["application/json"]?.schema
            ? ajv.compile({ $ref: ptr(...where, "content", "application/json", "schema") })
            : "none",
        );
      }
      const list = routes.get(method.toUpperCase()) ?? [];
      list.push({ key: `${method.toUpperCase()} ${path}`, pattern, literals, responses });
      routes.set(method.toUpperCase(), list);
    }
  }
  for (const list of routes.values()) list.sort((a, b) => b.literals - a.literals);

  // eslint-disable-next-line regexp/no-super-linear-move -- the URLs of our own tests against the contract
  const pathOf = (url: string) => new URL(url, "http://x.invalid").pathname.replace(/\/+$/, "");
  const find = (method: string, url: string) => {
    const path = pathOf(url);
    return (routes.get(method.toUpperCase()) ?? []).find((r) => r.pattern.test(path)) ?? null;
  };

  const problems = (answer: FakeAnswer): string[] => {
    const name = `${answer.method.toUpperCase()} ${pathOf(answer.url)} → ${answer.status}`;
    const route = find(answer.method, answer.url);
    if (!route) return [`${name}: no such route in the contract`];
    const expected = route.responses.get(answer.status);
    if (!expected) {
      const listed = [...route.responses.keys()].join(", ");
      return [`${name}: ${route.key} never answers ${answer.status} (contract lists ${listed})`];
    }
    if (expected === "none") {
      return answer.body === undefined || answer.body === null || answer.body === ""
        ? []
        : [`${name}: the contract gives this answer no body, the fake sends one`];
    }
    if (answer.body === undefined) return [`${name}: the contract expects a JSON body, none sent`];
    if (expected(answer.body)) return [];
    return (expected.errors ?? []).map(
      (e) =>
        `${name}: body${e.instancePath || ""} ${e.message ?? "is invalid"}` +
        (e.params && Object.keys(e.params).length ? ` ${JSON.stringify(e.params)}` : ""),
    );
  };

  return {
    problems,
    assert(answer) {
      const found = problems(answer);
      if (found.length) {
        throw new Error(`Fake answer not allowed by the contract:\n  ${found.join("\n  ")}`);
      }
    },
    operationFor: (method, url) => find(method, url)?.key ?? null,
  };
}
