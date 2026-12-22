import { afterEach, describe, expect, it } from "vitest";
import { stopMatomo } from "./matomo";

const g = globalThis as { window?: { _paq?: unknown } };

describe("FE-09 withdrawal before matomo.js has loaded", () => {
  afterEach(() => {
    delete g.window;
  });

  it("drops every queued hit and keeps only the tracker set-up", () => {
    const paq: unknown[][] = [
      ["disableCookies"],
      ["setSiteId", "1"],
      ["setTrackerUrl", "/stats/matomo.php"],
      ["setCustomUrl", "http://x/fr"],
      ["trackPageView"],
      ["trackEvent", "commande", "etape", "colis"],
    ];
    g.window = { _paq: paq };
    stopMatomo();
    expect(paq).toEqual([
      ["disableCookies"],
      ["setSiteId", "1"],
      ["setTrackerUrl", "/stats/matomo.php"],
    ]);
  });

  it("never queues optUserOut (Matomo writes a cookie for it, even cookieless)", () => {
    const paq: unknown[][] = [["setSiteId", "1"], ["trackPageView"]];
    g.window = { _paq: paq };
    stopMatomo();
    expect(paq.some((command) => command[0] === "optUserOut")).toBe(false);
  });

  it("does nothing once matomo.js has replaced the queue", () => {
    const loaded = { push: () => undefined };
    g.window = { _paq: loaded };
    expect(() => stopMatomo()).not.toThrow();
  });
});
