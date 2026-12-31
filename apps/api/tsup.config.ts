import { defineConfig } from "tsup";

// One bundle per process. Workspace packages are source only, so they are bundled in.
export default defineConfig({
  // driver-enrol: the staging command of GH-205 (it imports the domain and the API's key and password code, which plain Node cannot
  // run from source). driver-sim: the staging test driver (GH-205), a client of the real API.
  entry: {
    main: "src/main.ts",
    ws: "src/ws.ts",
    worker: "src/worker.ts",
    "test-email": "src/mail/test-email-main.ts",
    "driver-enrol": "src/driver/enrol-main.ts",
    "driver-sim": "src/driver/sim-main.ts",
    // SEC10: started by the API for each PDF (`src/files/pdf-copies.ts`), which looks for this name beside its own bundle.
    "pdf-rebuild-child": "src/files/pdf-rebuild-child.ts",
  },
  format: ["esm"],
  target: "node24",
  platform: "node",
  clean: true,
  sourcemap: true,
  // The PDF library and what it uses too: the program that reads the PDFs may open no file but those of dist/.
  noExternal: [/^@fastgo\//, "@cantoo/pdf-lib", "fflate"],
  // Nest and its optional peers stay external; Nest loads some of them lazily.
  external: ["@nestjs/microservices", "@nestjs/websockets", "class-validator", "class-transformer"],
});
