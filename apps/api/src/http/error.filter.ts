import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";
import { BUSY_CODES, pgCode } from "../db/retry.ts";
import { ApiError, type ErrorCode, type FieldError, STATUS_OF } from "./errors.ts";
import { errorMessage } from "./messages.ts";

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
    let fields: FieldError[] = [];
    let retryAfter: number | undefined;

    if (error instanceof ApiError) {
      ({ code, status, fields } = error);
      retryAfter = error.retryAfterSeconds;
    } else if (clientStatus(error) !== undefined) {
      // Nest and Fastify refusals: unknown route, broken JSON, wrong content type, body too large.
      status = clientStatus(error) as number;
      code = CODE_OF_STATUS[status] ?? "VALIDATION_FAILED";
      if (!(status in CODE_OF_STATUS)) {
        status = 400;
        fields = [{ name: "body", reason: "invalidBody" }];
      } else status = STATUS_OF[code];
    } else if (BUSY_CODES.has(pgCode(error) ?? "")) {
      // #139: a lock not given in time (55P03), or a deadlock left after its one retry (40P01): "busy, ask again".
      // Logged with the operation, the code and the trace id only (no SQL, no value): staging shows how often a person sees it.
      code = "STATE_CONFLICT";
      status = STATUS_OF[code];
      fields = [{ name: "request", reason: "busy" }];
      this.log.warn(
        JSON.stringify({
          event: "db_busy",
          code: pgCode(error),
          operation: req.operation?.operationId ?? "(none)",
          trace_id: String(req.id),
        }),
      );
    } else {
      // 57014 (a statement over its limit) lands here too: a 500, logged with its code and the operation.
      this.log.error(
        `${req.method} ${req.url.split("?")[0]} ${req.id} op=${req.operation?.operationId ?? "-"} ${describe(error)}`,
      );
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
