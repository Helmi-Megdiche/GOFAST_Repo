// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isBrowserErrorReport } from "@fastgo/domain";
import { startErrorReports } from "./error-report";

const chunk = (line = 1, col = 2345, file = "0abc.js") =>
  `${location.origin}/_next/static/chunks/${file}:${line}:${col}`;

/** An error as a browser makes it, thrown in one of our own files. */
function thrown(name: string, message: string, stack = `    at total (${chunk()})`) {
  const error = new Error(message);
  error.name = name;
  error.stack = `${name}: ${message}\n${stack}`;
  return error;
}

const fire = (error: unknown, over: ErrorEventInit = {}) =>
  window.dispatchEvent(
    new ErrorEvent("error", { error, message: (error as Error | null)?.message, ...over }),
  );
const reject = (reason: unknown) =>
  window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason }));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let stop: (() => void) | undefined;
const start = (send = vi.fn(async (_body: unknown): Promise<unknown> => undefined)) => {
  stop = startErrorReports({ app: "web", send });
  return send;
};

beforeEach(() => history.replaceState(null, "", "/fr/commander"));
afterEach(() => stop?.());

describe("#32 browser error reports: what is sent", () => {
  it("an uncaught error: the engine's sentence, the page and the place", () => {
    const send = start();
    fire(thrown("TypeError", "Cannot read properties of undefined (reading 'price')"));
    expect(send.mock.calls).toEqual([
      [
        {
          app: "web",
          name: "TypeError",
          message: "Cannot read properties of undefined (reading 'price')",
          where: "/commander",
          frames: ["total@0abc.js:1:2345"],
        },
      ],
    ]);
    expect(isBrowserErrorReport(send.mock.calls[0]![0])).toBe(true);
  });

  it("an unhandled rejection too", () => {
    const send = start();
    reject(thrown("RangeError", "Invalid time value"));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("the token of a recipient link never leaves, nor a name in a message", () => {
    history.replaceState(null, "", "/fr/d/abcDEF123secretTOKEN?phone=20123456");
    const send = start();
    const stack = `    at total (${location.origin}/fr/d/abcDEF123secretTOKEN:1:2)\n    at pay (${chunk()})`;
    fire(thrown("Error", "customer Fatma Ben Ali\n at fatma.js:1:2 not found", stack));
    const body = send.mock.calls[0]![0];
    expect(body).toEqual({
      app: "web",
      name: "Error",
      where: "/d/:id",
      frames: ["pay@0abc.js:1:2345"],
    });
    expect(JSON.stringify(body)).not.toMatch(/Fatma|fatma|secret|20123456/);
  });

  it("a line of the message that looks like a place is not one, in any engine", () => {
    const message = "customer Ben\nFatma@fatma.js:1:2\n    at Fatma (https://x/fatma.js:1:2)";
    const send = start();
    fire(thrown("Error", message)); // Chrome: the message is in the stack
    const firefox = thrown("RangeError", message);
    firefox.stack = `pay@${chunk()}`;
    fire(firefox);
    expect(send.mock.calls.map(([body]) => (body as { frames: string[] }).frames)).toEqual([
      ["total@0abc.js:1:2345"],
      ["pay@0abc.js:1:2345"],
    ]);
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/fatma/i);
  });

  it("a class name that is free text is not sent", () => {
    const send = start();
    fire(thrown("Fatma Ben Ali", "x"));
    expect(send.mock.calls[0]![0]).toMatchObject({ name: "Error" });
  });

  it.each([
    "Failed to load chunk /_next/static/chunks/1.js",
    "Failed to fetch dynamically imported module: https://x/a.js",
    "Importing a module script failed.",
  ])("a chunk gone after a deploy (%s) is sent, without its message", (message) => {
    const send = start();
    const name = message.startsWith("Failed to load") ? "ChunkLoadError" : "TypeError";
    reject(thrown(name, message, ""));
    expect(send.mock.calls).toEqual([
      [{ app: "web", name: "ChunkLoadError", where: "/commander", frames: [] }],
    ]);
  });
});

describe("#32 browser error reports: what is dropped", () => {
  it.each([
    ["a script of another site", null, { message: "Script error." }],
    ["ResizeObserver", null, { message: "ResizeObserver loop limit exceeded", lineno: 0 }],
    ["a ResizeObserver error", thrown("Error", "ResizeObserver loop completed"), {}],
    ["an abort", thrown("AbortError", "The operation was aborted."), {}],
    ["Chrome offline", thrown("TypeError", "Failed to fetch"), {}],
    ["Safari offline", thrown("TypeError", "Load failed"), {}],
    ["Firefox offline", thrown("TypeError", "NetworkError when attempting to fetch resource."), {}],
    ["offline", thrown("TypeError", "network error"), {}],
    ["no frame", thrown("TypeError", "Invalid URL", ""), {}],
    ["an extension", thrown("TypeError", "x", "    at a (chrome-extension://ab/x.js:1:2)"), {}],
    ["another origin", thrown("TypeError", "x", "a@https://cdn.example/x.js:1:2"), {}],
  ] as const)("%s", (_, error, over) => {
    const send = start();
    fire(error, over);
    expect(send).not.toHaveBeenCalled();
  });

  it("a rejection with no stack", () => {
    const send = start();
    reject("Fatma");
    reject(undefined);
    reject({ message: "x" });
    expect(send).not.toHaveBeenCalled();
  });

  it("a thrown text is placed by the event's own file", () => {
    const send = start();
    fire("boom", {
      message: "Uncaught boom",
      filename: chunk(1, 1).slice(0, -4),
      lineno: 1,
      colno: 7,
    });
    expect(send.mock.calls[0]![0]).toMatchObject({ frames: ["@0abc.js:1:7"] });
  });

  it("an error that cannot be read does not throw", () => {
    const send = start();
    const hostile = {
      get message(): string {
        throw new Error("no");
      },
    };
    expect(() => reject(hostile)).not.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("#32 browser error reports: how many", () => {
  const nth = (i: number) => thrown("TypeError", "x", `    at a (${chunk(i)})`);

  it("the same error once, whichever way it comes", () => {
    const send = start();
    fire(nth(1));
    fire(nth(1));
    reject(nth(1));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("5 at most, through a storm of 10 000", () => {
    const send = start();
    for (let i = 1; i <= 10_000; i += 1) fire(nth(i));
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("5 in an hour, not in the life of the tab", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-15T10:59:00Z") });
    try {
      const send = start();
      for (let i = 1; i <= 9; i += 1) fire(nth(i));
      vi.setSystemTime(new Date("2027-01-15T11:01:00Z"));
      fire(nth(20));
      expect(send).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offline: kept, and tried once more when the network is back", async () => {
    const send = start(vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    fire(nth(1));
    fire(nth(2));
    await settle();
    window.dispatchEvent(new Event("online"));
    await settle();
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[2]).toEqual(send.mock.calls[0]);
  });

  it("a send that throws at once is kept like a refused one, and nothing is thrown", async () => {
    const send = start(
      vi.fn((): Promise<unknown> => {
        throw new Error("no");
      }),
    );
    expect(() => fire(nth(1))).not.toThrow();
    await settle();
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("stop ends the listening", () => {
    const send = start();
    stop!();
    fire(nth(1));
    expect(send).not.toHaveBeenCalled();
  });
});
