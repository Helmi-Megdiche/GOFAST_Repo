// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * GH-143: the client in `client.ts` drops an answer that comes after the person who asked signed out.
 * That holds only while every call to `/v1` goes through it. A new way out fails here: send it through
 * `createApiClient`, or add the file below with the reason why it carries nobody's data.
 */
const ALLOWED: Record<string, string> = {
  "apps/web/src/lib/api/client.ts": "the client itself",
  "apps/client/src/lib/app-session.ts": "the transport the client is given (dev build)",
  "packages/native/src/native-fetch.ts": "the transport the client apps give to their client",
  "packages/ui/src/lib/live.ts": "the live channel, closed with the screen that opened it",
  "apps/web/src/lib/map/tiles.ts": "the public map file",
};
// Any use of the name `fetch` itself (called, aliased, `window.fetch`, `globalThis["fetch"]`), but not a
// property or a parameter called so, nor the word in a text.
const OUT = [
  /(?<![.\w"'`-])fetch\b(?!\s*[?:,)]|["'`-])/,
  // Given as an argument (first, after `??`, `||` or a ternary's `:`, last, in the middle), but not
  // the parameter of an arrow, `(fetch) =>`, nor a shorthand property, `{ a, fetch, b }`.
  /(?<=(\(|\s:|\?\?|\|\|)\s*)fetch\b(?=\s*[,)])(?![^()]*\)\s*=>)/,
  /(?<=,\s*)fetch\b(?=\s*(,\s*)?\))(?!\s*,?\s*\)\s*=>)/,
  /(?<=\([^(){}]*,\s*)fetch\b(?=\s*,)(?![^()]*\)\s*=>)/,
  // The first choice of a ternary.
  /(?<=\?\s*)fetch\b(?=\s*:)/,
  /\b(window|globalThis|self)\s*(\.\s*fetch\b|\[)/,
  /["']openapi-fetch["']|\bcreateNativeFetch\b|\bCapacitorHttp\b/,
  /\bXMLHttpRequest\b|\bsendBeacon\b|\bnew (WebSocket|EventSource)\b/,
];
const FOLDERS = ["apps/web/src", "apps/client/src", "packages/native/src", "packages/ui/src"];
const ROOT = path.resolve(__dirname, "../../../../..");

function files(folder: string): string[] {
  return readdirSync(path.join(ROOT, folder), { recursive: true, encoding: "utf8" })
    .map((file) => `${folder}/${file.replaceAll("\\", "/")}`)
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
}
/** Without the comments. */
const code = (file: string) =>
  readFileSync(path.join(ROOT, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "");

describe("GH-143: one door to the API", () => {
  const caught = (line: string) => OUT.some((way) => way.test(line));

  it.each([
    "fetch(url);",
    "const f = fetch;",
    "send(fetch)",
    "run(a, fetch)",
    "run(fetch, a)",
    "run(fetch, () => 1)",
    "run(a, fetch, b)",
    "run({ a }, fetch)",
    "run(\n  a,\n  fetch,\n)",
    "const f = x ? fetch : y;",
    "run(x ? y : fetch)",
    "run(options.send ?? fetch)",
  ])("sees %s", (line) => {
    expect(caught(line)).toBe(true);
  });

  it.each([
    "(fetch) => 1",
    "(a, fetch) => 1",
    "(fetch, a) => 1",
    "const o = { fetch: x };",
    "make({ locale, fetch, timeoutMs })",
    "fetch?: (input: Request) => Promise<Response>;",
    "const f = options.fetch;",
    "send(options.fetch)",
    'const kind = "fetch";',
    'throw new Error("could not fetch");',
  ])("lets %s be", (line) => {
    expect(caught(line)).toBe(false);
  });

  it("nothing in the website or the client app calls the network beside the client", () => {
    const beside = [...FOLDERS.flatMap(files)].filter((file) =>
      OUT.some((way) => way.test(code(file))),
    );
    expect(beside.sort()).toEqual(Object.keys(ALLOWED).sort());
  });
});
