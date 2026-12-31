import { NextResponse, type NextRequest } from "next/server";
import createMiddleware from "next-intl/middleware";
import { isLocale } from "@fastgo/i18n";
import { routing } from "./i18n/routing";
import { buildCsp } from "./csp";
import { shopifyLocale, shopifyShop } from "./lib/shopify/request";

const handleI18nRouting = createMiddleware(routing);

/** next-intl's own cookie name. Written when a visitor opens a /fr, /ar or /en page. */
const LOCALE_COOKIE = "NEXT_LOCALE";

/** PRO-08: the page the Shopify admin shows in a frame. */
const SHOPIFY_PAGE = /^\/(?:fr|ar|en)\/shopify$/;

/**
 * Its security headers, in place of the global rule of next.config.ts, which leaves these paths out:
 * the site's, but the policy lets App Bridge in and lets this shop's admin frame it, so no
 * X-Frame-Options.
 */
function shopifyHeaders(response: NextResponse, request: NextRequest) {
  const csp = buildCsp({
    production: process.env.NODE_ENV === "production",
    googleClientId: process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID,
    shopify: { shop: shopifyShop(request.nextUrl.searchParams.get("shop")) },
  });
  response.headers.set("Content-Security-Policy", csp);
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  return response;
}

export function proxy(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;
  // Shopify opens /shopify and says the language of its admin. next-intl is not asked, here or on
  // the page itself: a merchant's admin language must not change the site's language cookie.
  if (pathname === "/shopify") {
    const url = request.nextUrl.clone();
    url.pathname = `/${shopifyLocale(searchParams.get("locale"))}/shopify`;
    return shopifyHeaders(NextResponse.redirect(url), request);
  }
  if (SHOPIFY_PAGE.test(pathname)) {
    // Shopify off: the site's own not-found page, which next-intl gives its language.
    const on = Boolean(process.env.SHOPIFY_CLIENT_ID);
    return shopifyHeaders(on ? NextResponse.next() : handleI18nRouting(request), request);
  }
  // "/" goes to the language the visitor chose last (cookie), otherwise to /fr.
  // The browser's Accept-Language header is deliberately ignored.
  if (request.nextUrl.pathname === "/") {
    const saved = request.cookies.get(LOCALE_COOKIE)?.value;
    if (isLocale(saved)) {
      const url = request.nextUrl.clone();
      url.pathname = `/${saved}`;
      return NextResponse.redirect(url);
    }
  }
  return handleI18nRouting(request);
}

export const config = {
  matcher: [
    // Everything except API routes, Next internals and files with an extension (logos, icons).
    "/((?!api|trpc|_next|_vercel|v1/|brand|.*\\..*).*)",
    // SEC5: under a language only the manifest is a file; any other address with a dot is a page.
    "/(fr|ar|en)/((?!manifest\\.webmanifest$).*\\..*)",
  ],
};
