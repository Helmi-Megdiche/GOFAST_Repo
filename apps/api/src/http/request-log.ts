import { Logger } from "@nestjs/common";
import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * One line per request, written when the answer has left (S7, #161). It carries the method, the route TEMPLATE (`/v1/orders/{id}`, never
 * the raw URL: a tracking number is in the path), the status, the duration and the trace id the client was given. It never reads the body,
 * the query string, a header or a cookie, so a phone, an e-mail, a name or a token cannot get in. A route that matched nothing is logged
 * as `(unmatched)`: the raw path of a request nobody wrote a route for is exactly what must not be copied.
 * A 5xx goes to the error level; the cause of it is the line of the error filter, with the same trace id.
 */
export type RequestLogEntry = {
  event: "http_request";
  method: string;
  route: string;
  status: number;
  ms: number;
  trace_id: string;
};

const logger = new Logger("http");

/** The contract's path of the operation, else Fastify's pattern of the route; "(unmatched)" when the router found none. */
export function routeOf(req: FastifyRequest): string {
  const route = req.operation?.path ?? req.routeOptions?.url;
  return route && route !== "*" ? route : "(unmatched)";
}

/** Fastify `onResponse` hook: logs the one line. */
export function requestLogHook(req: FastifyRequest, reply: FastifyReply, done: () => void): void {
  const entry: RequestLogEntry = {
    event: "http_request",
    method: req.method,
    route: routeOf(req),
    status: reply.statusCode,
    ms: Math.round(reply.elapsedTime),
    trace_id: String(req.id),
  };
  if (entry.status >= 500) logger.error(JSON.stringify(entry));
  else logger.log(JSON.stringify(entry));
  done();
}
