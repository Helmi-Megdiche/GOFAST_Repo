import { NextResponse, type NextRequest } from "next/server";
import createMiddleware from "next-intl/middleware";
import { isLocale } from "@fastgo/i18n";
import { buildCsp } from "./csp";
import { routing } from "./i18n/routing";

const handleI18nRouting = createMiddleware(routing);

/** next-intl's own cookie name. Written when a visitor opens a /fr, /ar or /en page. */
const LOCALE_COOKIE = "NEXT_LOCALE";

/**
 * The language and the policy. The session is decided in the browser (the e2e fakes /v1 and the API is the authority), so nothing here calls the API.
 * Each page also gets its Content-Security-Policy (csp.ts): in the request headers, where Next reads the nonce, and on the answer.
 * "/" goes to the language chosen last (cookie), otherwise to /fr; the page of that language then goes to the landing page of the role.
 */
export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname === "/") {
    const saved = request.cookies.get(LOCALE_COOKIE)?.value;
    if (isLocale(saved)) {
      const url = request.nextUrl.clone();
      url.pathname = `/${saved}`;
      return NextResponse.redirect(url);
    }
  }
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const csp = buildCsp({ nonce, production: process.env.NODE_ENV !== "development" });
  // next-intl passes these request headers on; a value the client sent is overwritten.
  request.headers.set("x-nonce", nonce);
  request.headers.set("Content-Security-Policy", csp);
  const response = handleI18nRouting(request);
  response.headers.set("Content-Security-Policy", csp);
  return response;
}

export const config = {
  // Everything but the API, Next's own files and the pictures of public/brand. Any other address outside a language (`/robots.txt`, `/api`)
  // is sent to a language, so it ends on the app's 404 page with its policy, never on Next's bare one (#650).
  matcher: ["/((?!_next/|v1/|brand/).*)"],
};
