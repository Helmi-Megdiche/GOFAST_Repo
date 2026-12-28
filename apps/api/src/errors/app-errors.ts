import { NotSentError } from "../mail/not-sent.ts";
import { existsSync, readFileSync, writeSync } from "node:fs";
import { SourceMap, type SourceMapPayload } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AppErrorInput,
  type BrowserApp,
  createErrorBook,
  type ErrorBook,
  stackFrames,
} from "@fastgo/domain";
import { isRedisLost } from "../auth/redis.ts";
import { BUSY_CODES, pgCode } from "../db/retry.ts";
import { PROVISIONAL } from "../provisional.ts";

/**
 * #32, the error tracker: one raw JSON line on stdout for an error of this process, or one a browser or an app reported
 * (packages/domain `app-error.ts` says what a line may hold; infra/compose/README.md, "Errors", where it goes). Not the Nest logger:
 * its prefix would hide that the line starts with `{"event":"app_error"`. Nothing here ever throws to the caller.
 */

type ServerApp = "api" | "ws" | "worker";
type Options = {
  /** `sync`: the process is ending, the line must leave before this returns. */
  write?: (text: string, sync: boolean) => void;
  now?: () => number;
  /** Where the .map files of the bundle are. */
  mapDir?: string;
};
type Context = { where?: string; trace_id?: string };

/** The network or a stopped database: one outage is one error, not one per route or per place. */
const OUTAGE =
  /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|57P0[123]|53300|08[0-9A-Z]{3})$/;
/** A Postgres SQLSTATE or a Node code. */
const CODE = /^(?:[0-9A-Z]{5}|[A-Z][A-Z_]{2,39})$/;
const MAX_CACHED = 500;

let state:
  | {
      app: ServerApp;
      book: ErrorBook;
      reports: ErrorBook;
      options: Required<Options>;
      cache: Map<string, string>;
    }
  | undefined;

const writeOut = (text: string, sync: boolean) => {
  if (sync) writeSync(1, text);
  else process.stdout.write(text);
};

/** `uncaughtExceptionMonitor` also sees unhandled rejections, and leaves the way the process ends as it is. */
const onCrash = (error: unknown) => record(error, {}, true);

export function startErrorLog(app: ServerApp, options: Options = {}): void {
  stopErrorLog();
  state = {
    app,
    book: createErrorBook({ newPerDay: PROVISIONAL.newErrorsPerDay }),
    reports: createErrorBook({ newPerDay: PROVISIONAL.newClientErrorsPerDay }),
    options: {
      write: writeOut,
      now: Date.now,
      // In the bundle this module is in dist/, beside the maps.
      mapDir: dirname(fileURLToPath(import.meta.url)),
      ...options,
    },
    cache: new Map(),
  };
  process.on("uncaughtExceptionMonitor", onCrash);
}

/** For the tests. */
export function stopErrorLog(): void {
  process.off("uncaughtExceptionMonitor", onCrash);
  state = undefined;
}

/** Any thrown value. Does nothing before `startErrorLog` (unit tests). */
export function recordError(error: unknown, context: Context = {}): void {
  record(error, context, false);
}

/** A failed pass or row of the worker. A busy database or a lost Redis is retried and has its own line: not an error. */
export function recordJobError(error: unknown, job: string): void {
  try {
    // Not a fault of our code: a refused address or a provider that takes nothing, a busy database, a Redis that is not there.
    if (error instanceof NotSentError) return;
    if (BUSY_CODES.has(pgCode(error) ?? "") || isRedisLost(error)) return;
  } catch {
    // a hostile value: record it
  }
  record(error, { where: job }, false);
}

/** What a browser or an app sent (already checked by the caller); the book cleans it again. */
export function recordReport(report: AppErrorInput & { app: BrowserApp }): void {
  if (!state) return;
  try {
    // only what the contract names: nothing a caller adds (trace_id, code, anchor) reaches the line
    const { app, name, message, where, frames } = report;
    const line = state.reports.take({ app, name, message, where, frames }, state.options.now());
    if (line) state.options.write(`${JSON.stringify(line)}\n`, false);
  } catch {
    // the tracker is never worth a failed request
  }
}

