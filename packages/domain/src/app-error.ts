import { digest } from "./hash";

/**
 * The error tracker (#32, cahier: "self-hosted error tracking"): what one error of the live system may say, for the api, the worker, the
 * live channel, the two Next servers and the four apps. One line of JSON per error goes to the logs, Loki keeps it and tells the team
 * when an error is new (infra/compose/README.md, "Errors").
 *
 * Nothing here is free text. An error's message can hold a name, an address or a telephone, and no filter knows a name in a sentence: so
 * a message is written only when it is one of the sentences below, which the JavaScript engines make from the program's own words. The
 * rest is a class, a code, a page template and places in our own files; the place tells which message it was. The browser applies it
 * before it sends, the api applies it again, because anyone can call the api.
 */

export const BROWSER_APPS = ["web", "backoffice", "driver", "client"] as const;
export type BrowserApp = (typeof BROWSER_APPS)[number];
/** `web-server` and `backoffice-server`: the Next processes, apart from what runs in a visitor's browser. */
export type ErrorApp = BrowserApp | "web-server" | "backoffice-server" | "api" | "ws" | "worker";

export type AppErrorInput = {
  app: ErrorApp;
  name: string;
  message?: string;
  code?: string;
  /** Page template, route template or job name; left out when the error does not belong to one. */
  where?: string;
  /** `function@file:line:column`, the throw first. */
  frames: readonly string[];
  /**
   * The place that helps to name the error, without the line number so that a release keeps the name: the api knows it. A browser's frames
   * change names at each release, so without an anchor the first one counts only when there is no sentence.
   */
  anchor?: string;
  trace_id?: string;
};

export type AppErrorLine = {
  event: "app_error";
  level: "error";
  app: ErrorApp;
  /** The same for every occurrence of one error. */
  error: string;
  title: string;
  /** What it is, when `error` is the shared id of a day's errors past the daily count. */
  what?: string;
  stack: string;
  trace_id?: string;
  /** How many this line stands for. */
  times?: number;
};

// A word of a program: letters, and few enough digits never to be a telephone.
const W = String.raw`(?![\w$]*\d{4})[A-Za-z_$][\w$]{0,40}`;
const EXPR = String.raw`(?:${W}|\(intermediate value\))(?:\.${W}|\(\.\.\.\)|\[\.\.\.\]){0,6}`;
const NIL = "(?:undefined|null)";
const SENTENCES = [
  String.raw`Cannot read properties of ${NIL} \(reading '${W}'\)`,
  String.raw`Cannot set properties of ${NIL} \(setting '${W}'\)`,
  String.raw`${EXPR} is not (?:a function|a constructor|iterable|defined|an object)`,
  String.raw`${EXPR} is (?:undefined|null)`,
  String.raw`${NIL} is not an object \(evaluating '${EXPR}'\)`,
  String.raw`Can't find variable: ${W}`,
  String.raw`Cannot access '${W}' before initialization`,
  String.raw`Assignment to constant variable\.?`,
  "Maximum call stack size exceeded",
  "Invalid time value",
  "Invalid Date",
  "Invalid array length",
  "Invalid URL",
  "Invalid string length",
  "Converting circular structure to JSON",
  "fetch failed",
].map((s) => new RegExp(`^${s}$`));

