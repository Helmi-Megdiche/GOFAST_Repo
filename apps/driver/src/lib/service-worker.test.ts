import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildServiceWorker } from "../../scripts/service-worker-plugin";

const source = readFileSync(path.resolve(import.meta.dirname, "../service-worker.js"), "utf8");
const ORIGIN = "https://driver.test";
const files = [
  { url: "/", bytes: Buffer.from("<html>") },
  { url: "/assets/app-1.js", bytes: Buffer.from("app") },
  { url: "/brand/logo.png", bytes: Buffer.from("png") },
];

type Listener = (event: Record<string, unknown>) => void;

/** Runs the built text against a fake worker scope. */
function worker(windows = 1, existing: string[] = []) {
  const listeners = new Map<string, Listener>();
  const names = new Set(existing);
  const added: { url: string; cache?: string }[] = [];
  const cache = {
    addAll: vi.fn(async (requests: (string | { url: string; cache?: string })[]) => {
      added.push(...requests.map((r) => (typeof r === "string" ? { url: r } : r)));
    }),
    match: vi.fn(async (key: string) => (key === "/missing" ? undefined : `cached ${key}`)),
    put: vi.fn(),
    add: vi.fn(),
  };
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    registration: { waiting: null as object | null, installing: null as object | null },
    skipWaiting: vi.fn(),
    clients: {
      claim: vi.fn(),
      matchAll: vi.fn(async (options: unknown) => {
        // A waiting worker controls no window: it must count them all.
        expect(options).toEqual({ type: "window", includeUncontrolled: true });
        return Array.from({ length: windows }, () => ({}));
      }),
    },
  };
  const caches = {
    open: vi.fn(async (name: string) => {
      names.add(name);
      return cache;
    }),
    keys: async () => [...names],
    match: vi.fn(async (key: string, options?: { cacheName: string }) => {
      // Any cache: only the version before is there besides this one.
      if (!options) return key === "/assets/scanner-0.js" ? "kept before" : undefined;
      expect(options.cacheName).toMatch(/^fg-driver-shell-/);
      return cache.match(key);
    }),
    delete: vi.fn(async (name: string) => names.delete(name)),
  };
  class FakeRequest {
    cache?: string;
    constructor(
      public url: string,
      init?: { cache?: string },
    ) {
      this.cache = init?.cache;
    }
  }
  const network = vi.fn(async () => "network");
  new Function("self", "caches", "fetch", "Request", buildServiceWorker(source, files))(
    self,
    caches,
    network,
    FakeRequest,
  );

  async function emit(type: string, extra: Record<string, unknown> = {}) {
    let waited: Promise<unknown> = Promise.resolve();
    let answered: Promise<unknown> | undefined;
    listeners.get(type)!({
      ...extra,
      waitUntil: (p: Promise<unknown>) => (waited = p),
      respondWith: (p: Promise<unknown>) => (answered = p),
    });
    await waited;
    return answered;
  }
  const get = (url: string, mode = "cors", method = "GET") =>
    emit("fetch", { request: { url: new URL(url, ORIGIN).href, mode, method } });
  return { emit, get, self, caches, cache, added, names, network };
}

const versionOf = (text: string) => /const CACHE = PREFIX \+ "([^"]+)"/.exec(text)![1];

