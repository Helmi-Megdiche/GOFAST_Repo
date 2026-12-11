import { type CanActivate, type ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { FastifyRequest } from "fastify";
import { ApiError } from "../http/errors.ts";
import { OPERATION } from "../http/operation.ts";

export const CSRF_OPTIONS = Symbol("fastgo:csrf-options");
export type CsrfOptions = { cookieName: string; allowedOrigins: string[] };

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * GH-192: the writes that open a session. They come with no cookie, so the cookie rule below would let them through; they
 * get the same check (allowed Origin, JSON body) without one, as the guest order of #181 does. A login form posted from
 * another site, or a script on another origin, is refused before any password or code is checked.
 */
export const SESSION_OPENERS: ReadonlySet<string> = new Set([
  "createSession",
  "createAccount",
  "createGoogleSession",
  "createStaffSession",
]);

/**
 * Same origin, no CORS (decision of #9). A write that carries the session cookie, or that opens a session
 * (GH-192, `SESSION_OPENERS`), must come from an allowed Origin and, when it has a body, be JSON (a form
 * post from another site cannot be). A missing Origin is refused; an empty list refuses everything. Runs
 * before the API guard, so it reads the handler's `@Operation` itself.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(
    @Inject(CSRF_OPTIONS) private readonly options: CsrfOptions,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<FastifyRequest>();
    if (SAFE.has(req.method)) return true;
    const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
    const opensSession = SESSION_OPENERS.has(
      this.reflector.get<string | undefined>(OPERATION, context.getHandler()) ?? "",
    );
    if (cookies[this.options.cookieName] === undefined && !opensSession) return true;
    const origin = req.headers.origin;
    if (!origin || !this.options.allowedOrigins.includes(origin))
      throw new ApiError("ACCESS_DENIED");
    const hasBody =
      Number(req.headers["content-length"] ?? 0) > 0 ||
      req.headers["transfer-encoding"] !== undefined;
    if (hasBody && !/^application\/json(\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) {
      throw new ApiError("ACCESS_DENIED");
    }
    return true;
  }
}
