import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";
import { type BodyTexts, bodyTexts } from "./clean-body.ts";
import { UUID_PATTERN } from "./cursor.ts";
import type { BearerKind } from "./session.ts";

export type Role =
  | "public"
  /** #181: no session is allowed too; the handler then acts for a guest (only createOrder). */
  | "guest"
  | "individual"
  | "merchant"
  | "agent"
  | "operations"
  | "logistics"
  | "customer_service"
  | "accountant"
  | "management"
  | "admin"
  | "driver"
  | "cashier"
  | "hr";

export type Operation = {
  operationId: string;
  method: string;
  /** OpenAPI path, e.g. `/v1/orders/{id}`. */
  path: string;
  roles: Role[];
  replay: "key" | "state" | "event" | "none";
  /**
   * GH-192: `x-opens-session: true`. The write sets the session cookie, so the CSRF guard asks for an allowed Origin and a JSON
   * body even without a cookie.
   */
  opensSession: boolean;
  /** GH-192: `x-opens-session: cookie-transport` (createDriverSession): the same rule when the body asks for the cookie, checked in the handler. */
  opensSessionByCookieTransport: boolean;
  /** Compiled when first read (see `compileValidators`). */
  readonly body: ValidateFunction | null;
  bodyRequired: boolean;
  /** SEC8: the texts of the body, those a person types (cleaned before the validator) and those that stay as sent. Read when first used. */
  readonly texts: BodyTexts;
  /**
   * GH-27: set when the body is `multipart/form-data` (and then the only content type). The binary properties are the file parts
   * (read by the multipart parser into `req.uploads`); every other property is a text field, in `req.body` and checked by `body`.
   * A text field of an integer property is read as an integer when it is digits only (bodies are never coerced by the guard).
   */
  multipart: {
    fileFields: Set<string>;
    textFields: Set<string>;
    integerFields?: Set<string>;
  } | null;
  /**
   * GH-205, APP-01: the bearer sessions the operation accepts (the `driverBearer` and `customerBearer` schemes it lists).
   * `Authorization: Bearer` is read only when this is not empty; else the header is ignored and only the cookie counts.
   */
  bearer: BearerKind[];
  /**
   * XA3 (PRO-07): the operation lists the `partnerKey` scheme: the actor comes from an API key only (`PartnerKeys`), never from a
   * cookie, and a key is read on no other operation.
   */
  partnerKey: boolean;
  /**
   * XC8 (PRO-08): the operation lists the `shopifyToken` scheme: the request is one shop's, from its Shopify ID token
   * (`ShopifyTokens`). No cookie, no account, no role.
   */
  shopify: boolean;
  /** Parameters (path, query, header), each with its own validator. */
  params: {
    name: string;
    in: "path" | "query" | "header";
    required: boolean;
    /** Compiled when first read (see `compileValidators`). */
    readonly validate: ValidateFunction;
  }[];
};

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const METHODS = ["get", "post", "put", "patch", "delete"];

/** Path of the bundled spec, built by `pnpm --filter @fastgo/contract bundle` (turbo task `bundle`). */
export function bundledSpecPath(): string {
  return createRequire(import.meta.url).resolve("@fastgo/contract/openapi.bundled.yaml");
}

/** RV-22: ajv-formats also takes `urn:uuid:...`, which the database does not: the 8-4-4-4-12 hex form only, either case. */
const UUID_FORMAT = new RegExp(`^${UUID_PATTERN}$`, "i");

const loaded = new Map<string, Map<string, Operation>>();

/**
 * The operations of the contract, read once per process and shared: the file does not change while the API runs, and reading it
 * takes about a second (several on a busy CI machine), once per app boot in the tests. Callers copy the map before changing it.
 */
export function loadOperations(path = bundledSpecPath()): Map<string, Operation> {
  let operations = loaded.get(path);
  if (!operations) loaded.set(path, (operations = readOperations(path)));
  return operations;
}

/**
 * Compiles every validator now. The api process does it before it listens: a schema that cannot be compiled stops the start, and no
 * first request waits for its own. The tests skip it: it is most of the time an app takes to start (about a second, over ten on a busy
 * CI machine), for hundreds of routes a test never calls.
 */
export function compileValidators(operations: Map<string, Operation>): void {
  for (const op of operations.values()) {
    void op.body;
    void op.texts;
    for (const p of op.params) void p.validate;
  }
}

