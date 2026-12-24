import { readFileSync } from "node:fs";
import path from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";

const here = (file: string) => path.resolve(import.meta.dirname, file);
const WEB_SRC = here("../web/src");

/** The domains the app has on the API: all the website's (apps/web/src/lib/api/domains.ts). */
const API_DOMAINS = "auth,orders,pricing,account";

/** The website's fixture modules that hold accounts, codes, orders and money of the mock. */
const MOCK_FIXTURES = ["accounts", "billing", "merchant-money", "orders", "tracking"];

/**
 * A release build holds no mock data: the website's mock adapters and fixtures are replaced by empty modules with the same export
 * names. `check:dist` fails a bundle that still holds them.
 */
function noMockData(): Plugin {
  const adapters = path.join(WEB_SRC, "lib/data/mock-adapters.ts");
  const fixtures = MOCK_FIXTURES.map((name) => path.join(WEB_SRC, `lib/data/fixtures/${name}.ts`));
  const exported = /^export (?:async )?(function|const) (\w+)(?:[^=\n]*= *(["'`]))?/gm;
  return {
    name: "fg-no-mock-data",
    enforce: "pre",
    load(id) {
      if (id !== adapters && !fixtures.includes(id)) return null;
      return [...readFileSync(id, "utf8").matchAll(exported)]
        .map(([, kind, name, quote]) =>
          kind === "function"
            ? `export function ${name}() { throw new Error("no mock data"); }`
            : `export const ${name} = ${quote ? '""' : "[]"};`,
        )
        .join("\n");
    },
  };
}

// A plain Vite SPA that mounts the website's screens and data layer (apps/client/CLAUDE.md): `@/` is apps/web/src, `~/` is this app,
// and the few Next.js imports those screens make are answered by src/shims. tsconfig `paths` say the same.
export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, import.meta.dirname, ["VITE_", "FG_"]);
  // `vite build` is a release build unless VITE_FG_DEV=1, and a release build is always on the API.
  const dev = command === "serve" || env.VITE_FG_DEV === "1";
  const mock = dev && env.VITE_FG_MOCK === "1";
  const apiOrigin = env.FG_API_ORIGIN || process.env.FG_API_ORIGIN;
  const proxy = apiOrigin ? { "/v1": { target: apiOrigin } } : undefined;
  const publicEnv: Record<string, string> = {
    NEXT_PUBLIC_API_DOMAINS: mock ? "" : API_DOMAINS,
    NEXT_PUBLIC_FG_MOCK_DELAY_MS: env.VITE_FG_MOCK_DELAY_MS ?? "",
    NEXT_PUBLIC_GOOGLE_CLIENT_ID: "",
    NEXT_PUBLIC_ANALYTICS: "",
    NEXT_PUBLIC_MATOMO_SITE_ID: "",
    NEXT_PUBLIC_SITE_URL: "",
    API_ORIGIN: "",
  };
  return {
    define: {
      __FG_DEV__: JSON.stringify(dev),
      __FG_MOCK__: JSON.stringify(mock),
      ...Object.fromEntries(
        Object.entries(publicEnv).map(([key, value]) => [
          `process.env.${key}`,
          JSON.stringify(value),
        ]),
      ),
    },
    // The website's tsconfig says `jsx: preserve`: the runtime is chosen here.
    oxc: { jsx: { runtime: "automatic" } },
    server: { proxy },
    preview: { proxy },
    plugins: mock ? [] : [noMockData()],
    resolve: {
      alias: [
        { find: /^@\/i18n\/navigation$/, replacement: here("src/shims/navigation.tsx") },
        { find: /^next\/navigation$/, replacement: here("src/shims/next-navigation.ts") },
        { find: /^next\/link$/, replacement: here("src/shims/next-link.tsx") },
        { find: /^next\/dynamic$/, replacement: here("src/shims/next-dynamic.tsx") },
        { find: /^next\/image$/, replacement: here("src/shims/next-image.tsx") },
        { find: /^next-intl$/, replacement: here("src/shims/next-intl.ts") },
        { find: /^@\//, replacement: `${WEB_SRC}/` },
        { find: /^~\//, replacement: `${here("src")}/` },
      ],
      dedupe: ["react", "react-dom"],
    },
    build: {
      outDir: "dist",
      sourcemap: false,
      rolldownOptions: {
        // Some files start with "use client" (a Next.js marker). It means nothing in a plain SPA.
        onwarn(warning, defaultHandler) {
          if (warning.code === "MODULE_LEVEL_DIRECTIVE") return;
          defaultHandler(warning);
        },
      },
    },
  };
});
