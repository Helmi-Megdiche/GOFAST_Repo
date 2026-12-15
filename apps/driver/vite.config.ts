import path from "node:path";
import { defineConfig, loadEnv } from "vite";

// Plain Vite SPA. JSX uses the automatic runtime from tsconfig ("react-jsx"); Tailwind runs through postcss.config.mjs.
//
// `/v1` goes to FG_API_ORIGIN when it is set (in the shell or in .env.local), in `vite` and in `vite preview`: the browser stays on one
// origin (the API has no CORS). The driver host must be in the API's ALLOWED_ORIGINS. Unset: no proxy, the app runs on the mock.
export default defineConfig(({ mode }) => {
  const apiOrigin =
    loadEnv(mode, import.meta.dirname, "FG_").FG_API_ORIGIN || process.env.FG_API_ORIGIN;
  const proxy = apiOrigin ? { "/v1": { target: apiOrigin } } : undefined;
  return {
    server: { proxy },
    preview: { proxy },
    resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
    build: {
      outDir: "dist",
      sourcemap: false,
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
