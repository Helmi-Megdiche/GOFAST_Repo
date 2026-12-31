import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { isRedisLost } from "../auth/redis.ts";
import { BUSY_CODES, pgCode } from "../db/retry.ts";
import { recordError } from "../errors/app-errors.ts";
import { PROVISIONAL } from "../provisional.ts";
import { ApiError, BUSY_FIELDS, type ErrorCode, type FieldError, STATUS_OF } from "./errors.ts";
import { errorMessage } from "./messages.ts";
import { routeOf } from "./request-log.ts";

const CODE_OF_STATUS: Record<number, ErrorCode> = {
  401: "AUTH_REQUIRED",
  403: "ACCESS_DENIED",
  404: "NOT_FOUND",
  409: "STATE_CONFLICT",
  429: "TOO_MANY_ATTEMPTS",
};

/** The 4xx status of a framework error (Nest `HttpException` or Fastify `statusCode`), if it is one. */
function clientStatus(error: unknown): number | undefined {
  const status =
    error instanceof HttpException
      ? error.getStatus()
      : (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === "number" && status >= 400 && status < 500 ? status : undefined;
}

/**
 * What an unknown error may say in the logs: its class, the Postgres code and the constraint, nothing
 * else. Never the message, the stack or the SQL: a Drizzle query error carries the statement and its
 * parameters (phone, e-mail, name, password hash).
 */
export function describe(error: unknown): string {
  const parts = [error instanceof Error ? error.constructor.name : typeof error];
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    const { code, constraint, cause } = e as {
      code?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) parts.push(`pg=${code}`);
    if (typeof constraint === "string" && /^[\w.]{1,80}$/.test(constraint))
      parts.push(`constraint=${constraint}`);
    e = cause;
  }
  return parts.join(" ");
}

/** A phone number, wherever it sits in a text. Taken out first: one written with spaces may touch an e-mail address. */
const PHONE = /\+?\d[\d\s().-]{6,}\d/g;
/**
 * A run of characters that can hold an e-mail address, and whether it holds one, or what is left of one whose domain held a phone number.
 * GH-682: two steps, so a long run is read once.
 */
const RUN = /[^\s()<>,;]+/g;
const EMAIL = /[^@]@(?:[^@]+\.[^@]|[^@]*\[removed\])/;

/**
 * The message of an error the API did not expect, for the 5xx line of the log (S7, #161). A database error (a Postgres code on it or on its
 * cause, or Drizzle's "Failed query") has no message here: it holds the SQL, the parameters or a value of the row, and `describe` already says
 * the code and the constraint. Any other message loses its phone numbers and e-mail addresses and is cut at 200 characters.
 */
export function safeMessage(error: unknown): string | undefined {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    const { code, cause } = e as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return undefined;
    e = cause;
  }
  if (!(error instanceof Error) || /^Failed query/i.test(error.message)) return undefined;
  return error.message
    .replace(PHONE, "[removed]")
    .replace(RUN, (run) => (EMAIL.test(run) ? "[removed]" : run))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** One error body for every failure (`ErrorBody` of the contract). Unknown errors are logged, never shown. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger("ErrorFilter");

  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();

    let code: ErrorCode = "INTERNAL_ERROR";
    let status = 500;
    let fields: readonly FieldError[] = [];
    let retryAfter: number | undefined;

    if (error instanceof ApiError) {
      ({ code, status, fields } = error);
      retryAfter = error.retryAfterSeconds;
    } else if (clientStatus(error) !== undefined) {
      // Nest and Fastify refusals: unknown route, broken JSON, wrong content type, body too large.
      status = clientStatus(error) as number;
      code = CODE_OF_STATUS[status] ?? "VALIDATION_FAILED";
      if (!(status in CODE_OF_STATUS)) {
        // SEC1: a body the API does not read keeps its 415.
        if (status !== 415) status = 400;
        fields = [{ name: "body", reason: "invalidBody" }];
      } else status = STATUS_OF[code];
    } else if (isRedisLost(error)) {
      // T59: sessions, codes and limits live in Redis. Without it the call is refused, never let through: "outside service down, retry".
      code = "PROVIDER_UNAVAILABLE";
      status = STATUS_OF[code];
      retryAfter = PROVISIONAL.redisRetryAfterSeconds;
      // The operation and the trace id only: a key or a value could name a person.
      this.log.warn(
        JSON.stringify({
          event: "redis_unavailable",
          operation: req.operation?.operationId ?? "(none)",
          trace_id: String(req.id),
        }),
      );
    } else if (BUSY_CODES.has(pgCode(error) ?? "")) {
      // #139: a lock not given in time (55P03), or a deadlock left after its one retry (40P01): "busy, ask again".
      // Logged with the operation, the code and the trace id only (no SQL, no value): staging shows how often a person sees it.
      code = "STATE_CONFLICT";
      status = STATUS_OF[code];
      fields = BUSY_FIELDS;
      this.log.warn(
        JSON.stringify({
          event: "db_busy",
          code: pgCode(error),
          operation: req.operation?.operationId ?? "(none)",
          trace_id: String(req.id),
        }),
      );
    } else {
      // The route template, never the raw URL (a tracking number is in the path); the same trace id as the request line and the error body.
      // #139: 57014 (a statement over its limit) lands here too: a 500, logged with its code and the operation.
      const message = safeMessage(error);
      this.log.error(
        `${req.method} ${routeOf(req)} ${req.id} op=${req.operation?.operationId ?? "-"} ${describe(error)}${message ? ` message="${message}"` : ""}`,
      );
      // #32: the same failure, for the error tracker.
      recordError(error, { where: `${req.method} ${routeOf(req)}`, trace_id: String(req.id) });
    }

    if (retryAfter !== undefined) void reply.header("Retry-After", String(retryAfter));
    void reply.status(status).send({
      error: {
        code,
        message: errorMessage(code, req.headers["accept-language"]),
        fields,
        trace_id: String(req.id),
      },
    });
  }
}
