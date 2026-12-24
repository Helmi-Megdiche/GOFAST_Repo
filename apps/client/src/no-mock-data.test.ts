// @vitest-environment node
// APP-01: what the release build leaves of the website's mock modules (vite.config.ts).
import path from "node:path";
import { describe, expect, it } from "vitest";
import { noMockData } from "../vite.config.ts";

const WEB_SRC = path.resolve(import.meta.dirname, "../../web/src");
const load = (webSrc: string, file: string) => {
  const plugin = noMockData(webSrc) as unknown as { load(id: string): string | null };
  return plugin.load(`${WEB_SRC}/lib/data/${file}`);
};

describe("APP-01 no mock data in a release build", () => {
  it("APP-01 knows the files when the root is written with backslashes, as on Windows", () => {
    const windows = WEB_SRC.replaceAll("/", "\\");
    expect(load(windows, "fixtures/accounts.ts")).toContain("export const FIXTURE_ACCOUNTS = [];");
    expect(load(windows, "mock-adapters.ts")).toContain('throw new Error("no mock data")');
  });

  it("APP-01 empties fixture codes, password, people and orders, and keeps the example shown to people", () => {
    const accounts = load(WEB_SRC, "fixtures/accounts.ts")!;
    expect(accounts).toContain('export const FIXTURE_PASSWORD = "";');
    expect(accounts).toContain("export const FIXTURE_CODES = [];");
    expect(load(WEB_SRC, "fixtures/orders.ts")).toContain("export const FIXTURE_ORDER_CODES = [];");
    const tracking = load(WEB_SRC, "fixtures/tracking.ts")!;
    expect(tracking).toContain('export const FOUND_TRACKING_CODE = "FG-7K4M-2QXP";');
    expect(tracking).toContain('export const FIXTURE_RECIPIENT_TOKEN = "";');
  });
});
