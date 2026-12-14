import { main } from "./enrol-cli.ts";

// `pnpm --filter @fastgo/api driver:enrol ...` (GH-205, staging only). The logic and its tests are in enrol-cli.ts.
process.exitCode = await main(process.argv.slice(2), process.env, {
  log: (line) => console.log(line),
  err: (line) => console.error(line),
});
