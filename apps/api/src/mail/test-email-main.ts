import { loadConfig } from "../config.ts";
import { Db } from "../db/index.ts";
import { runTestEmail } from "./test-email.ts";

// CLX4: `node dist/test-email.js <address> [fr|ar|en]` in the worker container, with its environment.
const config = loadConfig();
if (!config.databaseUrl) throw new Error("Missing environment: DATABASE_URL");
const db = new Db(config.databaseUrl, 2, undefined, undefined, config.dbWorkerTimeouts);
try {
  process.exitCode = await runTestEmail(process.argv.slice(2), config, db, (line) =>
    console.log(line),
  );
} finally {
  await db.close();
}
