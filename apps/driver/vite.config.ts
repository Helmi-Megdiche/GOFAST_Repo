import path from "node:path";
import { defineConfig, loadEnv } from "vite";
import { driverCsp } from "./scripts/csp";
import { serviceWorkerPlugin } from "./scripts/service-worker-plugin";

// Plain Vite SPA. JSX uses the automatic runtime from tsconfig ("react-jsx"); Tailwind runs through postcss.config.mjs.
//
// `/v1` goes to FG_API_ORIGIN when it is set (in the shell or in .env.local), in `vite` and in `vite preview`: the browser stays on one
// origin (the API has no CORS). The driver host must be in the API's ALLOWED_ORIGINS. Unset: no proxy, the app runs on the mock.
export default defineConfig(({ mode }) => {
  const apiOrigin =
    loadEnv(mode, import.meta.dirname, "FG_").FG_API_ORIGIN || process.env.FG_API_ORIGIN;
  const proxy = apiOrigin ? { "/v1": { target: apiOrigin } } : undefined;
  const domains = loadEnv(mode, import.meta.dirname, "VITE_").VITE_FG_API_DOMAINS;
  return {
    // `__FG_MOCK_AUTH__` is false when VITE_FG_API_DOMAINS lists `auth`: the mock auth adapter and the fixture PINs are then left out of the
    // bundle (src/lib/data/index.ts, scripts/check-dist-no-dev.mjs). True otherwise (dev, tests, e2e).
    define: {
      __FG_MOCK_AUTH__: JSON.stringify(
        !(domains ?? "")
          .split(",")
          .map((name) => name.trim())
          .includes("auth"),
      ),
    },
    // ZC2: writes dist/sw.js from the finished build.
    plugins: [serviceWorkerPlugin(path.resolve(import.meta.dirname, "src/service-worker.js"))],
    server: { proxy },
    // The e2e runs on `vite preview`: under the policy of the driver image (#650).
    preview: { proxy, headers: { "Content-Security-Policy": driverCsp() } },
    resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
    build: {
      outDir: "dist",
      // #32: the image and the Android build ask for them, and move them out of what is served or shipped.
      sourcemap: process.env.FG_SOURCEMAPS ? "hidden" : false,
      rolldownOptions: {
        // packages/ui and lucide-react start some files with "use client" (a Next.js marker). It means nothing in a plain SPA.
        onwarn(warning, defaultHandler) {
          if (warning.code === "MODULE_LEVEL_DIRECTIVE") return;
          defaultHandler(warning);
        },
      },
    },
  };
});
