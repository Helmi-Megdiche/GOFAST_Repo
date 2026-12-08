import type { Me } from "./sign-in";

/**
 * The session of the browser, read from GET /v1/me once (the cookie is the authority, the API checks again on every call). `loading`
 * until the first answer; `error` when the network or the service did not answer; `ready` with the person, or null for a 401.
 */
export type SessionState =
  | { phase: "loading" }
  | { phase: "error" }
  // `leaving`: the person just signed out on purpose, so the guard must not send them to the sign-in page with a ?next= of its own.
  | { phase: "ready"; me: Me | null; leaving?: boolean };

/**
 * What the browser remembers once DELETE /v1/sessions answered (`done` is `signOutStaff`'s answer). A sign-out that did not happen keeps the
 * state as it is and sets `failed`, so the screen says the service did not answer.
 */
export function afterSignOut(
  state: SessionState,
  done: boolean,
): { state: SessionState; failed: boolean } {
  if (!done) return { state, failed: true };
  return { state: { phase: "ready", me: null, leaving: true }, failed: false };
}
