import path from "node:path";
import { defineConfig } from "vite";

// Plain Vite SPA. JSX uses the automatic runtime from tsconfig ("react-jsx"); Tailwind runs through postcss.config.mjs.
export default defineConfig({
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
});