/** Reading a property of a thrown value may itself throw. */
function get(value: unknown, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** The error and its causes, as deep as `describe` of the error filter goes. */
function chain(error: unknown): unknown[] {
  const out: unknown[] = [];
  for (let e = error, depth = 0; e && typeof e === "object" && depth < 4; depth++) {
    out.push(e);
    e = get(e, "cause");
  }
  return out;
}

/**
 * The places of our own files. The head of a stack repeats the message, which can hold anything, a line that looks like a place
 * included: so the message is taken out first, and only the lines of V8 places are read.
 */
function ownFrames(error: unknown): string[] {
  const stack = get(error, "stack");
  if (typeof stack !== "string") return [];
  const message = get(error, "message");
  const at = typeof message === "string" && message ? stack.indexOf(message) : -1;
  const places = (at < 0 ? stack : stack.slice(at + (message as string).length))
    .slice(0, 8_000)
    .split("\n")
    .filter((line) => line.startsWith("    at ") && !/[\\/]node_modules[\\/]/.test(line));
  return stackFrames(places.join("\n"));
}

function loadMap(dir: string, file: string): SourceMap | null {
  try {
    const path = join(dir, `${file}.map`);
    if (!existsSync(path)) return null;
    return new SourceMap(JSON.parse(readFileSync(path, "utf8")) as SourceMapPayload);
  } catch {
    return null;
  }
}

/**
 * Places of the bundle (`fn@main.js:120:7`) as places of the source. Cached by raw place, so a repeated error costs a lookup, and
 * the same raw place always names the same error. A parsed map is large: it is not kept.
 */
function resolve(
  raw: string[],
  { options, cache }: NonNullable<typeof state>,
  maps: Map<string, SourceMap | null>,
): string[] {
  return raw.map((frame) => {
    const known = cache.get(frame);
    if (known !== undefined) return known;
    let resolved = frame;
    const [, fn, file, line, column] = /^([\w$.]*)@([^@:]+):(\d+):(\d+)$/.exec(frame) ?? [];
    if (file) {
      if (!maps.has(file)) maps.set(file, loadMap(options.mapDir, file));
      const entry = maps.get(file)?.findEntry(Number(line) - 1, Number(column) - 1);
      if (entry && "originalSource" in entry) {
        const source = basename(entry.originalSource);
        if (/^[\w.~-]{1,100}$/.test(source))
          resolved = `${fn}@${source}:${entry.originalLine + 1}:${entry.originalColumn + 1}`;
      }
    }
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(frame, resolved);
    return resolved;
  });
}

function record(error: unknown, context: Context, sync: boolean): void {
  const current = state;
  if (!current) return;
  try {
    const causes = chain(error);
    const code = causes
      .map((e) => get(e, "code"))
      .find((c): c is string => typeof c === "string" && CODE.test(c));
    const raw = causes.reduce<string[]>((found, e) => (found.length ? found : ownFrames(e)), []);
    const maps = new Map<string, SourceMap | null>(); // of this one error, then dropped
    const outage = code !== undefined && OUTAGE.test(code);
    // Only the first place is resolved before the book says whether a line is due; without line and column, so that a release
    // that moves a line does not make a new error.
    const top = outage || !raw[0] ? undefined : resolve([raw[0]], current, maps)[0]!;
    const anchor = top?.replace(/:\d+:\d+$/, "");
    const name = get(get(error, "constructor"), "name");
    const message = get(error, "message");
    const line = current.book.take(
      {
        app: current.app,
        name: typeof name === "string" && error instanceof Error ? name : "Error",
        message: typeof message === "string" ? message : undefined,
        code,
        where: outage || anchor ? undefined : context.where,
        frames: raw,
        // "" and not absent: an outage has no anchor, and the first frame must not stand in for it
        anchor: outage ? "" : anchor,
        trace_id: context.trace_id,
      },
      current.options.now(),
    );
    if (!line) return;
    const stack = resolve(raw, current, maps).join(" < ");
    current.options.write(`${JSON.stringify({ ...line, stack })}\n`, sync);
  } catch {
    // the tracker is never worth a failed request or pass
  }
}
