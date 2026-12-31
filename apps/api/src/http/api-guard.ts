import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  Optional,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { FastifyReply, FastifyRequest } from "fastify";
import { CSRF_OPTIONS, type CsrfOptions } from "../auth/csrf.ts";
import { cleanBody } from "./clean-body.ts";
import {
  customerRefused,
  ownOrigin,
  type StaffAccess,
  staffMayEnter,
  staffRefused,
} from "./door.ts";
import { ApiError, type FieldError } from "./errors.ts";
import { OPERATION } from "./operation.ts";
import {
  bearerOf,
  OwnerCheck,
  PartnerKeys,
  SessionResolver,
  ShopifyTokens,
  type Actor,
} from "./session.ts";
import {
  type InvalidInputHooks,
  ON_INVALID_INPUT,
  type Operation as Op,
  OPERATIONS,
  STAFF_ACCESS,
} from "./tokens.ts";

export { bearerOf };

declare module "fastify" {
  interface FastifyRequest {
    actor?: Actor | null;
    operation?: Op;
    /** GH-205: the session id the request came with as `Authorization: Bearer` (where the operation takes one), for the sign-out. */
    bearerSession?: string;
    /** XC8 (PRO-08): the shop of the Shopify ID token, on the routes that take one. */
    shopifyShop?: string;
  }
}

type AjvError = { instancePath: string; keyword: string; params: Record<string, unknown> };

