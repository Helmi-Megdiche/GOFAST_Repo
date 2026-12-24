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
  },
  format: ["esm"],
  target: "node24",
  platform: "node",
  clean: true,
  sourcemap: true,
  noExternal: [/^@fastgo\//],
  // Nest and its optional peers stay external; Nest loads some of them lazily.
  external: ["@nestjs/microservices", "@nestjs/websockets", "class-validator", "class-transformer"],
});
