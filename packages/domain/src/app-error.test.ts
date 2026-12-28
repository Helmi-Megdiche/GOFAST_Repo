import { describe, expect, it } from "vitest";
import {
  appErrorLine,
  createErrorBook,
  errorText,
  isBrowserErrorReport,
  pageTemplate,
  stackFrames,
  type AppErrorInput,
} from "./app-error";

const input = (over: Partial<AppErrorInput> = {}): AppErrorInput => ({
  app: "web",
  name: "TypeError",
  message: "Cannot read properties of undefined (reading 'price')",
  where: "/commander",
  frames: ["total@0abc.js:1:2345"],
  ...over,
});

describe("#32 error tracker: what may be written of a message", () => {
  it.each([
    ["TypeError", "Cannot read properties of undefined (reading 'price')"],
    ["TypeError", "Cannot set properties of null (setting 'value')"],
    ["TypeError", "order.lines.map is not a function"],
    ["TypeError", "undefined is not an object (evaluating 'order.lines')"],
    ["ReferenceError", "Can't find variable: order"],
    ["ReferenceError", "Cannot access 'total' before initialization"],
    ["TypeError", "Assignment to constant variable."],
    ["RangeError", "Maximum call stack size exceeded"],
    ["RangeError", "Invalid time value"],
    ["TypeError", "Invalid URL"],
    ["TypeError", "fetch failed"],
  ])("%s: %s is a sentence of the engine: kept", (name, message) => {
    expect(errorText(name, message)).toBe(message);
  });

  it("the number of a React error is kept, never what follows it", () => {
    expect(
      errorText(
        "Error",
        "Minified React error #418; visit https://react.dev/errors/418?args[]=Fatma",
      ),
    ).toBe("React error 418");
    expect(errorText("Error", "React error 418")).toBe("React error 418"); // the api asks again
    expect(errorText("Error", "React error 418 Fatma")).toBeUndefined();
  });

  it.each([
    ["Error", "customer Fatma Ben Ali not found"],
    ["TypeError", "Fatma Ben Ali is not a function"],
    ["TypeError", "Cannot read properties of undefined (reading 'Fatma Ben Ali')"],
    ["TypeError", "Cannot read properties of undefined (reading '20123456')"],
    ["TypeError", "+21620123456 is not iterable"],
    ["TypeError", "a20123456b is not iterable"],
    ["SyntaxError", `Unexpected token 'F', "Fatma Ben" is not valid JSON`],
    ["TypeError", "Invalid URL\nfatma@example.tn"],
    ["TypeError", `${"a".repeat(90)} is not a function`],
    ["Error", ""],
  ])("%s: %s is not written", (name, message) => {
    expect(errorText(name, message)).toBeUndefined();
  });

  it("only the first 300 characters are looked at", () => {
    const looked: number[] = [];
    const message = {
      slice: (_: number, end: number) => (looked.push(end), ""),
    } as unknown as string;
    errorText("TypeError", message);
    expect(looked).toEqual([300]);
  });
});

describe("#32 error tracker: the page, as a template", () => {
  it.each([
    ["/fr/commander/expediteur", "/commander/expediteur"],
    ["/ar", "/"],
    ["/", "/"],
    ["/fr/d/abcdefghijklmnopqrstuv", "/d/:id"],
    ["/d/abc", "/d/:id"],
    ["/en/stop/abc", "/stop/:id"],
    [
      "/fr/compte/commandes/0b0e7a50-1111-4222-8333-444455556666?phone=20123456#x",
      "/compte/commandes/:id",
    ],
    ["/commandes/FG-7K2M9Q", "/commandes/:id"],
    ["/suivi/20123456", "/suivi/:id"],
    ["/fr/%D9%81%D8%A7%D8%B7%D9%85%D8%A9", "/:id"],
    ["", "/"],
  ])("%s is %s", (path, template) => {
    expect(pageTemplate(path)).toBe(template);
  });

  it("a long address is cut to its first parts", () => {
    expect(pageTemplate("/a".repeat(5000))).toBe("/a".repeat(8));
  });
});

