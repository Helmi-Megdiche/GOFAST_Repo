import { setImmediate } from "node:timers/promises";
import pg from "pg";
import { afterAll, expect } from "vitest";

// #679: pg 9 refuses a query on a connection that is already running one. pg 8 only warns (util.deprecate: once per process, and
// vitest gives each test file its own), so every integration file fails on that warning.
Error.stackTraceLimit = 100;
const MESSAGE = "client is already executing a query";
let statement = "";
let where = "";
const found: string[] = [];

// The query often starts from a promise job, so the stack can hold no frame of ours: the SQL and the test name say who called.
const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  const first = args[0] as string | { text?: string };
  statement = typeof first === "string" ? first : (first.text ?? "");
  return query.apply(this, args);
} as typeof pg.Client.prototype.query;

const emitWarning = process.emitWarning.bind(process) as (...args: unknown[]) => void;
process.emitWarning = ((...args: unknown[]) => {
  if (String(args[0]).includes(MESSAGE))
    where = `test: ${expect.getState().currentTestName ?? "(a hook)"}\nSQL: ${statement}`;
  emitWarning(...args);
}) as typeof process.emitWarning;

process.on("warning", (warning) => {
  if (warning.message.includes(MESSAGE)) found.push(`${where}\n${warning.stack}`);
});

afterAll(async () => {
  // The warning event is emitted on a later tick.
  await setImmediate();
  if (found.length > 0)
    throw new Error(
      `#679: two queries at once on one pg connection, await them in order:\n${found.join("\n")}`,
    );
});
