import { readFileSync } from "node:fs";
import path from "node:path";

/** The policy of csp.caddy, for `vite preview` and the fake server of the e2e: the tests run under the policy the driver image sends. */
export function driverCsp(): string {
  const file = readFileSync(path.resolve(import.meta.dirname, "../csp.caddy"), "utf8");
  const policy = /^Content-Security-Policy "([^"]+)"$/m.exec(file)?.[1];
  if (policy === undefined) throw new Error("csp.caddy holds no Content-Security-Policy line");
  return policy;
}
