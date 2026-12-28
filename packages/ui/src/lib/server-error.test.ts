import { describe, expect, it } from "vitest";
import { createRequestErrorLog } from "./server-error";

const failure = (message: string, extra: object = {}) => {
  const error = new TypeError(message);
  error.stack = `TypeError: ${message}\n    at total (/app/apps/web/.next/server/chunks/ssr/abc.js:1:2345)`;
  return Object.assign(error, extra);
};
const logged = () => {
  const out: string[] = [];
  return { out, log: createRequestErrorLog("web-server", (text) => out.push(text)) };
};

describe("#32 errors of a Next server", () => {
  it("one raw JSON line, with the route template and never the address", () => {
    const { out, log } = logged();
    log(failure("Fatma Ben Ali is not a function"), "/[locale]/(recipient)/d/[token]/page");
    expect(out).toHaveLength(1);
    expect(out[0]!.startsWith('{"event":"app_error"')).toBe(true);
    expect(out[0]!.endsWith("}\n")).toBe(true);
    expect(out[0]).not.toContain("Fatma");
    expect(JSON.parse(out[0]!)).toMatchObject({
      app: "web-server",
      title: "TypeError at total@abc.js:1:2345 in /:id/d/:id",
      times: 1,
    });
  });

  it.each([
    "NEXT_REDIRECT;replace;/fr;307;",
    "NEXT_HTTP_ERROR_FALLBACK;404",
    "DYNAMIC_SERVER_USAGE",
  ])("%s is how Next works, not an error", (digest) => {
    const { out, log } = logged();
    log(failure("x", { digest }), "/[locale]/page");
    expect(out).toEqual([]);
  });

  it("20 new errors a day, then one shared id", () => {
    const { out, log } = logged();
    for (let i = 0; i < 30; i += 1) log(failure("x"), `/page-${"a".repeat(i + 1)}`);
    expect(out).toHaveLength(21);
    expect(JSON.parse(out[20]!)).toMatchObject({ error: "web-server-others" });
  });

  it("a thrown text does not break it", () => {
    const { out, log } = logged();
    expect(() => log("boom", "/")).not.toThrow();
    expect(() => log(null, "/")).not.toThrow();
    expect(out.length).toBeGreaterThan(0);
  });
});
