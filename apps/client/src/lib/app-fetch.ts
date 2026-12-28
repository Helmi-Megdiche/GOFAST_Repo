import type { SessionToken } from "@fastgo/native/session-token";

/** The routes that never get the token: the sign-in, the phone code before it, the contact form and the error reports (never tied to an account). */
export function isPublicRoute(method: string, path: string): boolean {
  if (method === "GET") return path === "/v1/captcha-challenges";
  return (
    method === "POST" &&
    /^\/v1\/(app\/sessions|phone-checks|phone-checks\/verify|contact-requests|client-errors)$/.test(
      path,
    )
  );
}

/**
 * Around the `fetch` that reaches the API (native, or the browser's in a dev build): adds the token, except on the public routes. A 401
 * wipes the token only when it answered the current one; a 401 about an older token is turned into a lost answer, so the website's
 * client does not end the new session. A 204 to DELETE /v1/me closed the account: the current token leaves the vault before
 * the answer is given.
 */
export function createAppFetch(options: {
  tokens: Pick<SessionToken, "current" | "clear">;
  send: (request: Request) => Promise<Response>;
}) {
  const { tokens, send } = options;
  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const open = isPublicRoute(request.method, pathname);
    // A header the caller set wins: it ends an older session.
    const own = request.headers.get("authorization");
    const current = tokens.current();
    if (own === null && !open && current !== null)
      request.headers.set("Authorization", `Bearer ${current}`);
    const used = own?.replace(/^Bearer /, "") ?? current;
    const response = await send(request);
    if (response.status === 401 && !open) {
      if (tokens.current() !== used) throw new TypeError("answer for an older token");
      if (used !== null) void tokens.clear();
    }
    const closed = request.method === "DELETE" && pathname === "/v1/me" && response.status === 204;
    if (closed && used !== null && tokens.current() === used) await tokens.clear();
    return response;
  };
}
