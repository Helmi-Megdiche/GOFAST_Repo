import path from "node:path";
import { defineConfig } from "vite";

// Plain Vite SPA. JSX uses the automatic runtime from tsconfig ("react-jsx"); Tailwind runs through postcss.config.mjs.
export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  build: { outDir: "dist", sourcemap: false },
});