const BEARER_SCHEMES = [
  ["driverBearer", "driver"],
  ["customerBearer", "customer"],
] as const;

const bearerKinds = (security: Json[]): BearerKind[] =>
  BEARER_SCHEMES.filter(([scheme]) => security.some((s) => scheme in s)).map(([, kind]) => kind);

function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

/**
 * Reads the bundled contract, with one validator per body and per parameter. Ajv 2020 is
 * needed for `unevaluatedProperties`, which the contract uses to pin each error code to its status.
 */
function readOperations(path: string): Map<string, Operation> {
  const spec = parse(readFileSync(path, "utf8")) as Json;
  const ajv = new Ajv2020({
    strict: false,
    allErrors: true,
    validateSchema: false,
    coerceTypes: false,
  });
  addFormats.default(ajv);
  ajv.addFormat("uuid", UUID_FORMAT);
  ajv.addFormat("password", true);
  ajv.addSchema({ ...spec, $id: "spec" });
  // Query and path values arrive as strings: parameters are checked with coercion, bodies are not. "array": a repeatable
  // parameter (`?status=a&status=b`) arrives as a string when it is given once, and that is a list of one (GH-22).
  const paramAjv = new Ajv2020({
    strict: false,
    allErrors: true,
    validateSchema: false,
    coerceTypes: "array",
  });
  addFormats.default(paramAjv);
  paramAjv.addFormat("uuid", UUID_FORMAT);
  const deref = (p: Json): Json =>
    typeof p.$ref === "string"
      ? deref(
          p.$ref
            .split("/")
            .slice(1)
            .reduce((n: Json, k: string) => n[k], spec) as Json,
        )
      : p;
  const ptr = (...parts: string[]) =>
    "spec#/" + parts.map((p) => p.replaceAll("~", "~0").replaceAll("/", "~1")).join("/");
  const ops = new Map<string, Operation>();
  for (const [path, item] of Object.entries<Json>(spec.paths)) {
    for (const method of METHODS) {
      const op = item[method] as Json | undefined;
      if (!op) continue;
      const content = (op.requestBody?.content ?? {}) as Json;
      const bodyType = content["application/json"]
        ? "application/json"
        : content["multipart/form-data"]
          ? "multipart/form-data"
          : null;
      const json = bodyType ? content[bodyType]?.schema : undefined;
      let multipart: Operation["multipart"] = null;
      if (bodyType === "multipart/form-data") {
        const schema = deref(json as Json);
        const fileFields = new Set<string>();
        const textFields = new Set<string>();
        const integerFields = new Set<string>();
        for (const [name, prop] of Object.entries<Json>(schema.properties ?? {})) {
          const resolved = deref(prop);
          (resolved.format === "binary" ? fileFields : textFields).add(name);
          if (resolved.type === "integer") integerFields.add(name);
        }
        multipart = { fileFields, textFields, integerFields };
      }
      // those of the path hold for each of its operations
      const declared = [...(item.parameters ?? []), ...(op.parameters ?? [])] as Json[];
      const params = declared.map(deref).map((p) => {
        const validate = once(() =>
          paramAjv.compile({
            type: "object",
            properties: { v: p.schema ?? {} },
            components: spec.components,
          }),
        );
        return {
          name: p.name as string,
          in: p.in as "path" | "query" | "header",
          required: p.required === true,
          get validate() {
            return validate();
          },
        };
      });
      const body = once(() =>
        json
          ? ajv.compile({
              $ref: ptr("paths", path, method, "requestBody", "content", bodyType!, "schema"),
            })
          : null,
      );
      const texts = once(() => bodyTexts(op.operationId, json as Json | undefined, deref));
      ops.set(op.operationId, {
        operationId: op.operationId,
        method: method.toUpperCase(),
        path,
        roles: op["x-roles"],
        replay: op["x-replay"],
        opensSession: op["x-opens-session"] === true,
        opensSessionByCookieTransport: op["x-opens-session"] === "cookie-transport",
        get body() {
          return body();
        },
        bodyRequired: op.requestBody?.required === true,
        get texts() {
          return texts();
        },
        multipart,
        bearer: bearerKinds((op.security ?? spec.security ?? []) as Json[]),
        partnerKey: ((op.security ?? spec.security ?? []) as Json[]).some((s) => "partnerKey" in s),
        shopify: ((op.security ?? spec.security ?? []) as Json[]).some((s) => "shopifyToken" in s),
        params,
      });
    }
  }
  return ops;
}
