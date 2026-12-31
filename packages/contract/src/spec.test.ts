import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { parse } from "yaml";
import { analyse } from "scslre";
import { pbkdf2Sync } from "node:crypto";
import {
  BANK_LIMITS,
  CLAIM_CATEGORIES,
  DOCUMENTS,
  FAILURE_REASONS,
  type DocumentKind,
} from "@fastgo/domain";
import { generateTypes, GENERATED_FILE } from "./generate-types.ts";

/**
 * Checks on the bundled spec (`pnpm bundle` runs first). The YAML is the reference; these tests
 * fail when it breaks a rule of the cahier extract (docs/spec/technique-api.md) or of CLAUDE.md.
 */

type Json = Record<string, unknown>;
const read = (url: URL) => readFileSync(fileURLToPath(url), "utf8").replace(/\r\n/g, "\n");
const spec = parse(read(new URL("../dist/openapi.bundled.yaml", import.meta.url))) as Json;
const technique = read(new URL("../../../docs/spec/technique-api.md", import.meta.url));

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const ROLES = [
  "public",
  "guest",
  "individual",
  "merchant",
  "agent",
  "operations",
  "logistics",
  "customer_service",
  "accountant",
  "management",
  "admin",
  "driver",
  "cashier",
  "hr",
];

type Operation = {
  method: string;
  path: string;
  id: string;
  op: Json;
};

const components = spec.components as Json;
const operations: Operation[] = Object.entries(spec.paths as Record<string, Json>).flatMap(
  ([path, item]) =>
    METHODS.filter((method) => item[method]).map((method) => {
      const op = item[method] as Json;
      return { method: method.toUpperCase(), path, id: String(op.operationId), op };
    }),
);

const schemas = components.schemas as Record<string, Json>;
/** One validator for the whole file: a new one per call compiled the same schemas again, and a CI run passed the 5 s limit (29 Dec 2026). */
const ajv = new Ajv2020({ strict: false, allErrors: true });
(addFormatsModule as unknown as (a: Ajv2020) => void)(ajv);
ajv.addSchema({ $id: "spec", components: { schemas } });
const cahierErrors = new Set(
  [...technique.matchAll(/^\| (\d{3}) \| ([A-Z_]+) \|/gm)].map((m) => `${m[1]} ${m[2]}`),
);
const refName = (ref: string) => ref.split("/").pop() as string;
/** The only responses with two error bodies for one status, by name, with the codes they pin in order (supervisor, 26a round 1). */
const TWO_BODY_403: Record<string, string[]> = {
  AccessDeniedOrSameActor: ["ACCESS_DENIED", "SAME_ACTOR"],
};
const parametersOf = (op: Json): Json[] =>
  ((op.parameters as Json[] | undefined) ?? []).map((p) =>
    p.$ref
      ? ((components.parameters as Record<string, Json>)[refName(p.$ref as string)] as Json)
      : p,
  );

/** APP-01: web push is a browser thing; every other operation of a private customer takes the app's bearer too. */
const takesCustomerBearer = (roles: string[], path: string) =>
  roles.includes("individual") && path !== "/v1/me/push-subscriptions";

/** The routes of the cahier's table, as "METHOD /v1/path" with every `{x}` written `{}`. */
function cahierRoutes(): Set<string> {
  const routes = new Set<string>();
  for (const line of technique.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const route = cells[1];
    if (!route?.startsWith("/v1/") || cells.length < 6) continue;
    const base = route.replace(/ \(L\d\)$/, "").replace(/\{[^}]*\}/g, "{}");
    for (const action of (cells[2] ?? "").split(",").map((a) => a.trim())) {
      const [method, rawSuffix = ""] = action.split(" ");
      // "POST batch" (/v1/positions) is a word, not a sub-path.
      const suffix = rawSuffix.startsWith("/") ? rawSuffix : "";
      routes.add(`${method} ${base}${suffix.replace(/\{[^}]*\}/g, "{}")}`);
    }
  }
  return routes;
}

const CAHIER_ROLES: Record<string, string[]> = {
  particulier: ["individual"],
  commerçant: ["merchant"],
  // INV1: the /v1/invoices row says "Client (own)": both kinds of customer account.
  client: ["individual", "merchant"],
  agent: ["agent"],
  opérations: ["operations"],
  logistique: ["logistics"],
  "service client": ["customer_service"],
  comptable: ["accountant"],
  caissier: ["cashier"],
  direction: ["management"],
  admin: ["admin"],
  public: ["public"],
  driver: ["driver"],
  "driver on duty": ["driver"],
  "recipient with the link": ["public"], // SUI-02: the token is the only credential
  "commerçant with api key": ["merchant"], // PRO-07: the key is the credential, checked in the XA3 block
  "any account": ROLES.filter((r) => r !== "public" && r !== "guest"),
};
const CAHIER_REPLAY: Record<string, string> = {
  no: "none",
  key: "key",
  state: "state",
  event: "event",
};

type CahierRow = { roles: string[]; readRoles: string[]; replay: string };

/** The cahier's table as "METHOD /v1/path" (every `{x}` written `{}`) to its roles and replay. */
function cahierRows(): Map<string, CahierRow> {
  const rows = new Map<string, CahierRow>();
  const names = (text: string): string[] =>
    text
      .replace(/\(own\)/g, "")
      .replace(/^read /, "")
      // FIN-06 row: "Driver (own) read, Caissier counts, Comptable or Direction decides"
      .split(/,| and | or /)
      .map((n) =>
        n
          .trim()
          .toLowerCase()
          .replace(/\s+(read|counts|decides|proposes|approves|issues|prepare)$/, ""),
      )
      .filter((n) => n && n !== "limited attempts")
      .flatMap((n) => CAHIER_ROLES[n] ?? (n.startsWith("public") ? ["public"] : [`?${n}`]));
  for (const line of technique.split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const route = cells[1];
    if (!route?.startsWith("/v1/") || cells.length < 6) continue;
    const base = route.replace(/ \(L\d\)$/, "").replace(/\{[^}]*\}/g, "{}");
    const [main = "", ...rest] = (cells[3] ?? "").split(";");
    const row: CahierRow = {
      roles: names(main),
      readRoles: rest.flatMap((part) => names(part.trim())),
      replay: CAHIER_REPLAY[(cells[4] ?? "").toLowerCase()] ?? "?",
    };
    for (const action of (cells[2] ?? "").split(",").map((a) => a.trim())) {
      const [method, rawSuffix = ""] = action.split(" ");
      const suffix = rawSuffix.startsWith("/") ? rawSuffix : "";
      rows.set(`${method} ${base}${suffix.replace(/\{[^}]*\}/g, "{}")}`, row);
    }
  }
  return rows;
}

const normalizePath = (path: string) => path.replace(/\{[^}]*\}/g, "{}");

describe("operations", () => {
  it("lists the routes of the first version", () => {
    expect(operations.length).toBeGreaterThanOrEqual(20);
    expect(new Set(operations.map((o) => o.id)).size).toBe(operations.length);
  });

  it.each(operations.map((o) => [`${o.method} ${o.path}`, o] as const))(
    "%s declares roles, replay and origin",
    (_name, { op, id }) => {
      expect(id).toMatch(/^[a-z][A-Za-z0-9]+$/);
      const roles = op["x-roles"] as string[];
      expect(roles.length).toBeGreaterThan(0);
      for (const role of roles) expect(ROLES).toContain(role);
      expect(["key", "state", "event", "none"]).toContain(op["x-replay"]);
      expect(["cahier", "addition"]).toContain(op["x-cahier"]);
    },
  );

  // GH-192: the writes that open a session carry `x-opens-session`; the API's CSRF guard reads it (no list kept in code).
  it("x-opens-session is true or cookie-transport, only on a public POST that answers 403 ACCESS_DENIED, and the six openers are flagged", () => {
    const flagged = operations.filter((o) => o.op["x-opens-session"] !== undefined);
    for (const { method, op, id } of flagged) {
      expect([true, "cookie-transport"], id).toContain(op["x-opens-session"]);
      expect(method, id).toBe("POST");
      // createOrder is open to a guest and to signed-in roles (#181): its guest branch opens the session.
      expect(op["x-roles"], id).toEqual(
        id === "createOrder"
          ? ["individual", "merchant", "guest", "agent", "operations", "admin"]
          : ["public"],
      );
      expect(Object.keys(op.responses as object), id).toContain("403");
    }
    expect(
      flagged
        .filter((o) => o.op["x-opens-session"] === true)
        .map((o) => o.id)
        .sort(),
    ).toEqual([
      "acceptTeamInvitation",
      "createAccount",
      "createGoogleSession",
      "createOrder",
      "createSession",
      "createStaffSession",
    ]);
    expect(
      flagged.filter((o) => o.op["x-opens-session"] === "cookie-transport").map((o) => o.id),
    ).toEqual(["createDriverSession"]);
  });

  it.each(operations.map((o) => [`${o.method} ${o.path}`, o] as const))(
    "%s: a public route has no security, a driver or private-customer route adds its bearer, any other keeps the cookie",
    (_name, { path, op }) => {
      const roles = op["x-roles"] as string[];
      if (roles.includes("public")) {
        expect(roles).toEqual(["public"]);
        expect(op.security).toEqual([]);
      } else if (roles.includes("guest")) {
        // #181: the cookie, or none (a guest); APP-01: or the Android client app's bearer
        expect(op.security).toEqual([{ sessionCookie: [] }, { customerBearer: [] }, {}]);
      } else if ((op.tags as string[]).includes("partner")) {
        // PRO-07: the API key alone, never a session
        expect(roles).toEqual(["merchant"]);
        expect(op.security).toEqual([{ partnerKey: [] }]);
      } else if ((op.tags as string[]).includes("shopify")) {
        // PRO-08: the ID token of the Shopify admin alone, never a session
        expect(roles).toEqual(["merchant"]);
        expect(op.security).toEqual([{ shopifyToken: [] }]);
      } else if (takesCustomerBearer(roles, path)) {
        // APP-01: exactly what a private customer may call; only the sign-out is also a driver's.
        expect(op.security).toEqual([
          { sessionCookie: [] },
          ...(JSON.stringify(op.security).includes("driverBearer") ? [{ driverBearer: [] }] : []),
          { customerBearer: [] },
        ]);
      } else if (op.security !== undefined) {
        // Only the driver routes add the driver bearer (#186); the list is checked in the GH-49 block.
        expect(roles).toContain("driver");
        expect(op.security).toEqual([{ sessionCookie: [] }, { driverBearer: [] }]);
      } else {
        expect(op.security).toBeUndefined();
      }
    },
  );

  it("GH-26 R1 CC1: the two-body 403 (ACCESS_DENIED or SAME_ACTOR) is used by the four-eyes steps only", () => {
    const users = operations
      .filter(({ op }) =>
        Object.values(op.responses as Record<string, Json>).some(
          (r) => typeof r.$ref === "string" && refName(r.$ref) in TWO_BODY_403,
        ),
      )
      .map(({ op }) => op.operationId);
    expect(users).toEqual([
      "validateLoss",
      "resolveCashGap",
      "approveCreditNote",
      "issueCreditNote",
      "approvePriceList",
      "approveCampaign",
      "approvePromoCode",
      "approveSettingChange",
      "approveRoleChange",
      "refuseRoleChange",
    ]);
  });

  it.each(operations.map((o) => [`${o.method} ${o.path}`, o] as const))(
    "%s lists its errors with the shared body",
    (_name, { op }) => {
      const responses = op.responses as Record<string, Json>;
      expect(responses["500"]).toBeDefined();
      const hasInput =
        op.requestBody !== undefined ||
        parametersOf(op).some((p) => p.in === "path" || p.in === "query");
      if (hasInput) expect(responses["400"]).toBeDefined();
      for (const [status, raw] of Object.entries(responses)) {
        if (Number(status) < 400) continue;
        const response = raw.$ref
          ? ((components.responses as Record<string, Json>)[refName(raw.$ref as string)] as Json)
          : raw;
        const content = (response.content as Json)["application/json"] as Json;
        // The one listed exception to "one body per status" (supervisor, round 1 of 26a): a 403 with two bodies of the
        // cahier's table, each pinning its own code. The test below keeps it on validateLoss only.
        const exception = raw.$ref ? TWO_BODY_403[refName(raw.$ref as string)] : undefined;
        if (exception) {
          expect(status).toBe("403");
          expect(String(response.description)).toMatch(
            new RegExp(`^403 ${exception.join(" or ")}\\.`),
          );
          const bodies = ((content.schema as Json).oneOf as Json[]).map(
            (b) => schemas[refName(b.$ref as string)] ?? {},
          );
          const codes = bodies.map((body) => {
            const error = (body.properties as Json).error as Json;
            expect(error.unevaluatedProperties).toBe(false);
            return (((error.allOf as Json[])[1]?.properties as Json).code as Json).const;
          });
          expect(codes).toEqual(exception);
          for (const code of codes) expect(cahierErrors.has(`403 ${code}`)).toBe(true);
          continue;
        }
        // "401 AUTH_REQUIRED. ..." : the description starts with the status it is used for. A route that can answer two codes under
        // one status (a keyed route that also refuses a state) says "409 STATE_CONFLICT or KEY_REUSED." and lists one pinned body each.
        const [, list] =
          String(response.description).match(
            new RegExp(`^${status} ([A-Z_]+(?: or [A-Z_]+)*)\\.`),
          ) ?? [];
        expect(list, `${status} description`).toBeDefined();
        const described = list!.split(" or ");
        const schema = (content.schema as Json).oneOf
          ? ((content.schema as Json).oneOf as Json[])
          : [content.schema as Json];
        expect(schema.length, `${status} bodies`).toBe(described.length);
        schema.forEach((member, i) => {
          // The body schema pins that same code, so a 404 cannot carry VALIDATION_FAILED.
          const body = schemas[refName(member.$ref as string)] ?? {};
          const error = (body.properties as Json).error as Json;
          const pinned = ((error.allOf as Json[])[1]?.properties as Json | undefined)?.code as
            Json | undefined;
          expect(pinned?.const, `${status} body code`).toBe(described[i]);
          expect(error.unevaluatedProperties).toBe(false);
          // The pair is one of the cahier's table, or the accepted INTERNAL_ERROR.
          expect(
            cahierErrors.has(`${status} ${described[i]}`) ||
              `${status} ${described[i]}` === "500 INTERNAL_ERROR",
          ).toBe(true);
        });
      }
    },
  );

  it("takes the Idempotency-Key on the routes marked key, and only there", () => {
    for (const { method, path, op } of operations) {
      const names = parametersOf(op).map((p) => p.name);
      if (op["x-replay"] === "key") {
        // POST, or the DELETE of the cahier row `/v1/dispatch/assignments | POST, DELETE | Key` (technique-api.md:33).
        expect(["POST", "DELETE"], `${method} ${path}`).toContain(method);
        if (method === "DELETE") expect(path).toBe("/v1/dispatch/assignments");
        expect(names, path).toContain("Idempotency-Key");
        expect(Object.keys(op.responses as Json), path).toContain("409");
      } else {
        expect(names, path).not.toContain("Idempotency-Key");
      }
    }
  });
});

describe("FIN-11 the bank statement limits are those of the domain", () => {
  it("text, account, file name, columns, label and reference", () => {
    const max = (schema: string, name: string) =>
      (schemas[schema]?.properties as Record<string, Json>)[name]?.maxLength;
    expect(max("BankStatementImportRequest", "content")).toBe(BANK_LIMITS.characters);
    expect(max("BankStatementImportRequest", "account")).toBe(BANK_LIMITS.account);
    expect(max("BankStatementImportRequest", "file_name")).toBe(BANK_LIMITS.fileName);
    expect(max("BankLine", "label")).toBe(BANK_LIMITS.label);
    expect(max("BankLine", "reference")).toBe(BANK_LIMITS.reference);
    expect(schemas.BankColumnIndex?.maximum).toBe(BANK_LIMITS.columns - 1);
  });
});

describe("GH-193: every keyed write declares both of its 409 bodies", () => {
  const resolve = (node: Json): Json =>
    typeof node.$ref === "string"
      ? resolve(
          ((node.$ref as string).includes("/responses/")
            ? (components.responses as Json)[refName(node.$ref as string)]
            : schemas[refName(node.$ref as string)]) as Json,
        )
      : node;
  /** The body schemas of the 409 of one operation: the oneOf branches, or the single schema. */
  const bodies409 = (op: Json): Json[] => {
    const response = resolve((op.responses as Json)["409"] as Json);
    const schema = (((response.content as Json)["application/json"] as Json).schema ?? {}) as Json;
    return ((schema.oneOf as Json[] | undefined) ?? [schema]).map(resolve);
  };
  const codeOf = (body: Json): unknown => {
    const allOf = ((body.properties as Json).error as Json).allOf as Json[];
    const pinned = allOf.find((m) => m.properties) as { properties: { code: { const: unknown } } };
    return pinned.properties.code.const;
  };
  /** A small check of a body against a branch: required keys, closed objects, the pinned code. */
  const accepts = (body: Json, sample: Json): boolean => {
    if (Object.keys(sample).join() !== "error") return false;
    const error = sample.error as Json;
    const info = schemas.ErrorInfo as Json;
    const known = Object.keys(info.properties as Json);
    return (
      (body.required as string[]).every((k) => k in sample) &&
      (info.required as string[]).every((k) => k in error) &&
      Object.keys(error).every((k) => known.includes(k)) &&
      error.code === codeOf(body)
    );
  };
  const error = (code: string, fields: Json[]) => ({
    error: { code, message: "m", fields, trace_id: "t" },
  });

  it("answers a STATE_CONFLICT (also request/busy) or a KEY_REUSED body on every x-replay: key operation", () => {
    const keyed = operations.filter((o) => o.op["x-replay"] === "key");
    expect(keyed.length).toBeGreaterThanOrEqual(6);
    const busy = error("STATE_CONFLICT", [{ name: "request", reason: "busy" }]);
    const reused = error("KEY_REUSED", []);
    for (const { path, method, op } of keyed) {
      const bodies = bodies409(op);
      expect(
        bodies.some((b) => accepts(b, busy)),
        `${method} ${path}: 409 request/busy`,
      ).toBe(true);
      expect(
        bodies.some((b) => accepts(b, reused)),
        `${method} ${path}: 409 KEY_REUSED`,
      ).toBe(true);
    }
  });

  it("the check refuses a body whose code the route does not declare", () => {
    const bodies = bodies409(operations.find((o) => o.id === "createOrder")?.op as Json);
    expect(bodies.some((b) => accepts(b, error("NOT_FOUND", [])))).toBe(false);
  });

  it("the shared answer says request/busy means ask again with the same key", () => {
    const text = String(
      ((components.responses as Json).StateConflictOrKeyReused as Json).description,
    );
    expect(text).toMatch(/request/);
    expect(text).toMatch(/busy/);
    expect(text).toMatch(/same key/);
  });
});

describe("GH-25 T60: staff sign-in with a second factor", () => {
  const staff = () => operations.find((o) => o.id === "createStaffSession");
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const required = (name: string) => (schemas[name]?.required ?? []) as string[];

  it("POST /v1/staff/sessions is a public addition with no replay, and answers Me", () => {
    const op = staff();
    expect(op?.method).toBe("POST");
    expect(op?.path).toBe("/v1/staff/sessions");
    expect(op?.op["x-roles"]).toEqual(["public"]);
    expect(op?.op["x-replay"]).toBe("none");
    expect(op?.op["x-cahier"]).toBe("addition");
    const responses = Object.keys(op?.op.responses as Json);
    expect(responses).toEqual(expect.arrayContaining(["201", "400", "401", "429"]));
  });

  it("takes an identifier, a password and a 6-digit code, and nothing else", () => {
    expect(required("StaffSignInRequest")).toEqual(["identifier", "password", "code"]);
    expect(props("StaffSignInRequest").code).toMatchObject({
      type: "string",
      pattern: "^[0-9]{6}$",
    });
  });

  it("POST /v1/sessions says that staff accounts are refused there, and the staff route says a wrong code is the same 401", () => {
    const sessions = operations.find((o) => o.id === "createSession")?.op as Json;
    expect(String(sessions.description)).toMatch(/staff/i);
    expect(String(staff()?.op.description)).toMatch(/same 401/);
  });
});

describe("GH-49 driver routes", () => {
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const required = (name: string) => (schemas[name]?.required ?? []) as string[];
  const op = (id: string) => operations.find((o) => o.id === id);
  const description = (id: string) => String(op(id)?.op.description);
  const schemaRef = (name: string) => `#/components/schemas/${name}`;
  const bodyRef = (id: string): string | undefined =>
    (
      (
        ((op(id)?.op.requestBody as Json | undefined)?.content as Json | undefined)?.[
          "application/json"
        ] as Json | undefined
      )?.schema as Json | undefined
    )?.$ref as string | undefined;
  const answerRef = (id: string, status: string): string | undefined =>
    (
      (
        (
          ((op(id)?.op.responses as Json)[status] as Json | undefined)?.content as Json | undefined
        )?.["application/json"] as Json | undefined
      )?.schema as Json | undefined
    )?.$ref as string | undefined;

  // One row per route of the ticket: [operationId, method, path, roles, replay, origin].
  const ROUTES = [
    ["getDriverDevice", "GET", "/v1/driver/devices/{device_id}", ["public"], "none", "addition"],
    ["createDriverSession", "POST", "/v1/driver/sessions", ["public"], "none", "addition"],
    // BO-11, LIV-01 (#189): a new driver, the registration of their phone and the first launch of the app.
    ["createDriver", "POST", "/v1/drivers", ["logistics", "admin"], "none", "addition"],
    [
      "openDriverPhoneRegistration",
      "POST",
      "/v1/drivers/{id}/phone-registration",
      ["logistics", "admin"],
      "state",
      "addition",
    ],
    [
      "sendDriverRegistrationCode",
      "POST",
      "/v1/driver/registrations/code",
      ["public"],
      "none",
      "addition",
    ],
    ["registerDriverPhone", "POST", "/v1/driver/registrations", ["public"], "none", "addition"],
    ["listDevices", "GET", "/v1/devices", ["driver", "logistics", "admin"], "none", "cahier"],
    [
      "deleteDevice",
      "DELETE",
      "/v1/devices/{id}",
      ["driver", "logistics", "admin"],
      "state",
      "cahier",
    ],
    ["getDriverSession", "GET", "/v1/driver/session", ["driver"], "none", "addition"],
    ["getDriverDuty", "GET", "/v1/driver/duty", ["driver"], "none", "addition"],
    ["setDriverDuty", "PUT", "/v1/driver/duty", ["driver"], "state", "addition"],
    ["listMissions", "GET", "/v1/missions", ["driver"], "none", "cahier"],
    ["changeDriverPin", "PUT", "/v1/driver/pin", ["driver"], "none", "addition"],
    ["acceptMission", "POST", "/v1/missions/{id}/accept", ["driver"], "state", "cahier"],
    ["refuseMission", "POST", "/v1/missions/{id}/refuse", ["driver"], "state", "cahier"],
    ["createMissionEvent", "POST", "/v1/missions/{id}/events", ["driver"], "event", "cahier"],
    ["createMissionPhoto", "POST", "/v1/missions/{id}/photos", ["driver"], "key", "addition"],
    [
      "listParcels",
      "GET",
      "/v1/parcels",
      ["operations", "agent", "logistics", "customer_service", "admin"],
      "none",
      "addition",
    ],
    // BOR5 (R505, T43): the fee of a pickup made impossible by the customer, decided by staff.
    [
      "listFailedPickups",
      "GET",
      "/v1/failed-pickups",
      ["operations", "agent", "logistics", "customer_service", "admin"],
      "none",
      "addition",
    ],
    [
      "decidePickupFee",
      "POST",
      "/v1/failed-pickups/{id}/fee",
      ["operations", "agent", "logistics", "admin"],
      "state",
      "addition",
    ],
    // RA9 (R208): the merchant answers the price of a parcel heavier than declared.
    [
      "answerWeightPrice",
      "POST",
      "/v1/orders/{id}/weight-price",
      ["merchant"],
      "state",
      "addition",
    ],
    [
      "editOrder",
      "PATCH",
      "/v1/orders/{id}",
      ["agent", "operations", "logistics", "admin"],
      "state",
      "addition",
    ],
    [
      "getPhoto",
      "GET",
      "/v1/photos/{id}",
      ["operations", "agent", "logistics", "customer_service", "admin"],
      "none",
      "addition",
    ],
    [
      "listCreditNotes",
      "GET",
      "/v1/credit-notes",
      ["management", "operations", "customer_service", "accountant", "admin"],
      "none",
      "addition",
    ],
    ["uploadPaymentProof", "POST", "/v1/payments/{id}/proof", ["accountant"], "key", "addition"],
    ["getPaymentProof", "GET", "/v1/payments/{id}/proof", ["accountant"], "none", "addition"],
    // FIN-11 (YB2, DR26): the bank statements and their lines.
    ["listBankStatements", "GET", "/v1/bank-statements", ["accountant"], "none", "addition"],
    ["importBankStatement", "POST", "/v1/bank-statements", ["accountant"], "key", "addition"],
    [
      "removeBankStatement",
      "DELETE",
      "/v1/bank-statements/{id}",
      ["accountant"],
      "state",
      "addition",
    ],
    ["listBankLines", "GET", "/v1/bank-lines", ["accountant"], "none", "addition"],
    [
      "listBankLineCandidates",
      "GET",
      "/v1/bank-lines/{id}/candidates",
      ["accountant"],
      "none",
      "addition",
    ],
    ["matchBankLine", "POST", "/v1/bank-lines/{id}/match", ["accountant"], "key", "addition"],
    [
      "setAsideBankLine",
      "POST",
      "/v1/bank-lines/{id}/set-aside",
      ["accountant"],
      "key",
      "addition",
    ],
    ["reopenBankLine", "POST", "/v1/bank-lines/{id}/reopen", ["accountant"], "key", "addition"],
    // GH-413: the attachments of a claim (DR21, EX10).
    [
      "createTicketAttachment",
      "POST",
      "/v1/ticket-attachments",
      ["individual", "merchant", "operations", "agent", "customer_service", "admin"],
      "key",
      "addition",
    ],
    [
      "getTicketAttachment",
      "GET",
      "/v1/tickets/{id}/attachments/{attachment_id}",
      [
        "individual",
        "merchant",
        "management",
        "operations",
        "agent",
        "logistics",
        "customer_service",
        "accountant",
        "admin",
      ],
      "none",
      "addition",
    ],
    // GES-02: the documents library (DR31, A28).
    [
      "listDocuments",
      "GET",
      "/v1/documents",
      [
        "management",
        "operations",
        "agent",
        "logistics",
        "customer_service",
        "accountant",
        "admin",
        "hr",
      ],
      "none",
      "addition",
    ],
    [
      "getDocumentFile",
      "GET",
      "/v1/documents/{source}/{id}/file",
      [
        "management",
        "operations",
        "agent",
        "logistics",
        "customer_service",
        "accountant",
        "admin",
        "hr",
      ],
      "none",
      "addition",
    ],
    [
      "createDocument",
      "POST",
      "/v1/documents",
      ["agent", "logistics", "customer_service", "accountant", "admin", "hr"],
      "key",
      "addition",
    ],
    [
      "removeDocument",
      "DELETE",
      "/v1/documents/{id}",
      ["agent", "logistics", "customer_service", "accountant", "admin", "hr"],
      "state",
      "addition",
    ],
    [
      "listDocumentLinks",
      "GET",
      "/v1/document-links",
      ["agent", "logistics", "customer_service", "accountant", "admin", "hr"],
      "none",
      "addition",
    ],
    // GH-62: the driver applications (BO-11, FE-05, DR19).
    [
      "startDriverApplication",
      "POST",
      "/v1/driver-application-uploads",
      ["public"],
      "none",
      "addition",
    ],
    [
      "addDriverApplicationDocument",
      "POST",
      "/v1/driver-application-uploads/documents",
      ["public"],
      "none",
      "addition",
    ],
    ["createDriverApplication", "POST", "/v1/driver-applications", ["public"], "state", "addition"],
    [
      "listDriverApplications",
      "GET",
      "/v1/driver-applications",
      ["management", "operations", "logistics", "admin"],
      "none",
      "addition",
    ],
    [
      "getDriverApplication",
      "GET",
      "/v1/driver-applications/{id}",
      ["management", "operations", "logistics", "admin"],
      "none",
      "addition",
    ],
    [
      "getDriverApplicationDocument",
      "GET",
      "/v1/driver-applications/{id}/documents/{kind}",
      ["management", "operations", "logistics", "admin"],
      "none",
      "addition",
    ],
    [
      "acceptDriverApplication",
      "POST",
      "/v1/driver-applications/{id}/accept",
      ["logistics", "admin"],
      "state",
      "addition",
    ],
    [
      "refuseDriverApplication",
      "POST",
      "/v1/driver-applications/{id}/refuse",
      ["logistics", "admin"],
      "state",
      "addition",
    ],
    // INV4 (R606, R607): the hand-back that ends a return, and the traced refund.
    [
      "handBackParcel",
      "POST",
      "/v1/parcels/{id}/hand-back",
      ["operations", "agent", "logistics", "admin"],
      "state",
      "addition",
    ],
    // RA2 (LIV-07, R401, T15): the agent validates the delivery by phone.
    [
      "requestAgentValidation",
      "POST",
      "/v1/parcels/{id}/validation-requests",
      ["driver"],
      "state",
      "addition",
    ],
    [
      "validateDelivery",
      "POST",
      "/v1/parcels/{id}/delivery-validation",
      ["agent", "operations", "admin"],
      "state",
      "addition",
    ],
    ["createRefund", "POST", "/v1/refunds", ["accountant"], "key", "addition"],
    // ZA1 (R606, R608, DR26): the refunds of one invoice, read by the accountant on A20.
    ["listInvoiceRefunds", "GET", "/v1/invoices/{id}/refunds", ["accountant"], "none", "addition"],
    // INV6 (FIN-09): the accountant export, one CSV per kind and period.
    ["exportAccounting", "GET", "/v1/accounting-export", ["accountant"], "none", "addition"],
    // XA9 (GES-05, DR02): the journals and the general ledger of A24.
    [
      "getAccountingJournal",
      "GET",
      "/v1/accounting-journal",
      ["management", "operations", "accountant", "admin"],
      "none",
      "addition",
    ],
    [
      "getAccountingLedger",
      "GET",
      "/v1/accounting-ledger",
      ["management", "operations", "accountant", "admin"],
      "none",
      "addition",
    ],
    // XA10 (GES-05, DR02): the trial balance and the month closing of A24.
    [
      "getAccountingBalance",
      "GET",
      "/v1/accounting-balance",
      ["management", "operations", "accountant", "admin"],
      "none",
      "addition",
    ],
    [
      "listAccountingMonths",
      "GET",
      "/v1/accounting-months",
      ["management", "operations", "accountant", "admin"],
      "none",
      "addition",
    ],
    [
      "closeAccountingMonth",
      "POST",
      "/v1/accounting-months/{month}/close",
      ["accountant"],
      "state",
      "addition",
    ],
    [
      "reopenAccountingMonth",
      "POST",
      "/v1/accounting-months/{month}/reopen",
      ["management"],
      "state",
      "addition",
    ],
    // BOR9 (BO-17, DR32): the orders report of A29.
    [
      "getOrdersReport",
      "GET",
      "/v1/reports/orders",
      ["management", "operations", "agent", "logistics", "customer_service", "accountant", "admin"],
      "none",
      "addition",
    ],
    // XB3 (BO-17, DR32): the drivers and delays reports of A29.
    [
      "getDriversReport",
      "GET",
      "/v1/reports/drivers",
      ["management", "operations", "agent", "logistics", "customer_service", "accountant", "admin"],
      "none",
      "addition",
    ],
    [
      "getDelaysReport",
      "GET",
      "/v1/reports/delays",
      ["management", "operations", "agent", "logistics", "customer_service", "accountant", "admin"],
      "none",
      "addition",
    ],
    [
      "getResultsReport",
      "GET",
      "/v1/reports/results",
      ["management", "operations", "agent", "logistics", "customer_service", "accountant", "admin"],
      "none",
      "addition",
    ],
    // XB4 (BO-17, DR32): the customers and satisfaction reports, and the report on screen as a PDF (the G roles).
    [
      "getCustomersReport",
      "GET",
      "/v1/reports/customers",
      ["management", "operations", "agent", "logistics", "customer_service", "accountant", "admin"],
      "none",
      "addition",
    ],
    [
      "getSatisfactionReport",
      "GET",
      "/v1/reports/satisfaction",
      ["management", "operations", "agent", "logistics", "customer_service", "accountant", "admin"],
      "none",
      "addition",
    ],
    [
      "createReportPdf",
      "POST",
      "/v1/reports/pdf",
      ["management", "operations", "accountant", "admin"],
      "none",
      "addition",
    ],
    // BOR10 (GES-04, DR02): the basic indicators of A30.
    [
      "getIndicators",
      "GET",
      "/v1/indicators",
      ["management", "operations", "accountant", "admin"],
      "none",
      "addition",
    ],
    // BO-01 (DR02): the money of the dashboard, its own read.
    [
      "getDashboardMoney",
      "GET",
      "/v1/dashboard/money",
      ["management", "operations", "accountant", "admin"],
      "none",
      "addition",
    ],
    // QB1 (GES-08, DR02): the same month by zone and by offer.
    [
      "getIndicatorsBreakdown",
      "GET",
      "/v1/indicators/breakdown",
      ["management", "operations", "accountant", "admin"],
      "none",
      "addition",
    ],
    // RA17 (DR02, not DR25: company figures): the tiles of A19.
    [
      "getInvoiceTotals",
      "GET",
      "/v1/invoice-totals",
      ["management", "operations", "accountant", "admin"],
      "none",
      "addition",
    ],
    // RB1 (R706, T46): the weekly control of management.
    ["getWeeklyControl", "GET", "/v1/weekly-controls/{week}", ["management"], "none", "addition"],
    [
      "checkWeeklyControl",
      "POST",
      "/v1/weekly-controls/{week}/check",
      ["management"],
      "state",
      "addition",
    ],
    // INV7 (ESP-05): the invoice, receipt and credit-note PDFs.
    [
      "getInvoicePdf",
      "GET",
      "/v1/invoices/{id}/pdf",
      [
        "individual",
        "merchant",
        "management",
        "operations",
        "customer_service",
        "accountant",
        "admin",
      ],
      "none",
      "addition",
    ],
    [
      "getInvoiceReceipt",
      "GET",
      "/v1/invoices/{id}/receipt",
      ["individual", "merchant", "accountant"],
      "none",
      "addition",
    ],
    [
      "getCreditNotePdf",
      "GET",
      "/v1/credit-notes/{id}/pdf",
      [
        "individual",
        "merchant",
        "management",
        "operations",
        "customer_service",
        "accountant",
        "admin",
      ],
      "none",
      "addition",
    ],
    // MER8 (PRO-06): the parcel labels, for the merchant's own orders; BO-08: depot staff (the DR10 roles) for any order.
    [
      "getParcelLabels",
      "GET",
      "/v1/parcel-labels",
      ["merchant", "operations", "agent", "logistics", "admin"],
      "none",
      "addition",
    ],
    // CLX1 (CMD-06): the order slip, for whoever may read the order.
    [
      "getOrderSlip",
      "GET",
      "/v1/orders/{id}/slip",
      ["individual", "merchant", "agent", "operations", "admin", "logistics", "customer_service"],
      "none",
      "addition",
    ],
    // CLX2 (SUI-05): the proof of delivery, for the sender only.
    [
      "getOrderProofs",
      "GET",
      "/v1/orders/{id}/proofs",
      ["individual", "merchant"],
      "none",
      "addition",
    ],
    [
      "getProofImage",
      "GET",
      "/v1/proofs/{id}/image",
      ["individual", "merchant"],
      "none",
      "addition",
    ],
  ] as const;

  it("CMD-06: the order slip is a PDF with the roles of reading the order", () => {
    const slip = op("getOrderSlip")!.op;
    expect(slip["x-roles"]).toEqual(op("getOrder")!.op["x-roles"]);
    const responses = slip.responses as Record<string, Json>;
    expect(Object.keys((responses["200"] as Json).content as Json)).toEqual(["application/pdf"]);
    expect(Object.keys(responses)).toContain("404");
  });

  it("SUI-05: the proof the sender reads holds no code, position, driver or validator, and its images are jpeg or png", () => {
    expect(Object.keys(schemas.OrderProof!.properties as Json).sort()).toEqual([
      "captured_at",
      "code_verified",
      "images",
      "parcel_id",
    ]);
    expect(Object.keys(schemas.OrderProofImage!.properties as Json).sort()).toEqual(["id", "kind"]);
    const responses = op("getProofImage")!.op.responses as Record<string, Json>;
    expect((responses["200"] as Json).headers).toMatchObject({
      "Cache-Control": { schema: { const: "private, no-store" } },
    });
    expect(Object.keys((responses["200"] as Json).content as Json)).toEqual([
      "image/jpeg",
      "image/png",
    ]);
    for (const id of ["getOrderProofs", "getProofImage"])
      expect(Object.keys(op(id)!.op.responses as Json)).toContain("404");
  });

  it("PRO-06: the labels take 1 to 50 different orders, answer a PDF, and name their refusal", () => {
    const labels = op("getParcelLabels")!.op;
    const orders = (labels.parameters as Json[]).find((p) => p.name === "order_id")!;
    expect(orders).toMatchObject({ required: true, explode: true });
    expect(orders.schema).toMatchObject({ minItems: 1, maxItems: 50, uniqueItems: true });
    const responses = labels.responses as Record<string, Json>;
    expect(Object.keys((responses["200"] as Json).content as Json)).toEqual(["application/pdf"]);
    expect(Object.keys(responses)).toEqual(expect.arrayContaining(["404", "409"]));
    expect(String(labels.description)).toContain("noParcelToLabel");
    const one = (labels.parameters as Json[]).find((p) => p.name === "parcel_id")!;
    expect(one.required).toBeFalsy();
    expect(one.in).toBe("query");
  });

  it("PRO-06: the label format is A6 unless thermal is asked", () => {
    const labels = op("getParcelLabels")!.op;
    const format = (labels.parameters as Json[]).find((p) => p.name === "format")!;
    expect(format.required).toBeFalsy();
    expect(format.schema).toEqual({ type: "string", enum: ["a6", "thermal"], default: "a6" });
  });

  it.each(ROUTES)(
    "%s: %s %s has its roles, replay and cahier mark",
    (id, method, path, roles, replay, origin) => {
      const found = op(id);
      expect(found, `${id} exists`).toBeDefined();
      expect(found?.method).toBe(method);
      expect(found?.path).toBe(path);
      expect(found?.op["x-roles"]).toEqual(roles);
      expect(found?.op["x-replay"]).toBe(replay);
      expect(found?.op["x-cahier"]).toBe(origin);
      // A public route has no security (also checked for every route above); a driver route takes the cookie or the bearer.
      // A private customer's route is checked by the rule above (APP-01).
      if (roles[0] === "public") expect(found?.op.security).toEqual([]);
      else if (takesCustomerBearer([...roles], path)) return;
      else if ((roles as readonly string[]).includes("driver"))
        expect(found?.op.security).toEqual([{ sessionCookie: [] }, { driverBearer: [] }]);
      else expect(found?.op.security).toBeUndefined();
    },
  );

  it("the `cahier` routes match their table rows, read from the table with the driver role mapped", () => {
    const rows = cahierRows();
    for (const [, method, path, roles, replay, origin] of ROUTES) {
      const key = `${method} ${normalizePath(path)}`;
      if (origin !== "cahier") {
        expect(rows.has(key), `${key} is not in the table`).toBe(false);
        continue;
      }
      const row = rows.get(key);
      expect(row, `${key} is in the table`).toBeDefined();
      const allowed = [...(row?.roles ?? []), ...(method === "GET" ? (row?.readRoles ?? []) : [])];
      expect(
        allowed.filter((r) => r.startsWith("?")),
        `${key} role names`,
      ).toEqual([]);
      expect([...roles].sort(), `${key} roles`).toEqual([...new Set(allowed)].sort());
      expect(replay, `${key} replay`).toBe(method === "GET" ? "none" : row?.replay);
    }
    // The positions row ("Driver on duty") maps to the driver role too, although positions are not in the contract yet.
    const positions = [...rows].find(([key]) => key.includes("/v1/positions"));
    expect(positions?.[1].roles).toEqual(["driver"]);
  });

  it("the public routes are limited by attempts (429 with Retry-After); 403 only for the cookie sign-in's Origin rule", () => {
    for (const id of ["getDriverDevice", "createDriverSession"]) {
      const responses = op(id)?.op.responses as Record<string, Json>;
      expect(Object.keys(responses), id).toEqual(expect.arrayContaining(["404", "429"]));
      // GH-205 (supervisor, 13 Dec): the cookie sign-in is a session opener, so a missing or foreign Origin is 403 (login CSRF,
      // #192). The device hint stays without 403.
      if (id === "getDriverDevice") expect(Object.keys(responses), id).not.toContain("403");
      else
        expect(String((op(id)?.op as Json).description), id).toMatch(
          /allowed `Origin`.*403 ACCESS_DENIED/s,
        );
      const raw = responses["429"] as Json;
      const full = raw.$ref
        ? ((components.responses as Record<string, Json>)[refName(raw.$ref as string)] as Json)
        : raw;
      const retry = (full.headers as Json | undefined)?.["Retry-After"];
      expect(retry, `${id} Retry-After`).toBeDefined();
    }
  });

  it("GET /v1/driver/devices/{device_id}: the same 404 for unknown and revoked, and enrolment is its own public route (#189)", () => {
    expect(description("getDriverDevice")).toMatch(
      /unknown device and a revoked one give the same\s+404/,
    );
    expect(description("getDriverDevice")).toContain("registerDriverPhone");
    expect(required("DriverDeviceHint")).toEqual(["first_name", "locked_until"]);
  });

  it("POST /v1/driver/sessions: body device_id + digits-only PIN, 201 answers DriverSignedIn, 401 for a wrong PIN, lock on the server", () => {
    expect(bodyRef("createDriverSession")).toBe(schemaRef("DriverSignInRequest"));
    expect(required("DriverSignInRequest")).toEqual(["device_id", "pin"]);
    expect(props("DriverSignInRequest").pin).toMatchObject({ type: "string", pattern: "^[0-9]+$" });
    expect(JSON.stringify(props("DriverSignInRequest").pin)).toContain("G-31");
    expect(answerRef("createDriverSession", "201")).toBe(schemaRef("DriverSignedIn"));
    expect(required("DriverMe")).toEqual([
      "driver_id",
      "first_name",
      "on_duty",
      "manager_phone",
      "pin_changed_at",
    ]);
    const text = description("createDriverSession");
    expect(text).toContain("invalidCredentials");
    expect(text).toMatch(/never by the phone/);
    expect(text).toContain("Retry-After");
    expect(Object.keys(op("createDriverSession")?.op.responses as Json)).toEqual(
      expect.arrayContaining(["201", "400", "401", "404", "429", "500"]),
    );
  });

  it("LIV-01 #189: the first launch takes the phone, then the code, the device, the PIN and the platform", () => {
    expect(bodyRef("sendDriverRegistrationCode")).toBe(schemaRef("DriverRegistrationCodeRequest"));
    expect(bodyRef("registerDriverPhone")).toBe(schemaRef("DriverRegistrationRequest"));
    expect(required("DriverRegistrationRequest")).toEqual([
      "phone",
      "code",
      "device_id",
      "pin",
      "platform",
    ]);
    expect(answerRef("registerDriverPhone", "201")).toBe(schemaRef("DriverDeviceHint"));
    const codes = schemas.PhoneCheckPurpose?.enum as string[];
    expect(codes).not.toContain("driverRegistration");
    const text = description("registerDriverPhone");
    for (const word of ["deviceTaken", "noCode", "attempts_left", "10 wrong codes"])
      expect(text).toContain(word);
  });

  it("BO-11 #189: a driver is created with a name and a phone, a registration opened with a phone; the refusals are named", () => {
    expect(bodyRef("createDriver")).toBe(schemaRef("DriverCreate"));
    expect(required("DriverCreate")).toEqual(["name", "phone"]);
    expect(required("DriverPhoneRegistrationRequest")).toEqual(["phone"]);
    expect(answerRef("createDriver", "201")).toBe(schemaRef("DriverListItem"));
    expect(answerRef("openDriverPhoneRegistration", "200")).toBe(schemaRef("DriverListItem"));
    expect(description("createDriver")).toContain("phoneTaken");
    expect(description("openDriverPhoneRegistration")).toContain("activePhone");
    expect(required("DriverListItem")).toContain("phone_registration_until");
  });

  it("ZB3 BO-11 DR19 R702: the end of a driver: Logistique and Admin, replay by state, the refusals are named", () => {
    for (const id of [
      "updateDriver",
      "closeDriverAccess",
      "reopenDriverAccess",
      "cancelDriverPhoneRegistration",
    ]) {
      expect((op(id)!.op["x-roles"] as string[]).slice().sort(), id).toEqual([
        "admin",
        "logistics",
      ]);
      expect(op(id)!.op["x-replay"], id).toBe("state");
      expect(answerRef(id, "200"), id).toBe(schemaRef("DriverListItem"));
    }
    for (const word of ["openMission", "parcelsHeld", "openCashSession", "R105"])
      expect(description("closeDriverAccess")).toContain(word);
    expect(required("DriverListItem")).toContain("access_closed_at");
  });

  it("WA5 BO-11 DR19: a driver who disappeared is closed by Logistique or Admin, with a reason, replayed by state", () => {
    expect((op("closeUnreachableDriver")!.op["x-roles"] as string[]).slice().sort()).toEqual([
      "admin",
      "logistics",
    ]);
    expect(op("closeUnreachableDriver")!.op["x-replay"]).toBe("state");
    expect(answerRef("closeUnreachableDriver", "200")).toBe(schemaRef("DriverListItem"));
    expect(required("DriverCloseUnreachable")).toEqual(["reason"]);
    for (const word of ["to_recover", "declared_by", "workChanged"])
      expect(description("closeUnreachableDriver")).toContain(word);
    const schema = schemas.DriverCloseUnreachable as unknown as Record<string, unknown>;
    expect(schema.additionalProperties).toBe(false);
  });

  it("POST /v1/sessions points to the driver sign-in instead of saying it does not exist", () => {
    const text = description("createSession");
    expect(text).toContain("POST /v1/driver/sessions");
    expect(text).not.toMatch(/does not exist\s+yet/);
  });

  it("a Device has id, driver_id, label, enrolled_at, last_seen_at, with label and last_seen_at nullable; removing twice answers 204 both times", () => {
    expect(required("Device")).toEqual(["id", "driver_id", "label", "enrolled_at", "last_seen_at"]);
    expect(JSON.stringify(props("Device").label)).toContain('"null"');
    expect(JSON.stringify(props("Device").last_seen_at)).toContain('"null"');
    expect(Object.keys(props("Device"))).not.toContain("pin");
    expect(answerRef("listDevices", "200")).toBe(schemaRef("DeviceList"));
    const del = op("deleteDevice");
    expect(Object.keys(del?.op.responses as Json)).toEqual(expect.arrayContaining(["204", "404"]));
    expect(description("deleteDevice")).toMatch(/already\s+removed answers 204 again/);
  });

  it("duty: GET and PUT share DutyState, PUT takes on_duty, replays by state and lists activeMission", () => {
    expect(answerRef("getDriverDuty", "200")).toBe(schemaRef("DutyState"));
    expect(answerRef("setDriverDuty", "200")).toBe(schemaRef("DutyState"));
    expect(bodyRef("setDriverDuty")).toBe(schemaRef("DutyChange"));
    expect(required("DutyChange")).toEqual(["on_duty"]);
    expect(required("DutyState")).toEqual(["on_duty", "since"]);
    expect(JSON.stringify(props("DutyState").since)).toContain('"null"');
    expect(Object.keys(op("setDriverDuty")?.op.responses as Json)).toContain("409");
    expect(description("setDriverDuty")).toContain("activeMission");
    expect(description("setDriverDuty")).toMatch(/contract choice to confirm/);
  });

  it("GET /v1/missions repeats `status` over the mission states, pages like the orders, and answers server_time", () => {
    const params = parametersOf(op("listMissions")?.op as Json);
    expect(params.map((p) => p.name)).toEqual(["status", "cursor", "limit"]);
    const status = params[0] as Json;
    expect(status).toMatchObject({ in: "query", explode: true });
    // Only the three live states can be asked for (S3), not the whole MissionStatus.
    expect((status.schema as Json).items).toMatchObject({
      enum: ["proposed", "accepted", "arrived"],
    });
    expect(answerRef("listMissions", "200")).toBe(schemaRef("MissionList"));
    expect(required("MissionList")).toEqual(expect.arrayContaining(["items", "server_time"]));
    expect(props("MissionList").server_time).toMatchObject({ $ref: schemaRef("UtcTimestamp") });
    expect(props("MissionList").items).toMatchObject({
      type: "array",
      items: { $ref: schemaRef("Mission") },
    });
  });

  it("MissionStatus is the thread of regles.md and MissionKind is pickup or delivery", () => {
    expect(schemas.MissionStatus?.enum).toEqual([
      "proposed",
      "accepted",
      "refused",
      "expired",
      "arrived",
      "finished",
    ]);
    expect(schemas.MissionKind?.enum).toEqual(["pickup", "delivery"]);
  });

  it("a Mission carries every field of the ticket, reuses the shared enums and has no phone and no earnings", () => {
    const fields = [
      "id",
      "order_id",
      "tracking_number",
      "kind",
      "status",
      "offered_at",
      "expires_at",
      "arrived_at",
      "finished_at",
      "service",
      "pickup",
      "delivery",
      "parcels",
      "cash_to_collect_millimes",
      "proof_level",
      "can_call",
    ];
    expect(required("Mission")).toEqual(fields);
    // RA14 (R304): `delivery_offered` is only in the answer to a `pickedUp` event, so it is not required
    // BO-15 (XA7): `round` only when the mission is in a round
    expect(Object.keys(props("Mission"))).toEqual([...fields, "round", "delivery_offered"]);
    expect(props("Mission").delivery_offered).toMatchObject({ type: "boolean" });
    const mission = props("Mission");
    expect(mission.kind).toMatchObject({ $ref: schemaRef("MissionKind") });
    expect(mission.status).toMatchObject({ $ref: schemaRef("MissionStatus") });
    expect(mission.service).toMatchObject({ $ref: schemaRef("ServiceCode") });
    expect(mission.proof_level).toMatchObject({ $ref: schemaRef("ProofLevel") });
    expect(mission.tracking_number).toMatchObject({ $ref: schemaRef("TrackingNumber") });
    for (const key of ["expires_at", "arrived_at", "finished_at", "cash_to_collect_millimes"])
      expect(JSON.stringify(mission[key]), key).toContain('"null"');
    expect(JSON.stringify(mission.cash_to_collect_millimes)).toContain(schemaRef("Money"));
    const everything = JSON.stringify(
      ["Mission", "MissionStop", "MissionParcels"].map((name) => Object.keys(props(name))),
    );
    expect(everything).not.toMatch(/phone|earning|gain|fee/i);
  });

  it("a MissionStop has the place, the zone, the pin and the window; a MissionParcels has count, size and weight", () => {
    expect(required("MissionStop")).toEqual([
      "name",
      "street",
      "zone_id",
      "zone_name",
      "note",
      "latitude",
      "longitude",
      "window",
    ]);
    const stop = props("MissionStop");
    for (const key of ["note", "latitude", "longitude", "window"])
      expect(JSON.stringify(stop[key]), key).toContain('"null"');
    expect(JSON.stringify(stop.window)).toContain(schemaRef("TimeWindow"));
    expect(stop.zone_id).toMatchObject({ $ref: schemaRef("ResourceId") });
    expect(required("MissionParcels")).toEqual(["count", "size", "weight_grams"]);
    expect(props("MissionParcels").size).toMatchObject({ $ref: schemaRef("ParcelTypeCode") });
  });

  it("a Mission carries both legs, pickup and delivery, with the MissionStop shape, and `kind` says which one it is", () => {
    for (const leg of ["pickup", "delivery"])
      expect(props("Mission")[leg], leg).toMatchObject({ $ref: schemaRef("MissionStop") });
    expect(Object.keys(props("Mission"))).not.toContain("stop");
    expect(JSON.stringify(props("Mission").pickup)).toMatch(/`kind` says which leg/);
  });

  it("cash_to_collect_millimes is Money or null (and so is covered by the Money convention test)", () => {
    expect(Object.keys(props("Mission"))).not.toContain("cash_to_collect");
    expect(JSON.stringify(props("Mission").cash_to_collect_millimes)).toContain(schemaRef("Money"));
    expect(JSON.stringify(props("Mission").cash_to_collect_millimes)).toContain('"null"');
  });

  it("#186 decisions: expires_at null means no delay, the cash leg follows the payment, the strongest proof level", () => {
    const mission = props("Mission");
    expect(JSON.stringify(mission.expires_at)).toMatch(/does not expire/);
    expect(JSON.stringify(mission.expires_at)).toContain("G-32");
    expect(JSON.stringify(mission.cash_to_collect_millimes)).toMatch(/cashPickup[^"]*pickup leg/);
    expect(JSON.stringify(mission.cash_to_collect_millimes)).toMatch(
      /cashDelivery[^"]*delivery leg/,
    );
    expect(JSON.stringify(mission.proof_level)).toContain("strongest");
    // GH-205 DA3: the COD joins the delivery leg, the parcels that are not canceled only, and nothing says it is "not added yet"
    expect(JSON.stringify(mission.cash_to_collect_millimes)).toMatch(/not `canceled`/);
    expect(JSON.stringify(mission.cash_to_collect_millimes)).not.toMatch(/not added yet/);
    for (const id of ["acceptMission", "refuseMission"])
      expect(description(id), id).toContain(
        "`expires_at` is set and the server's time is after it",
      );
  });

  it("#186 decisions: the driver bearer is accepted on the driver routes, devices, sign-out and the driver side of cash sessions only", () => {
    const bearer = operations
      .filter((o) => JSON.stringify(o.op.security ?? []).includes("driverBearer"))
      .map((o) => o.id)
      .sort();
    expect(bearer).toEqual(
      [
        "acceptMission",
        "changeDriverPin", // AL20 (ZC11)
        "confirmCashCount",
        "createMissionEvent",
        "createMissionPhoto",
        "createParcelProof",
        "createPositions",
        "declareCashHandover",
        "enterMissionCash",
        "deleteDevice",
        "deleteSession",
        "getCashSession",
        "getDriverDuty",
        "getDriverHistory",
        "getDriverHistoryDay",
        "getDriverOwnVehicle",
        "getDriverPlanning",
        "getDriverSession",
        "getMissionChat", // ESP-07 (XC4), as the two below
        "readMissionChat",
        "sendMissionChatMessage",
        "createMissionCall", // SUI-08
        "listCashSessions",
        "listDevices",
        "listMissions",
        "refuseMission",
        "requestAgentValidation",
        "setDriverDuty",
        "setDriverUnavailableDays",
      ].sort(),
    );
    expect(op("getMe")?.op.security).not.toContainEqual({ driverBearer: [] });
  });

  it("APP-01: the customer bearer is on every operation of a private customer (but web push), and nowhere else", () => {
    const listed = operations.filter((o) =>
      JSON.stringify(o.op.security ?? []).includes("customerBearer"),
    );
    const byRule = operations.filter((o) =>
      takesCustomerBearer(o.op["x-roles"] as string[], o.path),
    );
    expect(listed.map((o) => o.id).sort()).toEqual(byRule.map((o) => o.id).sort());
    expect(listed.map((o) => o.id)).toEqual(
      expect.arrayContaining(["getMe", "createOrder", "listOrders", "deleteSession"]),
    );
    expect(op("deleteSession")?.op.security).toEqual([
      { sessionCookie: [] },
      { driverBearer: [] },
      { customerBearer: [] },
    ]);
    const scheme = (components.securitySchemes as Json).customerBearer as Json;
    expect(scheme).toMatchObject({ type: "http", scheme: "bearer" });
    for (const word of [
      /never a JWT/,
      /createAppSession/,
      /`individual`/,
      /Keystore/,
      /only the operations that list it/,
    ])
      expect(String(scheme.description)).toMatch(word);
  });

  it("APP-01: POST /v1/app/sessions is public, sets no cookie and answers the token and Me", () => {
    const found = op("createAppSession");
    expect(`${found?.method} ${found?.path}`).toBe("POST /v1/app/sessions");
    expect(found?.op["x-roles"]).toEqual(["public"]);
    expect(found?.op["x-replay"]).toBe("none");
    expect(found?.op["x-cahier"]).toBe("addition");
    expect(found?.op.security).toEqual([]);
    expect(found?.op["x-opens-session"]).toBeUndefined();
    expect(required("AppSignInRequest")).toEqual([
      "phone",
      "phone_check_id",
      "locale",
      "terms_accepted",
    ]);
    expect(props("AppSignInRequest").terms_accepted).toMatchObject({ const: true });
    expect(schemas.AppSignInRequest?.additionalProperties).toBe(false);
    expect(required("AppSignedIn")).toEqual(["session_token", "me"]);
    expect(Object.keys(found?.op.responses as Json).sort()).toEqual([
      "201",
      "400",
      "403",
      "422",
      "429",
      "500",
    ]);
    expect(schemas.PhoneCheckPurpose?.enum).toContain("appSignIn");
  });

  it("AL20 the PIN change: a wrong PIN never ends the session, the count is the sign-in's, no key and no replay", () => {
    expect(required("DriverPinChange")).toEqual(["current_pin", "new_pin"]);
    expect(Object.keys(op("changeDriverPin")?.op.responses as Json)).toEqual(
      expect.arrayContaining(["204", "409", "422", "429"]),
    );
    const said = description("changeDriverPin");
    expect(said).toMatch(/`current_pin`, reason `wrong`, never 401/);
    expect(said).toMatch(/in one count/);
    expect(said).toMatch(/ends every other session/);
  });

  it("#186 decisions: Android signs in for a bearer, the iPhone PWA keeps the cookie, both one Redis session", () => {
    const signIn = props("DriverSignInRequest");
    expect(signIn.transport).toMatchObject({
      type: "string",
      enum: ["cookie", "bearer"],
      default: "cookie",
    });
    expect(required("DriverSignInRequest")).not.toContain("transport");
    expect(required("DriverSignedIn")).toEqual([
      "driver_id",
      "first_name",
      "on_duty",
      "manager_phone",
      "pin_changed_at",
      "session_token",
    ]);
    // Ala's review: DriverSignedIn is DriverMe plus session_token, field for field, so the two cannot drift.
    const signedIn = Object.entries(props("DriverSignedIn")).filter(
      ([key]) => key !== "session_token",
    );
    expect(Object.fromEntries(signedIn)).toEqual(props("DriverMe"));
    expect(required("DriverSignedIn")).toEqual([...required("DriverMe"), "session_token"]);
    expect(props("DriverSignedIn").session_token).toMatchObject({ type: ["string", "null"] });
    const scheme = components.securitySchemes as Json;
    expect(scheme.driverBearer).toMatchObject({ type: "http", scheme: "bearer" });
    const text = JSON.stringify(scheme.driverBearer);
    expect(text).toMatch(/never a JWT/);
    expect(text).toMatch(/Keystore/);
    expect(text).toMatch(/SameSite=Strict/);
    expect(description("createDriverSession")).toMatch(/transport: bearer/);
    expect(description("createDriverSession")).not.toMatch(/open for the API owner/);
  });

  it("GET /v1/driver/session answers DriverMe, 401 without a session, and sign-out stays open to drivers", () => {
    expect(answerRef("getDriverSession", "200")).toBe(schemaRef("DriverMe"));
    expect(Object.keys(op("getDriverSession")?.op.responses as Json)).toEqual(
      expect.arrayContaining(["200", "401", "500"]),
    );
    expect(op("deleteSession")?.op["x-roles"]).toContain("driver");
  });

  it("a wrong PIN does not send the attempts left, and refusing is allowed off duty", () => {
    expect(description("createDriverSession")).toMatch(/number of attempts left is not sent/);
    expect(description("refuseMission")).toMatch(/allowed while the driver is off duty/);
  });

  it("B1: no route returns the phone's device_id, and Device.id is described as server-made", () => {
    // Every property name reachable from the success answers, following $ref.
    const reach = (node: unknown, seen = new Set<string>()): string[] => {
      if (Array.isArray(node)) return node.flatMap((n) => reach(n, seen));
      if (!node || typeof node !== "object") return [];
      const o = node as Json;
      if (typeof o.$ref === "string") {
        if (seen.has(o.$ref)) return [];
        seen.add(o.$ref);
        return reach(schemas[refName(o.$ref)], seen);
      }
      return [
        ...Object.keys((o.properties as Json | undefined) ?? {}),
        ...Object.values(o).flatMap((v) => reach(v, seen)),
      ];
    };
    let walked = 0;
    for (const { method, path, op: o } of operations) {
      for (const [status, r] of Object.entries(o.responses as Record<string, Json>)) {
        if (Number(status) >= 400) continue;
        walked += 1;
        expect(reach(r.content), `${method} ${path} ${status}`).not.toContain("device_id");
      }
    }
    expect(walked).toBeGreaterThan(20);
    expect(reach({ $ref: schemaRef("Device") })).toEqual(
      expect.arrayContaining(["id", "driver_id"]),
    );
    expect(JSON.stringify(props("Device").id)).toMatch(/made by the server/);
    expect(JSON.stringify(props("Device").id)).toMatch(/never the phone's `device_id`/);
    expect(JSON.stringify(props("DriverSignInRequest").device_id)).toMatch(
      /server keeps only a hash/,
    );
    expect(JSON.stringify(components.parameters)).toMatch(/random \(v4\) UUID/);
  });

  it("B1: sign-in is limited per driver, per device and per IP", () => {
    expect(description("createDriverSession")).toMatch(/per driver .*per device and\s+per IP/s);
  });

  it("B2: removing a device ends its sessions, and the routes say every driver route then answers 401", () => {
    for (const id of ["deleteDevice", "getDriverSession", "createDriverSession"])
      expect(description(id), id).toMatch(/ends every session|ends it/);
    expect(description("deleteDevice")).toMatch(
      /GET \/v1\/driver\/session` included, then\s+answers 401/,
    );
  });

  it("B4: arrived_at is the event's occurred_at within bounds, else 400 on occurred_at; an old one is valid offline", () => {
    const text = description("createMissionEvent");
    expect(text).toMatch(/`arrived_at` is the event's `occurred_at`/);
    expect(text).toMatch(/400 VALIDATION_FAILED on `occurred_at`/);
    expect(text).toMatch(/offline, LIV-10/);
    expect(JSON.stringify(props("Mission").arrived_at)).toMatch(
      /`occurred_at` of the `arrived` event/,
    );
    expect(Object.keys(op("createMissionEvent")?.op.responses as Json)).toContain("400");
  });

  it("B3 (c) and S6: a refused first try records nothing, and the position is for D6", () => {
    const text = description("createMissionEvent");
    expect(text).toMatch(/records nothing: the same `event_id` can be sent again/);
    expect(text).toMatch(/`position`/);
    expect(text).not.toMatch(/D6/);
  });

  it("S1: every driver route answers with the Date header, said in the conventions and on the list", () => {
    expect(String((spec.info as Json).description)).toMatch(
      /Every driver route answers with the standard `Date` header/,
    );
    expect(description("listMissions")).toMatch(/`Date` header/);
  });

  it("S2: the driver session text covers hashing, a new session id, the lifetime and the transport rule", () => {
    const text = description("createDriverSession");
    for (const part of [
      /Argon2id/,
      /never logged/,
      /new session id/,
      /lifetime is a server\s+setting/,
      /SameSite=Strict/,
      /transport: bearer/,
    ])
      expect(text).toMatch(part);
  });

  it("S3: the list holds live missions only, and the delivery name is nullable", () => {
    expect(description("listMissions")).toMatch(
      /No\s+refused, expired or finished mission is listed/,
    );
    expect(JSON.stringify(props("MissionStop").name)).toContain('"null"');
    expect(JSON.stringify(props("MissionStop").name)).toMatch(/from\s+`accepted` on/);
  });

  it("S4: a mission in status expired answers `expired` on accept and refuse", () => {
    for (const id of ["acceptMission", "refuseMission"])
      expect(description(id), id).toMatch(
        /status `expired`, or `expires_at` is set and the server's time is after it/,
      );
  });

  it("S5: the device lookup answers locked_until, nullable", () => {
    expect(required("DriverDeviceHint")).toContain("locked_until");
    expect(JSON.stringify(props("DriverDeviceHint").locked_until)).toContain('"null"');
    expect(description("getDriverDevice")).toContain("locked_until");
  });

  it("B3 (b): the same event_id with other content answers 409 STATE_CONFLICT on event_id, reason eventReused", () => {
    const text = description("createMissionEvent");
    expect(text).toMatch(
      /409 STATE_CONFLICT with the field `event_id` and the\s+reason `eventReused`/,
    );
    expect(text).toMatch(/not by key/);
    expect(text).not.toMatch(/are open/);
    expect(Object.keys(op("createMissionEvent")?.op.responses as Json)).toContain("409");
  });

  it("a refusal answers the minimal {id, status}, with no place and no parcel, and a replay answers the same body", () => {
    expect(answerRef("refuseMission", "200")).toBe(schemaRef("MissionRefused"));
    expect(required("MissionRefused")).toEqual(["id", "status"]);
    expect(Object.keys(props("MissionRefused"))).toEqual(["id", "status"]);
    expect(props("MissionRefused").status).toMatchObject({ const: "refused" });
    expect(
      String(
        (op("refuseMission")?.op.responses as Json)["200"]
          ? JSON.stringify((op("refuseMission")?.op.responses as Json)["200"])
          : "",
      ),
    ).toMatch(/replay answers the same body/);
  });

  it("accept, refuse and events answer the Mission and list their 409 and 422 reasons", () => {
    for (const id of ["acceptMission", "createMissionEvent"])
      expect(answerRef(id, "200"), id).toBe(schemaRef("Mission"));
    for (const reason of ["expired", "notOffered", "offDuty"])
      expect(description("acceptMission"), reason).toContain(reason);
    for (const reason of ["expired", "notOffered"])
      expect(description("refuseMission"), reason).toContain(reason);
    expect(description("createMissionEvent")).toContain("illegalMove");
    const accept = Object.keys(op("acceptMission")?.op.responses as Json);
    expect(accept).toEqual(expect.arrayContaining(["404", "409", "422"]));
    expect(Object.keys(op("refuseMission")?.op.responses as Json)).toEqual(
      expect.arrayContaining(["400", "404", "409"]),
    );
    expect(Object.keys(op("createMissionEvent")?.op.responses as Json)).toEqual(
      expect.arrayContaining(["400", "404", "409"]),
    );
    expect(op("acceptMission")?.op.requestBody).toBeUndefined();
  });

  it("replay: accept and refuse answer 200 again for a mission already in the target state, and say the replay is checked first", () => {
    for (const id of ["acceptMission", "refuseMission"])
      expect(description(id), id).toMatch(/Replay by state, checked first/);
    expect(description("acceptMission")).toMatch(/already `accepted`/);
    expect(description("refuseMission")).toMatch(/already `refused`/);
  });

  it("a refusal needs a reason, whose length is a server setting (G-33)", () => {
    expect(bodyRef("refuseMission")).toBe(schemaRef("MissionRefuseRequest"));
    expect(required("MissionRefuseRequest")).toEqual(["reason"]);
    expect(props("MissionRefuseRequest").reason).toMatchObject({ type: "string", minLength: 1 });
    expect(JSON.stringify(props("MissionRefuseRequest").reason)).toContain("G-33");
    expect(JSON.stringify(props("MissionRefuseRequest").reason)).not.toContain("maxLength");
  });

  it("every event variant requires event_id (uuid), occurred_at (date-time) and type; `arrived` is unchanged", () => {
    expect(bodyRef("createMissionEvent")).toBe(schemaRef("MissionEventRequest"));
    expect(required("MissionEventArrived")).toEqual(["event_id", "occurred_at", "type"]);
    expect(props("MissionEventArrived").event_id).toMatchObject({ $ref: schemaRef("ResourceId") });
    expect(schemas.ResourceId).toMatchObject({ type: "string", format: "uuid" });
    expect(props("MissionEventArrived").occurred_at).toMatchObject({
      $ref: schemaRef("UtcTimestamp"),
    });
    expect(schemas.UtcTimestamp).toMatchObject({ type: "string", format: "date-time" });
    expect(
      Object.keys(
        (schemas.MissionEventRequest?.discriminator as Json).mapping as Record<string, string>,
      ),
    ).toEqual(["arrived", "pickedUp", "pickupFailed", "deliveryFailed"]);
    const text = description("createMissionEvent");
    expect(text).toMatch(/scoped per driver/);
    expect(text).toMatch(/answers 200 with the current mission/);
    expect(text).toMatch(/reception time/);
  });
});

describe("the cahier", () => {
  const routes = cahierRoutes();

  it("reads its route table", () => {
    expect(routes.has("POST /v1/sessions")).toBe(true);
    expect(routes.has("POST /v1/orders/{}/cancel")).toBe(true);
    expect(routes.has("POST /v1/phone-checks/verify")).toBe(true);
  });

  it("marks a route `cahier` only when it is in the table, and `addition` only when it is not", () => {
    for (const { method, path, op } of operations) {
      const inTable = routes.has(`${method} ${normalizePath(path)}`);
      expect(op["x-cahier"], `${method} ${path}`).toBe(inTable ? "cahier" : "addition");
    }
  });

  // Where the contract differs from the cahier on purpose; each reason is in the operation's text.
  const DIFFERENT_ROLES: Record<string, string> = {
    "POST /v1/sessions": "the caller has no session; any account may sign in",
    "POST /v1/sessions/google":
      "the caller has no session; the handler allows customers and merchants",
    "POST /v1/orders":
      "creating an order for a customer (staff) is not in this version; `guest` is CMD-03 (#181)",
    // BOR2: staff write on the cahier's routes and read their own.
    "GET /v1/tickets":
      "staff read GET /v1/tickets/queue, so a customer's answer never holds a note or a staff name (T30)",
    // FIN-06: the row's roles are for the whole family; each action keeps the roles of its step (DR27-DR29), never wider than the row.
    "POST /v1/cash-sessions/{}/count": "only the cashier counts (DR28)",
    "POST /v1/cash-sessions/{}/resolve": "the accountant or management decides (DR29)",
    // INV2 (R803, DR22-DR24): the row names one role per step; each route keeps the role of its step, never wider than the row.
    "POST /v1/credit-notes": "customer service proposes (DR22)",
    "POST /v1/credit-notes/{}/approve": "operations approves (DR23)",
    "POST /v1/credit-notes/{}/issue": "the accountant issues (DR24)",
    // ADM2 (DR15, DR17, CC4): the row names one role per step.
    "POST /v1/price-lists": "operations and admin prepare (DR15)",
    "POST /v1/price-lists/{}/approve": "management approves (DR17)",
  };

  // DR27: the row gives no staff read list, so the list is wider than the row; its roles are pinned exactly, nothing else is exempt.
  const LIST_ROLES = ["management", "operations", "logistics", "accountant", "cashier", "driver"];
  const WIDER_THAN_ROW: Record<string, string[]> = { "GET /v1/cash-sessions": LIST_ROLES };

  it("gives every `cahier` route the roles and the replay of its table row", () => {
    const rows = cahierRows();
    expect(rows.get("POST /v1/orders/{}/confirm")?.roles).toEqual(["agent", "operations", "admin"]);
    const checked: string[] = [];
    for (const { method, path, op } of operations) {
      if (op["x-cahier"] !== "cahier") continue;
      const key = `${method} ${normalizePath(path)}`;
      const row = rows.get(key);
      expect(row, key).toBeDefined();
      if (!row) continue;
      const allowed = method === "GET" ? [...row.roles, ...row.readRoles] : row.roles;
      expect(
        allowed.filter((r) => r.startsWith("?")),
        `${key} role names`,
      ).toEqual([]);
      const roles = op["x-roles"] as string[];
      if (WIDER_THAN_ROW[key]) {
        expect([...roles].sort(), `${key} roles`).toEqual([...WIDER_THAN_ROW[key]].sort());
      } else if (DIFFERENT_ROLES[key]) {
        // Still never wider than the cahier, except the two sign-in routes, which are public.
        if (!key.startsWith("POST /v1/sessions"))
          for (const r of roles.filter((x) => x !== "guest")) expect(allowed, key).toContain(r);
      } else {
        expect([...roles].sort(), `${key} roles`).toEqual([...new Set(allowed)].sort());
      }
      expect(op["x-replay"], `${key} replay`).toBe(method === "GET" ? "none" : row.replay);
      checked.push(key);
    }
    expect(checked.length).toBeGreaterThanOrEqual(13);
  });

  it("uses the error codes of its table, plus INTERNAL_ERROR", () => {
    // VALIDATION_FAILED has two rows: 400, and 415 for a body the API does not read (SEC1)
    const rows = [...technique.matchAll(/^\| \d{3} \| ([A-Z_]+) \|/gm)].map((m) => m[1]);
    expect(rows).toHaveLength(12);
    const codes = [...new Set(rows)];
    expect(codes).toHaveLength(11);
    const enumValues = schemas.ErrorCode?.enum;
    expect(enumValues).toEqual([...codes, "INTERNAL_ERROR"]);
  });
});

describe("conventions", () => {
  /** Every `properties` map in the whole spec: components and inline schemas of the paths alike. */
  const propertyMaps: { where: string; owner: Json; props: Json }[] = [];
  const collect = (node: unknown, where: string): void => {
    if (Array.isArray(node)) node.forEach((item, i) => collect(item, `${where}[${i}]`));
    else if (node && typeof node === "object") {
      const object = node as Json;
      if (object.properties && typeof object.properties === "object")
        propertyMaps.push({ where, owner: object, props: object.properties as Json });
      for (const [key, value] of Object.entries(object)) collect(value, `${where}.${key}`);
    }
  };
  collect(spec.paths, "paths");
  collect(spec.components, "components");

  it("walks the inline schemas of the paths too", () => {
    expect(propertyMaps.some((m) => m.where.startsWith("paths"))).toBe(true);
    expect(propertyMaps.some((m) => m.where.startsWith("components"))).toBe(true);
  });

  it("writes every property in snake_case", () => {
    const bad = propertyMaps.flatMap(({ where, props }) =>
      Object.keys(props)
        .filter((key) => !/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(key))
        .map((key) => `${where}.${key}`),
    );
    expect(bad).toEqual([]);
  });

  it("types every amount as Money (integer millimes), but a discount line and the revenue of a month", () => {
    expect(schemas.Money).toMatchObject({ type: "integer", minimum: 0 });
    expect(schemas.DiscountMillimes).toMatchObject({ type: "integer", maximum: 0 });
    const ref = (name: string) => `#/components/schemas/${name}`;
    // BOR10: the credit notes of a month can pass what it billed, so these two totals can be below 0.
    expect(schemas.IndicatorSignedMoney).toMatchObject({ type: "integer" });
    const signed = [
      "components.schemas.IndicatorRevenue.total_millimes",
      "components.schemas.IndicatorFigures.revenue_millimes",
      "components.schemas.IndicatorZone.revenue_millimes",
      "components.schemas.IndicatorService.revenue_millimes",
      "components.schemas.IndicatorPrevious.revenue_millimes",
      // RB1 (R706): counted minus expected, below 0 when the driver is short.
      "components.schemas.WeeklyCashGap.gap_millimes",
      // XB5 (BO-14): new price minus current price, below 0 when the grid lowers prices.
      "components.schemas.PriceSimulation.difference_millimes",
      "components.schemas.PriceSimulationService.difference_millimes",
      "components.schemas.PriceSimulationOrder.difference_millimes",
      // FIN-11 (YB2): a bank line is signed, money out below 0.
      "components.schemas.BankLine.amount_millimes",
      // BO-01: the revenue of the indicators, on the dashboard.
      "components.schemas.DashboardMoney.revenue_millimes",
    ];
    const signedSeen: string[] = [];
    const isMoney = (schema: Json): boolean =>
      schema.$ref === ref("Money") ||
      // GH-187: one amount per item (`parcel.cod_millimes`), each one Money
      (schema.type === "array" && isMoney(schema.items as Json)) ||
      (Array.isArray(schema.oneOf) &&
        (schema.oneOf as Json[]).some((s) => s.$ref === ref("Money")));
    const bad: string[] = [];
    let discountUses = 0;
    for (const { where, owner, props } of propertyMaps) {
      for (const [key, value] of Object.entries(props)) {
        if (!/millimes$/.test(key)) continue;
        const schema = value as Json;
        if (schema.$ref === ref("DiscountMillimes")) {
          // The only place a negative amount is allowed: a line whose kind is `discount`.
          discountUses += 1;
          if ((props.kind as Json | undefined)?.const !== "discount" || owner.type !== "object")
            bad.push(`${where}.${key} (negative outside a discount line)`);
        } else if (
          schema.$ref === ref("IndicatorSignedMoney") ||
          (Array.isArray(schema.oneOf) &&
            (schema.oneOf as Json[]).some((s) => s.$ref === ref("IndicatorSignedMoney"))) ||
          (["WeeklyCashGap.gap_millimes", "BankLine.amount_millimes"].some(
            (name) => `${where}.${key}` === `components.schemas.${name}`,
          ) &&
            schema.type === "integer")
        ) {
          signedSeen.push(`${where}.${key}`);
        } else if (!isMoney(schema)) bad.push(`${where}.${key}`);
      }
    }
    expect(bad).toEqual([]);
    expect(discountUses).toBe(2);
    expect(signedSeen.sort()).toEqual(signed.sort());
  });

  it("never sends a float for money: no `number` type next to an amount", () => {
    for (const { where, props } of propertyMaps)
      for (const [key, value] of Object.entries(props))
        if (/millimes$/.test(key))
          expect(JSON.stringify(value), `${where}.${key}`).not.toContain('"number"');
  });
});

describe("generated types", () => {
  it("are up to date: run `pnpm --filter @fastgo/contract generate` after changing the YAML", async () => {
    const committed = read(GENERATED_FILE);
    const fresh = (await generateTypes()).replace(/\r\n/g, "\n");
    expect(committed).toBe(fresh);
    // It bundles the whole contract: over the default 5 s on a busy CI runner.
  }, 30_000);
});

describe("GH-10 pricing contract (Plan PR 4b-1)", () => {
  // A schema written as `allOf` of local refs (Order = allOf [OrderFields], 120b) is read through its parts, so a test
  // never reads an empty `properties` and passes by accident.
  const parts = (name: string): Json[] => {
    const s = schemas[name] as Json | undefined;
    if (!s) return [];
    const all = (s.allOf ?? []) as Json[];
    return [
      s,
      ...all.flatMap((x) => (typeof x.$ref === "string" ? parts(x.$ref.split("/").pop()!) : [x])),
    ];
  };
  const props = (name: string) =>
    Object.assign({}, ...parts(name).map((s) => s.properties ?? {})) as Record<string, Json>;
  const required = (name: string) => parts(name).flatMap((s) => (s.required ?? []) as string[]);
  const op = (id: string) => operations.find((o) => o.id === id);

  it("R201_T04: POST /v1/zone-checks is a public, limited addition", () => {
    const check = op("createZoneCheck");
    expect(check).toMatchObject({ method: "POST", path: "/v1/zone-checks" });
    expect(check?.op["x-roles"]).toEqual(["public"]);
    expect(check?.op["x-replay"]).toBe("none");
    expect(check?.op["x-cahier"]).toBe("addition");
    const responses = check?.op.responses as Record<string, Json>;
    expect(Object.keys(responses)).toEqual(expect.arrayContaining(["200", "400", "429", "500"]));
  });

  it("FE-10: GET /v1/zone-outlines is public, limited, and holds names and shapes only", () => {
    const outlines = op("listZoneOutlines");
    expect(outlines).toMatchObject({ method: "GET", path: "/v1/zone-outlines" });
    expect(outlines?.op["x-roles"]).toEqual(["public"]);
    expect(outlines?.op["x-cahier"]).toBe("addition");
    expect(Object.keys(outlines?.op.responses as Record<string, Json>).sort()).toEqual([
      "200",
      "429",
      "500",
    ]);
    // Nothing of the staff map (drivers, orders of the day, switched-off zones) may reach a visitor.
    const fields = [
      "governorate",
      "governorate_ar",
      "governorate_en",
      "id",
      "name",
      "name_ar",
      "name_en",
      "outline",
    ];
    expect(Object.keys(props("ZoneOutline")).sort()).toEqual(fields);
    expect([...required("ZoneOutline")].sort()).toEqual(fields);
    expect((schemas.ZoneOutline as Json).additionalProperties).toBe(false);
  });

  it("R201_T04: a zone check takes exactly one of pin or zone_id, and answers all fields", () => {
    const request = schemas.ZoneCheckRequest as Json;
    expect(request.oneOf).toHaveLength(2);
    const answer = schemas.ZoneCheck as Json;
    expect(answer.required).toEqual(
      expect.arrayContaining(["status", "zone_id", "zone_name", "services", "reason"]),
    );
    expect((props("ZoneCheck").status as Json).enum).toEqual(["in_zone", "out_of_zone"]);
    expect(JSON.stringify(props("ZoneCheck").reason)).toContain("outOfZone");
    expect(JSON.stringify(props("ZoneCheck").reason)).toContain('"null"');
  });

  it("the catalog lists the active zones and a packaging price per offer", () => {
    expect(props("ServiceCatalog").zones).toBeDefined();
    expect(JSON.stringify(props("ServiceCatalog").zones)).toContain("governorate");
    expect(required("ServiceCatalog")).toContain("zones");
    const offer = ((props("ServiceCatalog").offers as Json).items as Json) ?? {};
    expect(Object.keys(offer.properties as Json)).toContain("packaging_price_millimes");
    expect(offer.required).toContain("packaging_price_millimes");
  });

  it("an address may carry the picked zone_id", () => {
    expect(Object.keys(props("AddressInput"))).toContain("zone_id");
    expect(required("AddressInput")).not.toContain("zone_id");
  });

  it("R204: a quote names the zone of each address (offre et zone): departure and arrival, each zone_id and zone_name", () => {
    const quote = props("Quote");
    expect(Object.keys(quote)).toEqual(expect.arrayContaining(["departure", "arrival"]));
    expect(Object.keys(quote)).not.toContain("zone_id");
    expect(Object.keys(quote)).not.toContain("zone_name");
    expect(required("Quote")).toEqual(expect.arrayContaining(["departure", "arrival"]));
    for (const side of ["departure", "arrival"])
      expect(quote[side]).toMatchObject({ $ref: "#/components/schemas/QuoteZone" });
    expect(required("QuoteZone")).toEqual(["zone_id", "zone_name"]);
    expect(props("QuoteZone").zone_id).toMatchObject({ $ref: "#/components/schemas/ResourceId" });
    expect(props("QuoteZone").zone_name).toMatchObject({ type: "string" });
  });

  it("the catalog zones carry the name in French, Arabic and English", () => {
    const zone = (((props("ServiceCatalog").zones as Json).items as Json) ?? {}) as Json;
    expect(zone.required).toEqual(
      expect.arrayContaining(["id", "name", "name_ar", "name_en", "governorate"]),
    );
    expect(Object.keys(zone.properties as Json)).toEqual(
      expect.arrayContaining(["name_ar", "name_en"]),
    );
  });

  it("R204: a quote has a packaging line, the tax basis and the two taxed totals", () => {
    const kinds = ((props("AmountLine").kind as Json).enum as string[]) ?? [];
    expect(kinds.indexOf("packaging")).toBe(kinds.indexOf("options") + 1);
    const quote = props("Quote");
    for (const key of [
      "tax_basis",
      "amount_ht_millimes",
      "amount_ttc_millimes",
      "departure_pinned",
      "arrival_pinned",
    ]) {
      expect(Object.keys(quote), key).toContain(key);
      expect(required("Quote"), key).toContain(key);
    }
    expect(JSON.stringify(quote.tax_basis)).toContain('"ttc"');
    expect(JSON.stringify(quote.tax_basis)).toContain('"ht"');
    expect(JSON.stringify(quote.tax_basis)).toContain('"null"');
  });

  it("GH-22 R204 R206: an order names the zone of each address and says when an address is unconfirmed", () => {
    const order = props("Order");
    expect(required("Order")).toEqual(
      expect.arrayContaining(["address_unconfirmed", "departure", "arrival"]),
    );
    expect(order.address_unconfirmed).toMatchObject({ type: "boolean" });
    for (const side of ["departure", "arrival"])
      expect(order[side]).toMatchObject({ $ref: "#/components/schemas/QuoteZone" });
  });

  it("#181: only createOrder takes a guest, with the cookie optional and the Set-Cookie of its 201 described", () => {
    const guests = operations.filter((o) => (o.op["x-roles"] as string[]).includes("guest"));
    expect(guests.map((o) => o.id)).toEqual(["createOrder"]);
    const op = guests[0]!.op;
    const created = (op.responses as Record<string, Json>)["201"] as Json;
    expect(Object.keys((created.headers ?? {}) as Json)).toEqual(["Set-Cookie"]);
    expect(String(op.description)).toContain("accountExists");
  });

  it("GH-120 120b: getOrder answers OrderDetail (Order plus its events); the list, the create and the confirm keep Order", () => {
    const schemaOf = (id: string, status: string) =>
      (
        (
          ((operations.find((o) => o.id === id)?.op as Json).responses as Record<string, Json>)[
            status
          ]!.content as Record<string, Json>
        )["application/json"]!.schema as Json
      ).$ref;
    expect(schemaOf("getOrder", "200")).toBe("#/components/schemas/OrderDetail");
    expect(schemaOf("createOrder", "201")).toBe("#/components/schemas/Order");
    expect(schemaOf("confirmOrder", "200")).toBe("#/components/schemas/Order");
    expect(props("Order").events).toBeUndefined();
    expect(required("OrderDetail")).toEqual(
      expect.arrayContaining(["events", "id", "status", "cancel_option"]),
    );
    expect(schemas.Order?.unevaluatedProperties).toBe(false);
    expect(schemas.OrderDetail?.unevaluatedProperties).toBe(false);
    // status and time for everyone; `actor` (who) only for staff, optional until the API sends it (GH-221); never where (RV-18)
    const item = (props("OrderDetail").events as Json).items as Json;
    expect(Object.keys(item.properties as Json).sort()).toEqual(["actor", "at", "status"]);
    expect(item.additionalProperties).toBe(false);
  });

  it("GH-22 RV-05 R607: createOrder lists the 422 reasons it can answer", () => {
    const op = operations.find((o) => o.id === "createOrder")?.op as Json;
    for (const reason of [
      "quoteChanged",
      "phoneRequired",
      "contractRequired",
      "addressMismatch",
      "tooManyParcels",
      "freightPayerRequired",
      "returnFeeDue",
      "invoiceOverdue",
      "creditLimitExceeded",
    ])
      expect(String(op.description), reason).toContain(reason);
  });

  it("MER3 R211: createOrderImport names its credit refusals", () => {
    const op = operations.find((o) => o.id === "createOrderImport")?.op as Json;
    for (const reason of ["contractRequired", "invoiceOverdue", "creditLimitExceeded"])
      expect(String(op.description), reason).toContain(reason);
  });

  it("GH-212 R103: createGoogleSession lists the reasons it can answer", () => {
    const op = operations.find((o) => o.id === "createGoogleSession")?.op as Json;
    for (const reason of [
      "phoneRequired",
      "invalid",
      "termsRequired",
      "phoneTaken",
      "linkCodeRequired",
      "wrong",
      "expired",
      "noCode",
      "otherGoogleAccount",
      "invalidCredentials",
    ])
      expect(String(op.description), reason).toContain(reason);
  });

  it("GH-182 R605: getMyBalance is for the private customer only, answers Money, and closeMe names its amountDue refusal", () => {
    const op = operations.find((o) => o.id === "getMyBalance")?.op as Json;
    expect(op["x-roles"]).toEqual(["individual"]);
    expect(op["x-cahier"]).toBe("addition");
    expect(
      (schemas.ReturnBalance?.properties as Record<string, Json>).return_balance_millimes,
    ).toEqual({ $ref: "#/components/schemas/Money" });
    const close = operations.find((o) => o.id === "closeMe")?.op as Json;
    expect(String(close.description)).toContain("amountDue");
  });

  it("GH-22 R209 R212: confirmOrder names its 409 reason, and CancelRequest says what accepted_fee means for staff", () => {
    const confirm = operations.find((o) => o.id === "confirmOrder")?.op as Json;
    expect(String(confirm.description)).toContain("notWaitingForConfirmation");
    const fee = (schemas.CancelRequest?.properties as Record<string, Json>).accepted_fee as Json;
    expect(String(fee.description)).toMatch(/staff/i);
  });

  it("GH-152 RV-05: CancelRequest.accepted_fee_millimes is Money (the amount shown), optional", () => {
    const cancel = schemas.CancelRequest as Json;
    const amount = (cancel.properties as Record<string, Json>).accepted_fee_millimes as Json;
    expect(amount.$ref).toBe("#/components/schemas/Money");
    expect(cancel.required as string[]).not.toContain("accepted_fee_millimes");
  });

  it("GH-22 R405 R903: the public tracking says that the city names follow Accept-Language", () => {
    const op = operations.find((o) => o.id === "getTracking")?.op as Json;
    expect(String(op.description)).toContain("Accept-Language");
  });
});

describe("GH-24 claims (the customer's routes; the two POSTs are the staff's too, BOR2)", () => {
  const op = (id: string) => operations.find((o) => o.id === id);
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  // [operationId, method, path, replay, origin]. Customers (EX10: no recipient); DR21 adds the four claim roles to the two POSTs.
  const ROUTES = [
    ["createTicket", "POST", "/v1/tickets", "key", "cahier"],
    ["listTickets", "GET", "/v1/tickets", "none", "cahier"],
    ["getTicket", "GET", "/v1/tickets/{id}", "none", "addition"],
    ["createTicketMessage", "POST", "/v1/tickets/{id}/messages", "key", "cahier"],
    ["reopenTicket", "POST", "/v1/tickets/{id}/reopen", "state", "addition"],
  ] as const;

  it.each(ROUTES)("%s: %s %s, roles, replay and origin", (id, method, path, replay, origin) => {
    const found = op(id);
    expect([found?.method, found?.path]).toEqual([method, path]);
    const staff =
      method === "POST" && id !== "reopenTicket"
        ? ["operations", "agent", "customer_service", "admin"]
        : [];
    expect(found?.op["x-roles"]).toEqual(["individual", "merchant", ...staff]);
    expect(found?.op["x-replay"]).toBe(replay);
    expect(found?.op["x-cahier"]).toBe(origin);
  });

  it("the cahier rows exist with the key replay on the POSTs, and the customers are in the row's roles", () => {
    const rows = cahierRows();
    for (const [, method, path, replay, origin] of ROUTES) {
      const key = `${method} ${normalizePath(path)}`;
      expect(rows.has(key), key).toBe(origin === "cahier");
      if (origin !== "cahier") continue;
      for (const role of ["individual", "merchant"]) expect(rows.get(key)?.roles).toContain(role);
      if (method === "POST") expect(rows.get(key)?.replay, key).toBe(replay);
    }
  });

  it("the path keeps the cahier's {id}, which holds the reference T-NNNN", () => {
    const ref = (components.parameters as Record<string, Json>).TicketRef as Json;
    expect(ref.name).toBe("id");
    expect((ref.schema as Json).$ref ?? (ref.schema as Json).pattern).toBeDefined();
    expect(schemas.TicketRef?.pattern).toBe("^T-[0-9]{4,}$");
  });

  it("no invoice number; every claim schema is closed; no internal note, author id or staff name", () => {
    for (const name of [
      "TicketInput",
      "TicketCreated",
      "TicketSummary",
      "TicketDetail",
      "TicketMessage",
      "TicketMessageInput",
      "TicketAttachment",
    ]) {
      expect(schemas[name]?.additionalProperties, name).toBe(false);
      const keys = Object.keys(props(name));
      for (const banned of ["invoice_number", "is_internal", "author_id", "staff"])
        expect(keys, name).not.toContain(banned);
    }
    expect(props("TicketMessage").author).toMatchObject({ enum: ["client", "staff"] });
  });

  it("GH-413: up to 5 attachment ids on a message, optional; every message answers its attachments", () => {
    for (const name of ["TicketInput", "TicketMessageInput"]) {
      expect(props(name).attachment_ids, name).toMatchObject({
        type: "array",
        maxItems: 5,
        uniqueItems: true,
      });
      expect(schemas[name]?.required, name).not.toContain("attachment_ids");
    }
    for (const name of ["TicketMessage", "StaffTicketMessage"])
      expect(schemas[name]?.required, name).toContain("attachments");
    expect(props("TicketAttachment").content_type).toMatchObject({
      enum: ["image/jpeg", "image/png", "image/webp", "application/pdf"],
    });
    expect(schemas.StaffTicketContact?.required).toContain("file");
    const upload = op("createTicketAttachment")!.op;
    expect(Object.keys(upload.responses as Json)).toEqual(
      expect.arrayContaining(["201", "400", "403", "422", "429", "503"]),
    );
    const read = op("getTicketAttachment")!.op;
    expect(Object.keys(read.responses as Json)).toEqual(
      expect.arrayContaining(["200", "404", "422", "503"]),
    );
    for (const id of ["createTicket", "createTicketMessage"])
      expect(String(op(id)?.op.description)).toContain("attachmentNotFound");
  });

  // This package does not depend on packages/domain: apps/api/src/claims/claims.contract.test.ts compares these two values with the domain.
  it("B4: the message is capped at 2 000 in both inputs; the category is a plain string listing the five values", () => {
    for (const name of ["TicketInput", "TicketMessageInput"])
      expect(props(name).message).toMatchObject({ type: "string", minLength: 1, maxLength: 2000 });
    const category = props("TicketInput").category as Json;
    expect(category.type).toBe("string");
    expect(category.enum).toBeUndefined();
    for (const c of ["damage", "loss", "delay", "billing", "other"])
      expect(String(category.description)).toContain(`\`${c}\``);
  });

  it("the claim states are the three stored ones plus archived; a reply to a resolved or archived claim answers 409 STATE_CONFLICT like the reopen route, and KEY_REUSED stays declared", () => {
    expect(schemas.ClaimState?.enum).toEqual(["open", "to_complete", "resolved", "archived"]);
    const reply = op("createTicketMessage")?.op;
    expect(String(reply?.description)).toMatch(/409 STATE_CONFLICT with the field `status`/);
    expect(String(reply?.description)).toMatch(/the reason `resolved` or `archived`/);
    expect(String(reply?.description)).toMatch(/KEY_REUSED/);
    // BOR2: the staff's `noClientChannel`
    expect(Object.keys(reply?.responses as Json)).toContain("422");
    const nine = ((reply?.responses as Json)["409"] as Json).$ref as string;
    const codes = (
      (((components.responses as Json)[refName(nine)] as Json).content as Json)[
        "application/json"
      ] as Json
    ).schema as Json;
    expect((codes.oneOf as Json[]).map((m) => refName(m.$ref as string))).toEqual([
      "StateConflictBody",
      "KeyReusedBody",
    ]);
    expect(String(op("reopenTicket")?.op.description)).toMatch(/409 STATE_CONFLICT/);
  });
});

describe("GH-62 BO-11 FE-05: driver applications", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;

  it("asks for the six documents of GOFAST's answer, one file a request, and never a key replay", () => {
    expect(schemas.DriverApplicationKind?.enum).toEqual([
      "cin",
      "licence",
      "registration",
      "insurance",
      "vehicle_photo",
      "bank_details",
    ]);
    for (const id of [
      "startDriverApplication",
      "addDriverApplicationDocument",
      "createDriverApplication",
      "listDriverApplications",
      "acceptDriverApplication",
      "refuseDriverApplication",
    ])
      expect(op(id)["x-replay"], id).not.toBe("key");
  });

  it("names the refusals in the order of the answers", () => {
    expect(String(op("startDriverApplication").description)).toMatch(/400;\s+429.*captcha/s);
    expect(String(op("addDriverApplicationDocument").description)).toMatch(
      /400 on `file`.*expired.*tooManyUploads.*infected.*503/s,
    );
    expect(String(op("createDriverApplication").description)).toMatch(
      /429.*expired.*documents\.<kind>.*same reference and time/s,
    );
    expect(String(op("acceptDriverApplication").description)).toMatch(
      /alreadyDecided.*phoneTaken/s,
    );
  });
});

describe("GH-27 FE-06: the contact form opens a ticket, behind a self-hosted captcha", () => {
  const op = (id: string) => operations.find((o) => o.id === id);
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const required = (name: string) => (schemas[name]?.required ?? []) as string[];
  const text = (id: string) => String(op(id)?.op.description);

  it.each([
    ["getCaptchaChallenge", "GET", "/v1/captcha-challenges", "none"],
    ["createContactRequest", "POST", "/v1/contact-requests", "key"],
  ] as const)(
    "%s: %s %s is a public addition, limited per IP, 403 only for the form sent from another site (SEC1)",
    (id, method, path, replay) => {
      const found = op(id);
      expect([found?.method, found?.path]).toEqual([method, path]);
      expect(found?.op["x-roles"]).toEqual(["public"]);
      expect(found?.op["x-replay"]).toBe(replay);
      expect(found?.op["x-cahier"]).toBe("addition");
      expect(found?.op.security).toEqual([]);
      const responses = Object.keys(found?.op.responses as Json);
      expect(responses).toContain("429");
      expect(responses).not.toContain("401");
      expect(responses.includes("403")).toBe(id === "createContactRequest");
    },
  );

  it("the challenge is ALTCHA v1 (SHA-256, hex challenge and signature, a salt that carries the expiry) and is never cached", () => {
    expect(required("CaptchaChallenge")).toEqual([
      "algorithm",
      "challenge",
      "maxnumber",
      "salt",
      "signature",
    ]);
    expect(schemas.CaptchaChallenge?.additionalProperties).toBe(false);
    expect(props("CaptchaChallenge").algorithm).toMatchObject({ enum: ["SHA-256"] });
    for (const hex of ["challenge", "signature"])
      expect(props("CaptchaChallenge")[hex]).toMatchObject({ pattern: "^[0-9a-f]{64}$" });
    expect(String(props("CaptchaChallenge").salt?.description)).toContain("expires");
    const ok = (op("getCaptchaChallenge")?.op.responses as Record<string, Json>)["200"] as Json;
    expect((ok.headers as Json)["Cache-Control"]).toBeDefined();
  });

  it("the form is multipart only, closed, with the fields of the web form, an optional tracking code and one optional file", () => {
    const body = (op("createContactRequest")?.op.requestBody as Json).content as Json;
    expect(Object.keys(body)).toEqual(["multipart/form-data"]);
    expect(schemas.ContactRequestInput?.additionalProperties).toBe(false);
    expect(required("ContactRequestInput")).toEqual([
      "type",
      "name",
      "phone",
      "email",
      "message",
      "altcha",
    ]);
    expect(Object.keys(props("ContactRequestInput")).sort()).toEqual(
      [
        "altcha",
        "email",
        "file",
        "locale",
        "message",
        "name",
        "phone",
        "tracking_code",
        "type",
      ].sort(),
    );
    // R904: the receipt's language; absent is fr, so it is not required.
    expect(props("ContactRequestInput").locale).toMatchObject({
      $ref: "#/components/schemas/Locale",
    });
    expect(schemas.ContactRequestType?.enum).toEqual(["question", "quote", "claim"]);
    expect(props("ContactRequestInput").file).toMatchObject({ type: "string", format: "binary" });
    expect(props("ContactRequestInput").phone).toMatchObject({
      $ref: "#/components/schemas/PhoneE164",
    });
    // The caps the database repeats (0032); apps/api/src/contact/contact.contract.test.ts compares them with packages/domain.
    expect(props("ContactRequestInput").message).toMatchObject({ minLength: 1, maxLength: 2000 });
    expect(props("ContactRequestInput").name).toMatchObject({ minLength: 1, maxLength: 100 });
    expect(props("ContactRequestInput").email).toMatchObject({ format: "email", maxLength: 254 });
    // The format is the domain validator's (422 trackingInvalid, plan v2), not a pattern the guard would answer 400 for.
    expect(props("ContactRequestInput").tracking_code?.pattern).toBeUndefined();
  });

  it("documents the order of checks, the reasons, the file rule and the replay", () => {
    const d = text("createContactRequest");
    const order = [
      "400 VALIDATION_FAILED",
      "429 TOO_MANY_ATTEMPTS",
      "(`captcha`, `failed`)",
      "trackingInvalid",
      "503",
    ];
    const at = order.map((s) => d.indexOf(s));
    expect(
      at.every((i) => i >= 0),
      JSON.stringify(at),
    ).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(d).toMatch(/never links the ticket to a session/);
    expect(d).toMatch(/No SMS is sent/);
    expect(d).toContain("`receipt_email: false`"); // R904
    const file = String(props("ContactRequestInput").file?.description);
    for (const s of [
      "JPEG",
      "PNG",
      "WebP",
      "PDF",
      "first bytes",
      "`badType`",
      "`tooLarge`",
      "`tooMany`",
      "5 242 880",
    ])
      expect(file).toContain(s);
    expect(Object.keys(op("createContactRequest")?.op.responses as Json)).toEqual(
      expect.arrayContaining(["201", "400", "409", "422", "429", "503"]),
    );
  });

  it("answers the ticket reference (T-NNNN) and the time it was received, nothing else", () => {
    expect(required("ContactRequestCreated")).toEqual([
      "reference",
      "received_at",
      "receipt_email",
    ]);
    expect(schemas.ContactRequestCreated?.additionalProperties).toBe(false);
    expect(props("ContactRequestCreated").reference).toMatchObject({
      $ref: "#/components/schemas/TicketRef",
    });
  });
});

describe("R4: unassign is on the cahier path (technique-api.md:33)", () => {
  it("the route is /v1/dispatch/assignments with POST and DELETE, the mission in the query, and no route has {missionId} or an extra assignment path", () => {
    const paths = operations.map((o) => `${o.method} ${o.path}`);
    expect(paths).toContain("POST /v1/dispatch/assignments");
    expect(paths).toContain("DELETE /v1/dispatch/assignments");
    expect(paths.filter((p) => /assignment/i.test(p)).sort()).toEqual([
      "DELETE /v1/dispatch/assignments",
      "POST /v1/dispatch/assignments",
    ]);
    expect(paths.filter((p) => /\{(mission|missionId|mission_id)\}/.test(p))).toEqual([]);
    const del = operations.find((o) => o.id === "unassignMission")?.op as Json;
    const names = parametersOf(del).map((p) => `${String(p.in)}:${String(p.name)}`);
    expect(names).toEqual(
      expect.arrayContaining(["query:mission_id", "query:from", "header:Idempotency-Key"]),
    );
    expect(del["x-cahier"]).toBe("cahier");
  });
});

describe("GH-187 COD amount on merchant orders (PRO-04, LIV-08)", () => {
  // Order and OrderDetail are `allOf` of OrderFields (120b), so the helpers read a schema through its parts.
  const parts = (name: string): Json[] => {
    const s = schemas[name] as Json | undefined;
    if (!s) return [];
    const all = (s.allOf ?? []) as Json[];
    return [
      s,
      ...all.flatMap((x) => (typeof x.$ref === "string" ? parts(x.$ref.split("/").pop()!) : [x])),
    ];
  };
  const props = (name: string) =>
    Object.assign({}, ...parts(name).map((s) => s.properties ?? {})) as Record<string, Json>;
  const required = (name: string) => parts(name).flatMap((s) => (s.required ?? []) as string[]);
  const money = "#/components/schemas/Money";
  const createOp = () => operations.find((o) => o.id === "createOrder")?.op as Json;

  it("OrderCreate.parcel.cod_millimes is an optional array of Money, one per parcel, at most as many as the parcels", () => {
    const parcel = props("OrderCreate").parcel as Json;
    const cod = (parcel.properties as Record<string, Json>).cod_millimes as Json;
    expect(cod).toMatchObject({ type: "array", items: { $ref: money }, maxItems: 10 });
    expect(parcel.required as string[]).not.toContain("cod_millimes");
    expect(String(cod.description)).toMatch(/one per parcel/i);
    expect(String(cod.description)).toMatch(/0 = no COD/);
  });

  it("OrderParcel.cod_millimes is Money (0 when none) and the Order answers its cod_total_millimes", () => {
    expect(required("OrderParcel")).toContain("cod_millimes");
    expect(props("OrderParcel").cod_millimes).toMatchObject({ $ref: money });
    expect(required("Order")).toContain("cod_total_millimes");
    expect(props("Order").cod_total_millimes).toMatchObject({ $ref: money });
    // create and list answer Order, the read answers OrderDetail; both are built on OrderFields, so all three carry the total
    expect(required("OrderDetail")).toContain("cod_total_millimes");
    for (const [id, code, schema] of [
      ["createOrder", "201", "Order"],
      ["getOrder", "200", "OrderDetail"],
    ] as const) {
      const op = operations.find((o) => o.id === id)?.op as Json;
      const ok = (op.responses as Json)[code] as Json;
      expect(JSON.stringify(ok), id).toContain(`#/components/schemas/${schema}"`);
    }
    expect(JSON.stringify(props("OrderList").items)).toContain('#/components/schemas/Order"');
    // review S1: the total is the cash still to collect, so the text says canceled parcels are left out
    expect(String(props("Order").cod_total_millimes?.description)).toMatch(/canceled/);
    // GH-187 nit: "the COD of the parcels that are not canceled", a delivered parcel still counts, no "cash still to collect"
    expect(String(props("Order").cod_total_millimes?.description)).toMatch(
      /A delivered parcel still counts/,
    );
    expect(String(props("Order").cod_total_millimes?.description)).not.toMatch(
      /cash still to collect/,
    );
  });

  it("createOrder describes the COD refusals: 400 length, 422 codMerchantOnly and codAboveCeiling (team decision #189, admin setting)", () => {
    const text = String(createOp().description);
    expect(text).toContain("parcel.cod_millimes");
    expect(text).toMatch(/400[^.]*`length`/);
    expect(text).toContain("codMerchantOnly");
    expect(text).toContain("codAboveCeiling");
    expect(text).toMatch(/codAboveCeiling[^.]*#189/);
    expect(text).toContain("cash_ceiling_b2b_millimes");
    expect(text).not.toMatch(/settable/);
    expect(text).toMatch(/cashDelivery[^.]*cashPickup|cashPickup[^.]*cashDelivery/);
  });

  it("Mission.cash_to_collect_millimes: the delivery leg collects the COD of its parcels", () => {
    const text = JSON.stringify(props("Mission").cash_to_collect_millimes);
    expect(text).not.toContain("not added yet");
    expect(text).toMatch(/delivery leg[^"]*COD/);
  });
});

describe("GH-223 P1b dispatch queue, driver suggestions, driver profile, phone assignment, positions", () => {
  const find = (id: string) => operations.find((o) => o.id === id) as Operation;
  const text = (o: unknown) => JSON.stringify(o);
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const rolesOf = (id: string) => [...(find(id).op["x-roles"] as string[])].sort();
  const DR07 = ["admin", "agent", "logistics", "operations"];
  // one vocabulary for the drivers list and the 422 of the assignment (B1, B2)
  const REASONS = [
    "onDuty",
    "free",
    "busy",
    "onLeave",
    "offDuty",
    "notAvailable",
    "positionLost",
    "callOnly",
    "zoneNotCovered",
    "noVehicle",
    "insuranceExpired",
    "inspectionExpired",
    "cashCeiling",
    "cashNotRemitted",
  ];
  const BLOCKS_APP = REASONS.filter((r) => !["onDuty", "free", "busy", "onLeave"].includes(r));
  const BLOCKS_PHONE = BLOCKS_APP.filter((r) => !["positionLost", "callOnly"].includes(r));

  it("DR07 BO-06: GET /v1/dispatch/queue is a cahier route for Agt, Log, Ops and Adm, with no replay", () => {
    const { op, method, path } = find("listDispatchQueue");
    expect(`${method} ${path}`).toBe("GET /v1/dispatch/queue");
    expect(rolesOf("listDispatchQueue")).toEqual(DR07);
    expect(op["x-cahier"]).toBe("cahier");
    expect(op["x-replay"]).toBe("none");
    const names = parametersOf(op).map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(["zone", "service", "cursor", "limit"]));
  });

  it("BO-06: a queue item carries the fields of the plan, money is Money and the counts are the header's", () => {
    expect(Object.keys(props("DispatchQueueItem")).sort()).toEqual(
      [
        "round",
        "order_id",
        "leg",
        "delivery_slot",
        "tracking_number",
        "service",
        "pickup_slot",
        "departure",
        "arrival",
        "parcel_count",
        "cod_total_millimes",
        "payment_mode",
        "fragile",
        "bulky",
        "waiting_since",
        "refusals",
        "held_by",
        "auto_dispatch",
      ].sort(),
    );
    expect(props("DispatchQueueItem").cod_total_millimes).toEqual({
      $ref: "#/components/schemas/Money",
    });
    expect(Object.keys(props("DispatchQueueCounts")).sort()).toEqual([
      "drivers_available",
      "drivers_on_run",
      "waiting",
    ]);
    expect(schemas.DispatchQueue?.required).toEqual(
      expect.arrayContaining(["items", "next_cursor", "counts"]),
    );
  });

  it("R303 G-39: the queue answers the refusals threshold, an admin setting that is provisional", () => {
    expect(props("DispatchQueue").refusals_alert_after).toBeDefined();
    expect(text(props("DispatchQueue").refusals_alert_after)).toContain("mission_refusals_alert");
    expect(text(props("DispatchQueue").refusals_alert_after)).toContain("G-39");
    expect(text(props("DispatchQueueItem").refusals)).toContain("R303");
    expect(String(props("DispatchQueueItem").bulky?.description)).toContain("any parcel");
  });

  it("DR07 BO-06: GET /v1/dispatch/drivers is an addition with DR08 roles, takes order_id and no pagination", () => {
    const { op } = find("listDispatchDrivers");
    expect(op["x-cahier"]).toBe("addition");
    // DR08, not DR07: the list carries driver phones and DR19 refuses Agent
    expect(rolesOf("listDispatchDrivers")).toEqual(["admin", "logistics", "operations"]);
    expect(String(op.description)).toMatch(/phones?/);
    expect(String(op.description)).toContain("DR19");
    const order = parametersOf(op).find((p) => p.name === "order_id");
    expect(order).toMatchObject({ in: "query", required: true });
    expect(Object.keys(op.responses as Json)).toEqual(
      expect.arrayContaining(["200", "404", "409"]),
    );
  });

  it("BO-06 R302 R304 R305: the reasons are an enum of codes and a driver carries the fields of the plan", () => {
    expect(schemas.DispatchDriverReason?.enum).toEqual(REASONS);
    expect(Object.keys(props("DispatchDriver")).sort()).toEqual(
      [
        "driver_id",
        "name",
        "phone",
        "on_duty",
        "last_seen_at",
        "device_platform",
        "active_missions",
        "vehicle_kind",
        "position_at",
        "cash",
        "eligible",
        "reasons",
        "distance_m",
        "distance_precision",
      ].sort(),
    );
    expect(text(props("DispatchDriver").device_platform)).toContain('"android","ios"');
    // no float
    expect(text(props("DispatchDriver").cash)).toContain("DispatchDriverCash");
    expect(text(schemas.DispatchDriverList)).toContain("fewest");
    expect(text(schemas.DispatchDriverList)).toContain("`free` before `busy`");
    expect(text(schemas.DispatchDriverList)).toContain("nearest");
    expect(text(schemas.DispatchDriver)).not.toMatch(/_km/);
  });

  it("DR19 R302: the driver profile is read by Dir, Ops, Log, Adm and written by Log and Adm, replay by state", () => {
    const get = find("getDriverProfile");
    const patch = find("updateDriverProfile");
    expect(get.path).toBe("/v1/drivers/{id}/profile");
    expect(patch.path).toBe(get.path);
    expect(rolesOf("getDriverProfile")).toEqual(["admin", "logistics", "management", "operations"]);
    expect(rolesOf("updateDriverProfile")).toEqual(["admin", "logistics"]);
    expect(get.op["x-cahier"]).toBe("addition");
    expect(patch.op["x-cahier"]).toBe("addition");
    expect(patch.op["x-replay"]).toBe("state");
    // ZB3: a closed access refuses the change (`accessClosed`).
    expect(Object.keys(patch.op.responses as Json)).toContain("409");
  });

  it("R302 G-41 GES-03: the profile has zones, the licence and the vehicle of the driver; the papers are the vehicle's", () => {
    expect(Object.keys(props("DriverProfile")).sort()).toEqual([
      "driver_id",
      "licence_until",
      "vehicle",
      "zones",
    ]);
    expect(Object.keys(props("DriverProfileChange")).sort()).toEqual(["licence_until", "zones"]);
    expect(text(props("DriverProfile").vehicle)).toContain("VehicleRef");
    expect(schemas.VehicleKind?.enum).toEqual(["scooter", "moto", "voiture", "utilitaire_leger"]);
    expect(String(schemas.VehicleKind?.description)).toContain("reponses-gofast.md");
    expect(String(schemas.VehicleKind?.description)).toContain("G-41");
    expect(String(schemas.VehicleKind?.description)).not.toMatch(/PROVISIONAL team list/);
    expect(text(props("Vehicle").insurance_until)).toContain('"format":"date"');
    expect(text(props("Vehicle").inspection_until)).toContain('"format":"date"');
    expect(text(props("DriverProfile").licence_until)).toContain('"format":"date"');
    expect(text(props("DriverProfile").licence_until)).toContain("never blocks");
    expect(text(props("DriverProfileChange").licence_until)).toContain('"format":"date"');
    expect(schemas.DriverProfileChange?.minProperties).toBe(1);
    expect(schemas.DriverProfileChange?.additionalProperties).toBe(false);
  });

  it("DR08 BO-07: assignments take `via` (app by default, phone) and an optional StaffReason, and answer accepted for phone", () => {
    const create = props("AssignmentCreate");
    expect(schemas.AssignmentVia?.enum).toEqual(["app", "phone"]);
    expect(text(create.via)).toContain("`app`");
    expect(text(create.via)).toContain("AssignmentVia");
    expect(text(create.reason)).toContain("StaffReason");
    expect(schemas.AssignmentCreate?.required).toEqual(["order_id", "driver_id"]);
    expect(((props("Assignment").status as Json).enum as string[]).sort()).toEqual([
      "accepted",
      "proposed",
    ]);
    expect(rolesOf("assignMission")).toEqual(["admin", "logistics", "operations"]);
    expect(rolesOf("unassignMission")).toEqual(["admin", "logistics", "operations"]);
  });

  it("R304 D8: a cash approval needs a reason and the total the manager saw; only logistics sends it, and it lifts the ceiling alone", () => {
    const approval = schemas.CashApproval!;
    expect(approval.required).toEqual(["reason", "total_millimes"]);
    expect(approval.additionalProperties).toBe(false);
    expect(text(props("CashApproval").reason)).toContain("StaffReason");
    expect(text(props("CashApproval").total_millimes)).toContain("Money");
    const field = text(props("AssignmentCreate").cash_approval);
    expect(field).toContain("CashApproval");
    expect(field).toContain("Only the role `logistics`");
    expect(field).toContain("never `cashNotRemitted`");
    expect(String(find("assignMission").op.description)).toContain("`cashApprovalOutdated`");
    expect(schemas.Assignment?.required).not.toContain("cash_approved");
    expect(schemas.DispatchDriverCash?.required).toEqual([
      "segment",
      "held_millimes",
      "committed_millimes",
      "to_collect_millimes",
      "ceiling_millimes",
    ]);
    expect(text(props("DispatchDriverCash").committed_millimes)).toContain("Money");
    // RA14 (R304): a queue item always says who still has the parcels (null when nobody)
    expect(schemas.DispatchQueueItem?.required).toContain("held_by");
    expect(schemas.ParcelHolder?.required).toEqual(["driver_id", "name"]);
    // DR27: an admin does not read the cash of the drivers
    expect(text(props("DispatchDriver").cash)).toContain("`admin`");
  });

  it("R301 R302 R304 R305: assignMission names every 422 reason on driver_id with the codes of the drivers list", () => {
    const d = String(find("assignMission").op.description);
    for (const reason of ["notADriver", ...BLOCKS_APP, "notAssignable", "alreadyAssigned"])
      expect(d, reason).toContain(`\`${reason}\``);
    expect(d).toContain("never `on_duty` alone");
    expect(d).toContain("`cash_approval`");
    expect(d).toContain("G-40");
    expect(d).toContain("G-41");
    expect(d).toContain("300 s");
    expect(d).not.toContain("[À FIXER]");
    expect(d).toContain("The pickup driver delivers by default");
    expect(d).toContain("passes through the depot");
    expect(d).toContain("driver_presence_seconds");
    expect(d).toContain("DispatchDriverReason");
  });

  it("B1 B2 S1 R305: one presence rule, eligible = an app offer is accepted, and the mapping is in DispatchDriverReason", () => {
    const r = String(schemas.DispatchDriverReason?.description);
    expect(r).toContain("driver_presence_seconds");
    expect(r).not.toContain("[À FIXER]");
    expect(r).toContain("300 s, 5 minutes, admin-editable, team decision G-40");
    expect(r).toContain("well above the interval at which the app sends positions");
    expect(r).not.toContain("G-41");
    expect(r).toContain("same code");
    for (const code of BLOCKS_APP) expect(r, code).toContain(`\`${code}\``);
    // iPhone only, app only; Android with recent requests is available (T13)
    expect(r).toMatch(/positionLost.*`ios`/s);
    expect(r).toContain("`via: phone`");
    expect(r).toMatch(/Android/);
    expect(r).toContain("T13");
    // phone lifts only these two
    expect(BLOCKS_APP.filter((c) => !BLOCKS_PHONE.includes(c)).sort()).toEqual([
      "callOnly",
      "positionLost",
    ]);
    expect(r).toMatch(/callOnly.*422/s);
    const elig = String(props("DispatchDriver").eligible?.description);
    expect(elig).toContain("`via: app`");
    expect(elig).toContain("DispatchDriverReason");
    expect(text(schemas.DispatchDriverReason?.enum)).toBe(JSON.stringify(REASONS));
    expect(String(schemas.DispatchDriver?.description)).not.toMatch(
      /except those a phone call lifts/,
    );
  });

  it("R302 G-40 round 1: position_at is the latest occurred_at capped at reception, so presence never moves backwards nor extends on a fast clock", () => {
    const pa = String(props("DispatchDriver").position_at?.description);
    expect(pa).toContain("latest");
    expect(pa).toMatch(/never moves backwards/);
    expect(pa).toContain("reception");
    expect(pa).toMatch(/never later than/);
    const pos = String(find("createPositions").op.description);
    expect(pos).toContain("latest");
    expect(pos).toMatch(/never moves backwards/);
    expect(pos).toContain("reception");
    const r = String(schemas.DispatchDriverReason?.description);
    expect(r).toContain("`position_at`");
    expect(r).toContain("server time");
  });

  it("R305 T21 round 1: a stale on-duty iPhone driver gets positionLost next to notAvailable, whether or not requests continue", () => {
    const r = String(schemas.DispatchDriverReason?.description);
    expect(r).toMatch(/positionLost[^;]*alongside `notAvailable`/s);
    expect(r).toMatch(/whether or not/);
    expect(r).toMatch(/array/);
    expect(String(props("DispatchDriver").reasons?.description)).toContain("alongside");
    // phone assignment stays refused for positionLost only with via: app
    expect(BLOCKS_APP.filter((c) => !BLOCKS_PHONE.includes(c))).toContain("positionLost");
  });

  it("round 1: an order with an active pickup mission answers alreadyAssigned everywhere; notAssignable is only a state other than confirmed", () => {
    const orderParam = String(
      ((components.parameters as Record<string, Json>).DispatchOrderId as Json).description,
    );
    const drivers = String(find("listDispatchDrivers").op.description);
    const assign = String(find("assignMission").op.description);
    for (const d of [orderParam, drivers, assign]) {
      expect(d).toContain("`alreadyAssigned`");
      expect(d).toContain("`notAssignable`");
      expect(d).not.toMatch(
        /active pickup mission,? answers 409 STATE_CONFLICT, reason `notAssignable`/,
      );
      expect(d).not.toMatch(/no active pickup mission, else[^.]*`notAssignable`/);
    }
    expect(drivers).toMatch(/not `confirmed`[^.]*`notAssignable`/);
    expect(drivers).toMatch(/active pickup mission[^.]*`alreadyAssigned`/);
  });

  it("R302 round 1: drivers_available is the drivers who pass every R302 check, papers included, with no active mission", () => {
    const d = String(props("DispatchQueueCounts").drivers_available?.description);
    expect(d).toContain("papers");
    expect(d).toContain("R302");
    expect(d).toMatch(/no active mission/);
    expect(d).toContain("zone");
  });

  it("round 1: a duplicate event_id in one batch is recorded once and the repeat is counted once in ignored", () => {
    const d = String(find("createPositions").op.description);
    expect(d).toMatch(/twice in the same batch|duplicate `event_id`/);
    expect(d).toMatch(/recorded once/);
    expect(d).toMatch(/repeat[^.]*`ignored`/);
  });

  it("R304 S2: cash reasons apply per leg: a pickup mission collects cash when the payment is cashPickup", () => {
    const d = String(find("assignMission").op.description);
    expect(d).toMatch(/cashPickup/);
    expect(d).toMatch(/pickup leg/);
    expect(d).toMatch(/delivery missions/);
    // COD or cashDelivery do not refuse a pickup mission
    expect(d).not.toMatch(/COD, or payment `cashPickup` or `cashDelivery`/);
    expect(String(schemas.DispatchDriverReason?.description)).toContain("cashPickup");
  });

  it("R303 G-32 G-39: the offer ends at expires_at, the worker re-offers, the alert is the admin setting after 3 refusals", () => {
    expect(Object.keys(props("Assignment"))).toEqual(expect.arrayContaining(["via", "expires_at"]));
    expect(schemas.Assignment?.required).not.toContain("via");
    const a = String(schemas.Assignment?.description);
    expect(a).toContain("expires_at");
    expect(a).toContain("G-32");
    expect(a).toContain("next eligible driver");
    const d = String(find("assignMission").op.description);
    expect(d).toContain("G-39");
    expect(d).toContain("mission_refusals_alert");
    expect(d).toContain("3 refused or expired offers");
    expect(String(props("Mission").expires_at?.description)).toContain("mission_refusals_alert");
  });

  it("R305 LIV-10: POST /v1/positions is a cahier route for the driver, replay by event, 100 items at most, personal data (D9, R405)", () => {
    const { op, method, path } = find("createPositions");
    expect(`${method} ${path}`).toBe("POST /v1/positions");
    expect(op["x-roles"]).toEqual(["driver"]);
    expect(op["x-cahier"]).toBe("cahier");
    expect(op["x-replay"]).toBe("event");
    expect(op.security).toEqual([{ sessionCookie: [] }, { driverBearer: [] }]);
    expect(Object.keys(op.responses as Json)).toEqual(
      expect.arrayContaining(["200", "400", "409"]),
    );
    const items = props("PositionBatch").items as Json;
    expect(items.maxItems).toBe(100);
    expect(String(items.description)).toContain("technical cap, not a business value");
    expect(Object.keys(props("PositionSample")).sort()).toEqual([
      "accuracy_m",
      "event_id",
      "lat",
      "lng",
      "occurred_at",
    ]);
    expect(schemas.PositionSample?.required).toEqual(
      expect.arrayContaining(["event_id", "occurred_at", "lat", "lng", "accuracy_m"]),
    );
    const d = String(op.description);
    expect(d).toContain("D9");
    expect(d).toContain("90 days");
    expect(d).toContain("R405");
    expect(d).toContain("eventReused");
    // S4: no 409 offDuty for the batch; each point is judged by occurred_at against the duty periods
    expect(d).not.toMatch(/409 STATE_CONFLICT on\s+`on_duty`/);
    expect(d).toContain("duty periods");
    expect(d).toContain("`ignored`");
    expect(d).toMatch(/never stored/);
    expect(d).toMatch(/duty history/);
    expect(String(props("PositionBatchResult").ignored?.description)).toContain("never stored");
    // BOR1: the dispatch map is the only read, the latest point of a driver on duty
    expect(d).not.toContain("seen by staff only");
    expect(d).toMatch(
      /Only the latest point of a driver on duty is read back, by the dispatch map/,
    );
    for (const f of ["lat", "lng", "accuracy_m"])
      expect(props("PositionSample")[f]?.type, f).toBe("number");
    expect(text(schemas.PositionBatch)).toContain("D9");
  });

  it("R301 to R305: regles.md has section 3 between sections 2 and 4, and the five rules in the cahier's words", () => {
    const regles = read(new URL("../../../docs/spec/regles.md", import.meta.url));
    const at = (h: string) => regles.indexOf(h);
    expect(at("### 2. Passer une commande")).toBeLessThan(at("### 3. Attribuer un livreur"));
    expect(at("### 3. Attribuer un livreur")).toBeLessThan(at("### 4. Remettre le colis"));
    for (const id of ["R301", "R302", "R303", "R304", "R305"])
      expect(regles).toMatch(new RegExp(`^\\| ${id} \\| `, "m"));
    for (const row of [
      "| R301 | Une mission part seulement pour une commande confirmée |",
      "| R302 | Le livreur est disponible, couvre la zone et conduit un véhicule adapté, avec assurance et visite à jour |",
      "| R303 | Sans réponse dans le temps fixé, la mission passe au livreur suivant. Des refus répétés alertent le responsable logistique |",
      "| R304 | Un livreur au plafond d'espèces, ou qui n'a pas remis sa caisse à temps, ne reçoit plus de mission avec encaissement |",
      "| R305 | Un livreur sur iPhone garde l'application ouverte pendant son service. Si sa position s'arrête, il est prévenu, le dispatch le voit et le contacte avant de lui proposer une mission |",
    ])
      expect(regles).toContain(row + "\n");
  });

  it("DR07 DR08 DR19: no existing route got wider roles, and every new route is a cahier route or an addition on purpose", () => {
    expect(rolesOf("assignMission")).not.toContain("agent");
    const additions = operations
      .filter((o) => o.op["x-cahier"] === "addition" && /dispatch|\/drivers/.test(o.path))
      .map((o) => o.id)
      .sort();
    expect(additions).toEqual([
      "cancelDriverPhoneRegistration", // ZB3, with closeDriverAccess, reopenDriverAccess and updateDriver
      "closeDriverAccess",
      "closeUnreachableDriver", // WA5
      "createDriver",
      "getDispatchMap",
      "getDriver",
      "getDriverCash",
      "getDriverPerformance",
      "getDriverPlanningForStaff",
      "getDriverProfile",
      "getDriverRatings",
      "getDriversReport", // XB3: /v1/reports/drivers
      "listDispatchChoices",
      "listDispatchDrivers",
      "listDispatchOffers",
      "listDispatchZones",
      "listDrivers",
      "listRoundDrivers",
      "openDriverPhoneRegistration",
      "pauseAutoDispatch", // ZA6 (BO-15), with resumeAutoDispatch
      "reopenDriverAccess",
      "resumeAutoDispatch",
      "setDriverWeeklyHours",
      "updateDriver",
      "updateDriverProfile",
    ]);
  });

  it("DR19 BO-11 GH-223: GET /v1/drivers is an addition read by Dir, Ops, Log, Adm, no replay, cursor pages", () => {
    const o = find("listDrivers");
    expect(o.path).toBe("/v1/drivers");
    expect(o.method).toBe("GET");
    expect(rolesOf("listDrivers")).toEqual(["admin", "logistics", "management", "operations"]);
    expect(o.op["x-cahier"]).toBe("addition");
    expect(o.op["x-replay"]).toBe("none");
    expect(text(o.op.parameters)).toContain("components/parameters/Cursor");
    expect(text(o.op.parameters)).toContain("components/parameters/Limit");
    expect(String(o.op.description)).toContain("DR19");
  });

  it("BO-11 GH-223: a driver row has the profile fields and the paper states, no device id", () => {
    expect(Object.keys(props("DriverListItem")).sort()).toEqual([
      "access_closed_at", // ZB3
      "device_platform",
      "driver_id",
      "inspection_until",
      "insurance_until",
      "last_seen_at",
      "licence_until",
      "name",
      "on_duty",
      "papers",
      "phone",
      "phone_registration_until",
      "renewals",
      "vehicle",
      "vehicle_kind",
      "zones",
    ]);
    expect(text(props("DriverListItem").vehicle)).toContain("VehicleRef");
    expect(Object.keys(props("DriverListItem"))).not.toContain("device_id");
    expect(text(props("DriverListItem").device_platform)).toContain("last_seen_at");
    expect(text(props("DriverListItem").device_platform)).toContain('"null"');
    expect(text(props("DriverListItem").last_seen_at)).toContain('"null"');
    expect(text(props("DriverListItem").vehicle_kind)).toContain("VehicleKind");
    expect(text(props("DriverListItem").insurance_until)).toContain('"format":"date"');
    expect(schemas.DriverList?.required).toEqual(["items", "next_cursor", "renewals_total"]);
  });

  it("DR19 BO-11 GH-223: GET /v1/drivers/{id} returns one list row, same roles as the list, 404 when unknown", () => {
    const o = find("getDriver");
    expect(o.path).toBe("/v1/drivers/{id}");
    expect(o.method).toBe("GET");
    expect(rolesOf("getDriver")).toEqual(rolesOf("listDrivers"));
    expect(o.op.tags).toEqual(find("listDrivers").op.tags);
    expect(o.op["x-cahier"]).toBe("addition");
    expect(o.op["x-replay"]).toBe("none");
    expect(text(o.op.parameters)).toContain("components/parameters/DriverId");
    const ref = (r: Json) =>
      (((r["200"] as Json).content as Json)["application/json"] as Json).schema as Json;
    const itemRef = ((props("DriverList").items as Json).items as Json).$ref;
    expect(itemRef).toBe("#/components/schemas/DriverListItem");
    expect(ref(o.op.responses as Json).$ref).toBe("#/components/schemas/DriverListItem");
    expect(ref(find("listDrivers").op.responses as Json).$ref).toBe(
      "#/components/schemas/DriverList",
    );
    expect(Object.keys(o.op.responses as Json)).toEqual(
      expect.arrayContaining(["200", "400", "401", "403", "404", "500"]),
    );
    expect(String(o.op.description)).toContain("DR19");
  });

  it("BO-11 GH-223: GET /v1/devices has an optional driver_id uuid filter and keeps its roles", () => {
    const p = parametersOf(find("listDevices").op).find((x) => x.name === "driver_id");
    expect(p).toBeDefined();
    expect(p?.in).toBe("query");
    expect(p?.required ?? false).toBe(false);
    expect(text(p?.schema)).toMatch(/uuid|ResourceId/);
    const d = String(p?.description);
    expect(d).toMatch(/unknown driver_id/);
    expect(d).toMatch(/another driver's id/);
    expect(d).toMatch(/200 with an empty page/);
    expect(d).toMatch(/never 403 or 404/);
    const resp = find("listDevices").op.responses as Json;
    expect(Object.keys(resp)).toContain("200");
    expect(Object.keys(resp)).not.toContain("404");
    expect(rolesOf("listDevices")).toEqual(["admin", "driver", "logistics"]);
  });

  it("R302 GH-223: paper states are ok, expired, missing; an insurance or inspection expired or missing blocks assignment, the licence never; GES-03 is L2", () => {
    expect(schemas.PaperState?.enum).toEqual(["ok", "expired", "missing"]);
    const d = String(schemas.PaperState?.description);
    expect(d).toContain("R302");
    expect(d).not.toMatch(/GES-03|30 days|expiresSoon/);
    const desc = String(find("listDrivers").op.description);
    expect(desc).toContain("missing");
    expect(desc).toContain("R302");
    expect(desc).not.toMatch(/GES-03|expiresSoon/);
    expect(desc).toContain("DR19");
    expect(desc).toMatch(/`phone`[^.]*DR19[^.]*dispatch-drivers/s);
    expect(Object.keys(props("DriverPapers")).sort()).toEqual([
      "inspection",
      "insurance",
      "licence",
    ]);
    expect(schemas.DriverPapers?.required).toEqual(["licence", "insurance", "inspection"]);
    expect(d).toContain("the licence never does");
    expect(desc).toContain("a licence does not");
    expect(schemas.DriverPaperKind?.enum).toEqual(["licence", "insurance", "inspection"]);
    expect(schemas.DriverPaperRenewal?.required).toEqual(["paper", "until", "days_left"]);
  });

  it("BO-11 DR19: the performance of a driver is an addition read by Dir, Ops, Log, Adm, counts only, no replay, 404", () => {
    const o = find("getDriverPerformance");
    expect([o.method, o.path]).toEqual(["GET", "/v1/drivers/{id}/performance"]);
    expect(rolesOf("getDriverPerformance")).toEqual(rolesOf("listDrivers"));
    expect([o.op["x-cahier"], o.op["x-replay"]]).toEqual(["addition", "none"]);
    expect(Object.keys(o.op.responses as Json)).toEqual(
      expect.arrayContaining(["200", "400", "401", "403", "404", "500"]),
    );
    expect(schemas.DriverPerformance?.required).toEqual([
      "driver_id",
      "from",
      "to",
      "missions",
      "succeeded",
      "deliveries_timed",
      "deliveries_on_time",
      "ratings",
      "stars_total",
    ]);
  });

  it("ESP-07 XC3: a delivery is rated once, by the customer (PUT, replay by state) or the recipient's link; staff of DR19 read it, no name leaves", () => {
    const read = find("getOrderRating");
    const write = find("rateOrder");
    expect([read.path, write.method]).toEqual(["/v1/orders/{id}/rating", "PUT"]);
    expect(write.op["x-replay"]).toBe("state");
    for (const o of [read, write])
      expect(rolesOf(String(o.op.operationId))).toEqual(rolesOf("getOrderProofs"));
    expect(rolesOf("getDriverRatings")).toEqual(rolesOf("getDriverPerformance"));
    expect([schemas.RatingStars?.minimum, schemas.RatingStars?.maximum]).toEqual([1, 5]);
    expect(Object.keys(props("OrderRatingInput"))).toEqual(["stars", "tags", "comment"]);
    expect(Object.keys(props("RecipientLinkUpdate"))).toContain("rating");
    expect(Object.keys(props("DriverRating")).sort()).toEqual([
      "comment",
      "id",
      "order_id",
      "rated_at",
      "rated_by",
      "stars",
      "tags",
      "tracking_number",
    ]);
    // AC15: the first name alone, and never on the recipient's link.
    expect(Object.keys(props("OrderRating")).filter((k) => k.includes("driver"))).toEqual([
      "driver_first_name",
    ]);
    expect(Object.keys(props("RecipientRating"))).toEqual(["state", "stars"]);
  });

  it("ZB7: the notes of an order are read and written by the five of DR03 with their session; no read of anyone else carries one", () => {
    for (const [id, method, replay] of [
      ["listOrderNotes", "GET", "none"],
      ["createOrderNote", "POST", "key"],
    ]) {
      const o = find(id!);
      expect([o.method, o.path, o.op["x-replay"], o.op["x-cahier"]]).toEqual([
        method,
        "/v1/orders/{id}/notes",
        replay,
        "addition",
      ]);
      expect([...(rolesOf(id!) as string[])].sort(), id).toEqual(
        ["admin", "agent", "customer_service", "logistics", "operations"].sort(),
      );
      // no security of its own: the session cookie, never a bearer (driver, app, partner)
      expect(o.op.security, id).toBeUndefined();
    }

    // Every schema that the other reads of an order, and the webhooks, can answer with.
    const reached = new Set<string>();
    const properties = new Set<string>();
    const walk = (node: unknown, owner: string): void => {
      if (!node || typeof node !== "object") return;
      const n = node as Json;
      if (typeof n.$ref === "string") {
        const name = refName(n.$ref);
        if (reached.has(name)) return;
        reached.add(name);
        walk(schemas[name], name);
        return;
      }
      for (const key of Object.keys((n.properties ?? {}) as Json))
        if (/note/i.test(key)) properties.add(`${owner}.${key}`);
      for (const value of Object.values(n)) walk(value, owner);
    };
    for (const id of [
      "getOrder",
      "listOrders",
      "getTracking",
      "getRecipientLink",
      "getRecipientLinkDriver",
      "getPartnerOrder",
      "listPartnerOrders",
      "listMissions",
    ])
      walk((find(id).op.responses as Json)["200"], id);
    for (const name of ["OrderStaff", "WebhookEvent"]) {
      expect(schemas[name], name).toBeDefined();
      walk({ $ref: `#/components/schemas/${name}` }, name);
    }
    for (const name of ["OrderDetail", "OrderStaff", "PublicTracking", "PartnerOrder"])
      expect(reached).toContain(name);
    expect([...reached].filter((n) => n.startsWith("OrderNote"))).toEqual([]);
    // the one note that exists there is of an address (the driver reads it at the door), not of the team
    expect([...properties].sort()).toEqual(["MissionStop.note"]);
  });

  it("ESP-07 XC4: the chat is between the customer who ordered and the driver of the mission; no staff, no link, no phone, no name of the customer", () => {
    for (const [side, who] of [
      ["Order", ["individual", "merchant"]],
      ["Mission", ["driver"]],
    ] as const) {
      const base = `/v1/${side.toLowerCase()}s/{id}/chat`;
      const all = [
        [`get${side}Chat`, "GET", base, "none"],
        [`send${side}ChatMessage`, "POST", `${base}/messages`, "key"],
        [`read${side}Chat`, "PUT", `${base}/read`, "state"],
      ];
      for (const [id, method, path, replay] of all) {
        const o = find(id!);
        expect([o.method, o.path, o.op["x-replay"], o.op["x-cahier"]]).toEqual([
          method,
          path,
          replay,
          "addition",
        ]);
        expect([...(rolesOf(id!) as string[])].sort(), id).toEqual([...who]);
      }
    }
    expect(Object.keys(props("OrderChat"))).toEqual([
      "state",
      "driver_first_name",
      "unread",
      "messages",
    ]);
    expect(Object.keys(props("OrderChatMessage"))).toEqual([
      "id",
      "from",
      "text",
      "sent_at",
      "earlier",
    ]);
    expect(Object.keys(props("MissionChat"))).toEqual(["state", "unread", "messages"]);
    expect(Object.keys(props("MissionChatMessage"))).toEqual(["id", "from", "text", "sent_at"]);
    // The answer kept for the Idempotency-Key and the live events hold no text.
    expect(Object.keys(props("ChatMessageSent"))).toEqual(["id", "sent_at"]);
    expect(Object.keys(props("LiveOrderMessage"))).toEqual(["order_id", "from"]);
    expect(Object.keys(props("LiveDriverMessage"))).toEqual(["mission_id", "from"]);
  });

  it("SUI-08: a masked call is asked with a key and no body, and no answer of it holds a phone", () => {
    const mine = find("createOrderCall");
    const theirs = find("createMissionCall");
    expect([mine.method, mine.path]).toEqual(["POST", "/v1/orders/{id}/calls"]);
    expect([theirs.method, theirs.path]).toEqual(["POST", "/v1/missions/{id}/calls"]);
    expect(rolesOf("createOrderCall")).toEqual(rolesOf("sendOrderChatMessage"));
    expect(rolesOf("createMissionCall")).toEqual(["driver"]);
    for (const [o, chat] of [
      [mine, find("sendOrderChatMessage")],
      [theirs, find("sendMissionChatMessage")],
    ] as const) {
      expect([o.op["x-cahier"], o.op["x-replay"]]).toEqual(["addition", "key"]);
      expect(o.op.security).toEqual(chat.op.security);
      expect(o.op.requestBody).toBeUndefined();
      expect(Object.keys(o.op.responses as object)).toContain("503");
    }
    expect(Object.keys(props("CallRequested"))).toEqual(["id", "requested_at"]);
  });

  it("SUI-06: the driver of a delivery under way is read by the two customer roles or the recipient's link, never by the tracking", () => {
    const mine = find("getOrderDriver");
    const link = find("getRecipientLinkDriver");
    expect([mine.method, mine.path]).toEqual(["GET", "/v1/orders/{id}/driver"]);
    expect([link.method, link.path]).toEqual(["GET", "/v1/recipient-links/{token}/driver"]);
    expect(rolesOf("getOrderDriver")).toEqual(rolesOf("getOrderProofs"));
    expect(rolesOf("getRecipientLinkDriver")).toEqual(rolesOf("getRecipientLink"));
    for (const o of [mine, link])
      expect([o.op["x-cahier"], o.op["x-replay"]]).toEqual(["addition", "none"]);
    expect(Object.keys(props("DeliveryDriver"))).toEqual([
      "state",
      "first_name",
      "position",
      "destination",
      "can_call",
    ]);
    expect(Object.keys(props("DeliveryDriverPosition"))).toEqual(["lat", "lng", "at"]);
    expect(Object.keys(props("DeliveryPoint"))).toEqual(["lat", "lng"]);
    // R405: neither the public tracking nor the link's page carries a driver.
    for (const n of ["PublicTracking", "RecipientLink"]) {
      expect(Object.keys(props(n)).length, n).toBeGreaterThan(0);
      expect(
        Object.keys(props(n)).filter((k) => k.includes("driver")),
        n,
      ).toEqual([]);
    }
  });

  it("LIV-08: the receipt of the cash paid is read by the two customer roles or on the recipient's link, never by the tracking nor the staff", () => {
    const o = find("getOrderCashReceipts");
    expect([o.method, o.path]).toEqual(["GET", "/v1/orders/{id}/cash-receipts"]);
    expect(rolesOf("getOrderCashReceipts")).toEqual(["individual", "merchant"]);
    expect([o.op["x-cahier"], o.op["x-replay"]]).toEqual(["addition", "none"]);
    // Neither the driver, nor the expected amount, nor the reason of a difference.
    expect(Object.keys(props("PaidCashReceipt"))).toEqual([
      "paid_by",
      "amount_millimes",
      "freight_millimes",
      "cod_millimes",
      "paid_at",
    ]);
    expect(Object.keys(props("RecipientLink"))).toContain("cash_receipts");
    for (const n of ["PublicTracking", "Order"])
      expect(
        Object.keys(props(n)).filter((k) => k.includes("receipt")),
        n,
      ).toEqual([]);
  });

  it("BO-11 DR27: the cash of a driver is an addition read by the five cash readers, never Admin or the driver, no replay, 404", () => {
    const o = find("getDriverCash");
    expect([o.method, o.path]).toEqual(["GET", "/v1/drivers/{id}/cash"]);
    expect(rolesOf("getDriverCash")).toEqual([
      "accountant",
      "cashier",
      "logistics",
      "management",
      "operations",
    ]);
    expect([o.op["x-cahier"], o.op["x-replay"]]).toEqual(["addition", "none"]);
    expect(Object.keys(o.op.responses as Json)).toEqual(
      expect.arrayContaining(["200", "400", "401", "403", "404", "500"]),
    );
    expect(schemas.DriverCash?.required).toEqual([
      "driver_id",
      "ceilings",
      "committed",
      "handover_due_at",
      "late",
      "gaps",
    ]);
  });

  it("GH-223: no active_device_id in the drivers schemas; device_platform is the device with the latest last_seen_at", () => {
    for (const n of ["DriverListItem", "DriverProfile", "DispatchDriver"]) {
      if (schemas[n]) expect(text(schemas[n]), n).not.toContain("active_device_id");
    }
    for (const n of ["DriverListItem", "DispatchDriver"]) {
      expect(text(props(n).device_platform), n).toContain("most recent `last_seen_at`");
      expect(text(props(n).device_platform), n).not.toContain("latest device");
      expect(text(props(n).device_platform), n).toContain("enrol");
    }
    expect(text(props("DispatchDriver").last_seen_at)).toContain("driver_devices.last_seen_at");
    expect(text(props("DispatchDriver").last_seen_at)).toContain("no single active phone");
    expect(String(find("assignMission").op.description)).toContain("`accepted_at`");
    expect(text(props("DriverListItem").zones)).toContain("the `id` of a zone of `GET /v1/zones`");
    expect(text(props("DriverProfile").zones)).toContain("the `id` of a zone of `GET /v1/zones`");
  });

  it("GH-223: the zones route uses the same tag as zone-checks", () => {
    expect(find("listZones").op.tags).toEqual(find("createZoneCheck")?.op.tags ?? ["pricing"]);
  });

  it("DR18 GH-223: GET /v1/zones is the cahier route, read by Admin, Ops, Log, Dir, no replay", () => {
    const o = find("listZones");
    expect(o.path).toBe("/v1/zones");
    expect(rolesOf("listZones")).toEqual(["admin", "logistics", "management", "operations"]);
    expect(o.op["x-cahier"]).not.toBe("addition");
    expect(o.op["x-replay"]).toBe("none");
    expect(String(o.op.description)).toContain("Agent");
    expect(Object.keys(props("ZoneStaff")).sort()).toEqual([
      "active",
      "governorate",
      "governorate_ar",
      "governorate_en",
      "id",
      "name",
      "name_ar",
      "name_en",
    ]);
    expect(schemas.ZoneStaff?.required).toContain("active");
  });
});

describe("GH-230 P1c: mission events, photos and the parcel queue", () => {
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const required = (name: string) => (schemas[name]?.required ?? []) as string[];
  const op = (id: string) => operations.find((o) => o.id === id);
  const description = (id: string) => String(op(id)?.op.description);
  const ref = (name: string) => `#/components/schemas/${name}`;
  const text = (value: unknown) => JSON.stringify(value);
  const variants = (schemas.MissionEventRequest?.oneOf ?? []) as Json[];
  const answerRefOf = (id: string, status: string): string | undefined =>
    (
      (((op(id)?.op.responses as Json)[status] as Json | undefined)?.content as Json | undefined)?.[
        "application/json"
      ] as Json | undefined
    )?.schema
      ? ((
          (
            (((op(id)?.op.responses as Json)[status] as Json).content as Json)[
              "application/json"
            ] as Json
          ).schema as Json
        ).$ref as string)
      : undefined;

  it("the body is a oneOf of four variants discriminated by `type`, one per event type, every one with event_id, occurred_at, client_sent_at and position", () => {
    expect(variants.map((v) => v.$ref)).toEqual([
      ref("MissionEventArrived"),
      ref("MissionEventPickedUp"),
      ref("MissionEventPickupFailed"),
      ref("MissionEventDeliveryFailed"),
    ]);
    expect((schemas.MissionEventRequest?.discriminator as Json).propertyName).toBe("type");
    const types = ["arrived", "pickedUp", "pickupFailed", "deliveryFailed"];
    const names = [
      "MissionEventArrived",
      "MissionEventPickedUp",
      "MissionEventPickupFailed",
      "MissionEventDeliveryFailed",
    ];
    names.forEach((name, i) => {
      expect(props(name).type, name).toMatchObject({ const: types[i] });
      expect(required(name), name).toEqual(
        expect.arrayContaining(["event_id", "occurred_at", "type"]),
      );
      expect(required(name), name).not.toContain("position");
      expect(required(name), name).not.toContain("client_sent_at");
      expect(props(name).position, name).toMatchObject({ $ref: ref("MissionPosition") });
      expect(props(name).client_sent_at, name).toMatchObject({ $ref: ref("UtcTimestamp") });
      expect(schemas[name]?.additionalProperties, name).toBe(false);
    });
    expect(required("MissionPosition")).toEqual(["lat", "lng", "accuracy_m"]);
  });

  it("pickedUp carries barcodes; pickupFailed needs a R502 reason code, a note for `other` and a photo", () => {
    expect(required("MissionEventPickedUp")).toContain("parcels");
    expect(props("MissionEventPickedUp").parcels).toMatchObject({ type: "array", minItems: 1 });
    expect(required("MissionEventPickupFailed")).toEqual(
      expect.arrayContaining(["reason_code", "photo_id"]),
    );
    expect(required("MissionEventPickupFailed")).not.toContain("reason_note");
    expect(props("MissionEventPickupFailed").reason_code).toMatchObject({
      $ref: ref("FailureReasonCode"),
    });
    expect(schemas.FailureReasonCode?.enum).toEqual([...FAILURE_REASONS]);
    expect(text(props("MissionEventPickupFailed").reason_note)).toMatch(/`other`/);
  });

  it("the delivery proof is not a mission event: POST /v1/parcels/{id}/proofs carries it (cahier route, driver, replay by event)", () => {
    expect(schemas).not.toHaveProperty("MissionEventDelivered");
    expect(schemas).not.toHaveProperty("DeliveredParcel");
    expect(text(schemas.MissionEventRequest)).not.toContain("delivered");
    const o = op("createParcelProof");
    expect(o?.path).toBe("/v1/parcels/{id}/proofs");
    expect(o?.method).toBe("POST");
    expect(o?.op["x-cahier"]).toBe("cahier");
    expect(o?.op["x-roles"]).toEqual(["driver"]);
    expect(o?.op["x-replay"]).toBe("event");
    expect(required("ParcelProofRequest")).toEqual([
      "event_id",
      "occurred_at",
      "client_sent_at",
      "proof",
    ]);
    expect(props("ParcelProofRequest").position).toMatchObject({ $ref: ref("MissionPosition") });
    expect(props("ParcelProofRequest").proof).toMatchObject({ $ref: ref("DeliveryProof") });
    expect(required("DeliveryProofCode")).toEqual([
      "kind",
      "code",
      "checked_offline",
      "offline_failed_attempts",
    ]);
    expect(props("DeliveryProofCode").kind).toMatchObject({ const: "code" });
    expect(required("DeliveryProofPhoto")).toEqual(["kind", "photo_id"]);
    expect(props("DeliveryProofPhoto").kind).toMatchObject({ const: "photo" });
    expect(required("DeliveryProofSignatureAndPhoto")).toEqual([
      "kind",
      "signature_photo_id",
      "photo_id",
    ]);
    expect(props("DeliveryProofSignatureAndPhoto").kind).toMatchObject({
      const: "signatureAndPhoto",
    });
    expect(schemas.DeliveryProof?.discriminator).toMatchObject({ propertyName: "kind" });
    expect(description("createParcelProof")).toMatch(/proofKindNotAllowed/);
    expect(description("createParcelProof")).toMatch(/proof_distance_alert_m/);
    expect(description("createParcelProof")).toMatch(/driver_alerts_escalate_count/);
    expect(description("createParcelProof")).toMatch(/driver_alerts_window_hours/);
    expect(description("createMissionEvent")).toMatch(
      /every parcel has a verified proof or a `deliveryFailed`/,
    );
    expect(text(props("MissionEventDeliveryFailed").parcels)).toContain(ref("FailedParcel"));
    expect(required("FailedParcel")).toEqual(
      expect.arrayContaining(["parcel_id", "reason_code", "photo_id", "offline_failed_attempts"]),
    );
    expect(required("FailedParcel")).not.toContain("reason_note");
  });

  it("the event answer is still the Mission; the proof answers proof_status and reason, 200 for an offline proof and 422 codeInvalid for an online one", () => {
    expect(answerRefOf("createMissionEvent", "200")).toBe(ref("Mission"));
    expect(props("Mission")).not.toHaveProperty("proof_results");
    expect(answerRefOf("createParcelProof", "200")).toBe(ref("ProofResult"));
    expect(required("ProofResult")).toEqual([
      "parcel_id",
      "proof_status",
      "reason",
      "mission_status",
    ]);
    expect(schemas.ProofStatus?.enum).toEqual(["verified", "rejected"]);
    expect(schemas.ProofRejectReason?.enum).toEqual([
      "codeInvalid",
      "timeOutOfWindow",
      "clockUntrusted",
      "missionEnded",
      "stateChanged",
    ]);
    const d = description("createParcelProof");
    expect(d).toMatch(/200 and not 422/);
    expect(d).toMatch(/422 RULE_REFUSED on `proof\.code` with the reason `codeInvalid`/);
    expect(d).toMatch(/`code_verified`/);
    expect(Object.keys(op("createParcelProof")?.op.responses as Json)).toEqual(
      expect.arrayContaining(["200", "400", "404", "409", "422"]),
    );
    expect(description("createMissionEvent")).toMatch(/The order of the answers/);
    expect(Object.keys(op("createMissionEvent")?.op.responses as Json)).not.toContain("422");
  });

  it("every value the cahier does not give is a server setting marked PROVISIONAL or [À FIXER], never a number stated as fact", () => {
    const d = description("createParcelProof");
    expect(d).toMatch(/R401[^.]*\[À FIXER\]/);
    expect(d).toMatch(/R403[^.]*\[À FIXER\]/);
    expect(d).toContain("PROVISIONAL");
    const check = text(schemas.OfflineCheck);
    expect(check).toContain("PROVISIONAL");
    expect(check).toMatch(/\[À FIXER\]/);
    expect(schemas.OfflineCheck?.properties).not.toHaveProperty("max_attempts.default");
    expect(text(props("DeliveryProofCode").code)).toMatch(/4 digits|four digits/);
  });

  it("MissionParcels may list the parcels with a nullable offline_check, on a delivery mission the driver accepted only", () => {
    expect(required("MissionParcels")).toEqual(["count", "size", "weight_grams"]);
    expect(text(props("MissionParcels").items)).toContain(ref("MissionParcel"));
    expect(required("MissionParcel")).toEqual([
      "parcel_id",
      "barcode",
      "outcome",
      "offline_check",
      "agent_validation",
    ]);
    expect(text(props("MissionParcel").offline_check)).toContain('"null"');
    expect(required("OfflineCheck")).toEqual([
      "alg",
      "salt",
      "iterations",
      "fingerprint",
      "max_attempts",
      "valid_until",
    ]);
    expect(props("OfflineCheck").alg).toMatchObject({ const: "pbkdf2-sha256-t8" });
    expect(text(props("MissionParcel").offline_check)).toMatch(/never in an offer/);
    expect(text(schemas.MissionKind)).toMatch(/R304/);
  });

  it("POST /v1/missions/{id}/photos: multipart, one jpeg or png of 5 MB at most, answers photo_id, usable once", () => {
    const o = op("createMissionPhoto");
    const content = (o?.op.requestBody as Json).content as Json;
    expect(Object.keys(content)).toEqual(["multipart/form-data"]);
    expect(JSON.stringify(content)).toContain("image/jpeg, image/png");
    expect(o?.op.responses as Json).toHaveProperty("201");
    expect(required("MissionPhotoCreated")).toEqual(["photo_id"]);
    const d = description("createMissionPhoto");
    expect(d).toMatch(/5 MB/);
    expect(d).toMatch(/once/);
    expect(d).toMatch(/scanned/);
  });

  it("GH-230 review: R401 counts rejected offline proofs, then agentRequired before any compare (B2)", () => {
    const d = description("createParcelProof");
    expect(d).toMatch(
      /A rejected offline\s+proof with the reason `codeInvalid` is a rejected proof for the gate \(a time rejection is not\)/,
    );
    expect(d).toMatch(/The gate closes\s+ONLY on a wrong code \(R401/);
    expect(d).toMatch(/proof rejected with the reason `codeInvalid`, or whose failure count/);
    expect(d).toMatch(
      /422 RULE_REFUSED `agentRequired` for any further proof,\s+online or offline, before the code is compared/,
    );
    expect(d).toMatch(
      /adds its `offline_failed_attempts`, then its own\s+guess, to the count before the compare/,
    );
  });

  it("GH-230 review: the error order is written, replay first, offline queue items drain with 200 (B3, S2)", () => {
    const d = description("createParcelProof");
    expect(d).toMatch(/The order of the answers, the first that applies/);
    const at = (s: string) => d.search(new RegExp(s.replace(/ /g, "\\s+")));
    expect(at("3\\. Replay, before any state check")).toBeGreaterThan(at("2\\. 404"));
    expect(at("5\\. A state that no longer allows")).toBeGreaterThan(at("3\\. Replay"));
    expect(at("6\\. The R401 gate")).toBeGreaterThan(at("5\\. A state"));
    expect(d).toMatch(/found in any state/);
    expect(d).toMatch(/captured after it answers 200 `rejected` with the reason\s+`missionEnded`/);
    expect(d).toMatch(/recorded under its `event_id`/);
    const photo = description("createMissionPhoto");
    expect(photo).toMatch(/200 `MissionPhotoNotStored`/);
    expect(photo).toMatch(/replay of the `Idempotency-Key`/);
    expect(schemas.MissionPhotoNotStored?.required).toEqual(["stored", "reason"]);
    expect(Object.keys(op("createMissionPhoto")?.op.responses as Json)).toContain("200");
    expect(description("createMissionEvent")).toMatch(/clockUntrusted/);
  });

  it("GH-230 review: the delivery leg states and the end path of a rejected parcel are written (B4, S4)", () => {
    const m = String(schemas.Mission?.description);
    expect(m).toMatch(/The delivery leg/);
    expect(m).toMatch(/`taken` or\s+`at_depot`/);
    expect(m).toMatch(/accepts it/);
    expect(m).toMatch(/`in_transit`/);
    expect(description("acceptMission")).toMatch(/`in_transit`/);
    expect(description("createMissionEvent")).toMatch(/needs each named parcel `in_transit`/);
    const d = description("createParcelProof");
    expect(d).toMatch(/settled by an agent/);
    expect(d).toMatch(/ends by the driver's `deliveryFailed`/);
    expect(String(schemas.MissionEventPickedUp?.description)).toMatch(
      /`canceled`[^.]*jamais remis au livreur/,
    );
  });

  it("GH-230 round 2: no delivery-leg reassignment in L1, cancel time compared, provisional departure (N1, N2)", () => {
    const m = String(schemas.Mission?.description);
    expect(m).toMatch(/L1 has NO removal or reassignment of a delivery-leg driver/);
    expect(m).toMatch(/records `deliveryFailed` with a reason/);
    expect(m).toMatch(/line 47 lets such a parcel go only/);
    expect(m).toMatch(/PROVISIONAL team choice/);
    expect(m).toMatch(/created `proposed` \(he accepts it like any offer\)/);
    expect(m).toMatch(/if it is still\s+`picked_up`/);
    expect(description("acceptMission")).toMatch(/PROVISIONAL team choice/);
    expect(description("createMissionPhoto")).toMatch(/never reassigned in L1/);
    const d = description("createParcelProof");
    expect(d).not.toMatch(/mission reassigned/);
    expect(d).toMatch(/compared with the moment the\s+state ended/);
    expect(d).toMatch(
      /captured before that moment, but received after the parcel left `in_transit`/,
    );
    expect(d).toMatch(
      /A `missionEnded` rejection makes no compare,\s+does not count for R401 and does not trigger the `agentRequired` gate/,
    );
    expect(d).toMatch(/the code is NOT compared/);
    expect(d).toMatch(/still `verified` \(T53\)/);
    expect(d).toMatch(/`offline_check` is null/);
    expect(d).toMatch(/atomically under a row lock/);
  });

  it("GH-230 round 3: end paths of a rejected parcel, late offline proofs change no state, one rule for the count, no delivery unassign (R3-B1, R3-B2, S1, S2)", () => {
    const d = description("createParcelProof");
    expect(d).not.toMatch(/returns it/);
    expect(d).toMatch(/`in_transit` does not go to `returning`/);
    expect(d).toMatch(/`POST \/v1\/parcels\/\{id\}\/loss-declarations`/);
    expect(d).toMatch(/Perdu is allowed from `in_transit`, regles\.md line 47/);
    expect(d).toMatch(
      /changes no state, whatever the code: the parcel does not move to `handed_over`/,
    );
    expect(d).toMatch(
      /200 `rejected` with the reason\s+`stateChanged`, an agent alert goes out \(R407\)/,
    );
    expect(d).toMatch(
      /makes no compare and adds no guess of its own to the count; the phone's reported `offline_failed_attempts` are added/,
    );
    expect(d).not.toMatch(/counts as a failure \(R401\): the count includes it/);
    const m = String(schemas.Mission?.description);
    expect(m).not.toMatch(/existing staff routes/);
    expect(m).toMatch(
      /A staff-side `deliveryFailed`\s+does not exist in this slice \(follow-up ticket\)/,
    );
    expect(m).toMatch(/only staff move for an `in_transit` parcel is the loss\s+declaration/);
    expect(description("unassignMission")).toMatch(
      /`kind: delivery` is taken back only while it is `proposed`[\s\S]*`notUnassignable`/,
    );
  });

  it("BOR6 DR09 DR10: the parcels screen reads with the roles of listParcels and writes with those of returnParcel", () => {
    const roles = (id: string) => [...((op(id)?.op["x-roles"] ?? []) as string[])].sort();
    expect(roles("getParcel")).toEqual(roles("listParcels"));
    for (const id of ["receiveParcel", "weighParcel"])
      expect(roles(id), id).toEqual(roles("returnParcel"));
    expect(roles("listDispatchOffers")).toEqual(roles("listDispatchQueue"));
    expect(description("listParcels")).toMatch(/Exactly one of `status`, `queue` and `q`/);
  });

  it("GH-230 review: the offline fingerprint derivation is pinned, with a vector recomputed here (B5, S1)", () => {
    const text2 = String(schemas.OfflineCheck?.description);
    const salt = Buffer.from([...Array(16).keys()]);
    const parcelId = "0c8d6f2a-9b3e-4d71-8f5a-1e2b3c4d5e6f";
    const idBytes = Buffer.from(parcelId.replace(/-/g, ""), "hex");
    expect(idBytes.length).toBe(16);
    const key = pbkdf2Sync(
      Buffer.from("4821", "ascii"),
      Buffer.concat([salt, idBytes]),
      100_000,
      32,
      "sha256",
    );
    expect(text2).toContain(key.toString("hex"));
    expect(text2).toContain(salt.toString("base64url"));
    expect(text2).toContain(parcelId);
    expect(key.toString("hex").slice(0, 2)).toBe("b6");
    expect(text2).toMatch(/fingerprint `b6`/);
    expect(text2).toMatch(/no\s+`info` input/);
    expect(text(props("OfflineCheck").alg)).toMatch(/dkLen 32/);
    expect(text(props("OfflineCheck").iterations)).toMatch(/Not the current setting/);
    expect(props("OfflineCheck").max_attempts).toMatchObject({ minimum: 1 });
    expect(text(props("MissionParcel").offline_check)).toMatch(
      /Null when the parcel has no attempt left/,
    );
    expect(text(props("OfflineCheck").max_attempts)).toMatch(/server compares with its own count/);
  });

  it("GH-230 review: gaps are stated, not hidden (S3)", () => {
    expect(String(schemas.ParcelProofRequest?.description)).toMatch(/LIV-07/);
    expect(description("createParcelProof")).not.toMatch(/not in this version \(follow-up\)/);
    expect(description("createParcelProof")).toMatch(
      /`proofKindNotAllowed` on the field `proof\.kind`/,
    );
  });

  it("RA13 R504 R505: an import report names the three fees of its orders, and the real send can carry those the merchant saw", () => {
    expect(required("OrderImport")).toContain("announced_fees");
    expect(props("OrderImport").announced_fees).toMatchObject({
      oneOf: [{ $ref: "#/components/schemas/AnnouncedFees" }, { type: "null" }],
    });
    for (const name of ["retry", "return", "travel"]) {
      const field = `accepted_${name}_fee_millimes`;
      expect(props("OrderImportInput")[field], field).toMatchObject({
        $ref: "#/components/schemas/Money",
      });
      expect(required("OrderImportInput"), field).not.toContain(field);
      expect(description("createOrderImport"), field).toContain(`\`${field}\``);
    }
  });

  it("R504 R505: a quote always carries the three fees it announces, and an invoice can bill a new attempt", () => {
    expect(required("Quote")).toContain("announced_fees");
    const fees = schemas.AnnouncedFees as Json;
    expect(props("Quote").announced_fees).toMatchObject({
      $ref: "#/components/schemas/AnnouncedFees",
    });
    const names = ["retry_fee_millimes", "return_fee_millimes", "travel_fee_millimes"];
    expect(fees.required).toEqual(names);
    expect(fees.additionalProperties).toBe(false);
    expect(Object.keys(fees.properties as Json)).toEqual(names);
    for (const name of names)
      expect((fees.properties as Record<string, Json>)[name], name).toMatchObject({
        $ref: "#/components/schemas/Money",
      });
    // R401 D8: the threshold the quote was made with, always present, null when there is none
    expect(required("Quote")).toContain("code_value_threshold_millimes");
    expect((schemas.InvoiceLineKind as { enum: string[] }).enum).toEqual([
      "freight",
      "returnFee",
      "cancelFee",
      "travelFee",
      "retryFee",
    ]);
  });

  it("T43 R505: a failed pickup is charged or waived once, at the amount of the order, as a travelFee line", () => {
    expect(required("PickupFeeDecision")).toEqual(["decision"]);
    expect(required("FailedPickup")).toEqual(
      expect.arrayContaining(["failure", "fee", "fee_millimes"]),
    );
    expect(description("decidePickupFee")).toMatch(/alreadyDecided/);
    expect(description("decidePickupFee")).toMatch(/notBillable/);
    expect(description("decidePickupFee")).toMatch(/`lost` order is never billed its charged fees/);
    expect(required("OrderCancelOption")).not.toContain("travel_fees_millimes");
    expect(JSON.stringify(schemas["OrderCancelOption"])).toMatch(
      /`withFee` counts the charged ones only/,
    );
    expect(op("listFailedPickups")?.op["x-roles"]).toEqual(op("listParcels")?.op["x-roles"]);
  });

  it("GET /v1/parcels: staff of DR09, status filter, cursor pages, newest failure first; the photo read has the same roles", () => {
    const o = op("listParcels");
    const names = ((o?.op.parameters ?? []) as Json[]).map(
      (p) => (p.$ref ? String(p.$ref).split("/").pop() : p.name) as string,
    );
    expect(names).toEqual(expect.arrayContaining(["status", "Cursor", "Limit"]));
    expect(description("listParcels")).toMatch(/Newest failure first/);
    expect(op("getPhoto")?.op["x-roles"]).toEqual(op("listParcels")?.op["x-roles"]);
    expect(required("ParcelQueueItem")).toEqual(
      expect.arrayContaining([
        "parcel_id",
        "barcode",
        "order_id",
        "tracking_number",
        "status",
        "attempts",
        "attempts_max",
        "last_failure",
      ]),
    );
    expect(required("ParcelDetail")).toContain("attempts_max");
  });
});

describe("RA2 LIV-07 R401 T15: an agent validates the delivery by phone", () => {
  const op = (id: string) => operations.find((o) => o.id === id)?.op as Json;
  const required = (name: string) => schemas[name]?.required as string[] | undefined;
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const text = (id: string) => String(op(id)?.description);
  const ref = (name: string) => `#/components/schemas/${name}`;
  const json = (value: unknown) => JSON.stringify(value);

  it("T15 the driver asks with no body, at every level: the only rule refusal is the state", () => {
    const o = op("requestAgentValidation");
    expect(o?.requestBody).toBeUndefined();
    expect(json((o?.responses as Json)?.["200"])).toContain(ref("AgentValidation"));
    expect(Object.keys(o?.responses as Json)).toEqual(
      expect.arrayContaining(["200", "404", "409"]),
    );
    expect(Object.keys(o?.responses as Json)).not.toContain("422");
    expect(text("requestAgentValidation")).toContain("illegalMove");
    expect(text("requestAgentValidation")).toContain("Every level may ask");
    expect(text("requestAgentValidation")).not.toContain("agentNotNeeded");
    expect(required("AgentValidation")).toEqual(["requested_at", "validated_at"]);
    expect(json(props("AgentValidation").validated_at)).toContain('"null"');
  });

  it("T15 staff validate the request they saw; a stale one is refused requestOver", () => {
    const o = op("validateDelivery");
    expect(json(o?.requestBody)).toContain(ref("DeliveryValidation"));
    expect(required("DeliveryValidation")).toEqual(["request_id"]);
    expect(json((o?.responses as Json)?.["200"])).toContain(ref("StaffAgentValidation"));
    expect(Object.keys(o?.responses as Json)).toEqual(
      expect.arrayContaining(["200", "400", "404", "409"]),
    );
    expect(text("validateDelivery")).toContain("requestOver");
  });

  it("T15 the parcel page and the driver's parcels carry the request, null when there is none", () => {
    expect(required("StaffAgentValidation")).toEqual([
      "request_id",
      "requested_at",
      "driver_name",
      "validated_at",
      "validated_by_name",
      "used_at",
      "open",
    ]);
    for (const [name, of] of [
      ["ParcelDetail", "StaffAgentValidation"],
      ["MissionParcel", "AgentValidation"],
    ] as const) {
      expect(required(name), name).toContain("agent_validation");
      expect(props(name).agent_validation, name).toMatchObject({
        oneOf: [{ $ref: ref(of) }, { type: "null" }],
      });
    }
  });

  it("T15 the parcels screen has a tab for the open requests, and its count", () => {
    expect(schemas.ParcelQueueName?.enum).toContain("agent_validation");
    expect(required("ParcelQueueCounts")).toContain("agent_validation");
  });

  it("T15 R401 a signature and a photo pass at the agent level and behind the gate with an unused validation only", () => {
    const d = text("createParcelProof").replace(/\s+/g, " ");
    expect(d).toMatch(/a `photo` there always answers 422 RULE_REFUSED `proofKindNotAllowed`/);
    expect(d).toMatch(/validation of this parcel and this delivery mission that is not used yet/);
    expect(d).toContain("Codes are never reopened by a validation");
  });
});

describe("FIN-06 R701-R705 cash sessions (GH-234 round 1)", () => {
  const opOf = (id: string) => operations.find((o) => o.id === id)?.op as Json;
  const text = (id: string) => String(opOf(id).description);
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => void;
  const UUID = "0b9e7c1e-6f1a-4c55-9d0a-3f2f4a6a1b11";
  const T = "2026-12-10T09:00:00Z";
  const session = {
    id: UUID,
    driver: { id: UUID, name: "Driver Test" },
    status: "open",
    opened_at: T,
    handover_due_at: null,
    late: false,
    expected: {
      total_millimes: 0,
      b2b_millimes: 0,
      b2c_millimes: 0,
      cod_millimes: 0,
      freight_millimes: 0,
    },
    ceilings: null,
    declared_millimes: null,
    declared_at: null,
    counted_millimes: null,
    counted_at: null,
    counted_by: null,
    count_reason: null,
    gap_millimes: null,
    driver_confirmed_at: null,
    driver_agreed: null,
    driver_reason: null,
    driver_answer_due_at: null,
    settled_without_driver: false,
    resolution: null,
    escalation: null,
    receipts: [],
  };
  const entry = {
    id: UUID,
    mission_id: UUID,
    tracking_number: "FG-AB12-CD34",
    parcel_id: null,
    segment: "b2c",
    kind: "freight",
    expected_millimes: 5000,
    collected_millimes: 5000,
    reason: null,
    collected_at: T,
  };
  const validator = () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema({ $id: "spec", components: { schemas } });
    return (name: string, body: unknown) => {
      const validate = ajv.getSchema(`spec#/components/schemas/${name}`);
      if (!validate) throw new Error(`no schema ${name}`);
      return validate(body)
        ? []
        : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
    };
  };

  it("GH-234 R1 CashSession and CashSessionDetail accept their own sample, and CashSession refuses entries (closed objects)", () => {
    const check = validator();
    expect(check("CashSession", session)).toEqual([]);
    expect(check("CashSessionDetail", { ...session, entries: [entry] })).toEqual([]);
    expect(check("CashSession", { ...session, entries: [] }).length).toBeGreaterThan(0);
    expect(
      check("CashSessionDetail", { ...session, entries: [], extra: 1 }).length,
    ).toBeGreaterThan(0);
    expect(check("CashSessionDetail", session).length).toBeGreaterThan(0);
  });

  it("GH-234 R1 both session schemas are allOf CashSessionFields with unevaluatedProperties false", () => {
    expect(schemas.CashSessionFields).toBeDefined();
    expect(schemas.CashSession?.unevaluatedProperties).toBe(false);
    expect(schemas.CashSessionDetail?.unevaluatedProperties).toBe(false);
    expect(JSON.stringify(schemas.CashSession)).toContain("#/components/schemas/CashSessionFields");
    expect(JSON.stringify(schemas.CashSessionDetail)).toContain(
      "#/components/schemas/CashSessionFields",
    );
  });

  it("DR27 DR28 DR29 EX17: cash roles are pinned exactly", () => {
    const READ = ["management", "operations", "logistics", "accountant", "cashier", "driver"];
    const table: Record<string, string[]> = {
      listCashSessions: READ,
      getCashSession: READ,
      countCashSession: ["cashier"],
      resolveCashGap: ["accountant", "management"],
      declareCashHandover: ["driver"],
      confirmCashCount: ["driver"],
      enterMissionCash: ["driver"],
    };
    for (const [id, roles] of Object.entries(table))
      expect([...(opOf(id)["x-roles"] as string[])].sort(), id).toEqual([...roles].sort());
  });

  it("LIV-08 R703 R705: MissionCashRequest is closed, takes a nullable amount, the four reasons and a note", () => {
    expect(schemas.MissionCashRequest?.additionalProperties).toBe(false);
    expect(schemas.MissionCashRequest?.required).toEqual(["collected_millimes"]);
    expect(JSON.stringify(props("MissionCashRequest").collected_millimes)).toContain('"null"');
    expect(props("MissionCashRequest").collected_millimes).toMatchObject({ minimum: 1 });
    expect(schemas.MissionCashReason?.enum).toEqual(["paidLess", "paidMore", "noChange", "other"]);
    expect(
      Object.keys(props("MissionCashRequest")).filter((k) => k.startsWith("expected")),
    ).toEqual([]);
  });

  it("LIV-08: enterMissionCash gives its answer order, the 400 on reason_note and keeps expected amounts (R705)", () => {
    const d = text("enterMissionCash");
    expect(d).toMatch(/400 VALIDATION_FAILED `required` on `reason_note`/);
    const order = [
      "KEY_REUSED",
      "404",
      "`notFinished`",
      "`noCash`",
      "`alreadyEntered`",
      "`notOpen`",
      "`reasonRequired`",
      "`reason_note`",
    ];
    const tail = d.slice(d.indexOf("The order of the answers"));
    const at = order.map((w) => tail.indexOf(w));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(d).toMatch(/expected\s+amounts never change \(R705\)/);
  });

  it("R705: CashCountRequest has no expected* property and is closed", () => {
    const keys = Object.keys(props("CashCountRequest"));
    expect(keys.filter((k) => k.startsWith("expected"))).toEqual([]);
    expect(schemas.CashCountRequest?.additionalProperties).toBe(false);
    expect(JSON.stringify(schemas.CashSession)).not.toMatch(/blind/);
    expect(JSON.stringify(schemas.CashCountRequest)).not.toMatch(/blind/);
  });

  it.each([
    ["declareCashHandover", ["notOpen", "noCash"]],
    ["countCashSession", ["notDeclared", "reasonRequired"]],
    ["confirmCashCount", ["notCounted", "reasonRequired"]],
    ["resolveCashGap", ["notPending", "reasonRequired", "countedBySelf"]],
    ["enterMissionCash", ["notFinished", "notOpen", "alreadyEntered", "noCash", "reasonRequired"]],
  ])("R702 R704 R705: %s describes each of its reasons", (id, reasons) => {
    for (const reason of reasons) expect(text(id), reason).toContain(`\`${reason}\``);
  });

  it.each([
    "declareCashHandover",
    "countCashSession",
    "confirmCashCount",
    "resolveCashGap",
    "enterMissionCash",
  ])(
    "R202: %s is keyed, 409 is StateConflictOrKeyReused and 422 RULE_REFUSED is declared",
    (id) => {
      const responses = opOf(id).responses as Record<string, Json>;
      expect(opOf(id)["x-replay"]).toBe("key");
      expect(JSON.stringify(responses["409"])).toContain("StateConflictOrKeyReused");
      expect(responses["422"], id).toBeDefined();
    },
  );

  it("R704: resolve says an accountant on an escalated session gets 409 notPending (management only)", () => {
    expect(text("resolveCashGap")).toMatch(/accountant[^.]*`escalated`[^.]*409[^.]*`notPending`/);
  });

  it("R702 D8 T27: receipts are issued at confirm whatever the gap or the answer, one per party", () => {
    const confirm = text("confirmCashCount");
    expect(confirm).toMatch(/receipt/i);
    expect(confirm).toMatch(/whatever|whether|in every case|any answer/i);
    expect(confirm).not.toMatch(
      /Agreeing with a gap of 0 closes the session and issues the digital receipts/,
    );
    const receipt = String(schemas.CashReceipt?.description);
    expect(receipt).toMatch(/confirm/i);
    expect(receipt).not.toMatch(/counted and confirmed/);
    expect(receipt).toMatch(/driver/);
    expect(receipt).toMatch(/cashier/);
  });

  it("R704: CashSession.escalation keeps the accountant's unjustified decision next to resolution", () => {
    const fields = schemas.CashSessionFields as Json;
    expect(fields.required).toContain("escalation");
    const escalation = (fields.properties as Record<string, Json>).escalation as Json;
    expect(JSON.stringify(escalation)).toContain('"null"');
    expect(JSON.stringify(escalation)).toContain("CashEscalation");
    const e = schemas.CashEscalation as Json;
    expect(e.required).toEqual(["decision", "reason", "by", "at"]);
    expect(((e.properties as Json).decision as Json).enum).toEqual(["unjustified"]);
  });

  it("R304 D8: late is for open or declared sessions only, in the schema and the list filter", () => {
    const lateDesc = String(
      (schemas.CashSessionFields?.properties as Record<string, Json>).late?.description,
    );
    expect(lateDesc).toMatch(/`open` or `declared`/);
    expect(lateDesc).toContain("R304");
    expect(lateDesc).not.toContain("R701");
    const filter = JSON.stringify(
      (opOf("listCashSessions").parameters as Json[]).find((p) => p.name === "late"),
    );
    expect(filter).toMatch(/`open` or `declared`/);
    expect(filter).toContain("R304");
    expect(filter).not.toContain("R701");
    expect(text("listCashSessions")).toMatch(/`open` or `declared`/);
  });

  it("D8 R304: the list and get describe one open session per driver and what held_millimes sums", () => {
    for (const body of [
      text("listCashSessions"),
      text("getCashSession"),
      JSON.stringify(schemas.CashSessionFields),
    ]) {
      expect(body).toMatch(/at most one `open` session/);
      expect(body).toMatch(/new session|opens one/);
    }
    const ceilings = JSON.stringify(schemas.CashSessionFields?.properties);
    expect(ceilings).toMatch(/held_millimes[^"]*sums|sums[^"]*not yet counted/);
  });

  it("PROVISIONAL wording names plan #234 in the cash schemas", () => {
    const all = JSON.stringify([schemas.CashSessionFields, schemas.CashCeilingState]);
    expect(all).toContain(
      "PROVISIONAL (plan #234, approved by Helmi 15 Dec 2026; admin-editable later)",
    );
  });
});

describe("BO-01 dashboard (26d)", () => {
  const dash = operations.find((o) => o.id === "getDashboard");
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const required = (name: string) => (schemas[name]?.required ?? []) as string[];
  const nullable = (schema: Json | undefined) => JSON.stringify(schema).includes('"type":"null"');
  // DR02 (recette.md): Dir, Ops, Cpt, Adm see the money.
  const DR02 = ["management", "operations", "accountant", "admin"];

  it("DR01 roles, no replay, an addition", () => {
    expect(dash?.method).toBe("GET");
    expect(dash?.path).toBe("/v1/dashboard");
    expect(dash?.op["x-roles"]).toEqual([
      "management",
      "operations",
      "agent",
      "logistics",
      "customer_service",
      "admin",
    ]);
    expect(dash?.op["x-roles"]).not.toContain("accountant");
    expect(dash?.op["x-replay"]).toBe("none");
    expect(dash?.op["x-cahier"]).toBe("addition");
    expect(String(dash?.op.description)).not.toMatch(/accountant/);
    expect(Object.keys(dash?.op.responses as Json)).toEqual(["200", "400", "401", "403", "500"]);
  });

  it("period is today, 7d or 30d and defaults to today", () => {
    const period = parametersOf(dash?.op as Json).find((p) => p.name === "period");
    expect(period?.in).toBe("query");
    expect(period?.required).toBeFalsy();
    expect(period?.schema).toMatchObject({ enum: ["today", "7d", "30d"], default: "today" });
    expect(props("Dashboard").period).toMatchObject({ enum: ["today", "7d", "30d"] });
  });

  it("what cannot be computed yet is nullable and says why", () => {
    const counts = (n: string) => props("DashboardCounts")[n];
    expect(nullable(counts("delivery_success"))).toBe(true);
    expect(String(counts("delivery_success")?.description)).toMatch(/Null only when `whole` is 0/);
    // "Late" follows GOFAST's promises (Helmi, 15 Dec, dashboard card A): late is always computable, on_time_delivery is null only with no delivery.
    expect(nullable(counts("late"))).toBe(false);
    expect(counts("late")).toMatchObject({ $ref: "#/components/schemas/DashboardCount" });
    expect(nullable(counts("on_time_delivery"))).toBe(true);
    expect(String(counts("on_time_delivery")?.description)).toMatch(
      /only when no order\s+was delivered/,
    );
    for (const d of [counts("late"), counts("on_time_delivery"), props("AtRiskOrder").eta_at]) {
      const text = String(d?.description);
      expect(text).toContain("delivery_slot_end");
      expect(text).toContain("first `picked_up`");
      expect(text).toContain("Helmi, 15 Dec, dashboard card A");
      expect(text).toContain("reponses-gofast.md:27");
      expect(text).toContain("+ 12 h");
    }
    expect(String(counts("late")?.description)).toContain("FE-02");
    expect(String(counts("late")?.description)).toMatch(/only to Express and Standard/);
    expect(String(counts("delivery_success")?.description)).toContain("recipientRefused");
    expect(String(counts("delivery_success")?.description)).toMatch(/final status event/);
    expect(String(counts("on_time_delivery")?.description)).toMatch(/final status event/);
    const finals = ["delivered", "partially_delivered", "returned", "lost", "canceled"];
    const statuses = (schemas.OrderStatus?.enum ?? []) as string[];
    const listed =
      String(counts("in_progress")?.description)
        .match(/`(\w+)`/g)
        ?.map((x) => x.slice(1, -1)) ?? [];
    const inProgress = statuses.filter((x) => !finals.includes(x));
    expect(inProgress.length).toBeGreaterThan(0);
    for (const st of inProgress) expect(listed, st).toContain(st);
    for (const st of finals) expect(String(counts("in_progress")?.description)).toContain(st);
    expect(String(props("AtRiskOrder").minutes_left?.description)).toMatch(/floor/);
    expect(String(props("Dashboard").period_start?.description)).toMatch(
      /6 days ago[^]*29 days ago/,
    );
    expect(String(props("HourCount").last_week?.description)).toMatch(/full hour/);
    expect(String(props("DashboardToHandle").unassigned?.description)).toMatch(
      /proposed.*accepted.*arrived/,
    );
    expect(nullable(props("AtRiskOrder").eta_at)).toBe(true);
    expect(props("AtRiskOrder").minutes_left?.type).toEqual(["integer", "null"]);
    const handle = props("DashboardToHandle");
    expect(nullable(handle.unconfirmed_too_long)).toBe(false);
    expect(String(handle.unconfirmed_too_long?.description)).toContain("R210");
    expect(String(handle.unconfirmed_too_long?.description)).toMatch(
      /confirm_alert_express_minutes[^]*confirm_alert_standard_minutes/,
    );
    expect(String(handle.unassigned?.description)).not.toContain("R210");
    expect(JSON.stringify(handle.unassigned)).not.toContain("[À FIXER]");
    expect(nullable(handle.critical_claims)).toBe(false);
    expect(String(handle.critical_claims?.description)).toMatch(
      /priority[^]*PROVISIONAL[^]*contact/,
    );
    expect(required("DashboardToHandle")).toContain("open_incidents");
    expect(nullable(handle.open_incidents)).toBe(false);
    expect(String(handle.open_incidents?.description)).toMatch(/pickup_failed[^.]*delivery_failed/);
    const drivers = props("DashboardDrivers");
    for (const key of ["available", "offline"]) expect(nullable(drivers[key]), key).toBe(true);
    expect(nullable(drivers.on_run)).toBe(false);
    expect(String(drivers.on_run?.description)).toMatch(/even if off duty/);
    expect(String(schemas.DashboardDrivers?.description)).toContain("driver_devices.last_seen_at");
    expect(JSON.stringify(schemas.DashboardDrivers)).not.toMatch(/G-40|300/);
    const money = props("DashboardMoney");
    const figures = ["revenue_millimes", "cod_with_drivers_millimes", "cod_to_pay_out_millimes"];
    const all = ["month", ...figures, "read_at"];
    expect(required("DashboardMoney")).toEqual(all);
    expect(Object.keys(money)).toEqual(all);
    for (const key of all) expect(nullable(money[key]), key).toBe(false);
    expect(JSON.stringify(money.read_at)).toContain("UtcTimestamp");
    expect(String(money.read_at?.description)).toMatch(/one minute/);
    expect(String(schemas.DashboardMoney?.description)).toMatch(/getIndicators/);
    expect(String(schemas.DashboardMoney?.description)).toMatch(/PROVISIONAL/);
    expect(money.revenue_millimes).toMatchObject({
      $ref: "#/components/schemas/IndicatorSignedMoney",
    });
    expect(String(money.cod_to_pay_out_millimes?.description)).toMatch(/R707/);
    expect(nullable(props("Dashboard").by_hour)).toBe(true);
    expect(nullable(props("HourCount").current)).toBe(true);
    expect(nullable(props("HourCount").last_week)).toBe(true);
  });

  it("comparison is named previous and defined per period", () => {
    const previous = props("OrdersCreated").previous;
    expect(previous).toBeDefined();
    expect(String(previous?.description)).toMatch(/same weekday last week/);
    expect(String(previous?.description)).toContain(
      "[period_start - (generated_at - period_start), period_start)",
    );
  });

  it("the money has its own read for DR02's four roles, is not in the dashboard, and every amount is Money in millimes", () => {
    expect(Object.keys(props("Dashboard"))).not.toContain("money");
    expect(String(dash?.op.description)).not.toContain("`money`");
    const read = operations.find((o) => o.id === "getDashboardMoney");
    expect(read?.method).toBe("GET");
    expect(read?.path).toBe("/v1/dashboard/money");
    expect(read?.op["x-roles"]).toEqual(DR02);
    expect(read?.op["x-replay"]).toBe("none");
    expect(read?.op["x-cahier"]).toBe("addition");
    expect(parametersOf(read?.op as Json)).toEqual([]);
    expect(Object.keys(read?.op.responses as Json)).toEqual(["200", "401", "403", "500"]);
    expect(JSON.stringify(read?.op.responses)).toContain("#/components/schemas/DashboardMoney");
    expect(String(read?.op.description)).toMatch(/PROVISIONAL[^.]*one read a minute/);
    for (const [key, value] of Object.entries(props("DashboardMoney"))) {
      if (key === "month" || key === "read_at") continue;
      expect(key).toMatch(/_millimes$/);
      expect(JSON.stringify(value), key).toMatch(/#\/components\/schemas\/(IndicatorSigned)?Money/);
    }
  });

  it("times are UTC date-times, the interval is half-open and hours are Tunis hours 0 to 23", () => {
    for (const key of ["period_start", "period_end", "generated_at"]) {
      expect(JSON.stringify(props("Dashboard")[key]), key).toContain("UtcTimestamp");
    }
    expect(String(props("Dashboard").period_end?.description)).toMatch(/half-open/);
    expect(String(dash?.op.description)).toContain("Africa/Tunis");
    expect(props("HourCount").hour).toMatchObject({ minimum: 0, maximum: 23 });
    expect(String(props("HourCount").hour?.description)).toMatch(/Tunis/);
    expect(JSON.stringify(props("AtRiskOrder").eta_at)).toContain("UtcTimestamp");
  });

  it("at_risk holds at most 10 orders with the exact keys and no phone or address", () => {
    expect(props("Dashboard").at_risk).toMatchObject({ maxItems: 10 });
    expect(Object.keys(props("AtRiskOrder"))).toEqual([
      "order_id",
      "tracking_number",
      "service",
      "status",
      "eta_at",
      "minutes_left",
      "driver_name",
    ]);
    expect(String(props("Dashboard").at_risk?.description)).toMatch(
      /nulls last, then `created_at` ascending.*then `id` ascending/,
    );
    expect(String(props("AtRiskOrder").driver_name?.description)).toContain(
      "of the order's pickup mission that is `accepted` or `arrived`, or `finished` with `end_reason` null; null otherwise",
    );
  });

  it("pins the previous span, subject_type and the promise edge cases", () => {
    expect(JSON.stringify(schemas.OrdersCreated)).toContain(
      "[period_start - (generated_at - period_start), period_start)",
    );
    expect(JSON.stringify(schemas.OrdersCreated)).toContain("orders.created_at");
    const c = (n: string) => String(props("DashboardCounts")[n]?.description);
    expect(c("failed_pickups")).toContain("`subject_type = 'order'`");
    expect(c("failed_deliveries")).toContain("`subject_type = 'parcel'`");
    for (const d of [
      c("late"),
      c("on_time_delivery"),
      String(props("AtRiskOrder").eta_at?.description),
    ]) {
      expect(d).toContain("next Tunis midnight");
      expect(d).toMatch(/at or before|exactly at that instant is on time/);
      expect(d).toContain("when `delivery_slot_end` is null there is no promise");
    }
    expect(c("on_time_delivery")).toContain(
      "is left out of both `part` and `whole`. The ratio is null when `whole` is 0.",
    );
  });

  it("ratios and counts carry the dashboard prefix and part <= whole", () => {
    expect(schemas.DashboardRatio).toBeDefined();
    expect(schemas.DashboardCount).toBeDefined();
    expect(String(schemas.DashboardRatio?.description)).toContain("`part` <= `whole`");
  });
});

describe("GH-221 staff orders: list, detail and phone order (BO-03, BO-04, DR04, DR12)", () => {
  const parts = (name: string): Json[] => {
    const s = schemas[name] as Json | undefined;
    if (!s) return [];
    const all = (s.allOf ?? []) as Json[];
    return [
      s,
      ...all.flatMap((x) => (typeof x.$ref === "string" ? parts(x.$ref.split("/").pop()!) : [x])),
    ];
  };
  const props = (name: string) =>
    Object.assign({}, ...parts(name).map((s) => s.properties ?? {})) as Record<string, Json>;
  const required = (name: string) => parts(name).flatMap((s) => (s.required ?? []) as string[]);
  const op = (id: string) => operations.find((o) => o.id === id)?.op as Json;
  const query = (id: string, name: string) => parametersOf(op(id)).find((p) => p.name === name);

  it.each([
    ["q", "search box"],
    ["service", "repeatable"],
    ["zone", "délégation"],
    ["driver_id", "driver"],
    ["unassigned", "Sans livreur"],
    ["late", "eta_at"],
  ])(
    "BO-03: listOrders has the optional query parameter %s, for staff only (400 staffOnly)",
    (name, hint) => {
      const p = query("listOrders", name);
      expect(p, name).toBeDefined();
      expect(p?.in).toBe("query");
      expect(p?.required ?? false).toBe(false);
      expect(String(p?.description)).toMatch(/staff/i);
      expect(String(p?.description)).toContain("staffOnly");
      expect(String(p?.description).toLowerCase()).toContain(hint.toLowerCase());
    },
  );

  it("BO-03: `service` repeats and takes the service codes; `unassigned` and `late` are booleans", () => {
    expect(query("listOrders", "service")).toMatchObject({
      explode: true,
      schema: { type: "array", items: { $ref: "#/components/schemas/ServiceCode" } },
    });
    expect((query("listOrders", "unassigned")?.schema as Json).type).toBe("boolean");
    expect((query("listOrders", "late")?.schema as Json).type).toBe("boolean");
    expect(String(query("listOrders", "q")?.description)).toMatch(
      /at least 3 characters, trigram index\) are searched from P2/,
    );
  });

  it("BO-03: `q` of 1 or 2 characters that is not a tracking prefix answers an empty page, no 400", () => {
    expect(String(query("listOrders", "q")?.description)).toMatch(
      /1 or 2 characters.*empty page.*no 400/s,
    );
  });

  it("BO-03: the staff parameters say a customer gets 400 staffOnly from P2 (#221), never 'ignore' wording", () => {
    const o = op("listOrders");
    const texts = [
      String(o.description),
      ...["q", "service", "zone", "driver_id", "unassigned", "late"].map((n) =>
        String(query("listOrders", n)?.description),
      ),
    ];
    expect(String(o.description)).not.toMatch(/never silently ignored/);
    expect(String(o.description)).toMatch(/From P2 \(#221\)/);
    expect(String(o.description)).toMatch(/staffOnly/);
    for (const t of texts) {
      expect(t).not.toMatch(/never silently ignored/);
      expect(t).not.toMatch(/ignore/i);
    }
    for (const n of ["q", "service", "zone", "driver_id", "unassigned", "late"])
      expect(String(query("listOrders", n)?.description)).toMatch(
        /Staff only\. From P2 \(#221\), a customer who sends it gets 400 VALIDATION_FAILED `staffOnly`\./,
      );
  });

  it("BO-03: the active mission is MISSION_ACTIVE (proposed, accepted, arrived); a proposed one has a driver and is not 'Sans livreur'", () => {
    const m = schemas.OrderStaffMission as Json;
    expect(((m.properties as Json).status as Json).enum).toEqual([
      "proposed",
      "accepted",
      "arrived",
    ]);
    const bp = (schemas.OrderStaff as Json).properties as Record<string, Json>;
    expect(String(bp.driver?.description)).toMatch(/proposed/);
    expect(String(query("listOrders", "unassigned")?.description)).toMatch(/proposed/);
  });

  it("BO-03: OrderStaff and OrderEventActor are closed objects with exactly their keys (PII allowlist)", () => {
    const staff = schemas.OrderStaff as Json;
    expect(staff.additionalProperties).toBe(false);
    expect(Object.keys(staff.properties as Json).sort()).toEqual([
      "active_mission",
      "channel",
      "driver",
      "hold_reasons",
      "recurring_order",
    ]);
    const recurring = schemas.OrderStaffRecurring as Json;
    expect(recurring.additionalProperties).toBe(false);
    expect(Object.keys(recurring.properties as Json).sort()).toEqual(["customer_record_id", "id"]);
    const actor = schemas.OrderEventActor as Json;
    expect(actor.additionalProperties).toBe(false);
    expect(Object.keys(actor.properties as Json).sort()).toEqual(["kind", "name"]);
  });

  it("CMD-11 DR03: staff only list the recurring orders of one customer; every other route stays the customer's", () => {
    const list = op("listRecurringOrders");
    expect([...(list["x-roles"] as string[])].sort()).toEqual(
      [...(op("listOrders")["x-roles"] as string[])].sort(),
    );
    const filter = (list.parameters as { name?: string; description?: string }[]).find(
      (p) => p.name === "customer_record_id",
    );
    expect(filter?.description).toContain("staffOnly");
    for (const id of [
      "createRecurringOrder",
      "getRecurringOrder",
      "stopRecurringOrder",
      "orderRecurringDay",
      "skipRecurringDay",
    ])
      expect(op(id)["x-roles"], id).toEqual(["individual", "merchant"]);
  });

  it("BO-03: the actor name is null for system and once the account is closed (R105), customer covers merchants", () => {
    const ap = (schemas.OrderEventActor as Json).properties as Record<string, Json>;
    expect(String(ap.name?.description)).toMatch(/system/);
    expect(String(ap.name?.description)).toMatch(/R105/);
    expect(String(ap.kind?.description)).toMatch(/merchant/);
  });

  it("BO-03: the order carries a `staff` block (channel, driver, active_mission), nullable, not required until the API sends it (P2)", () => {
    for (const name of ["Order", "OrderDetail"]) {
      expect(required(name), name).not.toContain("staff");
      expect(props(name).staff, name).toBeDefined();
    }
    const staff = props("Order").staff as Json;
    expect(JSON.stringify(staff)).toContain('"type":"null"');
    expect(String(staff.description)).toMatch(/P2/);
    expect(String(staff.description)).toMatch(/#221/);
    const block = schemas.OrderStaff as Json;
    expect(block.required).toEqual(["channel", "driver", "active_mission", "hold_reasons"]);
    const bp = block.properties as Record<string, Json>;
    expect(bp.channel?.enum).toEqual(["web", "phone", "api"]);
    expect(JSON.stringify(bp.driver)).toContain("OrderStaffDriver");
    expect(JSON.stringify(bp.active_mission)).toContain("OrderStaffMission");
  });

  it("R209 BO-05: staff read why the system left an order to an agent; no amount", () => {
    const reasons = (schemas.OrderStaff as Json).properties as Record<string, Json>;
    expect(reasons.hold_reasons).toMatchObject({ "x-cahier": "addition" });
    expect(schemas.OrderHoldReasons).toMatchObject({
      type: "array",
      items: {
        type: "string",
        enum: [
          "latePayment",
          "repeatedRefusals",
          "phoneUnverified",
          "addressUnpinned",
          "amountAboveLimit",
          "autoConfirmOff",
          "priceMissing",
        ],
      },
    });
    expect(String(reasons.hold_reasons?.description)).toMatch(/R209/);
  });

  it("BO-03: the staff driver is {id, name, phone} and the active mission {id, kind, status}", () => {
    const d = schemas.OrderStaffDriver as Json;
    expect(Object.keys(d.properties as Json).sort()).toEqual(["id", "name", "phone"]);
    expect(d.additionalProperties).toBe(false);
    const m = schemas.OrderStaffMission as Json;
    expect(Object.keys(m.properties as Json).sort()).toEqual(["id", "kind", "status"]);
    expect(JSON.stringify(m.properties)).toContain("MissionKind");
  });

  it("BO-03: OrderDetail events carry a nullable `actor` {kind, name}, always sent, not in `required`", () => {
    const item = (props("OrderDetail").events as Json).items as Json;
    const ip = item.properties as Record<string, Json>;
    expect(item.required).toEqual(["status", "at"]);
    expect(ip.actor).toBeDefined();
    expect(String(ip.actor?.description)).toMatch(/always sends it/);
    const actor = schemas.OrderEventActor as Json;
    expect(actor.required).toEqual(["kind", "name"]);
    expect((actor.properties as Json).kind).toMatchObject({
      enum: ["system", "customer", "staff", "driver"],
    });
  });

  it("DR04 BO-04: GET /v1/customers is an addition for Agt, Ops, Adm only (the phone order); phone is required", () => {
    const found = operations.find((o) => o.id === "findCustomer");
    expect(found).toMatchObject({ method: "GET", path: "/v1/customers" });
    expect([...(found?.op["x-roles"] as string[])].sort()).toEqual(
      ["admin", "agent", "operations"].sort(),
    );
    expect(found?.op["x-cahier"]).toBe("addition");
    expect(found?.op["x-replay"]).toBe("none");
    const phone = query("findCustomer", "phone");
    expect(phone?.required).toBe(true);
    expect(JSON.stringify(phone?.schema)).toContain("PhoneE164");
    expect(Object.keys(found?.op.responses as Json)).toEqual(
      expect.arrayContaining(["200", "400", "401", "403", "404", "429", "500"]),
    );
    const ok = (found?.op.responses as Json)["200"] as Json;
    expect(JSON.stringify(ok.content)).toContain("CustomerLookup");
    expect(JSON.stringify((found?.op.responses as Json)["429"])).toContain("TooManyAttempts");
    expect(String(found?.op.description)).toMatch(/audit log/);
    expect(String(found?.op.description)).toMatch(/R105/);
  });

  it("DR12 BO-04: the Customer answer has exactly id, kind, name, phone_verified (no other personal data)", () => {
    const c = schemas.CustomerLookup as Json;
    expect(Object.keys(c.properties as Json).sort()).toEqual([
      "id",
      "kind",
      "name",
      "phone_verified",
    ]);
    expect(c.required).toEqual(["id", "kind", "name", "phone_verified"]);
    expect(c.additionalProperties).toBe(false);
    expect(((c.properties as Json).kind as Json).enum).toEqual(["customer", "merchant"]);
  });

  it("DR04 BO-04 GH-221: createOrder is for individual, merchant, guest, agent, operations, admin and no other role", () => {
    expect([...(op("createOrder")?.["x-roles"] as string[])].sort()).toEqual(
      ["admin", "agent", "guest", "individual", "merchant", "operations"].sort(),
    );
  });

  it("BO-04 GH-221: OrderCreate.customer_id is optional, a uuid (ResourceId), and says staff only", () => {
    expect(required("OrderCreate")).not.toContain("customer_id");
    const cid = props("OrderCreate").customer_id as Json;
    expect(cid).toBeDefined();
    expect(JSON.stringify(cid)).toContain("ResourceId");
    expect(((schemas.ResourceId as Json) ?? {}).format).toBe("uuid");
    const d = String(cid.description);
    expect(d).toMatch(/required when the caller is staff/i);
    expect(d).toMatch(/a customer or merchant who sends it gets 400 VALIDATION_FAILED `staffOnly`/);
    expect(d).toMatch(/findCustomer/);
    expect(d).toMatch(/`phone`/);
    expect(d).toMatch(/actor/);
  });

  it("BO-04 R102 R805 GH-221: createOrder says the sender phone of a phone order is the account's (422 phoneRequired on sender.phone) and that a phone order is journaled", () => {
    const d = String(op("createOrder")?.description).replace(/\s+/g, " ");
    expect(d).toMatch(
      /`sender\.phone` must be the customer account's phone \(R102\), else 422 RULE_REFUSED `phoneRequired` on `sender\.phone`/,
    );
    expect(d).toMatch(/Every phone order is journaled in the audit log \(R805/);
  });

  it("BO-04 R102 R105 GH-221: createOrder answers one 404 for an unknown, closed, staff or driver customer, and 422 phoneNotVerified with no staff bypass", () => {
    const d = String(op("createOrder")?.description);
    expect(d).toMatch(
      /`customer_id`.*unknown id, a closed account \(R105\), a staff account and a driver account all answer the same 404 NOT_FOUND/s,
    );
    expect(d).toMatch(/422 RULE_REFUSED `phoneNotVerified` \(field `customer_id`\)/);
    expect(d).toMatch(/R102.*no staff bypass/s);
    expect(d).toMatch(/R204-R206/);
    expect(d).toMatch(/same `quote_id` and validity rules as the customer flow/);
    expect(d).toMatch(/cash.*merchant.*validated contract \(R104\)/s);
    expect(d).toMatch(/Served from P2c \(#221\)/);
    expect(d).not.toMatch(/not in this version/);
    expect(d).not.toMatch(/lands with its API in P2/);
    expect(String(op("findCustomer")?.description)).not.toMatch(/lands with its API in P2/);
    expect(String(op("findCustomer")?.description)).toMatch(/Served from P2c \(#221\)/);
  });

  it("GH-272: channel is `phone` for a staff-created order, `web` otherwise, `api` reserved; staff is detail only; late keeps past `eta_at` only", () => {
    const ch = String(
      (((schemas.OrderStaff as Json).properties as Record<string, Json>).channel as Json)
        .description,
    );
    expect(ch).toMatch(
      /`phone` for an order created by staff through `createOrder`, `web` otherwise/,
    );
    expect(ch).toMatch(/`api` is reserved and not produced in L1/);
    const st = String((props("OrderFields").staff as Json).description);
    expect(st).toMatch(/Detail only \(`getOrder`\), not in list items/);
    const late = String(query("listOrders", "late")?.description);
    expect(late).toMatch(/An order\s+with a null `eta_at` is never late \(GH-272\)/);
  });

  it("SUI-01 GH-272: eta_at on orders and on public tracking is the dashboard's promised time", () => {
    for (const name of ["OrderFields", "PublicTracking"]) {
      const d = String(
        ((schemas[name]?.properties as Json | undefined)?.eta_at as Json | undefined)?.description,
      );
      expect(d, name).toMatch(/same definition as `eta_at` of the dashboard's at-risk orders/);
      expect(d, name).toMatch(/Express = first `picked_up` status event of the order \+ 12 h/);
      expect(d, name).toMatch(/Programmée = `delivery_slot_end`/);
    }
  });
});

describe("LIVE2: the events of the back office on /v1/live (BO-05, BO-06, R303, R403, R404, R701)", () => {
  // Built once: one per call took this block's 30 kinds and roles past the 5 s limit on a busy CI machine.
  const check = (name: string, body: unknown) => {
    const validate = ajv.getSchema(`spec#/components/schemas/${name}`);
    if (!validate) throw new Error(`no schema ${name}`);
    return validate(body)
      ? []
      : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
  };
  const ID = "5f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
  const alert = {
    alert_id: ID,
    kind: "missionRefusals",
    rule: "R303",
    recipient_role: "logistics",
    driver_id: null,
    order_id: ID,
    tracking_number: "FG-7K4M-2QXP",
    created_at: "2026-12-18T19:00:00Z",
  };

  it("the names sent today are the four of LIVE2, RA7's, the driver's of LIVE3, the map's of BOR1 and the chat's of XC4, and each matches the name pattern of LiveEvent", () => {
    expect(schemas.LiveEventName?.enum).toEqual([
      "order.status",
      "parcel.status",
      "mission.status",
      "alert.created",
      "alert.updated",
      "driver.mission",
      "driver.position",
      "dispatch.pause", // ZA6 (BO-15)
      "order.message",
      "driver.message",
      "claim.changed",
    ]);
    for (const n of schemas.LiveEventName?.enum as string[])
      expect(n).toMatch(/^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/);
  });

  it("BO-12 DR21 claim.changed carries the claim's reference and nothing else (closed object)", () => {
    expect(check("LiveClaimChanged", { ticket_ref: "T-2041" })).toEqual([]);
    for (const bad of [{}, { ticket_ref: "2041" }, { ticket_ref: "T-2041", status: "open" }])
      expect(check("LiveClaimChanged", bad).length).toBeGreaterThan(0);
  });

  it("R604 alert.created names the invoice or credit note of a TTN alert: optional, nullable, a FAC- or AV- number only", () => {
    for (const document_number of ["FAC-2026-0000001", "AV-2026-0000001", null])
      expect(check("LiveAlertCreated", { ...alert, document_number })).toEqual([]);
    expect(
      check("LiveAlertCreated", { ...alert, document_number: "FG-7K4M-2QXP" }).length,
    ).toBeGreaterThan(0);
  });

  it("BO-16 R804 alert.created names the claim of a late answer: optional, nullable, a T- ref only", () => {
    for (const ticket_ref of ["T-2041", null])
      expect(check("LiveAlertCreated", { ...alert, ticket_ref })).toEqual([]);
    expect(check("LiveAlertCreated", { ...alert, ticket_ref: "2041" }).length).toBeGreaterThan(0);
  });

  it("T42 T45 alert.created carries the kind, the rule and links, never a name, a phone, an address or an amount (closed object)", () => {
    expect(check("LiveAlertCreated", alert)).toEqual([]);
    expect(
      check("LiveAlertCreated", {
        ...alert,
        kind: "ceilingWarn",
        rule: "R701",
        driver_id: ID,
        order_id: null,
        tracking_number: null,
      }),
    ).toEqual([]);
    expect(
      check("LiveAlertCreated", { ...alert, details: { held_millimes: 400000 } }).length,
    ).toBeGreaterThan(0);
    expect(
      check("LiveAlertCreated", { ...alert, recipient_role: "driver" }).length,
    ).toBeGreaterThan(0);
    expect(check("LiveAlertCreated", { ...alert, kind: "unknown" }).length).toBeGreaterThan(0);
  });

  it("T42 T45 every alert kind with the rule and the role the migrations write is accepted, and no other role (admin reads no alerts)", () => {
    // From apps/api/migrations (cash_alert, driver_proof_alert, order_alert, 0050 driverAlertsRepeated, 0093 confirmationWaiting, 0109 agentValidationRequested, 0129 weightPriceWaiting, 0132 noDriverFound, 0138 claimAnswerLate). The API checks the same list.
    const pairs: [string, string, string][] = [
      ["missionRefusals", "R303", "logistics"],
      ["ceilingWarn", "R701", "logistics"],
      ["cashCeiling", "R304", "logistics"],
      ["cashNotRemitted", "R304", "logistics"],
      ["cashGap", "R703", "accountant"],
      ["cashCollectionGap", "R703", "accountant"],
      ["cashEscalated", "R704", "management"],
      ["proofFar", "R403", "agent"],
      ["proofCodeRepeated", "R401", "agent"],
      ["proofRejected", "R402", "agent"],
      ["proofStateChanged", "R407", "agent"],
      ["proofMissing", "R407", "agent"],
      ["proofTampered", "R404", "operations"],
      ["driverAlertsRepeated", "R404", "operations"],
      ["ttnDown", "R604", "accountant"],
      ["ttnRejected", "R604", "accountant"],
      ["ttnCreditNoteRejected", "R604", "accountant"],
      ["ttnDuplicate", "R604", "accountant"],
      ["ttnLookupRefused", "R604", "accountant"],
      ["confirmationWaiting", "R210", "agent"],
      ["attemptsExhausted", "R501", "agent"],
      ["agentValidationRequested", "R401", "agent"],
      ["weightPriceWaiting", "R208", "agent"],
      ["noDriverFound", "R303", "logistics"],
      ["claimAnswerLate", "R804", "customer_service"],
      ["vehiclePaperEnding", "R302", "logistics"],
      ["driverUnavailable", "R302", "logistics"],
      ["parcelsToRecover", "R407", "logistics"],
      ["pickupToCheck", "R407", "logistics"],
      ["emailsHeld", "R904", "operations"],
      ["smsHeld", "R904", "operations"],
      ["accountCodesHeld", "R904", "operations"],
    ];
    expect(pairs.map((p) => p[0]).sort()).toEqual(
      [...(schemas.StaffAlertKind?.enum as string[])].sort(),
    );
    for (const [kind, rule, recipient_role] of pairs)
      expect(check("LiveAlertCreated", { ...alert, kind, rule, recipient_role }), kind).toEqual([]);
    for (const role of ["admin", "driver", "cashier"])
      expect(
        check("LiveAlertCreated", { ...alert, recipient_role: role }).length,
        role,
      ).toBeGreaterThan(0);
  });

  it("order, parcel and mission status events carry ids and states only", () => {
    expect(
      check("LiveOrderStatus", {
        order_id: ID,
        tracking_number: "FG-7K4M-2QXP",
        status: "confirmed",
        from_status: "received",
      }),
    ).toEqual([]);
    expect(
      check("LiveOrderStatus", {
        order_id: ID,
        tracking_number: "FG-7K4M-2QXP",
        status: "received",
        from_status: null,
      }),
    ).toEqual([]);
    expect(
      check("LiveParcelStatus", {
        parcel_id: ID,
        order_id: ID,
        status: "handed_over",
        from_status: "in_transit",
      }),
    ).toEqual([]);
    expect(
      check("LiveParcelStatus", {
        parcel_id: ID,
        order_id: ID,
        status: "out_for_delivery",
        from_status: null,
      }).length,
    ).toBeGreaterThan(0);
    expect(
      check("LiveMissionStatus", {
        mission_id: ID,
        order_id: ID,
        kind: "pickup",
        status: "refused",
        from_status: "proposed",
      }),
    ).toEqual([]);
    expect(
      check("LiveMissionStatus", {
        mission_id: ID,
        order_id: ID,
        kind: "pickup",
        status: "refused",
        from_status: "proposed",
        driver_name: "Sami",
      }).length,
    ).toBeGreaterThan(0);
  });

  it("T42 LIVE3 driver.mission carries the mission's id, kind, state and offer end only (closed object)", () => {
    const offer = {
      mission_id: ID,
      kind: "pickup",
      status: "proposed",
      expires_at: "2026-12-18T20:32:05.120Z",
    };
    expect(check("LiveDriverMission", offer)).toEqual([]);
    expect(check("LiveDriverMission", { ...offer, status: "expired" })).toEqual([]);
    expect(
      check("LiveDriverMission", {
        ...offer,
        kind: "delivery",
        status: "accepted",
        expires_at: null,
      }),
    ).toEqual([]);
    expect(check("LiveDriverMission", { ...offer, order_id: ID }).length).toBeGreaterThan(0);
    expect(check("LiveDriverMission", { ...offer, status: "offered" }).length).toBeGreaterThan(0);
    expect(
      check("LiveDriverMission", { mission_id: ID, kind: "pickup", status: "proposed" }).length,
    ).toBeGreaterThan(0);
  });
});

describe("INV8 FIN-03 R604: El Fatoora on the invoice detail", () => {
  const check = (name: string, body: unknown) => {
    const validate = ajv.getSchema(`spec#/components/schemas/${name}`);
    if (!validate) throw new Error(`no schema ${name}`);
    return validate(body)
      ? []
      : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
  };
  const ID = "5f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
  const detail = {
    id: ID,
    number: "FAC-2026-0000001",
    issued_at: "2026-12-21T10:00:00Z",
    customer_id: ID,
    net_millimes: 7000,
    vat_millimes: null,
    stamp_millimes: null,
    total_millimes: 7000,
    due_millimes: 7000,
    status: "unpaid",
    buyer: { name: "Amine Test", address: null, tax_number: null },
    lines: [
      {
        order_id: ID,
        tracking_number: "FG-AB12-CD34",
        kind: "freight",
        parcel_index: null,
        service: "express",
        net_millimes: 7000,
        vat_rate: null,
      },
    ],
  };
  const accepted = {
    status: "accepted",
    ttn_reference: "TTN-FAKE-0001",
    qr_payload: "fake-qr",
    accepted_at: "2026-12-21T10:01:00Z",
  };
  const waiting = { status: "queued", ttn_reference: null, qr_payload: null, accepted_at: null };

  it("the status list is exactly notSent, queued, accepted, rejected", () => {
    expect(schemas.ElFatooraStatus?.enum).toEqual(["notSent", "queued", "accepted", "rejected"]);
  });

  it("a detail without el_fatoora stays valid (additive until the API sends it); with it, too", () => {
    expect(check("InvoiceDetail", detail)).toEqual([]);
    expect(check("InvoiceDetail", { ...detail, el_fatoora: accepted })).toEqual([]);
    expect(check("InvoiceDetail", { ...detail, el_fatoora: waiting })).toEqual([]);
  });

  it("T23 the TTN id, QR and time are all given when accepted and all null otherwise; no extra field", () => {
    expect(check("ElFatoora", { ...accepted, ttn_reference: null }).length).toBeGreaterThan(0);
    expect(check("ElFatoora", { ...accepted, qr_payload: null }).length).toBeGreaterThan(0);
    expect(check("ElFatoora", { ...accepted, accepted_at: null }).length).toBeGreaterThan(0);
    for (const status of ["notSent", "queued", "rejected"]) {
      expect(check("ElFatoora", { ...waiting, status }), status).toEqual([]);
      expect(check("ElFatoora", { ...accepted, status }).length, status).toBeGreaterThan(0);
    }
    expect(check("ElFatoora", { ...accepted, teif: "<TEIF/>" }).length).toBeGreaterThan(0);
  });
});

describe("MER1 PRO-01 R104 T36: merchant contracts", () => {
  const check = (name: string, body: unknown) => {
    const validate = ajv.getSchema(`spec#/components/schemas/${name}`);
    if (!validate) throw new Error(`no schema ${name}`);
    return validate(body)
      ? []
      : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
  };
  const ID = "5f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
  const op = (id: string) => operations.find((o) => o.op.operationId === id)?.op as Json;
  const draft = {
    id: ID,
    company_id: ID,
    company_name: "Boutique Test",
    status: "draft",
    credit_limit_millimes: 1000000,
    payment_terms_days: 30,
    cod_cycle: "weekly",
    created_by: ID,
    created_at: "2026-12-21T10:00:00Z",
    approved_by: null,
    approved_at: null,
    ended_at: null,
  };

  it("R104: only operations approves; operations and admin prepare; the merchant reads its own", () => {
    expect(op("approveContract")["x-roles"]).toEqual(["operations"]);
    expect(op("createContract")["x-roles"]).toEqual(["operations", "admin"]);
    expect(op("listContracts")["x-roles"]).toContain("merchant");
    for (const id of ["listContracts", "createContract", "approveContract"])
      expect(op(id)["x-cahier"], id).toBe("addition");
  });

  it("EX12 H5: a merchant's contracts are its admins'; a `user` gets 403 and reads the state from getMe", () => {
    const description = String(op("listContracts").description);
    expect(description).toContain("A merchant's `admin`");
    expect(description).toContain("a `user` gets 403 ACCESS_DENIED (H5)");
    expect(description).toContain("`getMe`");
  });

  it("the states are draft, approved, ended and the approve route names its 409 reasons", () => {
    expect(schemas.ContractStatus?.enum).toEqual(["draft", "approved", "ended"]);
    for (const reason of ["notDraft", "companyClosed"])
      expect(String(op("approveContract").description)).toContain(reason);
    expect(String(op("listContracts").description)).toContain("staffOnly");
  });

  it("money is integer millimes, a draft is valid, extra fields and floats are refused", () => {
    expect(check("Contract", draft)).toEqual([]);
    expect(check("Contract", { ...draft, credit_limit_millimes: 10.5 }).length).toBeGreaterThan(0);
    expect(check("Contract", { ...draft, discount: 1 }).length).toBeGreaterThan(0);
    expect(
      check("ContractCreate", {
        company_id: ID,
        credit_limit_millimes: 0,
        payment_terms_days: 366,
        cod_cycle: "weekly",
      }).length,
    ).toBeGreaterThan(0);
  });
});

describe("MER2 FIN-02 R601-R603 T22: monthly invoice drafts", () => {
  const check = (name: string, body: unknown) => {
    const validate = ajv.getSchema(`spec#/components/schemas/${name}`);
    if (!validate) throw new Error(`no schema ${name}`);
    return validate(body)
      ? []
      : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
  };
  const ID = "5f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
  const op = (id: string) => operations.find((o) => o.op.operationId === id)?.op as Json;
  const draft = {
    id: ID,
    company_id: ID,
    company_name: "Boutique Test",
    period: "2026-11",
    status: "open",
    order_count: 2,
    net_millimes: 16000,
    vat_millimes: null,
    stamp_millimes: null,
    total_millimes: 16000,
    invoice_id: null,
    updated_at: "2026-11-30T10:00:00Z",
  };

  it("FIN-02: only the accountant issues; staff readers of DR25 read; the merchant does not see a draft", () => {
    expect(op("issueInvoiceDraft")["x-roles"]).toEqual(["accountant"]);
    expect(op("issueInvoiceDraft")["x-replay"]).toBe("key");
    for (const id of ["listInvoiceDrafts", "getInvoiceDraft"]) {
      expect(op(id)["x-roles"]).toEqual([
        "management",
        "operations",
        "customer_service",
        "accountant",
        "admin",
      ]);
    }
    for (const id of ["listInvoiceDrafts", "getInvoiceDraft", "issueInvoiceDraft"])
      expect(op(id)["x-cahier"], id).toBe("addition");
    for (const reason of ["alreadyIssued", "periodOpen", "noContract", "noBuyer"])
      expect(String(op("issueInvoiceDraft").description)).toContain(reason);
  });

  it("a draft is valid; the period is YYYY-MM; an issued draft names its invoice; floats and extra fields are refused", () => {
    expect(check("InvoiceDraftSummary", draft)).toEqual([]);
    expect(check("InvoiceDraftSummary", { ...draft, status: "issued", invoice_id: ID })).toEqual(
      [],
    );
    expect(check("InvoiceDraftSummary", { ...draft, status: "issued" }).length).toBeGreaterThan(0);
    expect(check("InvoiceDraftSummary", { ...draft, invoice_id: ID }).length).toBeGreaterThan(0);
    expect(check("InvoiceDraftSummary", { ...draft, period: "2026-13" }).length).toBeGreaterThan(0);
    expect(check("InvoiceDraftSummary", { ...draft, net_millimes: 1.5 }).length).toBeGreaterThan(0);
    expect(check("InvoiceDraftSummary", { ...draft, lines: [] }).length).toBeGreaterThan(0);
    expect(check("InvoiceDraftDetail", { ...draft, lines: [] }).length).toBeGreaterThan(0);
  });

  it("an invoice may carry its month and due date (optional until the API sends them)", () => {
    const invoice = {
      id: ID,
      number: "FAC-2026-0000001",
      issued_at: "2026-12-01T08:00:00Z",
      customer_id: ID,
      net_millimes: 16000,
      vat_millimes: null,
      stamp_millimes: null,
      total_millimes: 16000,
      due_millimes: 16000,
      status: "unpaid",
    };
    expect(check("InvoiceSummary", invoice)).toEqual([]);
    expect(
      check("InvoiceSummary", { ...invoice, period: "2026-11", due_on: "2026-12-31" }),
    ).toEqual([]);
    expect(check("InvoiceSummary", { ...invoice, due_on: null })).toEqual([]);
    expect(check("InvoiceSummary", { ...invoice, due_on: "31/12/2026" }).length).toBeGreaterThan(0);
    // RA17 (DR25, FIN-03, FIN-07): the columns of A19, on the list row; the detail has them in `buyer` and `el_fatoora`.
    const row = { customer_name: "Boutique Test", overdue: true, el_fatoora_status: "queued" };
    expect(check("InvoiceSummary", { ...invoice, ...row })).toEqual([]);
    expect(
      check("InvoiceSummary", { ...invoice, el_fatoora_status: "sending" }).length,
    ).toBeGreaterThan(0);
    expect(check("InvoiceSummary", { ...invoice, customer_phone: "x" }).length).toBeGreaterThan(0);
  });

  it("FIN-07: a reminder is one of the three steps, with when it left (null when nothing could be sent) and closed counts", () => {
    const reminder = { step: 15, sent_at: "2027-01-15T08:00:00Z", emails: 2, sms: 1, failed: 0 };
    expect(check("InvoiceReminder", reminder)).toEqual([]);
    expect(check("InvoiceReminder", { ...reminder, sent_at: null })).toEqual([]);
    expect(check("InvoiceReminder", { ...reminder, step: 7 }).length).toBeGreaterThan(0);
    expect(check("InvoiceReminder", { ...reminder, phone: "x" }).length).toBeGreaterThan(0);
    expect(check("InvoiceReminder", { ...reminder, sms: -1 }).length).toBeGreaterThan(0);
  });

  it("RA17 FIN-03 FIN-07: the list filters on the late mark and on the TTN states of the contract", () => {
    const params = op("listInvoices").parameters as { name?: string; schema?: Json }[];
    const schemaOf = (name: string) => params.find((p) => p.name === name)?.schema;
    expect(schemaOf("overdue")).toEqual({ type: "boolean" });
    expect(schemaOf("el_fatoora_status")).toEqual({
      type: "array",
      items: { $ref: "#/components/schemas/ElFatooraStatus" },
    });
  });

  it("RA17 DR02: the totals of A19 carry amounts and counts only", () => {
    const due = { due_millimes: 1500, invoices: 1 };
    const totals = {
      generated_at: "2026-12-01T08:00:00Z",
      month: "2026-12",
      invoiced: { total_millimes: 16000, invoices: 2 },
      receivables: due,
      overdue: due,
      el_fatoora: { queued: 2, rejected: 0 },
    };
    expect(check("InvoiceTotals", totals)).toEqual([]);
    expect(check("InvoiceTotals", { ...totals, customer_name: "x" }).length).toBeGreaterThan(0);
    expect(
      check("InvoiceTotals", { ...totals, overdue: { ...due, due_millimes: 1.5 } }).length,
    ).toBeGreaterThan(0);
  });
});

describe("BOR9 BO-17 DR32: the orders report", () => {
  const check = (name: string, body: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(body);
  };
  const states = (schemas.OrderStatus?.enum ?? []) as string[];
  const report = {
    from: "2026-12-01",
    to: "2026-12-31",
    generated_at: "2026-12-22T10:00:00.000Z",
    total: 3,
    by_status: states.map((status, i) => ({ status, orders: i === 0 ? 3 : 0 })),
    by_service: ["express", "standard", "scheduled"].map((service, i) => ({
      service,
      orders: i === 0 ? 3 : 0,
    })),
    by_zone: [
      {
        zone_id: null,
        name: null,
        name_ar: null,
        name_en: null,
        pickup_orders: 3,
        delivery_orders: 0,
      },
    ],
    by_customer: [
      {
        customer_id: "0b0e7a52-3f6b-4c1e-9d3e-3f0a6a1f0c11",
        kind: "person",
        name: null,
        orders: 3,
      },
    ],
    other_customers: { customers: 0, orders: 0 },
  };

  it("RV-14: gives a line to every order state, so a new state breaks this contract until it is placed", () => {
    expect(states).toHaveLength(11);
    expect(check("OrdersReport", report)).toBe(true);
    expect(check("OrdersReport", { ...report, by_status: report.by_status.slice(1) })).toBe(false);
  });

  it("carries counts and names only: a phone or an amount is refused", () => {
    const [customer] = report.by_customer;
    for (const extra of [{ phone: "+21620000000" }, { total_millimes: 1000 }])
      expect(check("OrdersReport", { ...report, by_customer: [{ ...customer, ...extra }] })).toBe(
        false,
      );
  });
});

describe("BO-17 T31: the drivers and delays reports", () => {
  const check = (name: string, body: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(body);
  };
  const period = { from: "2026-12-01", to: "2026-12-31", generated_at: "2026-12-22T10:00:00.000Z" };
  const counts = {
    missions: 1,
    succeeded: 1,
    deliveries: 1,
    deliveries_timed: 1,
    deliveries_on_time: 1,
    deliveries_claimed: 0,
  };
  // XB4: the ratings are the drivers report's alone, not the delays report's.
  const notes = { ratings: 1, stars_total: 5 };
  const driver = {
    driver_id: "0b0e7a52-3f6b-4c1e-9d3e-3f0a6a1f0c11",
    name: null,
    has_page: false,
    ...counts,
    ...notes,
  };
  const drivers = { ...period, total: { ...counts, ...notes }, by_driver: [driver] };
  const tally = { orders: 1, on_time: 1, late: 0, awaited: 0 };
  const zone = { zone_id: null, name: null, name_ar: null, name_en: null, ...tally };
  const delays = {
    ...period,
    total: tally,
    by_service: ["express", "standard", "scheduled"].map((service) => ({ service, ...tally })),
    by_zone: [zone],
  };

  it("RV-14: requires all three offers", () => {
    expect(check("DelaysReport", delays)).toBe(true);
    expect(check("DelaysReport", { ...delays, by_service: delays.by_service.slice(1) })).toBe(
      false,
    );
  });

  it("a driver row says whether the driver still has a page", () => {
    const without: Record<string, unknown> = { ...driver };
    delete without.has_page;
    expect(check("DriversReport", { ...drivers, by_driver: [without] })).toBe(false);
  });

  it("carries counts and names only: a phone or an amount is refused", () => {
    expect(check("DriversReport", drivers)).toBe(true);
    for (const extra of [{ phone: "+21620000000" }, { total_millimes: 1000 }]) {
      expect(check("DriversReport", { ...drivers, by_driver: [{ ...driver, ...extra }] })).toBe(
        false,
      );
      expect(check("DelaysReport", { ...delays, by_zone: [{ ...zone, ...extra }] })).toBe(false);
    }
  });
});

describe("XB4 BO-17 DR32 DR02 T31: the customers and satisfaction reports, and the report PDF", () => {
  const check = (name: string, body: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(body);
  };
  const id = "0b0e7a52-3f6b-4c1e-9d3e-3f0a6a1f0c11";
  const period = { from: "2026-12-01", to: "2026-12-31", generated_at: "2026-12-22T10:00:00.000Z" };
  const counts = { orders: 2, canceled: 1, returned: 0, revenue_millimes: 8500 };
  const customer = { customer_id: id, kind: "person", name: null, ...counts };
  const customers = {
    ...period,
    total: { customers: 1, ...counts },
    by_customer: [customer],
    other_customers: { customers: 0, ...counts },
  };

  it("DR02 T28: the revenue is integer millimes or null; a phone or another amount is refused", () => {
    expect(check("CustomersReport", customers)).toBe(true);
    const withRow = (row: Record<string, unknown>) =>
      check("CustomersReport", { ...customers, by_customer: [row] });
    expect(withRow({ ...customer, revenue_millimes: null })).toBe(true);
    expect(withRow({ ...customer, revenue_millimes: 8.5 })).toBe(false);
    for (const extra of [{ phone: "+21620000000" }, { total_millimes: 1000 }])
      expect(withRow({ ...customer, ...extra })).toBe(false);
  });

  const satisfaction = {
    ...period,
    total: { ratings: 1, stars_total: 5, by_customers: 1, by_recipients: 0, claims: 0 },
    by_stars: [5, 4, 3, 2, 1].map((stars) => ({ stars, ratings: stars === 5 ? 1 : 0 })),
    by_tag: ["fast", "courteous", "careful", "late"].map((tag) => ({ tag, ratings: 0 })),
    by_category: CLAIM_CATEGORIES.map((category) => ({ category, claims: 0 })),
    period_unit: "week",
    by_period: [{ from: "2026-12-01", to: "2026-12-06", ratings: 1, stars_total: 5, claims: 0 }],
    by_driver: [{ driver_id: id, name: null, has_page: false, ratings: 1, stars_total: 5 }],
  };

  it("RV-14: every claim category of the domain is listed; no comment and no name of a customer", () => {
    expect(check("SatisfactionReport", satisfaction)).toBe(true);
    expect((schemas.SatisfactionReportCategory as Json).properties).toMatchObject({
      category: { enum: [...CLAIM_CATEGORIES] },
    });
    for (const extra of [{ comment: "Bien" }, { customer_name: "Client Test" }])
      expect(
        check("SatisfactionReport", {
          ...satisfaction,
          by_driver: [{ ...satisfaction.by_driver[0], ...extra }],
        }),
      ).toBe(false);
  });

  const column = { label: "Zone", numeric: false };
  const table = { title: "Zones", columns: [column, column], rows: [["Alpha", "1"]] };
  const request = {
    report: "results",
    lang: "ar",
    ...period,
    tables: [table],
    note: "",
  };

  it("BO-17 T31: a report to print has one to eight tables of 2 to 14 columns and at most 1 000 rows of texts", () => {
    expect(check("ReportPdfRequest", request)).toBe(true);
    const withTable = (over: Record<string, unknown>) =>
      check("ReportPdfRequest", { ...request, tables: [{ ...table, ...over }] });
    expect(check("ReportPdfRequest", { ...request, tables: [] })).toBe(false);
    expect(check("ReportPdfRequest", { ...request, tables: Array(9).fill(table) })).toBe(false);
    expect(withTable({ columns: [column] })).toBe(false);
    expect(withTable({ columns: Array(15).fill(column) })).toBe(false);
    expect(withTable({ rows: Array(1001).fill(["a", "1"]) })).toBe(false);
    expect(withTable({ rows: [["a", 1]] })).toBe(false);
    expect(withTable({ rows: [["a".repeat(200), "1"]] })).toBe(true);
    expect(withTable({ rows: [["a".repeat(201), "1"]] })).toBe(false);
    expect(check("ReportPdfRequest", { ...request, report: "cash" })).toBe(false);
  });
});

describe("XB12 BO-17 T31: the success and failures report", () => {
  const snake = (code: string) => code.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const counts = ["missions", "succeeded", "failed", ...FAILURE_REASONS.map(snake), "lost"];
  const orders = ["orders", "delivered", "failed", "awaited"];
  const zone = ["zone_id", "name", "name_ar", "name_en"];

  it("RV-14: counts every failure reason of the domain, and carries counts and names only", () => {
    for (const [name, keys] of [
      ["ResultsReportMissionCounts", counts],
      ["ResultsReportMissionZone", [...zone, ...counts]],
      ["ResultsReportDriver", ["driver_id", "name", "has_page", ...counts]],
      ["ResultsReportOrderCounts", orders],
      ["ResultsReportOrderZone", [...zone, ...orders]],
    ] as const) {
      const schema = schemas[name] as { required: string[]; additionalProperties: boolean };
      expect(Object.keys(props(name)), name).toEqual(keys);
      expect(schema.required, name).toEqual(keys);
      expect(schema.additionalProperties, name).toBe(false);
    }
  });
});

describe("MER4 PRO-04 FIN-08 R707 R708 EX11 DR30 T28: COD payouts", () => {
  const check = (name: string, body: unknown) => {
    const validate = ajv.getSchema(`spec#/components/schemas/${name}`);
    if (!validate) throw new Error(`no schema ${name}`);
    return validate(body)
      ? []
      : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
  };
  const ID = "5f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
  const op = (id: string) => operations.find((o) => o.op.operationId === id)?.op as Json;
  const payout = {
    id: ID,
    company_id: ID,
    company_name: "Boutique Test",
    payout_on: "2026-12-22",
    period_from: "2026-12-15",
    period_to: "2026-12-21",
    status: "prepared",
    parcel_count: 2,
    collected_millimes: 85000,
    fees_millimes: 0,
    deducted_millimes: 12000,
    net_millimes: 73000,
    prepared_at: "2026-12-22T08:00:00Z",
    transferred_on: null,
    transfer_reference: null,
  };
  const line = {
    parcel_id: ID,
    barcode: "GF-TEST-1",
    tracking_number: "GF7K2M9QX",
    delivered_at: "2026-12-17T10:00:00Z",
    cod_millimes: 45000,
    collected_millimes: 45000,
    fee_millimes: 0,
  };
  const deduction = {
    invoice_id: ID,
    invoice_number: "FAC-2026-0000001",
    due_on: "2026-12-10",
    amount_millimes: 12000,
  };

  it("EX11 DR30: the accountant prepares and transfers; the merchant and the staff of the row read", () => {
    const readers = ["accountant", "merchant", "management", "operations", "admin"];
    expect([...(op("listCodPayouts")["x-roles"] as string[])].sort()).toEqual([...readers].sort());
    expect([...(op("getCodPayout")["x-roles"] as string[])].sort()).toEqual([...readers].sort());
    for (const id of ["createCodPayout", "transferCodPayout"]) {
      expect(op(id)["x-roles"], id).toEqual(["accountant"]);
      expect(op(id)["x-replay"], id).toBe("key");
    }
    expect(op("listCodPayouts")["x-cahier"]).toBe("cahier");
    expect(op("createCodPayout")["x-cahier"]).toBe("cahier");
    expect(op("getCodPayout")["x-cahier"]).toBe("addition");
    expect(op("transferCodPayout")["x-cahier"]).toBe("addition");
  });

  it("MER7 PRO-04 EX11: the statement PDF has the roles of the payout it prints; the recipient's name is optional on a line", () => {
    expect(op("getCodPayoutPdf")["x-roles"]).toEqual(op("getCodPayout")["x-roles"]);
    expect(op("getCodPayoutPdf")["x-replay"]).toBe("none");
    expect(op("getCodPayoutPdf")["x-cahier"]).toBe("addition");
    const named = { ...line, recipient_name: "Destinataire Test" };
    expect(check("CodPayoutLine", named)).toEqual([]);
    expect(check("CodPayoutLine", { ...line, recipient_name: null })).toEqual([]);
    expect(check("CodPayoutLine", line)).toEqual([]);
  });

  it("MER7 PRO-04 PRO-05: the merchant home is the merchant's alone; 14 days, whole counts, integer millimes", () => {
    const home = op("getMerchantDashboard");
    expect(home["x-roles"]).toEqual(["merchant"]);
    expect(home["x-replay"]).toBe("none");
    expect(home["x-cahier"]).toBe("addition");
    const days = Array.from({ length: 14 }, (_, i) => ({
      date: `2026-12-${String(i + 9).padStart(2, "0")}`,
      delivered: i,
    }));
    const body = {
      generated_at: "2026-12-22T08:00:00Z",
      parcels: { in_progress: 4, to_collect_today: 1, delivery_failed: 1 },
      deliveries_by_day: days,
      results_30d: { delivered: 9, returned: 1 },
      return_reasons: [{ reason_code: "recipientAbsent", count: 1 }],
      cod: {
        next_payout_on: "2026-12-29",
        to_prepare_millimes: 48500,
        to_transfer_millimes: 0,
        with_drivers_millimes: 12000,
        collected_week_millimes: 60500,
      },
    };
    expect(check("MerchantDashboard", body)).toEqual([]);
    expect(check("MerchantDashboard", { ...body, deliveries_by_day: days.slice(1) })).not.toEqual(
      [],
    );
    expect(
      check("MerchantDashboard", { ...body, cod: { ...body.cod, to_prepare_millimes: 48.5 } }),
    ).not.toEqual([]);
  });

  it("PRO-01: a merchant reads its own company, with the Company schema", () => {
    const mine = op("getMyCompany");
    expect(mine["x-roles"]).toEqual(["merchant"]);
    expect(mine["x-replay"]).toBe("none");
    expect(mine["x-cahier"]).toBe("addition");
    expect(Object.keys(mine.responses as object).sort()).toEqual(["200", "401", "403", "500"]);
    expect(JSON.stringify(mine.responses)).toContain("#/components/schemas/Company");
  });

  it("WA2 PRO-01 FIN-01 R602: a merchant changes the tax number and the billing address, never the legal name", () => {
    const change = op("updateMyCompany");
    expect(change["x-roles"]).toEqual(["merchant"]);
    expect(change["x-replay"]).toBe("none");
    expect(String(change.description)).toContain("R602");
    expect(String(change.description)).toContain("DR13");
    expect(check("CompanyIdentityUpdate", { tax_number: "1234567A/M/000" })).toEqual([]);
    expect(check("CompanyIdentityUpdate", { tax_number: null, billing_address: null })).toEqual([]);
    for (const bad of [
      {},
      { legal_name: "Autre" },
      { tax_number: "" },
      { tax_number: "SANS CHIFFRE" },
      { tax_number: "1234567<A>" },
      { tax_number: "1".repeat(41) },
      { billing_address: "" },
      { billing_address: "x".repeat(301) },
    ])
      expect(check("CompanyIdentityUpdate", bad), JSON.stringify(bad)).not.toEqual([]);
  });

  it("WA2: a long wrong tax number is refused at once (a public route reads it, and Ajv tries the pattern whatever the length)", () => {
    const pattern = String((schemas.TaxNumberInput as { pattern?: string }).pattern);
    // Quadratic time would take minutes here: the limit stops it, it measures nothing.
    const refused = runInNewContext(
      "new RegExp(pattern, 'u').test('1'.repeat(1_000_000) + '<')",
      { pattern },
      { timeout: 10_000 },
    ) as boolean;
    expect(refused).toBe(false);
  }, 20_000);

  it("MER7 R211: editOrder names the credit refusals of a raised price on account", () => {
    const edit = String(op("editOrder").description);
    for (const reason of ["contractRequired", "invoiceOverdue", "creditLimitExceeded"])
      expect(edit).toContain(reason);
  });

  it("the routes name their refusals; R708 keeps the COD out of revenue; one parcel on one payout", () => {
    const create = String(op("createCodPayout").description);
    for (const reason of [
      "notTuesday",
      "tooEarly",
      "alreadyPrepared",
      "nothingToPay",
      "R708",
      "one payout only",
    ])
      expect(create).toContain(reason);
    expect(String(op("transferCodPayout").description)).toContain("notPrepared");
    expect(String(op("listCodPayouts").description)).toContain("staffOnly");
    expect(schemas.CodPayoutStatus?.enum).toEqual(["prepared", "transferred", "offset"]);
  });

  it("T28: a payout with its statement is valid; floats, extra fields and an empty statement are refused", () => {
    expect(check("CodPayoutSummary", payout)).toEqual([]);
    expect(check("CodPayoutDetail", { ...payout, lines: [line], deductions: [deduction] })).toEqual(
      [],
    );
    expect(
      check("CodPayoutDetail", { ...payout, lines: [], deductions: [] }).length,
    ).toBeGreaterThan(0);
    expect(check("CodPayoutSummary", { ...payout, net_millimes: 1.5 }).length).toBeGreaterThan(0);
    expect(check("CodPayoutSummary", { ...payout, lines: [line] }).length).toBeGreaterThan(0);
    expect(
      check("CodPayoutDetail", {
        ...payout,
        lines: [{ ...line, fee_millimes: -1 }],
        deductions: [],
      }).length,
    ).toBeGreaterThan(0);
    expect(check("CodPayoutCreate", { company_id: ID, payout_on: "2026-12-22" })).toEqual([]);
    expect(
      check("CodPayoutCreate", { company_id: ID, payout_on: "2026-12-22", amount: 1 }).length,
    ).toBeGreaterThan(0);
    expect(
      check("CodPayoutTransfer", { reference: "", transferred_on: "2026-12-22" }).length,
    ).toBeGreaterThan(0);
  });

  it("R707: an overdue invoice taken from the COD is a codPayout payment; the accountant cannot enter codOffset", () => {
    expect(schemas.PaymentSource?.enum).toContain("codPayout");
    expect(schemas.PaymentMethodRead?.enum).toEqual(["cash", "transfer", "check", "codOffset"]);
    expect(schemas.PaymentMethod?.enum).toEqual(["cash", "transfer", "check"]);
    expect(String(op("createCodPayout").description)).toContain("codOffset");
  });

  it("R707: a contract may say the overdue invoices are taken from the COD (optional in a read for now)", () => {
    const contract = {
      company_id: ID,
      credit_limit_millimes: 0,
      payment_terms_days: 30,
      cod_cycle: "weekly",
    };
    expect(check("ContractCreate", contract)).toEqual([]);
    expect(check("ContractCreate", { ...contract, cod_offsets_overdue: true })).toEqual([]);
    expect(
      check("ContractCreate", { ...contract, cod_offsets_overdue: "yes" }).length,
    ).toBeGreaterThan(0);
  });
});

describe("MER6 PRO-01 PRO-03 EX12: merchant team and pickup points", () => {
  const check = (name: string, body: unknown) => {
    const validate = ajv.getSchema(`spec#/components/schemas/${name}`);
    if (!validate) throw new Error(`no schema ${name}`);
    return validate(body)
      ? []
      : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
  };
  const ID = "5f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
  const op = (id: string) => operations.find((o) => o.op.operationId === id)?.op as Json;
  const ids = [
    "listTeamMembers",
    "inviteTeamMember",
    "updateTeamMember",
    "removeTeamMember",
    "listPickupPoints",
    "createPickupPoint",
    "updatePickupPoint",
    "deletePickupPoint",
  ];

  it("EX12: every route is the merchant's only and an addition to the cahier", () => {
    for (const id of ids) {
      expect(op(id)["x-roles"], id).toEqual(["merchant"]);
      expect(op(id)["x-cahier"], id).toBe("addition");
    }
  });

  it("SEC4 ESP-02 R105 closing carries one proof, and its code has its own route", () => {
    expect(schemas.AccountClosing).toMatchObject({
      additionalProperties: false,
      minProperties: 1,
      maxProperties: 1,
    });
    expect(Object.keys(schemas.AccountClosing?.properties ?? {})).toEqual([
      "password",
      "phone_code",
    ]);
    expect(op("createMyClosingCode")["x-roles"]).toEqual(op("closeMe")["x-roles"]);
    expect(op("createMyClosingCode")["x-cahier"]).toBe("addition");
    expect(schemas.PhoneCheckPurpose?.enum).not.toContain("accountClose");
  });

  it("SEC4 R101 an unproved e-mail is taken for nobody: only the routes that hold a proof, or make staff, say emailTaken", () => {
    for (const id of [
      "createAccount",
      "inviteTeamMember",
      "createCustomerRecord",
      "updateCustomerRecord",
    ])
      expect(String(op(id).description), id).not.toContain("emailTaken");
    for (const id of ["setMyEmail", "createStaffUser"])
      expect(String(op(id).description), id).toContain("emailTaken");
  });

  it("the roles are admin and user; writes name the user refusal and the lastAdmin reason", () => {
    expect(schemas.TeamRole?.enum).toEqual(["admin", "user"]);
    for (const id of ids.filter((i) => !i.startsWith("list")))
      expect(String(op(id).description), id).toContain("ACCESS_DENIED");
    for (const id of ["updateTeamMember", "removeTeamMember", "closeMe"])
      expect(String(op(id).description), id).toContain("lastAdmin");
    for (const reason of ["phoneTaken", "alreadyInvited"])
      expect(String(op("inviteTeamMember").description)).toContain(reason);
    expect(op("inviteTeamMember")["x-replay"]).toBe("key");
    expect(String(op("inviteTeamMember").description)).toContain("brings the membership back");
    expect(Object.keys(op("inviteTeamMember").responses as Json)).toContain("429");
  });

  it("SEC2 PRO-01 R101: the join routes are public additions with their own proof, and only the acceptance opens a session", () => {
    expect(schemas.PhoneCheckPurpose?.enum).toContain("teamJoin");
    for (const id of ["openTeamInvitations", "acceptTeamInvitation"]) {
      expect(op(id)["x-roles"], id).toEqual(["public"]);
      expect(op(id)["x-cahier"], id).toBe("addition");
      for (const text of ["phoneTaken", "phone_check_id"])
        expect(String(op(id).description), id).toContain(text);
    }
    // SEC4: the password follows the rule of every new one
    expect(String(op("acceptTeamInvitation").description)).toContain("passwordTooEasy");
    expect(op("openTeamInvitations")["x-opens-session"]).toBeUndefined();
    expect(op("acceptTeamInvitation")["x-opens-session"]).toBe(true);
    const accept = {
      invitation_id: ID,
      phone: "+21620000001",
      phone_check_id: ID,
      password: "x",
      locale: "fr",
      terms_accepted: true,
    };
    expect(check("TeamInvitationAccept", accept)).toEqual([]);
    expect(
      check("TeamInvitationAccept", { ...accept, terms_accepted: false }).length,
    ).toBeGreaterThan(0);
    // The invitation decides the role, never the person who joins.
    expect(check("TeamInvitationAccept", { ...accept, role: "admin" }).length).toBeGreaterThan(0);
  });

  it("R102: a phone that starts with 0 or 1 is refused, no Tunisian number does; the others pass", () => {
    const invite = (phone: string) =>
      check("TeamInvite", { name: "Salma B.", phone, role: "admin" });
    for (const first of [0, 1]) expect(invite(`+216${first}0000000`).length).toBeGreaterThan(0);
    for (const first of [2, 3, 4, 5, 6, 7, 8, 9]) expect(invite(`+216${first}0000000`)).toEqual([]);
  });

  it("a member and a pickup point are valid, extra fields and an unknown role are refused", () => {
    const member = {
      account_id: ID,
      name: "Salma B.",
      phone: "+21620000001",
      email: null,
      role: "user",
      password_set: false,
      joined_at: "2026-12-21T10:00:00Z",
      status: "invited",
      expires_at: "2026-12-28T10:00:00Z",
    };
    expect(check("TeamMember", member)).toEqual([]);
    expect(check("TeamMember", { ...member, status: "member", expires_at: null })).toEqual([]);
    expect(check("TeamMember", { ...member, status: undefined }).length).toBeGreaterThan(0);
    expect(check("TeamMember", { ...member, role: "owner" }).length).toBeGreaterThan(0);
    expect(check("TeamMember", { ...member, last_seen: null }).length).toBeGreaterThan(0);
    expect(check("TeamInvite", { name: "Salma B.", phone: "+21620000001", role: "admin" })).toEqual(
      [],
    );
    expect(
      check("TeamInvite", { name: "", phone: "+21620000001", role: "admin" }).length,
    ).toBeGreaterThan(0);
    const point = {
      id: ID,
      label: "Entrepôt",
      text: "Rue de [VILLE]",
      landmark: "",
      pin: null,
      is_default: false,
    };
    expect(check("PickupPoint", point)).toEqual([]);
    expect(check("PickupPoint", { ...point, zone_id: ID }).length).toBeGreaterThan(0);
    expect(check("PickupPointInput", { label: "A", text: "" }).length).toBeGreaterThan(0);
  });

  it("CMD-02 PRO-03: a pickup point always answers its pin or null; the input may leave it out", () => {
    const saved = {
      id: ID,
      label: "Entrepôt",
      text: "Rue de [VILLE]",
      landmark: "",
      is_default: false,
    };
    const input = { label: "Entrepôt", text: "Rue de [VILLE]" };
    for (const pin of [{ x: 10.1805, y: 36.7988 }, null]) {
      expect(check("PickupPoint", { ...saved, pin })).toEqual([]);
      expect(check("PickupPointInput", { ...input, pin })).toEqual([]);
    }
    expect(check("PickupPoint", saved).length).toBeGreaterThan(0);
    expect(check("PickupPointInput", input)).toEqual([]);
    for (const pin of [{ x: 10.1805 }, { x: 10.1805, y: 91 }, "10.18,36.79"])
      expect(check("PickupPointInput", { ...input, pin }).length).toBeGreaterThan(0);
  });
});

describe("MER9 FIN-08 BO-10 DR12 DR30: the back-office reads for contracts and COD payouts", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;
  const roles = (id: string) => [...(op(id)["x-roles"] as string[])].sort();

  it("DR12: the staff of the row read the companies, a merchant does not", () => {
    const row = ["accountant", "admin", "agent", "customer_service", "management", "operations"];
    for (const id of ["listCompanies", "getCompany"]) {
      expect(roles(id), id).toEqual(row);
      expect(op(id)["x-cahier"], id).toBe("addition");
      expect(op(id)["x-replay"], id).toBe("none");
    }
  });

  it("DR30: the staff of the row read the COD balance of one Tuesday", () => {
    expect(roles("getCodBalance")).toEqual(["accountant", "admin", "management", "operations"]);
    expect(op("getCodBalance")["x-cahier"]).toBe("addition");
    const params = op("getCodBalance").parameters as Json[];
    expect(params.find((p) => p.name === "payout_on")?.required).toBe(true);
    expect(schemas.CodBalance?.required).toEqual(
      expect.arrayContaining(["to_prepare_millimes", "with_drivers_millimes", "items"]),
    );
  });
});

describe("ADM1 R805 DR35 T49: the audit log", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;

  it("DR35: management and admin read the log and its check, nobody else", () => {
    for (const id of ["listAuditEvents", "listAuditFilters", "getAuditIntegrity"]) {
      expect([...(op(id)["x-roles"] as string[])].sort(), id).toEqual(["admin", "management"]);
      expect(op(id)["x-replay"], id).toBe("none");
    }
    expect(op("getAuditIntegrity")["x-cahier"]).toBe("addition");
  });

  it("R805: no route writes the log", () => {
    const paths = operations.filter((o) => o.path.startsWith("/v1/audit-events"));
    expect(paths.map((o) => o.method)).toEqual(["GET", "GET", "GET"]);
  });

  it("DR35 A32: the choices of the filters come with the log, since management cannot list the accounts (DR33)", () => {
    expect(op("listStaffUsers")["x-roles"]).not.toContain("management");
    expect(op("listAuditFilters")["x-cahier"]).toBe("addition");
    expect(schemas.AuditFilters?.required).toEqual(["actors", "actions", "entities"]);
    const period = parametersOf(op("listAuditFilters")) as { name: string; required?: boolean }[];
    expect(period.map((p) => [p.name, p.required])).toEqual([
      ["from", true],
      ["to", true],
    ]);
    expect(schemas.AuditActor?.required).toEqual(["id", "name"]);
  });

  it("T49: every entry says if it is intact, and the check names the problem", () => {
    expect(schemas.AuditEvent?.required).toContain("intact");
    expect(schemas.AuditIntegrity?.required).toEqual(
      expect.arrayContaining(["status", "altered", "missing", "broken_links", "head"]),
    );
  });
});

describe("BOR1 BO-02 DR07: the dispatch map", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;
  const check = (name: string, body: unknown) => {
    const validate = ajv.getSchema(`spec#/components/schemas/${name}`)!;
    return validate(body) ? [] : (validate.errors ?? []);
  };
  const ID = "5f0c2d7e-1b2a-4c3d-8e9f-0a1b2c3d4e5f";
  const position = {
    lat: 36.8,
    lng: 10.18,
    accuracy_m: 12,
    at: "2026-12-22T09:00:00Z",
    source: "phone",
    lost: false,
  };
  const driver = { driver_id: ID, name: "Sami", vehicle_kind: "moto", state: "onRun", position };

  it("DR07: the roles of the queue read the map and its outlines, nobody else", () => {
    const queue = [...(op("listDispatchQueue")["x-roles"] as string[])].sort();
    for (const id of ["getDispatchMap", "listDispatchZones"])
      expect([...(op(id)["x-roles"] as string[])].sort(), id).toEqual(queue);
  });

  it("DR19: a driver of the map has no phone, and a ride names no customer (closed objects)", () => {
    expect(check("MapDriver", driver)).toEqual([]);
    expect(check("MapDriver", { ...driver, position: null, vehicle_kind: null })).toEqual([]);
    expect(check("MapDriver", { ...driver, phone: "+21620123456" }).length).toBeGreaterThan(0);
    const keys = Object.keys((schemas.MapRide as { properties: object }).properties);
    expect(keys.filter((k) => /phone|recipient|sender|address/.test(k))).toEqual([]);
  });

  it("R305: the answer gives the delay after which a position is lost, so the screen marks it with no event", () => {
    const map = { at: position.at, lost_after_seconds: 300, drivers: [driver], rides: [] };
    expect(check("DispatchMap", map)).toEqual([]);
    expect(check("DispatchMap", { ...map, lost_after_seconds: undefined }).length).toBeGreaterThan(
      0,
    );
  });

  it("D9: driver.position says who moved, never where", () => {
    expect(check("LiveDriverPosition", { driver_id: ID, on_duty: true })).toEqual([]);
    expect(
      check("LiveDriverPosition", { driver_id: ID, on_duty: true, lat: 36.8, lng: 10.18 }).length,
    ).toBeGreaterThan(0);
  });
});

describe("ADM2: the price grids (GES-01, BO-13, R206)", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;
  const check = (name: string, body: unknown) => {
    const validate = ajv.getSchema(`spec#/components/schemas/${name}`);
    if (!validate) throw new Error(`no schema ${name}`);
    return validate(body)
      ? []
      : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
  };
  const list = {
    id: "0190a000-0000-7000-8000-000000000001",
    contract_id: null,
    company_id: null,
    company_name: null,
    version: 2,
    status: "draft",
    in_force: false,
    effective_on: "2027-01-04",
    valid_from: null,
    prices: [
      { service: "standard", zone_id: null, base_millimes: 10000, packaging_millimes: 2000 },
    ],
    fees: {
      distance_millimes: null,
      weight_included_g: null,
      weight_per_kg_millimes: null,
      fragile_millimes: null,
    },
    created_by: "0190a000-0000-7000-8000-000000000002",
    created_by_name: "Admin Test",
    created_at: "2026-12-22T08:00:00Z",
    approved_by: null,
    approved_by_name: null,
    approved_at: null,
  };

  it("DR14 DR15 DR17 CC4: four roles read, two prepare, only management approves and it never prepares", () => {
    expect(op("listPriceLists")["x-roles"]).toEqual([
      "management",
      "operations",
      "accountant",
      "admin",
    ]);
    expect(op("createPriceList")["x-roles"]).toEqual(["operations", "admin"]);
    expect(op("approvePriceList")["x-roles"]).toEqual(["management"]);
  });

  it("a grid needs a start day and at least one line, and its money is whole millimes", () => {
    const body = { effective_on: "2027-01-04", prices: list.prices };
    expect(check("PriceListCreate", body)).toEqual([]);
    expect(check("PriceListCreate", { prices: list.prices })).not.toEqual([]);
    expect(check("PriceListCreate", { ...body, prices: [] })).not.toEqual([]);
    expect(
      check("PriceListCreate", { ...body, prices: [{ ...list.prices[0], base_millimes: 10.5 }] }),
    ).not.toEqual([]);
    expect(
      check("PriceListCreate", { ...body, fees: { ...list.fees, weight_included_g: 2500 } }),
    ).not.toEqual([]);
    expect(check("PriceList", list)).toEqual([]);
  });
});

describe("XB5 BO-14: the price simulation", () => {
  const { op, method } = operations.find((o) => o.id === "createPriceSimulation")!;

  it("DR02 DR14: the roles that prepare or approve a grid run it, and it takes no key: it stores nothing", () => {
    expect(method.toUpperCase()).toBe("POST");
    expect(op["x-roles"]).toEqual(["management", "operations", "admin"]);
    expect(op["x-replay"]).toBe("none");
  });
});

describe("XA2 CMD-10 R204: promo codes", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;
  const valid = (name: string, body: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(body) as boolean;
  };
  const common = {
    code: "BIENVENUE",
    starts_on: "2027-01-04",
    ends_on: "2027-01-31",
    max_uses: 100,
    max_uses_per_customer: 1,
  };
  const percent = { ...common, kind: "percent", percent: 10, max_discount_millimes: 3000 };
  const amount = { ...common, kind: "amount", amount_millimes: 2000 };

  it("four roles read, two prepare, only management approves, three stop; all additions", () => {
    const expected = {
      listPromoCodes: [["management", "operations", "accountant", "admin"], "none"],
      createPromoCode: [["operations", "admin"], "key"],
      approvePromoCode: [["management"], "key"],
      stopPromoCode: [["operations", "admin", "management"], "key"],
    } as const;
    for (const [id, [roles, replay]] of Object.entries(expected)) {
      expect(op(id)["x-roles"], id).toEqual(roles);
      expect(op(id)["x-replay"], id).toBe(replay);
      expect(op(id)["x-cahier"], id).toBe("addition");
    }
  });

  it("accepts both create forms and refuses a mixed or incomplete one", () => {
    expect(valid("PromoCodeCreate", percent)).toBe(true);
    expect(valid("PromoCodeCreate", amount)).toBe(true);
    const { max_discount_millimes, ...noCeiling } = percent;
    for (const bad of [
      noCeiling,
      { ...percent, amount_millimes: 2000 },
      { ...amount, max_discount_millimes },
      { ...percent, percent: 101 },
      { ...amount, amount_millimes: 0 },
      { ...amount, amount_millimes: 1.5 },
      { ...amount, max_uses: 0 },
      { ...amount, ends_on: undefined },
    ])
      expect(valid("PromoCodeCreate", bad), JSON.stringify(bad)).toBe(false);
  });

  it("adds only optional fields to the existing schemas", () => {
    const line = {
      order_id: "0190a000-0000-7000-8000-000000000001",
      tracking_number: "FG-7K4M-2QXP",
      kind: "freight",
      parcel_index: null,
      service: "standard",
      net_millimes: 10000,
      vat_rate: null,
    };
    for (const [name, field] of [
      ["QuoteRequest", "promo_code"],
      ["Quote", "promo_code"],
      ["OrderFields", "promo_code"],
      ["InvoiceLine", "discount_millimes"],
    ] as const) {
      const schema = schemas[name] as Json;
      expect(Object.keys(schema.properties as Json), name).toContain(field);
      expect(schema.required, name).not.toContain(field);
    }
    expect(valid("InvoiceLine", line)).toBe(true);
    expect(valid("InvoiceLine", { ...line, discount_millimes: 500 })).toBe(true);
    expect(valid("InvoiceLine", { ...line, discount_millimes: -500 })).toBe(false);
  });
});

describe("ADM6 BO-13 R201 DR18: the zones admin", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!;
  const roles = (id: string) => [...(op(id).op["x-roles"] as string[])].sort();
  const check = (name: string, body: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(body);
  };
  const points = [
    { lat: 36.8, lng: 10.1 },
    { lat: 36.8, lng: 10.2 },
    { lat: 36.9, lng: 10.2 },
  ];
  const zone = { name: "Lac", name_ar: "البحيرة", name_en: "Lake", governorate: "Tunis", points };

  it("DR18: Opérations, Logistique and Admin write, Direction only reads, and nothing deletes a zone", () => {
    expect(
      operations
        .filter((o) => /^\/v1\/zones(\/|$)/.test(o.path))
        .map((o) => `${o.method} ${o.path}`)
        .sort(),
    ).toEqual([
      "GET /v1/zones",
      "GET /v1/zones/load",
      "GET /v1/zones/map",
      "PATCH /v1/zones/{id}",
      "POST /v1/zones",
    ]);
    for (const id of ["createZone", "updateZone"])
      expect(roles(id), id).toEqual(["admin", "logistics", "operations"]);
    expect(roles("getZonesMap")).toEqual(roles("listZones"));
  });

  it("RV-22: a taken name is 422 and a bad outline 400, named in the text of both writes", () => {
    for (const id of ["createZone", "updateZone"]) {
      const { responses, description } = op(id).op as { responses: object; description: string };
      expect(Object.keys(responses), id).toEqual(expect.arrayContaining(["400", "409", "422"]));
      expect(description, id).toMatch(id === "createZone" ? /422[^]*zoneNameTaken/ : /createZone/);
    }
    expect(op("createZone").op.description).toMatch(/400[^]*badOutline/);
  });

  it("BO-13: a zone has three names and at least three corners", () => {
    expect(check("ZoneCreate", zone)).toBe(true);
    expect(check("ZoneCreate", { ...zone, name_ar: undefined })).toBe(false);
    expect(check("ZoneCreate", { ...zone, name_ar: "  " })).toBe(false);
    expect(check("ZoneCreate", { ...zone, points: points.slice(1) })).toBe(false);
    expect(check("ZoneCreate", { ...zone, governorate: "Sfax" })).toBe(false);
    expect(check("ZoneUpdate", { active: false })).toBe(true);
    expect(check("ZoneUpdate", {})).toBe(false);
  });
});

describe("ADM3: the ceilings, rates and thresholds by request and approval (DR34, CC3)", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;
  const valid = (name: string, body: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(body);
  };

  it("DR34 CC3: management and admin read, only admin asks, only management approves", () => {
    expect(op("listSettings")["x-roles"]).toEqual(["management", "admin"]);
    expect(op("listSettingChanges")["x-roles"]).toEqual(["management", "admin"]);
    expect(op("createSettingChange")["x-roles"]).toEqual(["admin"]);
    expect(op("approveSettingChange")["x-roles"]).toEqual(["management"]);
    // ZA4: who approves may refuse; only the side that asks takes a request back.
    expect(op("refuseSettingChange")["x-roles"]).toEqual(["management"]);
    expect(op("withdrawSettingChange")["x-roles"]).toEqual(["admin"]);
  });

  it("a request names a known setting and a whole number, or null", () => {
    const setting = "cash_ceiling_b2b_millimes";
    expect(valid("SettingChangeCreate", { setting, value: 1200000 })).toBe(true);
    expect(valid("SettingChangeCreate", { setting, value: null })).toBe(true);
    expect(
      valid("SettingChangeCreate", {
        setting: "credit_limit_millimes",
        contract_id: "0190a000-0000-7000-8000-000000000001",
        value: 0,
      }),
    ).toBe(true);
    expect(valid("SettingChangeCreate", { setting })).toBe(false);
    expect(valid("SettingChangeCreate", { setting, value: 1.5 })).toBe(false);
    expect(valid("SettingChangeCreate", { setting, value: -1 })).toBe(false);
    expect(valid("SettingChangeCreate", { setting: "distance_millimes", value: 1 })).toBe(false);
  });

  it("FE-03 QA1: the forbidden objects are a text in the three languages, or null", () => {
    const setting = "forbidden_objects";
    const texts = { fr: "Armes", ar: "أسلحة", en: "Weapons" };
    const asks = (value: unknown) =>
      valid("SettingChangeCreate", { setting, value: null, texts: value });
    expect(asks(texts)).toBe(true);
    expect(asks(null)).toBe(true);
    expect(asks({ ...texts, ar: undefined })).toBe(false);
    expect(asks({ ...texts, en: "  " })).toBe(false);
    expect(asks({ ...texts, fr: "x".repeat(1001) })).toBe(false);
    expect(asks({ ...texts, de: "Waffen" })).toBe(false);
  });

  it("FE-12: the head office is an address in three languages and a point, or null, read by anyone", () => {
    const setting = "head_office";
    const texts = { fr: "Rue A", ar: "نهج أ", en: "A Street" };
    const point = { lat: 36.8065, lng: 10.1815 };
    const asks = (over: object) =>
      valid("SettingChangeCreate", { setting, value: null, texts, point, ...over });
    expect(asks({})).toBe(true);
    expect(asks({ texts: null, point: null })).toBe(true);
    expect(asks({ point: { ...point, lat: 91 } })).toBe(false);
    expect(asks({ point: { ...point, lng: -181 } })).toBe(false);
    expect(asks({ point: { lat: 36.8 } })).toBe(false);
    expect(asks({ point: { ...point, zoom: 1 } })).toBe(false);
    expect(valid("HeadOfficeView", { head_office: null })).toBe(true);
    expect(valid("HeadOfficeView", { head_office: { address: texts, point } })).toBe(true);
    expect(valid("HeadOfficeView", { head_office: { address: texts } })).toBe(false);
    const found = operations.find((o) => o.id === "getHeadOffice");
    expect(found).toMatchObject({ method: "GET", path: "/v1/head-office" });
    expect(found?.op["x-roles"]).toEqual(["public"]);
    expect(found?.op["x-replay"]).toBe("none");
    expect(found?.op["x-cahier"]).toBe("addition");
    expect(found?.op.security).toEqual([]);
  });

  it("VAT and stamp are not settings yet: they wait for the accountant (reponses-gofast.md)", () => {
    const names = (schemas.SettingName as { enum: string[] }).enum;
    expect(names.filter((n) => /vat|stamp|tax/.test(n))).toEqual([]);
  });

  it("the list of settings and the shape of a change are pinned", () => {
    expect((schemas.SettingName as { enum: string[] }).enum).toEqual([
      "cash_ceiling_b2b_millimes",
      "cash_ceiling_b2c_millimes",
      "cash_warn_percent",
      "cash_handover_cutoff_hour",
      "cash_answer_hours",
      "auto_confirm_max_millimes",
      "auto_confirm_refusals_count",
      "auto_confirm_refusals_days",
      "mission_offer_seconds",
      "mission_refusals_alert",
      "driver_presence_seconds",
      "proof_distance_alert_m",
      "driver_alerts_escalate_count",
      "driver_alerts_window_hours",
      "promise_express_hours",
      "promise_standard_days",
      "confirm_alert_express_minutes",
      "confirm_alert_standard_minutes",
      "cancel_fee_millimes",
      "retry_fee_millimes",
      "return_fee_millimes",
      "travel_fee_millimes",
      "auto_dispatch_lead_minutes",
      "document_order_months",
      "document_customer_months",
      "document_contract_months",
      "document_driver_months",
      "document_vehicle_months",
      "document_staff_months",
      "cutoff_express_time",
      "cutoff_standard_time",
      "cutoff_scheduled_time",
      "parcel_document_max_weight_g",
      "parcel_small_max_weight_g",
      "parcel_medium_max_weight_g",
      "parcel_large_max_weight_g",
      "parcel_document_max_side_cm",
      "parcel_small_max_side_cm",
      "parcel_medium_max_side_cm",
      "parcel_large_max_side_cm",
      "forbidden_objects",
      "claims_per_hour",
      "delivery_attempts_max",
      "recipient_answer_hours",
      "depot_keeping_hours",
      "code_value_threshold_millimes",
      "quote_validity_minutes",
      "weight_tolerance_flat_g",
      "weight_tolerance_flat_up_to_g",
      "weight_tolerance_percent",
      "claim_report_delay_hours",
      "claim_flat_cap_millimes",
      "claim_reopen_days",
      "claim_answer_hours",
      "driver_manager_phone", // AL20 (ZC11)
      "head_office", // FE-12
    ]);
    const change = {
      id: "0190a000-0000-7000-8000-000000000001",
      setting: "mission_offer_seconds",
      unit: "seconds",
      contract_id: null,
      company_id: null,
      company_name: null,
      value_before: 120,
      value_after: null,
      texts_before: null,
      texts_after: null,
      point_before: null,
      point_after: null,
      status: "pending",
      outdated: false,
      requested_by: "0190a000-0000-7000-8000-000000000002",
      requested_by_name: "Admin Test",
      requested_at: "2026-12-22T08:00:00Z",
      approved_by: null,
      approved_by_name: null,
      approved_at: null,
      closed_by: null,
      closed_by_name: null,
      closed_at: null,
    };
    expect(valid("SettingChange", change)).toBe(true);
    for (const name of Object.keys(change))
      expect(valid("SettingChange", { ...change, [name]: undefined }), name).toBe(false);
  });
});

describe("XA6 BO-15 R303: automatic dispatch", () => {
  const find = (id: string) => operations.find((o) => o.id === id)!;
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const ID = "0190a000-0000-7000-8000-000000000001";
  const candidate = {
    driver_id: ID,
    name: "Sami Test",
    result: "excluded",
    reasons: ["offDuty", "alreadyAsked", "offerPending"],
    active_missions: 0,
    distance_m: null,
    distance_precision: null,
  };
  const choice = {
    id: ID,
    leg: "pickup",
    outcome: "nobody",
    decided_at: "2026-12-22T09:00:00Z",
    mission_id: null,
    driver_id: null,
    candidates: [candidate],
  };
  const valid = (name: string, value: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(value) as boolean;
  };

  it("GET /v1/dispatch/choices is an addition with the roles of the drivers list", () => {
    const { op, method, path } = find("listDispatchChoices");
    expect(`${method} ${path}`).toBe("GET /v1/dispatch/choices");
    expect(op["x-cahier"]).toBe("addition");
    expect(op["x-replay"]).toBe("none");
    expect(op["x-roles"]).toEqual(find("listDispatchDrivers").op["x-roles"]);
    expect(parametersOf(op).find((p) => p.name === "order_id")).toMatchObject({ required: true });
    expect(Object.keys(op.responses as Json)).toContain("404");
    expect(Object.keys(op.responses as Json)).not.toContain("409");
  });

  it("BO-15 DR08: the pause and the resume are additions of the DR08 roles; a pause answers itself, a resume nothing", () => {
    const roles = find("listDispatchDrivers").op["x-roles"];
    const paused = find("pauseAutoDispatch");
    const resumed = find("resumeAutoDispatch");
    expect(`${paused.method} ${paused.path}`).toBe("POST /v1/dispatch/pauses");
    expect(`${resumed.method} ${resumed.path}`).toBe("DELETE /v1/dispatch/pauses/{id}");
    for (const { op } of [paused, resumed]) {
      expect(op["x-cahier"]).toBe("addition");
      expect(op["x-replay"]).toBe("state");
      expect(op["x-roles"]).toEqual(roles);
    }
    expect(Object.keys(paused.op.responses as Json)).toContain("409");
    expect(Object.keys(resumed.op.responses as Json)).toEqual(
      expect.arrayContaining(["204", "404"]),
    );
    expect(schemas.DispatchQueue?.required).toContain("auto_dispatch_pause");
    const pause = {
      id: "00000000-0000-4000-8000-000000000001",
      paused_at: "2026-11-20T08:00:00.000Z",
      paused_by_name: null,
    };
    expect(valid("AutoDispatchPause", pause)).toBe(true);
    expect(valid("AutoDispatchPause", { ...pause, paused_by_name: undefined })).toBe(false);
  });

  it("a choice keeps the reasons, and no phone or position", () => {
    expect(valid("AutoDispatchChoiceList", { items: [choice] })).toBe(true);
    expect(valid("AutoDispatchChoiceList", { items: Array(51).fill(choice) })).toBe(false);
    expect(valid("AutoDispatchCandidate", { ...candidate, reasons: ["tooFar"] })).toBe(false);
    expect(valid("AutoDispatchCandidate", { ...candidate, distance_m: 100.5 })).toBe(false);
    expect(valid("AutoDispatchCandidate", { ...candidate, phone: "+21620123456" })).toBe(false);
  });

  it("the new fields of older answers are required", () => {
    for (const [name, field] of [
      ["DispatchDriver", "distance_m"],
      ["DispatchDriver", "distance_precision"],
      ["DispatchQueue", "auto_dispatch_lead_minutes"],
      ["DispatchQueueItem", "auto_dispatch"],
      ["DispatchOffer", "automatic"],
    ] as const) {
      expect(props(name)[field], `${name}.${field}`).toBeDefined();
      expect(schemas[name]?.required, `${name}.${field}`).toContain(field);
    }
    expect(schemas.AutoDispatchState?.enum).toEqual([
      "later",
      "searching",
      "nobody",
      "manual",
      "recurring",
      "slotOver",
      "paused",
    ]);
  });
});

describe("BOR2: claims for staff (BO-12, R804)", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;
  const HANDLE = ["admin", "agent", "customer_service", "operations"];

  it("DR21: seven roles read, four handle, the three that manage write the templates", () => {
    const roles = (id: string) => [...(op(id)["x-roles"] as string[])].sort();
    for (const id of ["listTicketQueue", "getStaffTicket"])
      expect(roles(id), id).toEqual([...HANDLE, "accountant", "logistics", "management"].sort());
    for (const id of ["updateTicket", "listTicketAssignees", "listTicketTemplates"])
      expect(roles(id), id).toEqual(HANDLE);
    for (const id of ["createTicketTemplate", "updateTicketTemplate"])
      expect(roles(id), id).toEqual(["admin", "customer_service", "operations"]);
  });

  it("BOR3 A16: only the roles that handle claims see the proof of delivery, through its claim, never cached", () => {
    for (const id of ["getTicketProofs", "getTicketProofImage"]) {
      expect([...(op(id)["x-roles"] as string[])].sort(), id).toEqual(HANDLE);
      expect(Object.keys(op(id).responses as Json), id).toContain("404");
    }
    const ok = (op("getTicketProofImage").responses as Record<string, Json>)["200"] as Json;
    expect(ok.headers).toMatchObject({
      "Cache-Control": { schema: { const: "private, no-store" } },
    });
    expect(Object.keys(ok.content as Json)).toEqual(["image/jpeg", "image/png"]);
  });

  it("BOR3 R802 R803: a credit note may name its claim, and the claim says what may still be proposed", () => {
    const create = schemas.CreditNoteCreate as Json;
    expect(create.required).toEqual(["invoice_id", "total_millimes", "reason"]);
    expect(Object.keys(create.properties as Json)).toContain("ticket_ref");
    expect((schemas.StaffTicketCredit as Json).required).toEqual([
      "cap_millimes",
      "left_millimes",
      "invoices",
      "credit_notes",
    ]);
    expect(Object.keys((schemas.CreditNote as Json).properties as Json)).toContain("ticket_ref");
    for (const reason of [
      "ticketInvalid",
      "invoiceNotOfOrder",
      "exceedsClaimCap",
      "archived",
      "busy",
    ])
      expect(String(op("proposeCreditNote").description)).toContain(`\`${reason}\``);
  });

  it("T30: no operation a customer may call reaches a schema that holds internal notes or staff names", () => {
    const reached = (node: unknown, seen = new Set<string>()): Set<string> => {
      if (Array.isArray(node)) node.forEach((n) => reached(n, seen));
      else if (node && typeof node === "object")
        for (const [key, value] of Object.entries(node as Json)) {
          if (key !== "$ref" || typeof value !== "string") reached(value, seen);
          else if (value.startsWith("#/components/schemas/") && !seen.has(refName(value))) {
            seen.add(refName(value));
            reached(schemas[refName(value)], seen);
          }
        }
      return seen;
    };
    const staffOnly = [
      "StaffTicket",
      "StaffTicketCredit",
      "StaffTicketMessage",
      "TicketQueueItem",
      "TicketStaffRef",
    ];
    expect([...reached(op("getStaffTicket").responses)]).toContain("StaffTicketMessage");
    for (const { id, op: o } of operations) {
      if (!(o["x-roles"] as string[]).some((r) => ["individual", "merchant"].includes(r))) continue;
      const names = reached(o.responses);
      expect(
        staffOnly.filter((n) => names.has(n)),
        id,
      ).toEqual([]);
    }
  });

  it("R802: an order with no declared value is null, never 0, in the queue and in the claim", () => {
    for (const name of ["TicketQueueItem", "StaffTicketOrder"]) {
      const field = ((schemas[name] as Json).properties as Json).declared_value_millimes as Json;
      expect(field.oneOf, name).toEqual([{ $ref: "#/components/schemas/Money" }, { type: "null" }]);
    }
  });

  it("an update names at least one field and nothing else than the four and the finding (R801)", () => {
    expect(schemas.TicketUpdate).toMatchObject({ minProperties: 1, additionalProperties: false });
    expect(Object.keys((schemas.TicketUpdate as Json).properties as Json).sort()).toEqual([
      "assignee_id",
      "category",
      "found_on",
      "found_time",
      "late_reason",
      "priority",
      "state",
    ]);
  });
});

describe("ADM5: the staff accounts, their roles and the invitation (DR33, DR34, CC3)", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;
  const valid = (name: string, body: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(body);
  };

  it("DR33: only admin lists, creates, changes and invites", () => {
    for (const id of [
      "listStaffUsers",
      "createStaffUser",
      "updateStaffUser",
      "resendStaffInvitation",
    ])
      expect(op(id)["x-roles"], id).toEqual(["admin"]);
  });

  it("DR34 CC3: only management approves an accounting right, admin and management read the requests", () => {
    expect(op("approveRoleChange")["x-roles"]).toEqual(["management"]);
    expect(op("listRoleChanges")["x-roles"]).toEqual(["management", "admin"]);
    for (const reason of ["requestedBySelf", "ownAccount", "notPending"])
      expect(String(op("approveRoleChange").description)).toContain(reason);
  });

  it("CC3 A31: a request names who asked and who approved, null once that identity is erased (R105)", () => {
    const properties = schemas.RoleChange?.properties as Record<string, { type?: unknown }>;
    for (const field of ["requested_by_name", "approved_by_name"]) {
      expect(properties[field]?.type, field).toEqual(["string", "null"]);
      expect(schemas.RoleChange?.required, field).toContain(field);
    }
  });

  it.each([
    ["CC4", "PriceList", "created_by_name"],
    ["CC4", "PriceList", "approved_by_name"],
    ["CC3", "SettingChange", "requested_by_name"],
    ["CC3", "SettingChange", "approved_by_name"],
  ])(
    "%s ADM8: %s.%s names the account, null once that identity is erased (R105)",
    (_, schema, field) => {
      const properties = schemas[schema]?.properties as Record<
        string,
        { type?: unknown; description?: string }
      >;
      expect(properties[field]?.type).toEqual(["string", "null"]);
      expect(properties[field]?.description).toContain("R105");
      expect(schemas[schema]?.required).toContain(field);
    },
  );

  it("R206 BO-04 ADM8: staff may read the offers of one customer's grid; anyone else gets 400 staffOnly, an unknown one 404", () => {
    const services = op("listServices") as {
      parameters?: {
        name: string;
        in: string;
        required?: boolean;
        description?: string;
        schema?: { $ref?: string; format?: string };
      }[];
      responses: Record<string, unknown>;
    };
    const p = services.parameters?.find((x) => x.name === "customer_id");
    expect(p).toMatchObject({ in: "query" });
    expect(p?.required).not.toBe(true);
    expect(p?.description).toContain("staffOnly");
    expect(p?.schema?.$ref ?? p?.schema?.format).toMatch(/ResourceId|uuid/);
    expect(Object.keys(services.responses).sort()).toEqual(["200", "400", "404", "500"]);
  });

  it("the staff roles are the columns of the matrix, hr included (#227), and never a driver or a customer", () => {
    expect([...(schemas.StaffRole as { enum: string[] }).enum].sort()).toEqual(
      ROLES.filter(
        (r) => !["public", "guest", "individual", "merchant", "driver"].includes(r),
      ).sort(),
    );
  });

  it("#227 DR31 DR36: hr has only its own profile, sign-out, the documents and the HR files", () => {
    const open = operations.filter((o) => (o.op["x-roles"] as string[]).includes("hr"));
    expect(open.map((o) => o.id).sort()).toEqual([
      "createDocument",
      "createStaffFile",
      "createStaffLeave",
      "createStaffShift",
      "deleteSession",
      "getDocumentFile",
      "getMe",
      "getStaffFile",
      "getStaffHours",
      "listDocumentLinks",
      "listDocuments",
      "listStaffFileAccounts",
      "listStaffFiles",
      "listStaffLeaves",
      "listStaffShifts",
      "removeDocument",
      "removeStaffShift",
      "updateStaffFile",
      "updateStaffLeave",
      "updateStaffShift",
    ]);
  });

  it("a creation names the person, the e-mail and a known role; a change is never empty and never the e-mail", () => {
    const user = { name: "Sana G.", email: "sana@fastgo.example", role: "accountant" };
    expect(valid("StaffUserCreate", user)).toBe(true);
    expect(valid("StaffUserCreate", { ...user, role: "driver" })).toBe(false);
    expect(valid("StaffUserCreate", { ...user, email: null })).toBe(false);
    expect(valid("StaffUserCreate", { ...user, password: "x" })).toBe(false);
    expect(valid("StaffUserUpdate", { active: false })).toBe(true);
    expect(valid("StaffUserUpdate", {})).toBe(false);
    expect(valid("StaffUserUpdate", { email: "other@fastgo.example" })).toBe(false);
  });

  it("CC3: no account is opened with an accounting right, or gains or loses one, before the approval", () => {
    const text = (id: string) => String(op(id).description).replace(/\s+/g, " ");
    expect(text("createStaffUser")).toContain("no e-mail leaves");
    expect(text("updateStaffUser")).toContain(
      "no account is ever opened with one, before management approves",
    );
    // Who can approve is an `active` account: one that waits or is disabled does not count, one enrolled by the operator does.
    expect(text("createStaffUser")).toContain(
      "while no `management` account is `active` or `invited`",
    );
    expect(text("updateStaffUser")).toContain(
      "the only `management` account whose status is `active`",
    );
    for (const status of ["active", "invited", "awaiting_approval", "disabled"])
      expect(text("updateStaffUser"), status).toContain(`\`${status}\``);
    for (const reason of ["ownAccount", "lastManagement", "lastAdmin"])
      expect(text("updateStaffUser"), reason).toContain(reason);
    const change = {
      id: "0190a000-0000-7000-8000-000000000001",
      user_id: "0190a000-0000-7000-8000-000000000002",
      user_name: null,
      user_email: null,
      role_before: null,
      role_after: "accountant",
      opens_account: true,
      status: "pending",
      requested_by: "0190a000-0000-7000-8000-000000000003",
      requested_by_name: "Nadia B.",
      requested_at: "2026-12-22T09:00:00Z",
      approved_by: null,
      approved_by_name: null,
      approved_at: null,
    };
    expect(valid("RoleChange", change)).toBe(true);
    expect(valid("RoleChange", { ...change, role_after: null })).toBe(false);
    expect((schemas.RoleChange as { required: string[] }).required).toContain("opens_account");
  });

  it("the invitation link and the second factor secret are in no staff answer but the invited person's own", () => {
    const text = JSON.stringify([schemas.StaffUser, schemas.StaffInvitation, schemas.RoleChange]);
    expect(text).not.toMatch(/"(token|secret|otpauth_uri|password)"/);
    for (const id of ["openStaffInvitation", "acceptStaffInvitation"]) {
      expect(op(id)["x-roles"], id).toEqual(["public"]);
      expect(Object.keys(op(id).responses as object), id).toContain("429");
    }
  });
});

describe("ADM4: the night, rain and high-demand surcharges (CMD-04, R207)", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;
  const valid = (name: string, body: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(body);
  };

  it("the readers of the price grids read them; those who prepare the prices switch them", () => {
    expect(op("listSurcharges")["x-roles"]).toEqual(op("listPriceLists")["x-roles"]);
    expect([...(op("updateSurcharge")["x-roles"] as string[])].sort()).toEqual(
      [...(op("createPriceList")["x-roles"] as string[])].sort(),
    );
  });

  it("R207_T38: a surcharge in a price always has its name, its amount and its ceiling", () => {
    const one = { code: "night", millimes: 1000, ceiling_millimes: 2000 };
    expect(valid("AppliedSurcharges", [])).toBe(true);
    expect(valid("AppliedSurcharges", [one, { ...one, code: "demand" }])).toBe(true);
    for (const name of Object.keys(one))
      expect(valid("AppliedSurcharges", [{ ...one, [name]: undefined }]), name).toBe(false);
    expect(valid("AppliedSurcharges", [{ ...one, ceiling_millimes: null }])).toBe(false);
    expect(valid("AppliedSurcharges", [{ ...one, code: "holiday" }])).toBe(false);
  });

  it("R207_T38: every price shown before a confirmation can name its surcharges", () => {
    for (const name of ["Quote", "OrderImport", "OrderEditResult"]) {
      const { properties } = schemas[name] as { properties: Record<string, { $ref?: string }> };
      expect(properties.surcharges?.$ref, name).toBe("#/components/schemas/AppliedSurcharges");
    }
    const quote = schemas.QuoteRequest as { properties: object; required: string[] };
    expect(quote.properties).toHaveProperty("pickup_start_at");
    expect(quote.required).not.toContain("pickup_start_at");
  });

  it("DR34: the amounts, the ceilings and the night hours change by request and approval only", () => {
    const names = (schemas.SurchargeSettingName as { enum: string[] }).enum;
    for (const code of (schemas.SurchargeCode as { enum: string[] }).enum)
      expect(names).toEqual(
        expect.arrayContaining([`${code}_surcharge_millimes`, `${code}_ceiling_millimes`]),
      );
    for (const setting of names)
      expect(valid("SettingChangeCreate", { setting, value: 20 }), setting).toBe(true);
    expect(valid("SurchargeSwitch", { active: true })).toBe(true);
    expect(valid("SurchargeSwitch", { active: true, amount_millimes: 5000 })).toBe(false);
  });
});

describe("BOR7 BO-10: the customer records (DR12, DR13)", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!.op;
  const valid = (name: string, body: unknown) => {
    return ajv.getSchema(`spec#/components/schemas/${name}`)!(body);
  };
  const nullable = (schema: string, field: string) => {
    const p = (schemas[schema]?.properties as Record<string, { oneOf?: { type?: string }[] }>)[
      field
    ];
    return p?.oneOf?.some((s) => s.type === "null") ?? false;
  };

  it("DR12: Direction, Opérations, Agent, Service client, Comptable and Admin read", () => {
    for (const id of ["listCustomerRecords", "getCustomerRecord"])
      expect([...(op(id)["x-roles"] as string[])].sort(), id).toEqual(
        ["management", "operations", "agent", "customer_service", "accountant", "admin"].sort(),
      );
  });

  it("DR13: Opérations, Agent and Admin create and change, and no route deletes", () => {
    for (const id of [
      "createCustomerRecord",
      "updateCustomerRecord",
      "suspendCustomerRecord",
      "reopenCustomerRecord",
    ])
      expect([...(op(id)["x-roles"] as string[])].sort(), id).toEqual(
        ["agent", "operations", "admin"].sort(),
      );
    expect(
      operations
        .filter((o) => o.path.startsWith("/v1/customer-records"))
        .map((o) => o.id)
        .sort(),
    ).toEqual([
      "closeFormerMember",
      "createCustomerRecord",
      "getCustomerRecord",
      "listCustomerRecords",
      "reopenCustomerRecord",
      "suspendCustomerRecord",
      "updateCustomerRecord",
    ]);
  });

  it("QH2 R105: only the Admin closes the account of a person removed from a company", () => {
    expect(op("closeFormerMember")["x-roles"]).toEqual(["admin"]);
    expect(schemas.CustomerRecord?.required).toContain("former_members");
    const former = (schemas.CustomerRecord?.properties as Record<string, { type?: string[] }>)
      .former_members;
    expect(former?.type).toEqual(["array", "null"]);
  });

  it("BO-10 R805: a suspension and a reopening need a reason; the record tells the suspension", () => {
    expect(valid("CustomerSuspensionReason", {})).toBe(false);
    expect(valid("CustomerSuspensionReason", { reason: "" })).toBe(false);
    expect(valid("CustomerSuspensionReason", { reason: "Chèque impayé" })).toBe(true);
    expect(valid("CustomerSuspensionReason", { reason: "x".repeat(501) })).toBe(false);
    expect(nullable("CustomerRecord", "suspension")).toBe(true);
    expect(schemas.CustomerRecord?.required).toContain("suspension");
    expect(schemas.CustomerRecordSummary?.required).toContain("suspended");
    for (const [id, reason] of [
      ["suspendCustomerRecord", "alreadySuspended"],
      ["reopenCustomerRecord", "notSuspended"],
      ["createOrder", "accountSuspended"],
      ["createOrderImport", "accountSuspended"],
    ] as const)
      expect(String(op(id).description), id).toContain(reason);
  });

  it("DR02 DR14: the money parts can be null, for the roles that may not see them", () => {
    expect(nullable("CustomerRecordSummary", "finance")).toBe(true);
    expect(nullable("CustomerRecord", "finance")).toBe(true);
    expect(nullable("CustomerRecord", "revenue_30d_millimes")).toBe(true);
    expect(nullable("CustomerRecordPage", "counts")).toBe(true);
  });

  it("the bodies: a phone is required and well formed, an empty change is refused", () => {
    const person = { kind: "individual", name: "Amel B.", phone: "+21620000001" };
    expect(valid("CustomerRecordCreate", person)).toBe(true);
    expect(valid("CustomerRecordCreate", { ...person, phone: "20000001" })).toBe(false);
    expect(valid("CustomerRecordCreate", { kind: "individual", name: "Amel B." })).toBe(false);
    expect(valid("CustomerRecordCreate", { ...person, status: "active" })).toBe(false);
    expect(valid("CustomerRecordUpdate", {})).toBe(false);
    expect(valid("CustomerRecordUpdate", { tax_number: null })).toBe(true);
    expect(valid("CustomerRecordUpdate", { status: "closed" })).toBe(false);
    expect(valid("CustomerRecordUpdate", { contact_name: "Yasmine T." })).toBe(true);
  });

  it("R101 R102: staff correct a contact only until the person uses the account", () => {
    const text = String(op("updateCustomerRecord").description);
    for (const reason of ["accountActive", "noContact", "closed"]) expect(text).toContain(reason);
    for (const field of ["contact_locked", "email_locked"])
      expect(schemas.CustomerRecord?.required).toContain(field);
  });

  it("BO-03 A11: the order list keeps the orders of one record, for staff only", () => {
    const p = (op("listOrders").parameters as { name?: string; description?: string }[]).find(
      (x) => x.name === "customer_record_id",
    );
    expect(p?.description).toContain("staffOnly");
  });
});

describe("RA7 BO-01: the alerts of staff", () => {
  const schemas = (spec.components as Json).schemas as Record<string, Json>;
  it("RA7 BO-01: the list, its alerts and its people are closed objects, and every key of an alert is required", () => {
    for (const name of ["StaffAlertList", "StaffAlert", "StaffAlertPerson", "StaffAlertUpdate"])
      expect(schemas[name]?.additionalProperties, name).toBe(false);
    expect(schemas.StaffAlertList?.required).toEqual(["items", "next_cursor", "open_count"]);
    const item = schemas.StaffAlert!;
    // document_number (R604), ticket_ref (R804) and vehicle_paper (GES-03) are optional only until the API sends them
    expect(
      [...(item.required as string[]), "document_number", "ticket_ref", "vehicle_paper"].sort(),
    ).toEqual(Object.keys(item.properties as Json).sort());
  });
});

describe("GES-03 R302: the vehicles (screen A27)", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!;
  const rolesOf = (id: string) => [...(op(id).op["x-roles"] as string[])].sort();
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;

  it("GES-03 DR19: Dir, Ops, Log and Adm read, Log and Adm write; four additions, a change is replayed by state", () => {
    for (const [id, method, path] of [
      ["listVehicles", "GET", "/v1/vehicles"],
      ["createVehicle", "POST", "/v1/vehicles"],
      ["getVehicle", "GET", "/v1/vehicles/{id}"],
      ["updateVehicle", "PATCH", "/v1/vehicles/{id}"],
    ] as const) {
      expect([op(id).method, op(id).path], id).toEqual([method, path]);
      expect(op(id).op["x-cahier"], id).toBe("addition");
      expect(rolesOf(id), id).toEqual(
        method === "GET"
          ? ["admin", "logistics", "management", "operations"]
          : ["admin", "logistics"],
      );
    }
    expect(op("updateVehicle").op["x-replay"]).toBe("state");
    expect(Object.keys(op("createVehicle").op.responses as Json)).toEqual(
      expect.arrayContaining(["201", "409", "422"]),
    );
    expect(Object.keys(op("updateVehicle").op.responses as Json)).toEqual(
      expect.arrayContaining(["200", "404", "409", "422"]),
    );
  });

  it("GES-03: the vehicle, its list and its changes are closed objects with every field of a vehicle required", () => {
    for (const name of [
      "Vehicle",
      "VehicleList",
      "VehicleCreate",
      "VehicleChange",
      "VehicleRef",
      "VehicleDriver",
      "VehiclePapers",
      "VehiclePaperRenewal",
      "VehiclePaperAlert",
    ])
      expect(schemas[name]?.additionalProperties, name).toBe(false);
    expect([...(schemas.Vehicle?.required as string[])].sort()).toEqual(
      Object.keys(props("Vehicle")).sort(),
    );
    expect(schemas.VehicleList?.required).toEqual([
      "items",
      "next_cursor",
      "renewals_total",
      "maintenance_total",
    ]);
    expect(schemas.VehicleCreate?.required).toEqual(["kind", "plate"]);
    expect(schemas.VehicleChange?.minProperties).toBe(1);
    expect(Object.keys(props("VehicleChange")).sort()).toEqual(
      [...Object.keys(props("VehicleCreate")), "in_service"].sort(),
    );
    expect(schemas.VehiclePaper?.enum).toEqual(["insurance", "inspection"]);
  });
});

describe("XA3 PRO-07 EX13: API keys and partner orders", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!;
  const PARTNER = [
    "answerPartnerWeightPrice",
    "createPartnerOrder",
    "createPartnerWebhook",
    "deletePartnerWebhook",
    "getPartnerOrder",
    "listPartnerOrders",
    "listPartnerWebhooks",
  ];
  const KEYS = [
    "createApiKey",
    "createWebhook",
    "deleteWebhook",
    "listApiKeys",
    "listTestOrders",
    "listWebhooks",
    "revokeApiKey",
  ];

  it("the API key opens the /v1/partner routes only, and they accept nothing else", () => {
    const withKey = operations.filter((o) =>
      JSON.stringify(o.op.security ?? []).includes("partnerKey"),
    );
    expect(withKey.map((o) => o.id).sort()).toEqual(PARTNER);
    expect(
      operations
        .filter((o) => o.path.startsWith("/v1/partner/"))
        .map((o) => o.id)
        .sort(),
    ).toEqual(PARTNER);
    for (const id of PARTNER) expect(Object.keys(op(id).op.responses as Json), id).toContain("429");
  });

  it("QA5 R208: the price after weighing is answered with a key too, as on the website, replayed by state", () => {
    const [route, web] = [op("answerPartnerWeightPrice"), op("answerWeightPrice")];
    expect([route.method, route.path]).toEqual(["POST", "/v1/partner/orders/{id}/weight-price"]);
    expect(route.op["x-roles"]).toEqual(["merchant"]);
    expect([route.op["x-replay"], route.op["x-cahier"]]).toEqual(["state", "addition"]);
    expect(route.op.requestBody).toEqual(web.op.requestBody);
    expect((route.op.responses as Json)["200"]).toEqual((web.op.responses as Json)["200"]);
  });

  it("a key is managed by a merchant session, and its creation is not replayed (a stored answer would keep it readable)", () => {
    for (const id of KEYS) {
      expect(op(id).op["x-roles"], id).toEqual(["merchant"]);
      expect(op(id).op.security, id).toBeUndefined();
    }
    expect(op("createApiKey").op["x-replay"]).toBe("none");
    expect(op("createPartnerOrder").op["x-replay"]).toBe("key");
  });

  it("only the creation answer holds the key", () => {
    const holders = Object.entries(schemas).filter(([, s]) =>
      Object.keys((s.properties ?? {}) as Json).includes("secret"),
    );
    expect(holders.map(([name]) => name)).toContain("ApiKeyCreated");
    const listed = Object.keys(schemas.ApiKey?.properties as Json);
    expect(listed.sort()).toEqual(
      ["created_at", "id", "last4", "last_used_at", "mode", "name", "revoked_at"].sort(),
    );
  });
});

describe("XA4 PRO-07 EX13: webhooks", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!;

  it("only the creation answer holds the signing secret, and it is not replayed", () => {
    expect(Object.keys(schemas.Webhook?.properties as Json).sort()).toEqual(
      ["created_at", "events", "id", "last_delivery", "mode", "url"].sort(),
    );
    expect(Object.keys(schemas.WebhookCreated?.properties as Json)).toContain("secret");
    for (const id of ["createWebhook", "createPartnerWebhook"])
      expect(op(id).op["x-replay"], id).toBe("none");
  });

  it("an event holds no name, phone or address", () => {
    expect((schemas.WebhookEvent?.oneOf as Json[]).length).toBe(2);
    for (const [name, fields] of [
      ["WebhookStatusEvent", ["previous_status", "status"]],
      // QA5: no status and no price, the shop reads the order.
      ["WebhookWeightPriceEvent", []],
    ] as const) {
      const data = (schemas[name]?.properties as Json).data as Json;
      expect(Object.keys(data.properties as Json).sort(), name).toEqual(
        ["order_id", "reference", "test", "tracking_number", ...fields].sort(),
      );
      expect(data.additionalProperties, name).toBe(false);
    }
  });
});

describe("GES-07: mileage, maintenance, equipment and expenses of the fleet (DR19, DR31)", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!;
  const rolesOf = (id: string) => [...(op(id).op["x-roles"] as string[])].sort();
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const fleet = ["admin", "logistics", "management", "operations"];
  const expenses = ["accountant", ...fleet].sort();
  const writers = ["admin", "logistics"];
  const ROUTES = [
    ["listVehicleMileage", "GET", "/v1/vehicles/{id}/mileage", fleet, "none"],
    ["addVehicleMileage", "POST", "/v1/vehicles/{id}/mileage", writers, "key"],
    ["removeVehicleMileage", "DELETE", "/v1/vehicles/{id}/mileage/{reading_id}", writers, "state"],
    ["listVehicleMaintenance", "GET", "/v1/vehicle-maintenance", fleet, "none"],
    ["createVehicleMaintenance", "POST", "/v1/vehicle-maintenance", writers, "key"],
    ["updateVehicleMaintenance", "PATCH", "/v1/vehicle-maintenance/{id}", writers, "state"],
    ["removeVehicleMaintenance", "DELETE", "/v1/vehicle-maintenance/{id}", writers, "state"],
    ["listEquipment", "GET", "/v1/equipment", fleet, "none"],
    ["createEquipment", "POST", "/v1/equipment", writers, "key"],
    ["updateEquipment", "PATCH", "/v1/equipment/{id}", writers, "state"],
    ["listFleetExpenses", "GET", "/v1/fleet-expenses", expenses, "none"],
    ["createFleetExpense", "POST", "/v1/fleet-expenses", writers, "key"],
    ["getFleetExpense", "GET", "/v1/fleet-expenses/{id}", expenses, "none"],
    ["updateFleetExpense", "PATCH", "/v1/fleet-expenses/{id}", writers, "state"],
    ["removeFleetExpense", "DELETE", "/v1/fleet-expenses/{id}", writers, "state"],
  ] as const;

  it.each(ROUTES)("GES-07: %s %s %s", (id, method, path, roles, replay) => {
    expect([op(id).method, op(id).path]).toEqual([method, path]);
    expect(rolesOf(id)).toEqual(roles);
    expect([op(id).op["x-replay"], op(id).op["x-cahier"]]).toEqual([replay, "addition"]);
    expect(String(op(id).op.description)).toContain("GES-07");
    if (method === "DELETE") expect(Object.keys(op(id).op.responses as Json)).toContain("204");
  });

  it("GES-07: every request is a closed object, a change takes at least one field, every text has a cap", () => {
    for (const name of [
      "MileageReadingCreate",
      "MaintenanceCreate",
      "MaintenanceChange",
      "EquipmentCreate",
      "EquipmentChange",
      "FleetExpenseCreate",
      "FleetExpenseChange",
    ])
      expect(schemas[name]?.additionalProperties, name).toBe(false);
    for (const name of ["MaintenanceChange", "EquipmentChange", "FleetExpenseChange"])
      expect(schemas[name]?.minProperties, name).toBe(1);
    expect(schemas.MaintenanceWork).toMatchObject({ minLength: 1, maxLength: 120 });
    expect(schemas.FleetNote).toMatchObject({ maxLength: 500 });
    expect(schemas.EquipmentName).toMatchObject({ minLength: 1, maxLength: 80 });
    expect(schemas.EquipmentReference).toMatchObject({ minLength: 1, maxLength: 60 });
    expect(schemas.ExpenseSupplier).toMatchObject({ minLength: 1, maxLength: 80 });
    expect(schemas.OdometerKm).toMatchObject({ type: "integer", minimum: 0, maximum: 2_000_000 });
  });

  it("GES-07: a replaced odometer is optional on the way in, required and nullable on the way out, and closed", () => {
    const shape = schemas.OdometerReplacement!;
    expect([shape.required, shape.additionalProperties]).toEqual([
      ["previous_km", "reason"],
      false,
    ]);
    expect((shape.properties as Json).reason).toMatchObject({ minLength: 1, maxLength: 200 });
    expect(schemas.MileageReading?.required).toContain("replacement");
    expect(schemas.MileageReadingCreate?.required).not.toContain("replacement");
    for (const name of ["MileageReading", "MileageReadingCreate"])
      expect(props(name).replacement?.oneOf, name).toEqual([
        { $ref: "#/components/schemas/OdometerReplacement" },
        { type: "null" },
      ]);
  });

  it("GES-07: the enums, and amounts in millimes, fuel in millilitres, days as dates", () => {
    expect(schemas.FleetExpenseCategory?.enum).toEqual([
      "fuel",
      "maintenance",
      "insurance",
      "inspection",
      "equipment",
      "other",
    ]);
    expect(schemas.EquipmentCondition?.enum).toEqual(["good", "toRepair", "lost", "retired"]);
    expect(schemas.MaintenanceState?.enum).toEqual(["planned", "soon", "overdue", "done"]);
    expect(schemas.MileageReadingSource?.enum).toEqual(["typed", "expense", "maintenance"]);
    for (const name of ["FleetExpense", "FleetExpenseCreate", "FleetExpenseChange"]) {
      expect(props(name).amount_millimes, name).toMatchObject({
        minimum: 1,
        maximum: 100_000_000_000,
      });
      expect(JSON.stringify(props(name).spent_on), name).toContain('"format":"date"');
      expect(JSON.stringify(props(name).fuel_ml), name).toContain("FuelMillilitres");
    }
    expect(schemas.FuelMillilitres).toMatchObject({ type: "integer", minimum: 1 });
  });

  it("GES-07: the vehicle carries its mileage and next maintenance, the list their total, the month its receipts", () => {
    for (const key of ["mileage_km", "mileage_on", "next_maintenance"])
      expect(schemas.Vehicle?.required).toContain(key);
    expect(schemas.AccountingMonthChecks?.required).toContain("expenses_without_receipt");
    expect(schemas.FleetExpenseList?.required).toEqual([
      "items",
      "next_cursor",
      "total_millimes",
      "count",
    ]);
  });

  it("GES-07: the receipt is a document of the library, linked to an expense", () => {
    expect(schemas.DocumentKind?.enum).toContain("expense_receipt");
    expect(schemas.DocumentUploadKind?.enum).toContain("expense_receipt");
    expect(schemas.DocumentLinkType?.enum).toContain("expense");
    for (const id of ["listDocuments", "createDocument", "getDocumentFile", "listDocumentLinks"])
      expect(String(op(id).op.description), id).toContain("expense_receipt");
    expect(Object.keys(op("removeDocument").op.responses as Json)).toContain("409");
    expect(String(op("removeDocument").op.description)).toContain("monthClosed");
  });

  it("GES-07: the refusals are named", () => {
    const text = (id: string) => String(op(id).op.description);
    for (const id of ["addVehicleMileage", "createVehicleMaintenance", "createFleetExpense"])
      for (const reason of ["mileageBelowEarlier", "mileageAboveLater", "futureDate"])
        expect(text(id), `${id} ${reason}`).toContain(reason);
    for (const reason of ["referenceTaken", "notUsable", "driverNotFound", "vehicleNotFound"])
      expect(text("createEquipment"), reason).toContain(reason);
    expect(text("updateEquipment")).toContain("outOfService");
    for (const id of ["createFleetExpense", "updateFleetExpense", "removeFleetExpense"])
      expect(text(id), id).toContain("monthClosed");
  });
});

describe("GES-10: the supplier purchases", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!;
  const rolesOf = (id: string) => [...(op(id).op["x-roles"] as string[])].sort();
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const readers = ["accountant", "admin", "management", "operations"];
  const writers = ["accountant"];
  const ROUTES = [
    ["listSupplierPurchases", "GET", "/v1/supplier-purchases", readers, "none"],
    ["createSupplierPurchase", "POST", "/v1/supplier-purchases", writers, "key"],
    ["getSupplierPurchase", "GET", "/v1/supplier-purchases/{id}", readers, "none"],
    ["updateSupplierPurchase", "PATCH", "/v1/supplier-purchases/{id}", writers, "state"],
    ["removeSupplierPurchase", "DELETE", "/v1/supplier-purchases/{id}", writers, "state"],
  ] as const;

  it.each(ROUTES)("GES-10: %s %s %s", (id, method, path, roles, replay) => {
    expect([op(id).method, op(id).path]).toEqual([method, path]);
    expect(rolesOf(id)).toEqual(roles);
    expect([op(id).op["x-replay"], op(id).op["x-cahier"]]).toEqual([replay, "addition"]);
    expect(String(op(id).op.description)).toContain("GES-10");
  });

  it("GES-10: closed requests, capped texts, amounts in millimes and at most 100 expenses, each once", () => {
    for (const name of ["SupplierPurchaseCreate", "SupplierPurchaseChange"]) {
      expect(schemas[name]?.additionalProperties, name).toBe(false);
      expect(JSON.stringify(props(name).bought_on), name).toContain('"format":"date"');
    }
    expect(schemas.SupplierPurchaseChange?.minProperties).toBe(1);
    expect(schemas.PurchaseSupplier).toMatchObject({ minLength: 1, maxLength: 80 });
    expect(schemas.PurchaseReference).toMatchObject({ minLength: 1, maxLength: 60 });
    for (const name of ["SupplierPurchase", "SupplierPurchaseCreate", "SupplierPurchaseChange"])
      expect(props(name).amount_millimes, name).toMatchObject({
        minimum: 1,
        maximum: 100_000_000_000,
      });
    expect(schemas.PurchaseExpenseIds).toMatchObject({ maxItems: 100, uniqueItems: true });
  });

  it("GES-10: the list carries its total, an expense names its purchase and can be filtered on it", () => {
    expect(schemas.SupplierPurchaseList?.required).toEqual([
      "items",
      "next_cursor",
      "total_millimes",
      "count",
    ]);
    expect(schemas.FleetExpense?.required).toContain("purchase");
    expect(JSON.stringify(props("FleetExpense").purchase)).toContain("SupplierPurchaseRef");
    expect(JSON.stringify(op("listFleetExpenses").op.parameters)).toContain('"name":"purchase"');
  });

  it("GES-10 GES-02: its files are documents of the library, linked to the purchase", () => {
    expect(schemas.DocumentKind?.enum).toContain("purchase_document");
    expect(schemas.DocumentUploadKind?.enum).toContain("purchase_document");
    expect(schemas.DocumentLinkType?.enum).toContain("purchase");
    expect(schemas.SupplierPurchase?.required).toContain("documents");
    for (const id of ["listDocuments", "createDocument", "getDocumentFile", "listDocumentLinks"])
      expect(String(op(id).op.description), id).toContain("purchase_document");
  });

  it.each([
    ["claim_file", "getTicketAttachment"],
    ["payment_proof", "getPaymentProof"],
    ["cod_statement", "getCodPayoutPdf"],
  ])(
    "GES-02 DR31: %s is read in the library by the staff of %s, and never uploaded there",
    (kind, route) => {
      expect(schemas.DocumentKind?.enum).toContain(kind);
      expect(schemas.DocumentSource?.enum).toContain(kind);
      expect(schemas.DocumentUploadKind?.enum).not.toContain(kind);
      const staff = rolesOf(route).filter((r) => r !== "individual" && r !== "merchant");
      expect([...DOCUMENTS[kind as DocumentKind].readers].sort()).toEqual(staff);
      for (const id of ["listDocuments", "getDocumentFile"])
        expect(String(op(id).op.description), id).toContain(`\`${kind}\``);
    },
  );

  it("GES-10: the refusals are named", () => {
    const text = (id: string) => String(op(id).op.description);
    for (const reason of ["futureDate", "monthClosed", "referenceTaken", "expenseNotFound"])
      expect(text("createSupplierPurchase"), reason).toContain(reason);
    expect(text("createSupplierPurchase")).toContain("expenseTaken");
    for (const id of ["updateSupplierPurchase", "removeSupplierPurchase"])
      expect(text(id), id).toContain("monthClosed");
  });
});

describe("GES-06 DR36: HR files, leave and clocking (screen A26)", () => {
  const op = (id: string) => operations.find((o) => o.id === id)!;
  const rolesOf = (id: string) => [...(op(id).op["x-roles"] as string[])].sort();
  const props = (name: string) => (schemas[name]?.properties ?? {}) as Record<string, Json>;
  const routes = [
    ["listStaffFiles", "GET", "/v1/staff-files", "none", ["200"]],
    ["createStaffFile", "POST", "/v1/staff-files", "none", ["201", "409", "422"]],
    ["getStaffFile", "GET", "/v1/staff-files/{id}", "none", ["200", "404"]],
    ["updateStaffFile", "PATCH", "/v1/staff-files/{id}", "state", ["200", "404", "409", "422"]],
    ["listStaffFileAccounts", "GET", "/v1/staff-file-accounts", "none", ["200"]],
    ["listStaffLeaves", "GET", "/v1/staff-leaves", "none", ["200"]],
    ["createStaffLeave", "POST", "/v1/staff-leaves", "none", ["201", "409", "422"]],
    ["updateStaffLeave", "PATCH", "/v1/staff-leaves/{id}", "state", ["200", "404", "409"]],
    ["listStaffShifts", "GET", "/v1/staff-shifts", "none", ["200"]],
    ["createStaffShift", "POST", "/v1/staff-shifts", "none", ["201", "409", "422"]],
    ["updateStaffShift", "PATCH", "/v1/staff-shifts/{id}", "state", ["200", "404", "409", "422"]],
    ["removeStaffShift", "DELETE", "/v1/staff-shifts/{id}", "state", ["204", "404"]],
    ["getStaffHours", "GET", "/v1/staff-hours", "none", ["200"]],
  ] as const;

  it.each(routes)("%s: %s %s, an addition", (id, method, path, replay, statuses) => {
    expect([op(id).method, op(id).path]).toEqual([method, path]);
    expect(op(id).op["x-cahier"]).toBe("addition");
    expect(op(id).op["x-replay"]).toBe(replay);
    expect(Object.keys(op(id).op.responses as Json)).toEqual(expect.arrayContaining([...statuses]));
    // Dir V, RH G, every other role nothing, admin included. The account search serves the form only.
    expect(rolesOf(id)).toEqual(
      method === "GET" && id !== "listStaffFileAccounts" ? ["hr", "management"] : ["hr"],
    );
  });

  it("GES-06: every object is closed, and every field of an answer is required", () => {
    const answers = [
      "StaffFile",
      "StaffFileAccount",
      "StaffFileAccountList",
      "StaffFileList",
      "StaffFileRef",
      "StaffLeave",
      "StaffLeaveDecider",
      "StaffLeaveList",
      "StaffShift",
      "StaffShiftList",
      "StaffHoursRow",
      "StaffHours",
    ];
    for (const name of answers) {
      expect(schemas[name]?.additionalProperties, name).toBe(false);
      expect([...(schemas[name]?.required as string[])].sort(), name).toEqual(
        Object.keys(props(name)).sort(),
      );
    }
    for (const name of [
      "StaffFileCreate",
      "StaffFileChange",
      "StaffLeaveCreate",
      "StaffLeaveChange",
      "StaffShiftCreate",
      "StaffShiftChange",
    ])
      expect(schemas[name]?.additionalProperties, name).toBe(false);
    expect(schemas.StaffFileChange?.minProperties).toBe(1);
    expect(Object.keys(props("StaffFileChange")).sort()).toEqual(
      [...Object.keys(props("StaffFileCreate")), "left_on"].sort(),
    );
    expect(Object.keys(props("StaffFile"))).not.toEqual(
      expect.arrayContaining(["phone", "cin", "salary", "address"]),
    );
  });
});

describe("GH-682: the expressions of the contract run in linear time", () => {
  it("the campaign subject rewritten to run in linear time takes the same strings", () => {
    const before = /^[^\r\n]*\S[^\r\n]*$/u;
    const { subject } = (schemas.CampaignEmailText as { properties: Record<string, Json> })
      .properties;
    const now = new RegExp(String(subject!.pattern), "u");
    // every string of up to 5 characters: ordinary, spaces, both line ends, and the two Unicode spaces that are not line ends here
    let strings = [""];
    const differ: string[] = [];
    for (let length = 0; length <= 5; length++) {
      for (const s of strings) if (before.test(s) !== now.test(s)) differ.push(JSON.stringify(s));
      strings = strings.flatMap((s) =>
        ["a", " ", "\t", "\r", "\n", "\u00a0", "\u2028"].map((c) => s + c),
      );
    }
    expect(differ.slice(0, 5)).toEqual([]);
  });

  it("no pattern of the spec, nor of a format it uses, can backtrack in more than linear time", () => {
    // the analyser sees the fault this test is for
    expect(analyse(/^[^\r\n]*\S[^\r\n]*$/u).reports.length).toBeGreaterThan(0);

    const patterns = new Set<string>();
    const formats = new Set<string>();
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (key === "pattern" && typeof value === "string") patterns.add(value);
        if (key === "format" && typeof value === "string") formats.add(value);
        if (key === "patternProperties")
          for (const p of Object.keys(value as Json)) patterns.add(p);
        walk(value);
      }
    };
    walk(spec);
    expect(patterns.size).toBeGreaterThan(30);
    expect([...formats]).toEqual(expect.arrayContaining(["date", "date-time", "email", "uuid"]));
    const slow = [...patterns].filter((p) => analyse(new RegExp(p, "u")).reports.length > 0);

    // ajv-formats keeps the expressions of its function formats to itself: they are seen as they run
    const full = addFormatsModule.default.get;
    const used = new Map<string, RegExp>();
    const run = RegExp.prototype.exec;
    for (const name of formats) {
      // binary and password only mark a string: nothing to check
      if (name === "binary" || name === "password") continue;
      const format = full(name as "date") as unknown;
      const validate =
        typeof format === "object" && format && "validate" in format ? format.validate : format;
      const seen: RegExp[] = [];
      if (validate instanceof RegExp) seen.push(validate);
      else {
        expect(typeof validate, name).toBe("function");
        RegExp.prototype.exec = function (this: RegExp, text: string) {
          seen.push(this);
          return run.call(this, text);
        };
        try {
          (validate as (s: string) => boolean)(
            name === "date" ? "2026-01-02" : "2026-01-02T03:04:05Z",
          );
        } finally {
          RegExp.prototype.exec = run;
        }
      }
      expect(seen.length, name).toBeGreaterThan(0);
      // "y" is added by String.split, not by the expression
      for (const r of seen)
        used.set(`${name} ${r.source}`, new RegExp(r.source, r.flags.replace("y", "")));
    }
    expect(used.size).toBeGreaterThanOrEqual(5);
    for (const [name, r] of used) if (analyse(r).reports.length > 0) slow.push(name);
    expect(slow).toEqual([]);
  });

  it("a long wrong campaign subject is refused at once (Ajv tries the pattern whatever the length)", () => {
    const { subject } = (schemas.CampaignEmailText as { properties: Record<string, Json> })
      .properties;
    // Quadratic time would take minutes here: the limit stops it, it measures nothing.
    const refused = runInNewContext(
      "const p = new RegExp(pattern, 'u'); [p.test('a'.repeat(1_000_000) + '\\n'), p.test(' '.repeat(1_000_000))]",
      { pattern: String(subject!.pattern) },
      { timeout: 10_000 },
    ) as boolean[];
    expect([...refused]).toEqual([false, false]);
  }, 20_000);
});

describe("XC8 PRO-08: the Shopify app", () => {
  const routes = operations.filter((o) => o.path.startsWith("/v1/shopify/"));
  const PAGE = [
    "answerShopifyWeightPrice",
    "connectShopifyShop",
    "disconnectShopifyShop",
    "getShopifyShop",
    "listShopifyOrders",
    "saveShopifySettings",
    "sendShopifyOrder",
  ];

  it("the ID token of Shopify opens the page's routes only, and they accept nothing else", () => {
    const withToken = operations.filter((o) =>
      JSON.stringify(o.op.security ?? []).includes("shopifyToken"),
    );
    expect(withToken.map((o) => o.id).sort()).toEqual(PAGE);
    expect(routes.map((o) => o.id).sort()).toEqual([...PAGE, "receiveShopifyWebhook"].sort());
  });

  it("no key, token or person's details is in an answer of the page", () => {
    const names = JSON.stringify([
      schemas.ShopifyShop,
      schemas.ShopifyOrder,
      schemas.ShopifyOrderList,
    ]);
    expect(names).not.toMatch(/"(api_key|token|secret|phone|email|address|recipient_name)"/);
  });

  it("the choices take only what an order of the partner API takes", () => {
    const [mine, partner] = [schemas.ShopifySettings, schemas.PartnerOrderCreate].map(
      (s) => (s as Json).properties as Json,
    );
    expect((mine!.service as Json).enum).toEqual((partner!.service as Json).enum);
    expect((mine!.payment_mode as Json).enum).toEqual((partner!.payment_mode as Json).enum);
    expect(mine!.parcel_type).toEqual(partner!.parcel_type);
  });
});
