import { connectOperator } from "../db/operator.ts";
import { main } from "./sim-cli.ts";

// `pnpm --filter @fastgo/api driver:sim ...` (GH-205, staging only). The logic and its tests are in sim-cli.ts.
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());

process.exitCode = await main(
  process.argv.slice(2),
  process.env,
  { log: (line) => console.log(line), err: (line) => console.error(line) },
  {
    fetch: globalThis.fetch,
    connect: connectOperator,
    signal: stop.signal,
    clock: {
      now: () => Date.now(),
      sleep: (ms, signal) =>
        new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          const timer = setTimeout(done, ms);
          function done() {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
          }
          signal?.addEventListener("abort", done, { once: true });
        }),
    },
  },
);
