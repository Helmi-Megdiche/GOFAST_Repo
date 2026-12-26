import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

export type ShellFile = { url: string; bytes: Buffer };

/** The worker of one build: `source` with the list of its files and a version made of everything in them. */
export function buildServiceWorker(source: string, files: ShellFile[]): string {
  const sorted = [...files].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of sorted) hash.update(`${file.url}\0${file.bytes.length}\0`).update(file.bytes);
  return source
    .replace('"__FG_SW_VERSION__"', JSON.stringify(hash.digest("hex").slice(0, 16)))
    .replace('["__FG_SW_FILES__"]', JSON.stringify(sorted.map((file) => file.url)));
}

/** Not part of the app on the phone: the worker itself, source maps, licence texts. */
const LEFT_OUT = /^sw\.js$|\.map$|licen[cs]es?[^/]*\.txt$/i;

/** The files of a finished build as the app asks for them. The page is "/": asked as /index.html it could come back redirected. */
export function shellFiles(dir: string): ShellFile[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => name.split(path.sep).join("/"))
    .filter((name) => !LEFT_OUT.test(name) && statSync(path.join(dir, name)).isFile())
    .map((name) => ({
      url: name === "index.html" ? "/" : `/${name}`,
      bytes: readFileSync(path.join(dir, name)),
    }));
}

/** Writes `sw.js` into the finished build folder, public files included (ZC2). */
export function serviceWorkerPlugin(source: string): Plugin {
  let outDir = "";
  return {
    name: "fg-service-worker",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const text = buildServiceWorker(readFileSync(source, "utf8"), shellFiles(outDir));
      writeFileSync(path.join(outDir, "sw.js"), text);
    },
  };
}
