import path from "node:path";
import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import { WORKER_CSP } from "./src/csp";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Workspace packages ship TypeScript source: Next compiles them.
  transpilePackages: ["@fastgo/ui", "@fastgo/i18n", "@fastgo/domain"],
  // Same origin, as in apps/web: the browser calls /v1/... on this host and Next forwards it to the API. No CORS, and the session cookie
  // (host-only) belongs to the back-office host. Unset API_ORIGIN (CI, the e2e fakes /v1): no rewrite.
  async rewrites() {
    const origin = process.env.API_ORIGIN?.replace(/\/+$/, "");
    return origin ? [{ source: "/v1/:path*", destination: origin + "/v1/:path*" }] : [];
  },
  // Security headers (#438, #650): not on /v1 (the API sets its own with Helmet) nor /_next. The
  // Content-Security-Policy carries a nonce, so src/proxy.ts sets it. HSTS stays in Caddy.
  async headers() {
    const headers = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "same-origin" },
      { key: "X-Frame-Options", value: "DENY" },
      // No screen uses one of these.
      {
        key: "Permissions-Policy",
        value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
      },
    ];
    return [
      { source: "/((?!v1/|_next/).*)", headers },
      // SEC5: the map's worker takes the policy of its own file.
      {
        source: "/_next/static/:path*",
        headers: [{ key: "Content-Security-Policy", value: WORKER_CSP }],
      },
    ];
  },
  turbopack: { root: path.resolve(process.cwd(), "../..") },
  // Only the Docker build (infra/docker/backoffice.Dockerfile) sets this: a self-contained server in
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
