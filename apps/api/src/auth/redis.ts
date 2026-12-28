import { Logger } from "@nestjs/common";
import { Redis } from "ioredis";

export type { Redis };

/** The errors of our Redis connections that mean "Redis is not there", marked where they happen. */
const lost = new WeakSet<object>();

/**
 * What ioredis (6) rejects a command with when Redis is away: the retry limit, no answer in time, a connection that has ended or that
 * died in the middle of a MULTI, and a Redis that is still loading its data. Any other reply error (a wrong command, a script error) is our fault: a 500.
 */
function meansLost(error: Error): boolean {
  return (
    error.name === "MaxRetriesPerRequestError" ||
    error.message === "Command timed out" ||
    error.message === "Connection is closed." ||
    (error.name === "AbortError" && error.message === "Command aborted due to connection close") ||
    (error.name === "ReplyError" && error.message.startsWith("LOADING "))
  );
}

/**
 * Whether a failure comes from a Redis that is not there, down the cause chain. Only an error that one of our connections raised counts:
 * the same words, or an ECONNREFUSED, from PostgreSQL, the file store or the scanner do not.
 */
export function isRedisLost(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    const { cause, previousErrors } = e as { cause?: unknown; previousErrors?: object[] };
    // A transaction refused while queueing answers EXECABORT and keeps why in `previousErrors`.
    if (lost.has(e) || previousErrors?.some((p) => lost.has(p))) return true;
    e = cause;
  }
  return false;
}

/** The word of the log line: the system's code, `noAnswer` for a Redis that hangs, else what Redis answered. */
const causeOf = (error: Error & { code?: string }): string =>
  error.code ?? (/^(Socket|Command) time/.test(error.message) ? "noAnswer" : error.message);

/**
 * One connection for sessions, codes and counters. It fails fast instead of queueing forever: a command is refused after three tries
 * to connect. T59: the tries are at most 1 s apart and each gives up after 2 s (ioredis waits up to 5 s and 10 s), so that the 503
 * reaches a caller before it stops waiting (10 s for the web client).
 * A Redis that hangs keeps its connections open and answers nothing: a command gives up after 5 s, and a connection that still waits
 * for a reply after 6 s is cut and opened again (it may be a dead one). Never the other way round, and nothing is sent twice: a Redis that
 * was only slow would run both copies, and answer "no code" for a code that the first copy had just used up. A command given up on may
 * still run later: the caller hears 503, not "it was not done". One in flight when the connection dies waits its 5 s, then 503.
 * `live`, the subscribed connection, is the exception: a subscription may be sent twice, and one lost while it reconnects would leave the
 * live screens deaf until a restart. So its commands also outlast any number of tries; each caller still hears after 5 s.
 * One log line when the connection is lost and one when it is back, whatever the number of tries. `name` says which connection.
 */
export function createRedis(url: string, name: "main" | "live" = "main"): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: name === "live" ? null : 2,
    enableReadyCheck: true,
    connectTimeout: 2000,
    commandTimeout: 5000,
    socketTimeout: 6000,
    autoResendUnfulfilledCommands: name === "live",
    retryStrategy: (times) => Math.min(times * 100, 1000),
  });
  const log = new Logger("Redis");
  let away = false;
  redis.on("error", (error: Error & { code?: string }) => {
    if (away) return;
    away = true;
    log.warn(JSON.stringify({ event: "redis_lost", connection: name, cause: causeOf(error) }));
  });
  redis.on("ready", () => {
    if (!away) return;
    away = false;
    log.log(JSON.stringify({ event: "redis_back", connection: name }));
  });
  // Every command of the connection, those of a MULTI included, goes through `sendCommand`.
  const send = redis.sendCommand.bind(redis);
  redis.sendCommand = (command, stream) => {
    command.promise.catch((error: unknown) => {
      if (error instanceof Error && meansLost(error)) lost.add(error);
    });
    return send(command, stream);
  };
  return redis;
}
