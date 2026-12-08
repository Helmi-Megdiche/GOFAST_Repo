import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// GH-123: `pnpm --filter @fastgo/api dev` must get past module loading. Node's type stripping does not transform the Nest decorators
// (`@Module({})` is a SyntaxError), so the dev script builds with tsup, like production, and runs dist. The test runs the script exactly as
// package.json spells it, with none of the three required variables, and expects the first output to be the missing-environment error of
// `requireBackends`, never a SyntaxError. It kills the process after that output (the watcher never ends by itself).
// It writes apps/api/dist, the same folder `pnpm build` writes.
const API = join(dirname(fileURLToPath(import.meta.url)), "..");
const dev = (
  JSON.parse(readFileSync(join(API, "package.json"), "utf8")) as { scripts: Record<string, string> }
).scripts.dev!;

function stop(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"]);
  else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

describe("GH-123 the dev script", () => {
  it("gets past module loading and fails only on the missing environment", async () => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: `${join(API, "node_modules", ".bin")}${delimiter}${process.env.PATH ?? ""}`,
    };
    for (const name of ["DATABASE_URL", "REDIS_URL", "AUTH_SECRET"]) delete env[name];
    const child = spawn(dev, {
      cwd: API,
      env,
      shell: true,
      detached: process.platform !== "win32",
    });
    let output = "";
    const seen = new Promise<void>((resolve) => {
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (/Missing environment|SyntaxError/.test(output)) resolve();
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("exit", () => resolve());
    });
    const timer = setTimeout(() => stop(child.pid), 50_000);
    try {
      await seen;
    } finally {
      clearTimeout(timer);
      stop(child.pid);
    }
    expect(output).not.toMatch(/SyntaxError/);
    expect(output).toMatch(/Missing environment: DATABASE_URL, REDIS_URL, AUTH_SECRET/);
  }, 60_000);
});