describe("#32 error tracker: the frames of a stack", () => {
  it("Chrome and Node", () => {
    const stack = [
      "TypeError: Fatma",
      "    at total (https://gofast.tn/_next/static/chunks/0abc.js:1:2345)",
      "    at async Object.price (file:///app/apps/api/dist/main.js:120:7)",
      "    at https://gofast.tn/_next/static/chunks/1-def.js?v=2:3:4",
      "    at new <anonymous> (/app/node_modules/pg/lib/client.js:10:2)",
      "    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
      "    at Array.map (<anonymous>)",
    ].join("\n");
    expect(stackFrames(stack)).toEqual([
      "total@0abc.js:1:2345",
      "Object.price@main.js:120:7",
      "@1-def.js:3:4",
      "@client.js:10:2",
    ]);
  });

  it("Safari and Firefox", () => {
    expect(
      stackFrames(
        "total@https://gofast.tn/assets/index-ab_1.js:1:2345\n@https://gofast.tn/assets/index-ab_1.js:2:3\n[native code]",
      ),
    ).toEqual(["total@index-ab_1.js:1:2345", "@index-ab_1.js:2:3"]);
  });

  it("a browser extension, a page and a person are not frames of ours", () => {
    expect(
      stackFrames(
        "at a (chrome-extension://abc/x.js:1:2)\nat b (https://gofast.tn/fr/d/token:1:2)\nat Fatma Ben (https://gofast.tn/a.js:1:2)",
      ),
    ).toEqual(["@a.js:1:2"]);
  });

  it("a telephone is no name of a function", () => {
    expect(stackFrames("    at Object.20123456 (/x/a.js:1:2)")).toEqual(["@a.js:1:2"]);
    expect(appErrorLine(input({ message: "", frames: ["20123456@a.js:1:2"] }))).toMatchObject({
      stack: "@a.js:1:2",
      title: "TypeError at @a.js:1:2 in /commander",
    });
  });

  it("at most 8 frames, whatever the length", () => {
    expect(stackFrames("at a (/x/a.js:1:2)\n".repeat(50_000))).toHaveLength(8);
  });

  it("no stack, no frame", () => {
    expect(stackFrames(undefined)).toEqual([]);
  });
});

describe("#32 error tracker: one error, one title", () => {
  it("the title says what and where, and the same error keeps the same id", () => {
    const a = appErrorLine(input());
    const b = appErrorLine(input({ frames: ["n@other.js:9:9"] }));
    expect(a.title).toBe(
      "TypeError: Cannot read properties of undefined (reading 'price') in /commander",
    );
    expect(a.error).toMatch(/^[0-9a-f]{12}$/);
    expect(b.error).toBe(a.error);
    expect(appErrorLine(input({ app: "driver" })).error).not.toBe(a.error);
    expect(appErrorLine(input({ where: "/suivi" })).error).not.toBe(a.error);
  });

  it("with no sentence, the first frame tells two errors apart", () => {
    const a = appErrorLine(input({ name: "Error", message: "Fatma" }));
    expect(a.title).toBe("Error at total@0abc.js:1:2345 in /commander");
    expect(JSON.stringify(a)).not.toContain("Fatma");
  });

  it("the same sentence at two places of the server is two errors", () => {
    const at = (anchor: string) => appErrorLine(input({ app: "api", where: undefined, anchor }));
    expect(at("price@quotes.ts").title).toBe(
      "TypeError: Cannot read properties of undefined (reading 'price') at price@quotes.ts",
    );
    expect(at("price@quotes.ts").error).not.toBe(at("total@invoices.ts").error);
  });

  it("a code stands beside the name; an odd name or code is dropped", () => {
    expect(
      appErrorLine(input({ name: "DatabaseError", code: "23505", message: "", frames: [] })).title,
    ).toBe("DatabaseError 23505 in /commander");
    expect(
      appErrorLine(input({ name: "Fatma Ben", code: "20 123 456", message: "", frames: [] })).title,
    ).toBe("Error in /commander");
    expect(appErrorLine(input({ code: "20123456" })).title).not.toContain("20123456");
  });

  it("what a stranger wrote is no name and no place", () => {
    const line = appErrorLine(
      input({
        name: "MailboxFullCallUsNow",
        message: "",
        frames: ["Fatma Ben Ali", "www.evil.com@x.zip:1:2"],
      }),
    );
    expect(line).toMatchObject({ title: "Error in /commander", stack: "" });
  });

  it("a line holds these keys and no other", () => {
    expect(
      Object.keys(appErrorLine(input({ trace_id: "0b0e7a50-1111-4222-8333-444455556666" }))),
    ).toEqual(["event", "level", "app", "error", "title", "stack", "trace_id"]);
  });
});

