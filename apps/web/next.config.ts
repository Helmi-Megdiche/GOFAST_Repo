import { readdirSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { buildCsp, PUSH_WORKER_CSP, WORKER_CSP } from "./src/csp";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

/**
 * Content-Security-Policy, ENFORCED (GH-162, #438 item 8). The browser blocks scripts, connections and
 * frames from other origins (but Google's, below), plugins, `eval`, forms posting elsewhere and being
 * framed.
 * - script-src 'unsafe-inline': PROVISIONAL (24 Dec 2026). It leaves one thing open: an inline
 *   script injected into a page runs. The App Router writes inline scripts (the flight data,
 *   `self.__next_f.push`) into every page, so closing it needs a nonce through proxy.ts. The back office
 *   does that (#583, apps/backoffice/src/csp.ts); here a nonce would make every public page dynamic
 *   (no static rendering).
 * - style-src 'unsafe-inline': React `style={}` attributes and the inline <style> of next/font.
 * - font-src 'self': next/font self-hosts the fonts under /_next/static/media.
 * - connect-src 'self': the browser only calls this origin; /v1 is rewritten to the API server-side.
 * - 'unsafe-eval' only in `next dev` (React refresh), never in the production build.
 * - Google sign-in (ESP-09): only when NEXT_PUBLIC_GOOGLE_CLIENT_ID is set, the four sources of Google
 *   Identity Services are added (src/csp.ts). Nothing else is widened.
 * No report-uri / report-to: there is no report endpoint; the violations show in the browser console.
 */
const csp = buildCsp({
  production: process.env.NODE_ENV === "production",
  googleClientId: process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID,
});

/**
 * SEC5: the files this app serves, by their exact name: public/ and the routes that answer with a file. Every other address is a page,
 * also one with a dot (a link copied with the full stop after it) and the 404 of a file that does not exist.
 */
const FILES = [
  ...readdirSync(path.resolve(import.meta.dirname, "public"), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path
        .relative(
          path.resolve(import.meta.dirname, "public"),
          path.join(entry.parentPath, entry.name),
        )
        .split(path.sep)
        .join("/"),
    ),
  "robots.txt",
  "sitemap.xml",
  "downloads/apex-delivery-woocommerce.zip",
  "fr/manifest.webmanifest",
  "ar/manifest.webmanifest",
  "en/manifest.webmanifest",
]
  .map((name) => name.replace(/[^A-Za-z0-9/_-]/g, "\\$&"))
  .join("|");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Only the api e2e build (playwright.api.config.ts) sets this, so it does not overwrite .next.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  // Workspace packages ship TypeScript source: Next compiles them.
  transpilePackages: ["@fastgo/ui", "@fastgo/i18n", "@fastgo/domain", "@fastgo/woocommerce"],
  // Same origin (#20): the browser calls /v1/... on this host, Next forwards it to the API. No CORS,
  // no public API URL. Unset API_ORIGIN (mock mode, CI): no rewrite.
  async rewrites() {
    const origin = process.env.API_ORIGIN?.replace(/\/+$/, "");
    return origin ? [{ source: "/v1/:path*", destination: origin + "/v1/:path*" }] : [];
  },
  // Security headers on pages (GH-162). Not on /v1 (the API sets its own with Helmet), Next's
  // own files nor ours (FILES: logos, PDFs), which get Caddy's: a policy that loads nothing (SEC5). Caddy sets nosniff, and Referrer-Policy only when the app set
  // none (`?Referrer-Policy` in infra/compose/Caddyfile), so the app's value wins (the recipient link
  // needs no-referrer); a direct hit on the web port answers alike.
  async headers() {
    return [
      {
        // Next compares a source without regard to case, but serves a file by its exact name: `-i`, so /ROBOTS.TXT is a page.
        // Not the Shopify page (PRO-08), which proxy.ts gives its own: it is shown in a frame.
        source: `/((?!(?-i:v1/|_next/(?:static/|image$)|shopify$|(?:fr|ar|en)/shopify$|(?:${FILES})$)).*)`,
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
      // SEC5: a worker takes the policy of its own file.
      {
        source: "/_next/static/:path*",
        headers: [{ key: "Content-Security-Policy", value: WORKER_CSP }],
      },
      // IP02: the push worker is asked for again at each check, never kept. SEC9: by its exact name, /SW.js is a page.
      {
        source: "/((?-i:sw\\.js))",
        headers: [
          { key: "Cache-Control", value: "no-cache" },
          { key: "Content-Security-Policy", value: PUSH_WORKER_CSP },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
      // SUI-02: the recipient's link holds a bearer token and the delivery codes: never cached, never sent on as a referrer.
      {
        source: "/:locale(fr|ar|en)/d/:token",
        headers: [
          { key: "Cache-Control", value: "no-store" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
      // BO-18: the link that stops the offers holds a token of the person: the same care.
      {
        source: "/:locale(fr|ar|en)/stop/:token",
        headers: [
          { key: "Cache-Control", value: "no-store" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
    ];
  },
  turbopack: { root: path.resolve(process.cwd(), "../..") },
  // Only the Docker build (infra/docker/web.Dockerfile) sets this: a self-contained server in
  // .next/standalone. The e2e build keeps `next start`.
  // #32: with source maps, which the Dockerfile moves out of what is served (infra/compose/where.sh reads them).
  ...(process.env.NEXT_OUTPUT === "standalone"
    ? {
        output: "standalone" as const,
        outputFileTracingRoot: path.resolve(process.cwd(), "../.."),
        productionBrowserSourceMaps: true,
        experimental: { serverSourceMaps: true },
      }
    : {}),
};

export default withNextIntl(nextConfig);
