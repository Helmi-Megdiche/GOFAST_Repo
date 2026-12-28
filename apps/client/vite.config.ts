import { readFileSync } from "node:fs";
import path from "node:path";
import { defineConfig, loadEnv, normalizePath, type Plugin } from "vite";
import { isStagingPass, STAGING_PASS_ERROR } from "@fastgo/native/staging-pass";

const here = (file: string) => path.resolve(import.meta.dirname, file);
const WEB_SRC = here("../web/src");

/** The domains the app has on the API: all the website's (apps/web/src/lib/api/domains.ts). */
const API_DOMAINS = "auth,orders,pricing,account";

/** The website's fixture modules that hold accounts, codes, orders and money of the mock. */
const MOCK_FIXTURES = ["accounts", "billing", "merchant-money", "orders", "tracking"];

/** Fake values that screens show as an example (a placeholder): they stay. */
const SHOWN_EXAMPLES = ["FOUND_TRACKING_CODE"];

/** Vite's ids use "/"; `path.join` gives "\\" on Windows, which `normalizePath` turns only when it runs there. */
const asId = (file: string) => normalizePath(file.replaceAll("\\", "/"));

/**
 * A release build holds no mock data: the website's mock adapters and fixtures are replaced by empty modules with the same export
 * names. `check:dist` fails a bundle that still holds them.
 */
export function noMockData(webSrc = WEB_SRC): Plugin {
  const emptied = ["mock-adapters", ...MOCK_FIXTURES.map((name) => `fixtures/${name}`)].map(
    (name) => asId(`${webSrc}/lib/data/${name}.ts`),
  );
  const exported =
    /^export (?:async )?(function|const) (\w+)(?:[^=\n]*= *((["'`])(?:(?!\4).)*\4|["'`])?)?/gm;
  return {
    name: "fg-no-mock-data",
    enforce: "pre",
    load(id) {
      if (!emptied.includes(asId(id))) return null;
      return [...readFileSync(id, "utf8").matchAll(exported)]
        .map(([, kind, name, value]) => {
          if (kind === "function")
            return `export function ${name}() { throw new Error("no mock data"); }`;
          const kept = SHOWN_EXAMPLES.includes(name!) ? value : value ? '""' : "[]";
          return `export const ${name} = ${kept};`;
        })
        .join("\n");
    },
  };
}

/**
 * APP-01: the staging pass (`FG_STAGING_PASS`, no `VITE_` prefix so that Vite never inlines it by itself) goes into a DEV build on the
 * API only. A release or mock build holds "", whatever the variable is.
 */
export function stagingPassDefine(build: { dev: boolean; mock: boolean; value?: string }): string {
  if (!build.dev || build.mock || !build.value) return "";
  if (!isStagingPass(build.value)) throw new Error(STAGING_PASS_ERROR);
  return build.value;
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
  // loadEnv puts process.env over the .env files.
  const stagingPass = stagingPassDefine({ dev, mock, value: env.FG_STAGING_PASS });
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
      __FG_STAGING_PASS__: JSON.stringify(stagingPass),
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
      // #32: the Android build asks for them, and moves them out of what is shipped.
      sourcemap: process.env.FG_SOURCEMAPS ? "hidden" : false,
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
