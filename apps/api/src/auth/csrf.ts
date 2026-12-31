import { type CanActivate, type ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { FastifyRequest } from "fastify";
import { ownOrigin } from "../http/door.ts";
import { ApiError } from "../http/errors.ts";
import "../http/multipart.ts";
import { OPERATION } from "../http/operation.ts";
import { bearerOf } from "../http/session.ts";
import { OPERATIONS, type Operation } from "../http/tokens.ts";

export const CSRF_OPTIONS = Symbol("fastgo:csrf-options");
export type CsrfOptions = { cookieName: string; allowedOrigins: string[] };

/**
 * SEC1 (R102): the public routes that send a code or a message to someone, or lead to one. A request of another site is refused: one the
 * browser marks so (`Sec-Fetch-Site: cross-site`), or whose Origin is not the door's. With neither header (the Android apps, a server) it passes.
 */
export const OWN_SITE_ONLY: ReadonlySet<string> = new Set([
  "createPhoneCheck",
  "sendDriverRegistrationCode",
  "createPasswordReset",
  "createContactRequest",
  "startDriverApplication",
  "createDriverApplication",
]);

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Same origin, no CORS (decision of #9). A write that carries the session cookie, or that opens a session
 * (GH-192: `x-opens-session: true` in the contract, read from the operation, no list kept here), must come from an
 * allowed Origin and, when it has a body, be JSON (a form post from another site cannot be). A multipart form is
 * accepted only on a route whose contract takes one (GH-27, the contact form) and only with a cookie: a route that
 * opens a session never takes it. A missing Origin is refused; an empty list refuses everything. SEC5: allowed is
 * the origin of the door the request came through (door.ts, `ownOrigin`). Runs before the API
 * guard, so it reads the handler's `@Operation` itself. The driver's cookie transport (`x-opens-session:
 * cookie-transport`) is guarded in `DriverController.createDriverSession`, because the transport is in the body.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(
    @Inject(CSRF_OPTIONS) private readonly options: CsrfOptions,
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(OPERATIONS) private readonly operations: Map<string, Operation>,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    if (SAFE.has(req.method)) return true;
    const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
    const id = this.reflector.get<string | undefined>(OPERATION, context.getHandler());
    const operation = id === undefined ? undefined : this.operations.get(id);
    if (operation && OWN_SITE_ONLY.has(operation.operationId)) this.refuseOtherSite(req);
    // APP-01: the client app sends no Origin. A request with a bearer is no other site's (it takes a CORS preflight, and there is
    // no CORS), and where it is read the cookie is not (ApiGuard): a dead bearer is 401, never a guest.
    if (operation?.bearer.includes("customer") && bearerOf(req.headers.authorization)) return true;
    const opensSession = operation?.opensSession === true;
    if (cookies[this.options.cookieName] === undefined && !opensSession) return true;
    if (!ownOrigin(this.options.allowedOrigins, req.headers)) throw new ApiError("ACCESS_DENIED");
    const hasBody =
      Number(req.headers["content-length"] ?? 0) > 0 ||
      req.headers["transfer-encoding"] !== undefined;
    const json = /^application\/json(\s*;|$)/i.test(String(req.headers["content-type"] ?? ""));
    // An opener needs its JSON body whatever the framing says (no content-length under HTTP/2); and never a multipart one.
    if (opensSession) {
      if (!json) throw new ApiError("ACCESS_DENIED");
      return true;
    }
    // GH-27: a multipart form is accepted only where the contract declares one (the multipart parser set `uploads`), and still only
    // from an allowed Origin (checked above): a signed-in person can send the contact form from the site.
    if (hasBody && !json && req.uploads === undefined) throw new ApiError("ACCESS_DENIED");
    return true;
  }

  private refuseOtherSite(req: FastifyRequest): void {
    const { origin } = req.headers;
    if (
      String(req.headers["sec-fetch-site"]).toLowerCase() === "cross-site" ||
      (origin !== undefined && !ownOrigin(this.options.allowedOrigins, req.headers))
    )
      throw new ApiError("ACCESS_DENIED");
  }
}