describe("ZC2 the service worker of the driver app", () => {
  it("LIV-10 installs every file, outside /assets/ past the HTTP cache", async () => {
    const w = worker();
    await w.emit("install");
    expect(w.added).toEqual([
      expect.objectContaining({ url: "/", cache: "reload" }),
      { url: "/assets/app-1.js" },
      expect.objectContaining({ url: "/brand/logo.png", cache: "reload" }),
    ]);
    expect([...w.names]).toEqual([
      `fg-driver-shell-${versionOf(buildServiceWorker(source, files))}`,
    ]);
  });

  it("LIV-10 the install fails when a file cannot be added", async () => {
    const w = worker();
    w.cache.addAll.mockRejectedValueOnce(new Error("404"));
    await expect(w.emit("install")).rejects.toThrow("404");
  });

  const current = `fg-driver-shell-${versionOf(buildServiceWorker(source, files))}`;
  const all = ["fg-driver-shell-v1", "fg-driver-shell-v2", "other", current];

  it("LIV-10 activation takes the pages and removes no version: an app may still be open on any of them", async () => {
    const w = worker(1, all);
    await w.emit("activate");
    expect([...w.names]).toEqual(all);
    expect(w.self.clients.claim).toHaveBeenCalled();
  });

  it("LIV-10 a launch removes the older versions, with one window open", async () => {
    const w = worker(1, all);
    await w.emit("message", { data: { type: "clean" } });
    expect([...w.names]).toEqual(["other", current]);
    const two = worker(2, all);
    await two.emit("message", { data: { type: "clean" } });
    expect([...two.names]).toEqual(all);
  });

  it.each(["waiting", "installing"] as const)(
    "LIV-10 a launch removes nothing while a new version is %s",
    async (state) => {
      const w = worker(1, all);
      w.self.registration[state] = {};
      await w.emit("message", { data: { type: "clean" } });
      expect([...w.names]).toEqual(all);
    },
  );

  it.each(["/v1", "/v1/", "/v1/missions", "/v1/proofs/1/image"])(
    "LIV-10 R402 %s is never answered nor stored",
    async (url) => {
      const w = worker();
      expect(await w.get(url)).toBeUndefined();
      expect(await w.get(url, "navigate")).toBeUndefined();
      expect(w.caches.match).not.toHaveBeenCalled();
      expect(w.caches.open).not.toHaveBeenCalled();
    },
  );

  it("LIV-10 leaves a write, another origin and an unknown file alone", async () => {
    const w = worker();
    expect(await w.get("/", "navigate", "POST")).toBeUndefined();
    expect(await w.get("https://elsewhere.test/assets/app-1.js")).toBeUndefined();
    expect(await w.get("/sw.js")).toBeUndefined();
    expect(await w.get("/index.html", "navigate")).toBeUndefined();
    expect(await w.get("/fr/missions")).toBeUndefined();
  });

  it("LIV-10 answers a screen with the cached page, a listed file from the cache", async () => {
    const w = worker();
    expect(await w.get("/fr/missions?next=x", "navigate")).toBe("cached /");
    expect(await w.get("/", "navigate")).toBe("cached /");
    expect(await w.get("/assets/app-1.js")).toBe("cached /assets/app-1.js");
    expect(w.network).not.toHaveBeenCalled();
    expect(w.cache.put).not.toHaveBeenCalled();
    expect(w.cache.add).not.toHaveBeenCalled();
    // A worker that was just replaced must not create its deleted cache again.
    expect(w.caches.open).not.toHaveBeenCalled();
  });

  it("LIV-10 an app still open on the version before finds its late files, the scanner's for one", async () => {
    const w = worker();
    expect(await w.get("/assets/scanner-0.js")).toBe("kept before");
    expect(await w.get("/assets/other.js")).toBe("network");
  });

  it("LIV-10 goes to the network when the cache lost the file", async () => {
    const w = worker();
    w.cache.match.mockResolvedValueOnce(undefined);
    expect(await w.get("/fr", "navigate")).toBe("network");
  });

  it.each([
    [1, 1],
    [2, 0],
  ])("LIV-10 asked with %i window(s) open: skipWaiting %i time(s)", async (windows, times) => {
    const w = worker(windows);
    await w.emit("message", { data: { type: "activate" } });
    await w.emit("message", { data: { type: "other" } });
    await w.emit("message", { data: null });
    expect(w.self.skipWaiting).toHaveBeenCalledTimes(times);
  });

  it("LIV-10 the version follows the content of the files", () => {
    const built = (list: typeof files) => versionOf(buildServiceWorker(source, list));
    expect(built(files)).toBe(built([...files].reverse()));
    expect(built(files)).not.toBe(
      built([{ url: "/", bytes: Buffer.from("<html> ") }, ...files.slice(1)]),
    );
    expect(built(files)).not.toBe(built(files.slice(0, 2)));
  });
});
