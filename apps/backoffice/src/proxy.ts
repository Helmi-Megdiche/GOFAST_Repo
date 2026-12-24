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
  // Everything except API routes, Next internals and files with an extension (logos, icons). A page under a language is a page, dot or not
  // (`/fr/commandes/a.b`): it takes the policy too. Next reads this at build time, so the languages are written out.
  matcher: ["/((?!api|trpc|_next|_vercel|v1/|brand|.*\\..*).*)", "/(fr|ar|en)/:path*"],
};
