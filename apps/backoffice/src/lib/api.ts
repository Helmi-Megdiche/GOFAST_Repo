import createClient from "openapi-fetch";
import { answerLostAsBusy } from "@fastgo/ui/answer-lost";
import type { paths } from "@fastgo/contract";
import type { RawAnswer } from "./sign-in";
import type { Me } from "./sign-in";

/**
 * Typed client on the contract. Same origin: the browser calls /v1/... on this host and Next forwards it to the API (no CORS).
 * The body is read whole inside the guard, so the time limit covers it too: a cut or a stall rejects, before or after the headers, and
 * each call turns that into "the service does not answer". A call that downloads something big needs a longer `timeoutMs`.
 */
export function createApiClient(
  options: {
    fetch?: (input: Request) => Promise<Response>;
    timeoutMs?: number;
    baseUrl?: string;
  } = {},
) {
  const { timeoutMs = 10_000 } = options;
  const send = options.fetch ?? ((request: Request) => fetch(request));
  const guarded = async (input: Request): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await send(new Request(input, { signal: controller.signal }));
      const body = await response.arrayBuffer();
      const { status, statusText, headers } = response;
      // A 204 or a 304 takes no body at all, not even an empty one.
      return new Response(body.byteLength > 0 ? answerLostAsBusy(status, body) : null, {
        status,
        statusText,
        headers,
      });
    } finally {
      clearTimeout(timer);
    }
  };
  return createClient<paths>({ baseUrl: options.baseUrl ?? "", fetch: guarded });
}
export type ApiClient = ReturnType<typeof createApiClient>;

/** POST /v1/staff/sessions. A cut or a timeout is `null` (the screen says the service does not answer). */
export async function signInStaff(
  client: ApiClient,
  body: { identifier: string; password: string; code: string },
): Promise<RawAnswer> {
  try {
    const { data, error, response } = await client.POST("/v1/staff/sessions", { body });
    return { status: response.status, headers: response.headers, body: data ?? error };
  } catch {
    return null;
  }
}

export type MeAnswer = { status: "me"; me: Me } | { status: "none" } | { status: "error" };

/** GET /v1/me: the person behind the session cookie, `none` for a 401, `error` for anything else (the network, a 5xx). */
export async function fetchMe(client: ApiClient): Promise<MeAnswer> {
  try {
    const { data, response } = await client.GET("/v1/me");
    if (response.status === 401) return { status: "none" };
    if (response.ok && data) return { status: "me", me: data };
    return { status: "error" };
  } catch {
    return { status: "error" };
  }
}

/**
 * DELETE /v1/sessions. True only when the server session is gone: a 2xx, or a 401 (there was no session, so the person is signed out
 * already). A 403, a 5xx, a timeout or a cut mean the cookie may still work: false, and the screen must say so and keep the person signed in
 * (else the next GET /v1/me would sign them back in while the screen said they had left).
 */
export async function signOutStaff(client: ApiClient): Promise<boolean> {
  try {
    const { response } = await client.DELETE("/v1/sessions");
    return response.ok || response.status === 401;
  } catch {
    return false;
  }
}
