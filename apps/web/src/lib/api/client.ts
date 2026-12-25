import createClient from "openapi-fetch";
import { throwIfAnswerLost } from "@fastgo/ui/answer-lost";
import type { paths } from "@fastgo/contract";
import { expireSession, hasSessionCopy, signedInSince, whoAsked } from "../data/session";
import { usesApi } from "./domains";
import { NetworkError, PersonLeftError } from "./errors";

export type ApiClientOptions = {
  /** Defaults to the global fetch. Tests pass a fake. */
  fetch?: (input: Request) => Promise<Response>;
  locale?: string;
  /** Server-side only: forwarded so the API sees the visitor's session. */
  cookie?: string;
  /** Browser: empty (same origin, /v1 is rewritten by Next). Server: API_ORIGIN. */
  baseUrl?: string;
  timeoutMs?: number;
  /** Any 401 ends the local session (the cookie is gone). Default: on when auth is on the API. */
  clearSessionOn401?: boolean;
};

/**
 * Client timeout of a request that sends a file (the contact form, a claim's attachment). The timer
 * covers the request up to the answer, and a 5 MB file on a slow mobile uplink (about 2 Mbit/s, 20 s
 * and more) must not be cut. The API reads a multipart body for 60 s at most
 * (PROVISIONAL.multipartReadDeadlineMs, apps/api GH-27), so the client waits for that deadline plus
 * 30 s for the answer: it never gives up before the API does.
 */
export const UPLOAD_TIMEOUT_MS = 90_000;

/** A 401 from POST /v1/sessions is a wrong password, not an ended session: it keeps the copy. */
function isSignInAttempt(request: Request): boolean {
  return request.method === "POST" && new URL(request.url).pathname === "/v1/sessions";
}

/** The answer of "who am I": all of it is about the cookie that was sent. */
function isMe(request: Request): boolean {
  return request.method === "GET" && new URL(request.url).pathname === "/v1/me";
}

export type ApiTransport = {
  baseUrl: string;
  fetch: (input: Request) => Promise<Response>;
  /** Android app: hands a file to the phone's viewer. Absent: the browser saves it. */
  openFile?: (name: string, blob: Blob) => Promise<void>;
  /** Android app: the live channel. `protocols` is null when there is no token. Absent: the page's own origin and cookie. */
  live?: { url: string; protocols: () => string[] | null };
};

let transport: ApiTransport | null = null;

/** The Android app (apps/client) sends natively to the API's origin, with its token. The website never calls this. Set it before the first client is made. */
export function setApiTransport(next: ApiTransport | null): void {
  transport = next;
}

/** Null on the website. */
export function apiTransport(): ApiTransport | null {
  return transport;
}

/**
 * Typed client on the contract. A cut or a timeout becomes NetworkError (the "lost answer" path),
 * before or after the headers: the body is read whole inside the guard, so the timeout covers it too.
 * No adapter streams a body. An answer that comes after the person who asked has signed out stops here
 * (PersonLeftError), so no caller can store it or show it to the next one. An answer about the session
 * (a 401, `GET /v1/me`) that is older than a sign-in is a lost one (NetworkError), GH-575. Every call
 * to `/v1` goes through this client (client.door.test.ts).
 */
export function createApiClient(options: ApiClientOptions = {}) {
  const { locale, cookie, timeoutMs = 10_000 } = options;
  const clearOn401 = options.clearSessionOn401 ?? usesApi("auth");
  const baseUrl =
    options.baseUrl ??
    transport?.baseUrl ??
    (typeof window === "undefined" ? (process.env.API_ORIGIN ?? "") : "");
  const send = options.fetch ?? transport?.fetch ?? ((request: Request) => fetch(request));

  const guarded = async (input: Request): Promise<Response> => {
    const left = whoAsked();
    const signedIn = signedInSince();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // A caller's own abort (a search overtaken by the next keystroke) cuts the request too.
    const cut = () => controller.abort();
    if (input.signal.aborted) cut();
    else input.signal.addEventListener("abort", cut, { once: true });
    try {
      const response = await send(new Request(input, { signal: controller.signal }));
      // Before the 401 too: an old session's 401 must not end the next person's.
      if (left()) throw new PersonLeftError();
      // Older than a sign-in, about the session: it must neither end the new one nor replace it.
      const outdated = () =>
        signedIn() && (isMe(input) || (response.status === 401 && !isSignInAttempt(input)));
      if (outdated()) throw new NetworkError();
      // A guest (no copy) has no session to end: their order draft stays (GH-125, CMD-03). A signed-in
      // person's draft is locked to them (GH-143).
      if (response.status === 401 && clearOn401 && !isSignInAttempt(input) && hasSessionCopy())
        expireSession();
      const body = await response.arrayBuffer();
      if (left()) throw new PersonLeftError();
      if (outdated()) throw new NetworkError();
      const { status, statusText, headers } = response;
      throwIfAnswerLost(status, body);
      // A 204 or a 304 takes no body at all, not even an empty one.
      return new Response(body.byteLength > 0 ? body : null, { status, statusText, headers });
    } catch {
      throw left() ? new PersonLeftError() : new NetworkError();
    } finally {
      clearTimeout(timer);
    }
  };

  const headers: Record<string, string> = {};
  if (locale) headers["Accept-Language"] = locale;
  if (cookie) headers.Cookie = cookie;

  return createClient<paths>({ baseUrl, headers, fetch: guarded });
}