/** The message, when it is a sentence of the engine; else nothing. */
export function errorText(name: string, message: unknown): string | undefined {
  if (!message) return undefined;
  const text = (message as string).slice(0, 300);
  if (/^(?:Type|Reference|Range)Error$/.test(name))
    return SENTENCES.some((s) => s.test(text)) ? text : undefined;
  // The second form is this function's own answer: the browser has already been here when the api asks again.
  const react = /^(?:Minified React error #(\d{1,3});|React error (\d{1,3})$)/.exec(text);
  return react ? `React error ${react[1] ?? react[2]}` : undefined;
}

/** `/fr/compte/commandes/0b0e…?x` is `/compte/commandes/:id`: only plain words stay, and what follows `/d/` or `/stop/` is a secret. */
export function pageTemplate(path: string): string {
  const parts = path.slice(0, 1_000).split(/[?#]/, 1)[0]!.split("/").filter(Boolean).slice(0, 9);
  if (/^(?:fr|ar|en)$/.test(parts[0] ?? "")) parts.shift();
  const words = parts
    .slice(0, 8)
    .map((p, i) =>
      /^[a-z][a-z-]{0,29}$/.test(p) && !/^(?:d|stop)$/.test(parts[i - 1] ?? "") ? p : ":id",
    );
  return `/${words.join("/")}`;
}

const FRAME = /^[\w$.]{0,80}@[\w.~-]{1,95}\.[mc]?[jt]sx?:\d{1,7}:\d{1,7}$/;
/** A function made with a value for its name, `{ [phone]: () => … }`, says that value: four digits in a row, and the name goes. */
const plain = (frame: string) => (/^[^@]*\d{4}/.test(frame) ? frame.replace(/^[^@]*/, "") : frame);
const MAX_FRAMES = 8;

/** The places of a stack, in the way of Chrome and Node or of Safari and Firefox: function, file without its folder, line, column. */
export function stackFrames(stack: unknown): string[] {
  if (typeof stack !== "string") return [];
  const frames: string[] = [];
  for (const raw of stack.slice(0, 8_000).split("\n", 60)) {
    const line = raw.trim().slice(0, 1_000);
    if (/-extension:|\bnode:/.test(line)) continue;
    const at = /:(\d{1,7}):(\d{1,7})\)?$/.exec(line);
    if (!at) continue;
    const before = line.slice(0, at.index);
    const file = /([\w.~-]{1,100}\.(?:m|c)?[jt]sx?)(?:\?[\w=&.-]{0,100})?$/.exec(
      before.slice(-220),
    )?.[1];
    if (!file) continue;
    const name =
      /^at (?:async )?(?:new )?([\w$.]{1,80}) \(/.exec(before)?.[1] ??
      /^([\w$.]{1,80})@/.exec(before)?.[1] ??
      "";
    frames.push(plain(`${name}@${file}:${at[1]}:${at[2]}`));
    if (frames.length === MAX_FRAMES) break;
  }
  return frames;
}

/** What `pageTemplate` gives. */
const TEMPLATE = /^\/(?:(?:[a-z][a-z-]{0,29}|:id)(?:\/(?=.)|$)){0,8}$/;

/** Whether a body is what the reporter of a browser sends. The contract says the same (`ClientErrorReport`). */
export function isBrowserErrorReport(body: unknown): body is AppErrorInput & { app: BrowserApp } {
  const b = body as Record<string, unknown> | null;
  return (
    typeof b === "object" &&
    b !== null &&
    (BROWSER_APPS as readonly unknown[]).includes(b.app) &&
    typeof b.name === "string" &&
    (b.message === undefined || typeof b.message === "string") &&
    typeof b.where === "string" &&
    TEMPLATE.test(b.where) &&
    Array.isArray(b.frames) &&
    b.frames.length <= MAX_FRAMES &&
    b.frames.every((f) => typeof f === "string" && FRAME.test(f))
  );
}

/** Every class of an engine, a library or ours ends so; a sentence of a stranger written as one word mostly does not. */
const nameOf = (name: string) =>
  /^[A-Z][A-Za-z]{0,50}(?:Error|Exception)$/.test(name) ? name : "Error";
/** A Postgres or Node code: `23505`, `ECONNREFUSED`, `ERR_INVALID_URL`. */
const codeOf = (code: string | undefined) =>
  code && /^(?:[0-9A-Z]{5}|[A-Z][A-Z_]{2,39})$/.test(code) ? code : undefined;

export function appErrorLine(e: AppErrorInput): AppErrorLine {
  const name = nameOf(e.name);
  const code = codeOf(e.code);
  const text = errorText(name, e.message);
  const frames = e.frames
    .filter((f) => FRAME.test(f))
    .slice(0, MAX_FRAMES)
    .map(plain);
  const place = e.anchor ?? frames[0];
  const title =
    (code ? `${name} ${code}` : name) +
    (text ? `: ${text}` : "") +
    (text ? (e.anchor ? ` at ${e.anchor}` : "") : place ? ` at ${place}` : "") +
    (e.where ? ` in ${e.where}` : "");
  return {
    event: "app_error",
    level: "error",
    app: e.app,
    error: errorId(`${e.app}|${title}`),
    title,
    stack: frames.join(" < "),
    ...(e.trace_id ? { trace_id: e.trace_id } : {}),
  };
}

const errorId = (text: string) => digest(text).slice(1, 13);

const MINUTE = 60_000;
const DAY = 86_400_000;
/** A process never remembers more errors than this. */
const MAX_KNOWN = 1_000;

/** Past the daily count, the lines of one app in a minute: enough to see the errors on the page, never a flood. */
const MAX_OTHERS = 10;

/**
 * What one process has already written: the same error at most once a minute, with how many it stands for; and at most `newPerDay` ids a
 * day for each app, then one shared id, because each new id is an e-mail to the team and a visitor can invent errors. The shared id
 * holds the day: the team hears once each day that there are others, and nobody can silence it for longer.
 */
export function createErrorBook({ newPerDay }: { newPerDay: number }) {
  const known = new Map<string, { at: number; unsaid: number }>();
  const days = new Map<ErrorApp, { day: number; count: number }>();
  const others = new Map<ErrorApp, { minute: number; count: number }>();
  const remember = (key: string, at: number) => {
    if (!known.has(key) && known.size >= MAX_KNOWN) known.delete(known.keys().next().value!);
    known.set(key, { at, unsaid: 0 });
  };
  return {
    /** The line to write now, or nothing. */
    take(input: AppErrorInput, at: number): (AppErrorLine & { times: number }) | undefined {
      const line = appErrorLine(input);
      // Two lives for one error: under its own id, or under the shared one until a day has room for it.
      const own = known.get(line.error);
      const shared = own ? undefined : known.get(`+${line.error}`);
      const before = own ?? shared;
      if (before && at - before.at < MINUTE) {
        before.unsaid += 1;
        return undefined;
      }
      const times = (before?.unsaid ?? 0) + 1;
      if (own) {
        remember(line.error, at);
        return { ...line, times };
      }
      const day = Math.floor(at / DAY);
      const seen = days.get(line.app);
      const count = seen?.day === day ? seen.count : 0;
      if (count < newPerDay) {
        days.set(line.app, { day, count: count + 1 });
        known.delete(`+${line.error}`);
        remember(line.error, at);
        return { ...line, times };
      }
      const minute = Math.floor(at / MINUTE);
      const said = others.get(line.app);
      const lines = said?.minute === minute ? said.count : 0;
      if (lines >= MAX_OTHERS) return undefined;
      others.set(line.app, { minute, count: lines + 1 });
      remember(`+${line.error}`, at);
      const date = new Date(at).toISOString().slice(0, 10);
      return {
        ...line,
        error: `${line.app}-others-${date}`,
        title: `Other errors of ${line.app}, ${date}`,
        what: line.title,
        times,
      };
    },
  };
}
export type ErrorBook = ReturnType<typeof createErrorBook>;
