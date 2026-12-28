import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

/** public/sw.js run against a fake worker scope. */
const source = readFileSync(path.resolve(__dirname, "../../../public/sw.js"), "utf8");
const example = JSON.parse(
  readFileSync(
    path.resolve(__dirname, "../../../../../packages/contract/push-message.example.json"),
    "utf8",
  ),
) as Record<string, string>;
const ORIGIN = "https://app.example.test";

type Window = { url: string; focus: () => unknown; navigate: (url: string) => Promise<unknown> };

function worker(windows: Window[] = []) {
  const handlers: Record<string, (event: unknown) => void> = {};
  const showNotification = vi.fn(async () => undefined);
  const openWindow = vi.fn(async () => null);
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: (event: unknown) => void) =>
      (handlers[type] = handler),
    registration: { showNotification },
    clients: { matchAll: async () => windows, openWindow },
  };
  vm.runInNewContext(source, { self, URL });
  const fire = async (type: string, event: object) => {
    let waited: Promise<unknown> = Promise.resolve();
    handlers[type]!({ ...event, waitUntil: (promise: Promise<unknown>) => (waited = promise) });
    await waited;
  };
  const click = (url: unknown) => {
    const close = vi.fn();
    return fire("notificationclick", { notification: { close, data: { url } } }).then(() => close);
  };
  return { handlers, fire, click, showNotification, openWindow };
}

const window = (url: string, extra: Partial<Window> = {}): Window => ({
  url,
  focus: vi.fn(),
  navigate: vi.fn(async () => ({ focus: vi.fn() })),
  ...extra,
});

describe("sw.js", () => {
  it("handles push and notificationclick only: no fetch, no cache", () => {
    expect(Object.keys(worker().handlers).sort()).toEqual(["notificationclick", "push"]);
    expect(source).not.toContain("caches");
  });

  it("shows the message of the contract example", async () => {
    const sw = worker();
    await sw.fire("push", { data: { json: () => example } });
    expect(sw.showNotification).toHaveBeenCalledWith(example.title, {
      body: example.body,
      tag: example.tag,
      renotify: true,
      lang: example.lang,
      dir: example.dir,
      icon: "/brand/icon-192.png",
      data: { url: example.url },
    });
  });

  it("always shows something: no data, broken JSON, no title", async () => {
    for (const data of [
      null,
      {
        json: () => {
          throw new SyntaxError("no");
        },
      },
      { json: () => null },
      { json: () => ({ body: "x" }) },
    ]) {
      const sw = worker();
      await sw.fire("push", { data });
      expect(sw.showNotification).toHaveBeenCalledWith("Apex Delivery", {
        icon: "/brand/icon-192.png",
      });
    }
  });

  it("focuses the window already on the page", async () => {
    const there = window(`${ORIGIN}${example.url}`);
    const sw = worker([window(`${ORIGIN}/fr/compte`), there]);
    const close = await sw.click(example.url);
    expect(close).toHaveBeenCalled();
    expect(there.focus).toHaveBeenCalled();
    expect(sw.openWindow).not.toHaveBeenCalled();
  });

  it("navigates an open window, else opens one", async () => {
    const open = window(`${ORIGIN}/fr/compte`);
    const sw = worker([open]);
    await sw.click(example.url);
    expect(open.navigate).toHaveBeenCalledWith(`${ORIGIN}${example.url}`);
    expect(sw.openWindow).not.toHaveBeenCalled();

    // An uncontrolled window cannot be navigated.
    const refused = window(`${ORIGIN}/fr/compte`, {
      navigate: vi.fn(async () => Promise.reject(new TypeError("uncontrolled"))),
    });
    for (const windows of [[refused], []]) {
      const next = worker(windows);
      await next.click(example.url);
      expect(next.openWindow).toHaveBeenCalledWith(`${ORIGIN}${example.url}`);
    }
  });

  it("only goes to a same-origin path", async () => {
    for (const url of [
      "https://evil.example/x",
      "//evil.example/x",
      "/\\evil.example/x",
      "/\t/evil.example",
      "compte",
      undefined,
      7,
    ]) {
      const open = window(`${ORIGIN}/fr/compte`);
      const sw = worker([open]);
      const close = await sw.click(url);
      expect(close).toHaveBeenCalled();
      expect(sw.openWindow).not.toHaveBeenCalled();
      expect(open.navigate).not.toHaveBeenCalled();
    }
  });
});
