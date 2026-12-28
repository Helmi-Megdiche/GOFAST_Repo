import { createErrorBook, stackFrames } from "@fastgo/domain";

/**
 * #32: one raw JSON line on stdout for an error of a Next server (`onRequestError` of its instrumentation.ts). `routePath` is Next's
 * template of the route, never the address that was asked.
 */
export function createRequestErrorLog(
  app: "web-server" | "backoffice-server",
  write: (text: string) => void = (text) => process.stdout.write(text),
) {
  const book = createErrorBook({ newPerDay: 20 });
  return (thrown: unknown, routePath: string): void => {
    const error = (thrown ?? {}) as Record<string, unknown>;
    // redirect(), notFound() and the like are how Next works.
    if (/^(?:NEXT_|DYNAMIC_SERVER_USAGE|BAILOUT_TO)/.test(String(error.digest ?? ""))) return;
    // Out of the stack: a line of it could look like a place and hold a name.
    const message = typeof error.message === "string" ? error.message : "";
    // `/[locale]/(site)/d/[token]/page` is `/:id/d/:id`.
    const parts = routePath
      .split("/")
      .filter((part) => part && !/^(?:\(.*\)|page|route)$/.test(part))
      .map((part) => (part.startsWith("[") ? ":id" : part));
    const line = book.take(
      {
        app,
        name: String(error.name ?? "Error"),
        message,
        ...(typeof error.code === "string" ? { code: error.code } : {}),
        where: `/${parts.join("/")}`,
        frames: stackFrames(
          typeof error.stack === "string" ? error.stack.replace(message, "") : "",
        ),
      },
      Date.now(),
    );
    if (line) write(`${JSON.stringify(line)}\n`);
  };
}
