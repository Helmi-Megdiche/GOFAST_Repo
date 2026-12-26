import createClient from "openapi-fetch";
import type { paths } from "@fastgo/contract";
import { readStoredLocale } from "../../locale";
import { serverClock } from "../../server-clock";
import { NetworkError } from "./errors";
import { whoAsked } from "./session-turn";

export type ApiClientOptions = {
  /** Defaults to the global fetch. Tests pass a fake. */
  fetch?: (input: Request) => Promise<Response>;
  /** The app language, read on every call (the driver can change it at any time). Default: the last chosen language. */
  locale?: () => string;
  /** Empty: same origin (the API has no CORS; the driver host must be in the API's ALLOWED_ORIGINS). */
  baseUrl?: string;
  timeoutMs?: number;
  /** The `Date` header of every answer, failures included. Default: the shared server clock. */
  onServerTime?: (dateHeader: string) => void;
  /** A 401 from a route other than the sign-in attempt: the server says the session is over. */
  onUnauthorized?: () => void;
};

/** A 401 from POST /v1/driver/sessions is a wrong PIN, not an ended session. */
function isSignInAttempt(request: Request): boolean {
  return request.method === "POST" && new URL(request.url).pathname === "/v1/driver/sessions";
}

/** Typed client on the contract. A cut or a timeout becomes NetworkError (the port says `unavailable`). */
export function createApiClient(options: ApiClientOptions = {}) {
  const {
    timeoutMs = 10_000,
    baseUrl = "",
    locale = readStoredLocale,
    onServerTime,
    onUnauthorized,
  } = options;
  const send = options.fetch ?? ((request: Request) => fetch(request));

  const guarded = async (input: Request): Promise<Response> => {
    const left = whoAsked();
    const heard = onServerTime ?? serverClock.asking();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // The timer must cover the body too: a connection that stalls after the headers is cut like any other. Racing the abort keeps this
    // true even for a body that is not tied to the signal.
    const cut = new Promise<never>((_, reject) =>
      controller.signal.addEventListener("abort", () => reject(new NetworkError())),
    );
    cut.catch(() => {});
    try {
      const request = new Request(input, { signal: controller.signal, credentials: "same-origin" });
      request.headers.set("Accept-Language", locale());
      const response = await Promise.race([send(request), cut]);
      const date = response.headers.get("date");
      if (date !== null) heard(date);
      if (left()) throw new NetworkError();
      const ends = response.status === 401 && !isSignInAttempt(input);
      if (ends) onUnauthorized?.();
      // Read the whole body now, while the timer runs; any failure here is a lost answer (RV-35).
      const body = await Promise.race([response.arrayBuffer(), cut]);
      // This request's own 401 may have just ended the turn: its answer is still for its caller.
      if (!ends && left()) throw new NetworkError();
      const empty = response.status === 204 || response.status === 205 || response.status === 304;
      return new Response(empty ? null : body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch {
      throw new NetworkError();
    } finally {
      clearTimeout(timer);
    }
  };

  return createClient<paths>({ baseUrl, fetch: guarded });
}

export type ApiClient = ReturnType<typeof createApiClient>;
