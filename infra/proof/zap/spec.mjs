// What a role may scan (ZC4, #235), from the bundled contract and routes.json.
// Usage: node spec.mjs ops <role> | node spec.mjs spec <role> <origin> <ids.json> <out.json>   [--contract <file>]
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROLES = [
  "visitor",
  "individual",
  "merchant",
  "driver",
  "partner",
  "agent",
  "operations",
  "logistics",
  "customer_service",
  "accountant",
  "management",
  "admin",
  "cashier",
  "hr",
];
const METHODS = ["get", "put", "post", "delete", "patch", "head", "options"];
const FAKE_UUID = "00000000-0000-4000-8000-000000000000";
const SAMPLES = ["2026-01", "2026-01-05", "+21600000999", "tunis", "TN2026", "1", "0".repeat(22)];
const DATES = { to: "2026-01-11", payout_on: "2026-01-06" }; // the week of a Monday; payouts are on Tuesdays
const repo = new URL("../../../", import.meta.url);

export function loadContract(
  file = fileURLToPath(new URL("packages/contract/dist/openapi.bundled.yaml", repo)),
) {
  const text = readFileSync(file, "utf8");
  if (text.trimStart().startsWith("{")) return JSON.parse(text);
  let yaml;
  try {
    yaml = createRequire(new URL("packages/contract/package.json", repo))("yaml");
  } catch {
    throw new Error(
      "no YAML parser installed: pnpm install, or bundle as JSON (redocly bundle --ext json) and pass --contract",
    );
  }
  return yaml.parse(text, { maxAliasCount: -1 });
}

export const loadRoutes = () =>
  JSON.parse(readFileSync(new URL("routes.json", import.meta.url), "utf8"));

function hasRole(contract, op, role) {
  const roles = op["x-roles"] ?? [];
  const schemes = (op.security ?? contract.security ?? []).flatMap((s) => Object.keys(s));
  if (role === "visitor") return roles.includes("public");
  if (role === "partner") return roles.includes("merchant") && schemes.includes("partnerKey");
  return roles.includes(role) && schemes.includes("sessionCookie");
}

/** Every GET of the role except `skip`, plus the listed writes. */
export function roleOps(contract, routes, role) {
  if (!ROLES.includes(role)) throw new Error("unknown role");
  const skip = new Set(routes.skip.map((r) => r.operationId));
  const writes = new Map(routes.writes.map((r) => [r.operationId, r]));
  const ops = [];
  for (const [path, item] of Object.entries(contract.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op || !hasRole(contract, op, role) || skip.has(op.operationId)) continue;
      if (method === "get" || writes.has(op.operationId))
        ops.push({
          operationId: op.operationId,
          method: method.toUpperCase(),
          path,
          rps: writes.get(op.operationId)?.rps, // below the route's own limit: a 429 tests nothing
        });
    }
  }
  return ops;
}

const resolve = (contract, node) =>
  node?.$ref
    ? resolve(
        contract,
        node.$ref
          .slice(2)
          .split("/")
          .reduce((n, k) => n[k], contract),
      )
    : node;

/** A value the API accepts, so that the scan gets past the validation. Null: none is known, the parameter is left out. */
function sample(contract, node, name) {
  const schema = resolve(contract, node);
  if (schema?.anyOf) return sample(contract, schema.anyOf[0], name);
  if (schema?.type === "array") return [sample(contract, schema.items, name)];
  if (schema?.examples) return schema.examples[0];
  if (schema?.default !== undefined) return schema.default;
  if (schema?.enum) return schema.enum.find((v) => v !== null);
  if (schema?.format === "date") return DATES[name] ?? "2026-01-05";
  if (schema?.format === "uuid") return FAKE_UUID;
  if (schema?.type === "integer") return schema.minimum ?? 1;
  if (schema?.type === "boolean") return true;
  return SAMPLES.find((v) => new RegExp(schema?.pattern ?? "", "u").test(v)) ?? null;
}

export function roleSpec(contract, routes, role, origin, ids = {}) {
  const paths = {};
  for (const { path, method } of roleOps(contract, routes, role)) {
    const item = contract.paths[path];
    const op = structuredClone(item[method.toLowerCase()]);
    delete op.security;
    delete op.servers;
    const first = /\{(\w+)\}/.exec(path)?.[1];
    // parameters are copied in, so that each path can carry its own example
    const all = [...(item.parameters ?? []), ...(op.parameters ?? [])]
      .map((p) => structuredClone(resolve(contract, p)))
      .filter((p) => p.name !== "cursor"); // ZAP's made-up cursor is refused (400) and would hide every other parameter
    for (const p of all) {
      p.example =
        (p.in === "path" && p.name === first && ids[path]) || sample(contract, p.schema, p.name);
      delete p.examples; // ZAP would take these before ours
    }
    // An optional id filter with a made-up id would only hide the list behind it.
    const kept = all.filter(
      (p) => p.required || (p.example !== null && resolve(contract, p.schema).format !== "uuid"),
    );
    if (all.length) op.parameters = kept;
    const body = routes.writes.find((r) => r.operationId === op.operationId)?.body;
    if (body)
      op.requestBody = {
        required: true,
        content: { "application/json": { schema: { type: "object" }, example: body } },
      };
    (paths[path] ??= {})[method.toLowerCase()] = op;
  }
  const components = { ...contract.components };
  delete components.securitySchemes;
  return {
    openapi: contract.openapi,
    info: contract.info,
    servers: [{ url: origin }],
    paths,
    components,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--contract");
  const file = at < 0 ? undefined : args.splice(at, 2)[1];
  const [command, role, origin, idsFile, out] = args;
  try {
    if (command === "ops" && role)
      console.log(JSON.stringify(roleOps(loadContract(file), loadRoutes(), role)));
    else if (command === "spec" && out) {
      const ids = existsSync(idsFile) ? JSON.parse(readFileSync(idsFile, "utf8")) : {};
      writeFileSync(
        out,
        JSON.stringify(roleSpec(loadContract(file), loadRoutes(), role, origin, ids)),
      );
    } else {
      console.error("usage: spec.mjs ops <role> | spec <role> <origin> <ids.json> <out.json>");
      process.exit(64);
    }
  } catch (e) {
    console.error(`spec: ${e.message}`);
    process.exit(2);
  }
}
