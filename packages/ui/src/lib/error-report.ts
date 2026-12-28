import { errorText, pageTemplate, stackFrames, type BrowserApp } from "@fastgo/domain";

/**
 * #32: tells our api about an error of a browser or an app. No message but an engine sentence, the page as a template, and only places in
 * our own files (packages/domain/src/app-error.ts). No React here: it starts before the app.
 */

export type ErrorReport = {
  app: BrowserApp;
  name: string;
  message?: string;
  where: string;
  frames: string[];
};

/** In an hour: a back-office tab stays open for days. */
const MAX = 5;
/** A file of the app that is gone, mostly after a deploy. */
const CHUNK =
  /Failed to (?:load chunk|fetch dynamically imported module)|Importing a module script failed|error loading dynamically imported module/;
/** A TypeError that only says the network failed. */
const NETWORK =
  /^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?|network error)$/i;

export function startErrorReports({
  app,
  send,
  page = () => location.pathname,
}: {
  app: BrowserApp;
  send: (report: ErrorReport) => Promise<unknown>;
  page?: () => string;
}): () => void {
  const seen = new Set<string>();
  let hour = 0;
  const unsent: ErrorReport[] = [];

  // A report that fails is kept for one more try, and is never an error of its own.
  const post = (report: ErrorReport, keep: boolean) =>
    void new Promise((resolve) => resolve(send(report))).catch(() => {
      if (keep) unsent.push(report);
    });

  function read(thrown: unknown, said: string, place: string): ErrorReport | undefined {
    const error = thrown as { name?: unknown; message?: unknown; stack?: unknown } | null;
    const text = String(error?.message ?? said);
    const name = typeof error?.name === "string" ? error.name : "Error";
    const chunk = name === "ChunkLoadError" || CHUNK.test(text);
    if (
      !chunk &&
      (/^(?:AbortError|NetworkError|PersonLeftError)$/.test(name) ||
        text.includes("ResizeObserver loop") ||
        (name === "TypeError" && NETWORK.test(text)))
    )
      return;
    // The message is cut out of the stack first: a line of it could look like a place and hold a name.
    const stack = typeof error?.stack === "string" ? error.stack.replace(text, "") : place;
    const own = stack
      .slice(0, 8_000)
      .split("\n")
      .filter((line) => {
        const url = /[a-z][\w+.-]*:\/\/[^\s()]+/i.exec(line)?.[0];
        return !url || url.startsWith(`${location.origin}/`);
      });
    const frames = stackFrames(own.join("\n"));
    if (!chunk && frames.length === 0) return;
    const message = chunk ? undefined : errorText(name, text);
    return {
      app,
      name: chunk ? "ChunkLoadError" : /^[A-Z][A-Za-z]{0,59}$/.test(name) ? name : "Error",
      ...(message ? { message } : {}),
      where: pageTemplate(page()),
      frames,
    };
  }

  function take(thrown: unknown, said = "", place = "") {
    const now = Math.floor(Date.now() / 3_600_000);
    if (now !== hour) {
      hour = now;
      seen.clear();
    }
    // First: a storm of errors must cost nothing.
    if (seen.size >= MAX) return;
    try {
      const report = read(thrown, said, place);
      if (!report) return;
      const key = `${report.name}|${report.message}|${report.frames[0]}`;
      if (seen.has(key)) return;
      seen.add(key);
      post(report, true);
    } catch {
      // What cannot be read is not reported.
    }
  }

  const onError = (e: ErrorEvent) =>
    take(e.error, e.message, `@${e.filename}:${e.lineno}:${e.colno}`);
  const onRejection = (e: PromiseRejectionEvent) => take(e.reason);
  const onOnline = () => {
    for (const report of unsent.splice(0)) post(report, false);
  };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  window.addEventListener("online", onOnline);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    window.removeEventListener("online", onOnline);
  };
}
