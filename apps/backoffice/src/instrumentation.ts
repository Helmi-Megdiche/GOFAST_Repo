import type { Instrumentation } from "next";

// #32: an error of the back office's server is one line on stdout.
let log: ((error: unknown, routePath: string) => void) | undefined;

export const onRequestError: Instrumentation.onRequestError = async (error, _request, context) => {
  // Node only, and imported inside the test so that the edge build leaves it out.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { createRequestErrorLog } = await import("@fastgo/ui/server-error");
    log ??= createRequestErrorLog("backoffice-server");
    log(error, context.routePath);
  }
};