/** `/sender/phone` becomes `sender.phone`; a missing property is named by its own path. */
export function toFields(errors: AjvError[], prefix = ""): FieldError[] {
  const seen = new Set<string>();
  const out: FieldError[] = [];
  for (const e of errors) {
    let path = e.instancePath.split("/").filter(Boolean).join(".");
    if (e.keyword === "required")
      path = [path, String(e.params.missingProperty)].filter(Boolean).join(".");
    if (e.keyword === "additionalProperties" || e.keyword === "unevaluatedProperties") {
      path = [path, String(e.params.additionalProperty ?? e.params.unevaluatedProperty)]
        .filter(Boolean)
        .join(".");
    }
    const name = [prefix, path].filter(Boolean).join(".") || "body";
    const reason = e.keyword === "required" ? "required" : e.keyword;
    const key = `${name}:${reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ name, reason });
    }
  }
  return out;
}

/**
 * A `Basic` header is the staging wall's (the browser sends it with every call and Caddy passes it on), never a session: the cookie of the
 * website (APP-01) or of the driver web app (LIV-01) counts. Any other header that is not a well-formed bearer stays "no session".
 */
function sessionHeader(header: string | undefined): string | null {
  return /^basic /i.test(header ?? "") ? null : bearerOf(header);
}

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * #651: the only answers a browser or a proxy may keep, public reads that are the same for everyone. Every other one is `no-store`: a
 * signed-in route, and a public one that signs in or answers to a token, an id or a number.
 */
const CACHEABLE = new Set([
  "getHealth",
  "getStaging",
  "listServices",
  "listZoneOutlines",
  "getHeadOffice",
]);

/**
 * The first three checks of every route, in the contract's order: authentication (401), roles
 * (403), validation (400). The handler runs after.
 */
@Injectable()
export class ApiGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(OPERATIONS) private readonly operations: Map<string, Op>,
    @Inject(SessionResolver) private readonly sessions: SessionResolver,
    @Inject(OwnerCheck) private readonly owners: OwnerCheck,
    @Optional() @Inject(ON_INVALID_INPUT) private readonly onInvalid?: InvalidInputHooks,
    @Optional() @Inject(CSRF_OPTIONS) private readonly csrf?: CsrfOptions,
    @Optional() @Inject(PartnerKeys) private readonly partnerKeys?: PartnerKeys,
    @Optional() @Inject(STAFF_ACCESS) private readonly staffAccess: StaffAccess = "any",
    @Optional() @Inject(ShopifyTokens) private readonly shopifyTokens?: ShopifyTokens,
  ) {}

  /** The role (403), then whether this actor may see what the path names (404). */
  private async authorize(req: FastifyRequest, op: Op, actor: Actor): Promise<void> {
    if (!op.roles.includes(actor.role)) throw new ApiError("ACCESS_DENIED");
    const params = (req.params ?? {}) as Record<string, unknown>;
    if (!(await this.owners.allows(actor, op, params))) throw new ApiError("NOT_FOUND");
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Deny by default. The boot audit (routes.ts) already refuses a route without a known
    // @Operation; this is the second lock.
    const id = this.reflector.get<string | undefined>(OPERATION, context.getHandler());
    const op = id ? this.operations.get(id) : undefined;
    if (!op) throw new ApiError("ACCESS_DENIED");
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    req.operation = op;
    // Before the checks, so a refusal carries it too. A handler that sets its own header wins.
    if (!CACHEABLE.has(op.operationId))
      void context.switchToHttp().getResponse<FastifyReply>().header("cache-control", "no-store");

    if (op.partnerKey) {
      // XA3 (PRO-07): the API key only. No cookie is read here, and no key is read anywhere else.
      req.actor = (await this.partnerKeys?.resolve(req.headers.authorization, req.ip)) ?? null;
      if (!req.actor) throw new ApiError("AUTH_REQUIRED");
      await this.authorize(req, op, req.actor);
    } else if (op.shopify) {
      // XC8 (PRO-08): the Shopify ID token only. No cookie, no role and no owner check: the shop is all the request may reach.
      const found = await this.shopifyTokens?.resolve(req.headers.authorization);
      if (!found) throw new ApiError("AUTH_REQUIRED");
      req.shopifyShop = found.shop;
    } else if (!op.roles.includes("public")) {
      const bearer = op.bearer.length > 0 ? sessionHeader(req.headers.authorization) : null;
      if (bearer) req.bearerSession = bearer;
      req.actor = await this.sessions.resolve({
        cookies: (req.cookies ?? {}) as Record<string, string | undefined>,
        bearer,
        accepts: op.bearer,
      });
      // #181: a route open to a guest takes a request with no live session; the handler sees `actor` null. APP-01: not one that
      // says it is signed in: a dead bearer is 401, never a guest.
      if (!req.actor && op.roles.includes("guest") && bearer === null) req.actor = null;
      else if (!req.actor) throw new ApiError("AUTH_REQUIRED");
      else {
        // T60: before the role check, so staff at the wrong door get one answer on every route. The session stays.
        if (staffRefused(this.staffAccess, req.actor.role, req.headers))
          throw new ApiError("ACCESS_DENIED");
        // SEC5: signing out is left open, the back office ends the session of a customer who opens it (no-role.tsx).
        if (
          !READS.has(req.method) &&
          op.operationId !== "deleteSession" &&
          customerRefused(req.actor.role, req.headers)
        )
          throw new ApiError("ACCESS_DENIED");
        await this.authorize(req, op, req.actor);
      }
    } else if (op.path.startsWith("/v1/staff/") && !staffMayEnter(this.staffAccess, req.headers)) {
      // T60: the public routes of staff (sign-in, invitation) are as closed as the rest.
      throw new ApiError("ACCESS_DENIED");
    }

    const fields: FieldError[] = [];
    for (const p of op.params) {
      const source = (
        p.in === "path" ? req.params : p.in === "query" ? req.query : req.headers
      ) as Record<string, unknown>;
      const value = source?.[p.in === "header" ? p.name.toLowerCase() : p.name];
      if (value === undefined) {
        if (p.required) fields.push({ name: p.name, reason: "required" });
        continue;
      }
      const holder = { v: value };
      if (!p.validate(holder))
        fields.push(
          ...toFields(p.validate.errors as AjvError[], p.name).map((f) => ({ ...f, name: p.name })),
        );
    }
    if (op.body) {
      // SEC8: first, so that a text with nothing left is refused like an empty one, and the handler and the replay read one body.
      cleanBody(req.body, op.texts);
      if (req.body === undefined || req.body === null) {
        if (op.bodyRequired) fields.push({ name: "body", reason: "required" });
      } else if (op.multipart && req.uploads === undefined) {
        // GH-27: a multipart route takes nothing else (a JSON body would skip the file rules of the parser).
        fields.push({ name: "body", reason: "invalidBody" });
      } else if (!op.body(req.body)) {
        // A file part is read into `req.uploads`, not `req.body`: a binary property the schema requires is checked by the
        // route (GH-230: `file` required, answered 400 by the service), so Ajv's "missing" for it is not a field error.
        const fileFields = op.multipart?.fileFields;
        const errors = (op.body.errors as AjvError[]).filter(
          (e) =>
            !(
              fileFields &&
              e.keyword === "required" &&
              e.instancePath === "" &&
              fileFields.has(String(e.params.missingProperty))
            ),
        );
        fields.push(...toFields(errors));
      }
    }
    if (fields.length > 0) {
      await this.onInvalid?.[id!]?.(req); // may throw a 429 instead (the tracking counts a malformed number)
      throw new ApiError("VALIDATION_FAILED", fields);
    }
    // #181: a guest's answer signs the browser in, so it must come from the site itself, like a write that carries the
    // cookie (CsrfGuard): an allowed Origin and a JSON body. Here, before the idempotency interceptor, so a replay or a
    // KEY_REUSED is never answered to another site. No CSRF options (a process without sign-in): no guest.
    if (req.actor === null && op.roles.includes("guest")) {
      const json = /^application\/json(\s*;|$)/i.test(String(req.headers["content-type"] ?? ""));
      if (!this.csrf || !ownOrigin(this.csrf.allowedOrigins, req.headers) || !json)
        throw new ApiError("ACCESS_DENIED");
    }
    return true;
  }
}
