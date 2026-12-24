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
  "apps/web/src/lib/map/tiles.ts": "the public map file",
  "apps/web/src/components/contact/captcha-altcha.tsx": "the public captcha challenge",
};
const OUT =
  /\bfetch\(|\bXMLHttpRequest\b|\bsendBeacon\b|\bnew (WebSocket|EventSource)\b|\bCapacitorHttp\b/;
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
    const beside = [...files("apps/web/src"), ...files("apps/client/src")].filter((file) =>
      OUT.test(code(file)),
    );
    expect(beside.sort()).toEqual(Object.keys(ALLOWED).sort());
  });
});
