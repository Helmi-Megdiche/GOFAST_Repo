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
  "apps/web/src/components/contact/captcha-altcha.tsx": "the public captcha challenge",
};
// Any use of the name `fetch` itself (called, aliased, `window.fetch`, `globalThis["fetch"]`), but not a
// property or a parameter called so, nor the word in a text.
const OUT = [
  /(?<![.\w"'`-])fetch\b(?!\s*[?:,)]|["'`-])/,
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
  it("nothing in the website or the client app calls the network beside the client", () => {
    const beside = [...FOLDERS.flatMap(files)].filter((file) =>
      OUT.some((way) => way.test(code(file))),
    );
    expect(beside.sort()).toEqual(Object.keys(ALLOWED).sort());
  });
});