describe("#32 error tracker: how often a line is written", () => {
  const T = 1_800_000_000_000;

  it("the same error: one line a minute, then how many it stands for", () => {
    const book = createErrorBook({ newPerDay: 20 });
    expect(book.take(input(), T)).toMatchObject({ times: 1 });
    expect(book.take(input(), T + 1_000)).toBeUndefined();
    expect(book.take(input(), T + 59_999)).toBeUndefined();
    expect(book.take(input(), T + 60_000)).toMatchObject({ times: 3 });
  });

  const page = (word: string) => input({ where: `/${word}` });

  it("past the new errors of a day, the others share one id, so nobody can fill a mailbox", () => {
    const book = createErrorBook({ newPerDay: 2 });
    const [a, b, c, d] = ["a", "b", "c", "d"].map((w) => book.take(page(w), T)!);
    expect(new Set([a!.error, b!.error, c!.error]).size).toBe(3);
    expect(c).toMatchObject({
      error: "web-others-2027-01-15",
      title: "Other errors of web, 2027-01-15",
      what: expect.stringContaining("/c"),
    });
    // each of them still has its line, so the page shows it
    expect(d).toMatchObject({ error: c!.error, what: expect.stringContaining("/d") });
    expect(book.take(page("d"), T + 1)).toBeUndefined();
    expect(book.take(page("d"), T + 60_000)).toMatchObject({ error: c!.error, times: 2 });
    expect(book.take(page("a"), T + 60_000)!.error).toBe(a!.error); // a known one stays itself
  });

  it("each day has its own shared id: a stranger who fills every day hides nothing for longer", () => {
    const book = createErrorBook({ newPerDay: 1 });
    const DAY = 86_400_000;
    book.take(page("x"), T);
    const first = book.take(page("real"), T)!;
    book.take(page("y"), T + DAY);
    const next = book.take(page("other"), T + DAY)!;
    expect(first.error).toBe("web-others-2027-01-15");
    expect(next.error).toBe("web-others-2027-01-16");
    // and a day with room gives it its own id
    expect(book.take(page("real"), T + 2 * DAY)!.error).toMatch(/^[0-9a-f]{12}$/);
  });

  it("at most 10 lines a minute for the others of an app", () => {
    const book = createErrorBook({ newPerDay: 0 });
    const words = Array.from({ length: 30 }, (_, i) => "a".repeat(i + 1));
    const lines = (at: number) => words.filter((w) => book.take(page(w), at)).length;
    expect(lines(T)).toBe(10);
    expect(lines(T + 60_000)).toBe(10);
  });

  it("never remembers more than 1000 errors", () => {
    const book = createErrorBook({ newPerDay: 5_000 });
    const word = (i: number) => String(i).replace(/\d/g, (d) => "abcdefghij"[Number(d)]!);
    for (let i = 0; i <= 1_000; i++) book.take(page(word(i)), T);
    expect(book.take(page(word(1_000)), T + 1)).toBeUndefined();
    expect(book.take(page(word(0)), T + 1)).toBeDefined(); // the oldest was forgotten
  });

  it("each app has its own count", () => {
    const book = createErrorBook({ newPerDay: 1 });
    book.take(input(), T);
    expect(book.take(input({ where: "/x" }), T)!.error).toContain("web-others");
    expect(book.take(input({ app: "driver" }), T)!.error).not.toContain("others");
  });
});

describe("#32 error tracker: what a browser may send", () => {
  const good = {
    app: "web",
    name: "TypeError",
    message: "Invalid URL",
    where: "/commander",
    frames: ["a@b.js:1:2"],
  };
  it("the shape the reporter sends", () => expect(isBrowserErrorReport(good)).toBe(true));
  it.each([
    ["a server's name", { ...good, app: "api" }],
    ["a frame that is a text", { ...good, frames: ["Fatma Ben Ali"] }],
    ["a frame in no program", { ...good, frames: ["a@evil.com:1:2"] }],
    ["too many frames", { ...good, frames: Array(9).fill("a@b.js:1:2") }],
    ["a page that is not a template", { ...good, where: "/d/abcdef123" }],
    ["no name", { ...good, name: 3 }],
  ])("not %s", (_, body) => expect(isBrowserErrorReport(body)).toBe(false));
});
