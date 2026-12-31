import * as processes from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { PDFDocument } from "@cantoo/pdf-lib";
import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../http/errors.ts";
import { PROVISIONAL } from "../provisional.ts";
import { PdfCopies, type PdfCopyLimits } from "./pdf-copies.ts";
import { pdfOf } from "./samples.ts";

// SEC10 (FE-05, ESP-06, FE-06): the copy of a PDF is made by a process of its own, and nothing that happens there reaches the API.

vi.mock("node:child_process", async (original) => {
  const real = await original<typeof processes>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

const FAKE = fileURLToPath(new URL("fixtures/pdf-child.mjs", import.meta.url));
const limits = PROVISIONAL.pdfCopy;
const fake = (over: Partial<PdfCopyLimits> = {}) => new PdfCopies({ ...limits, ...over }, FAKE);
const say = (text: string) => Buffer.from(text);
const refusal = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (e: unknown) => (e instanceof ApiError ? [e.code, e.retryAfterSeconds] : e),
  );
const idle = (copies: PdfCopies) =>
  vi.waitFor(() => expect(copies.load).toEqual({ running: 0, waiting: 0 }), 5_000);

let warned: string[];
beforeEach(() => {
  warned = [];
  vi.spyOn(Logger.prototype, "warn").mockImplementation((line: string) => void warned.push(line));
  vi.spyOn(Logger.prototype, "error").mockImplementation((line: string) => void warned.push(line));
});
afterEach(() => void vi.restoreAllMocks());

describe("SEC10 the process that makes a copy", () => {
  it("SEC10: the real one gives a copy of an honest PDF, and none of a file it cannot read", async () => {
    const copies = new PdfCopies();
    const copy = await copies.copy(pdfOf());
    expect((await PDFDocument.load(copy!)).getPageCount()).toBe(1);
    expect(await copies.copy(say("%PDF-1.7\nnothing"))).toBeNull();
    expect(copies.load).toEqual({ running: 0, waiting: 0 });
  });

  it("SEC10: the real one refuses one page more than the limit", async () => {
    const copies = new PdfCopies({ ...limits, maxPages: 1 });
    const two = await PDFDocument.create();
    two.addPage();
    two.addPage();
    expect(await copies.copy(Buffer.from(await two.save()))).toBeNull();
  });

  it("SEC10: it has an empty environment, and may open no file outside its code, no process and no thread", async () => {
    const answer = (await fake().copy(say("rights")))!.toString();
    expect(JSON.parse(answer.split("\n")[0]!.slice("%PDF-".length))).toEqual({
      environment: [],
      folder: "/",
      file: "ERR_ACCESS_DENIED",
      process: "ERR_ACCESS_DENIED",
      thread: "ERR_ACCESS_DENIED",
    });
  });

  it("SEC10: stopped at its time limit, at its memory limit, at the size limit of the copy: refused", async () => {
    expect(await fake({ timeoutMs: 500 }).copy(say("hang"))).toBeNull();
    expect(warned.pop()).toContain("(time)");
    expect(await fake({ heapMb: 32 }).copy(say("heap"))).toBeNull();
    expect(warned.pop()).toContain("(memory)");
    const small = fake({ maxBytes: 100_000 });
    expect(await small.copy(say("large 100000"))).toHaveLength(100_000);
    expect(await small.copy(say("large 100001"))).toBeNull();
    expect(warned.pop()).toContain("(size)");
  });

  it("SEC10: a part that is too large once inflated is refused by the real one", async () => {
    const data = deflateSync(Buffer.alloc(limits.partBytes * 2 + 1, 32));
    const bytes = Buffer.concat([
      Buffer.from(
        `%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n5 0 obj<</Type/ObjStm/N 1/First 4/Filter/FlateDecode/Length ${data.length}>>stream\n`,
      ),
      data,
      Buffer.from("\nendstream endobj\ntrailer<</Root 1 0 R>>"),
    ]);
    expect(await new PdfCopies().copy(bytes)).toBeNull();
    // Refused by the program itself, which was not stopped.
    expect(warned).toEqual([]);
  });

  it("SEC10: only the program's own answer refuses a file", async () => {
    expect(await fake().copy(say("refused"))).toBeNull();
    expect(warned).toEqual([]);
  });

  it.each([
    ["text", "gave no whole copy"],
    ["half", "gave no whole copy"],
    ["nothing", "gave no whole copy"],
    ["code", "ended with 3"],
    ["crash", "ended with 1"],
    ["signal", "ended with SIGSEGV"],
  ])(
    "SEC10: any other end is the server's fault: 503 and a line in the log (%s)",
    async (what, line) => {
      const copies = fake();
      expect(await refusal(copies.copy(say(what)))).toEqual(["PROVIDER_UNAVAILABLE", undefined]);
      expect(warned).toEqual([`the PDF program ${line}`]);
      expect(copies.load).toEqual({ running: 0, waiting: 0 });
    },
  );

  it("SEC10: a program that is not there: 503, and the file is not refused", async () => {
    const copies = new PdfCopies(limits, `${FAKE}.none`);
    expect(await refusal(copies.copy(pdfOf()))).toEqual(["PROVIDER_UNAVAILABLE", undefined]);
    expect(warned).toEqual(["the PDF program ended with 1"]);
  });

  it("SEC10: no file descriptor left: 503, the API goes on and the place is free again", async () => {
    // What Node gives then: a child without pipes, and its error a moment later.
    vi.mocked(processes.spawn).mockImplementationOnce(() => {
      const child = Object.assign(new EventEmitter(), { stdin: undefined, stdout: undefined });
      process.nextTick(() =>
        child.emit("error", Object.assign(new Error("spawn"), { code: "EMFILE" })),
      );
      return child as unknown as processes.ChildProcess;
    });
    const timers = vi.spyOn(globalThis, "clearTimeout");
    const copies = fake();
    expect(await refusal(copies.copy(say("wait 1")))).toEqual(["PROVIDER_UNAVAILABLE", undefined]);
    expect(timers).toHaveBeenCalled();
    // Or it throws.
    vi.mocked(processes.spawn).mockImplementationOnce(() => {
      throw Object.assign(new Error("spawn"), { code: "EPERM" });
    });
    expect(await refusal(copies.copy(say("wait 1")))).toEqual(["PROVIDER_UNAVAILABLE", undefined]);
    expect(warned).toEqual([
      "the PDF program did not start: EMFILE",
      "the PDF program did not start: EPERM",
    ]);
    expect(copies.load).toEqual({ running: 0, waiting: 0 });
    expect(await copies.copy(say("wait 1"))).not.toBeNull();
  });

  it("SEC10: a program that cannot start is the server's fault: 503", async () => {
    const node = process.execPath;
    process.execPath = "/nowhere/node";
    try {
      expect(await refusal(fake().copy(say("text")))).toEqual(["PROVIDER_UNAVAILABLE", undefined]);
    } finally {
      process.execPath = node;
    }
    expect(warned).toEqual(["the PDF program did not start: ENOENT"]);
  });
});

describe("SEC10 the line", () => {
  it("SEC10: two at once, four wait, the next is 429; then every place is free again", async () => {
    const copies = fake();
    const work = Array.from({ length: 6 }, () => copies.copy(say("wait 200")));
    expect(copies.load).toEqual({ running: 2, waiting: 4 });
    expect(await refusal(copies.copy(say("wait 1")))).toEqual(["TOO_MANY_ATTEMPTS", 5]);
    for (const copy of await Promise.all(work)) expect(copy).not.toBeNull();
    expect(copies.load).toEqual({ running: 0, waiting: 0 });
  });

  it("SEC10: PDFs in work or waiting never hold all the upload places of a route: a photo finds one", () => {
    const pdfs = limits.atOnce + limits.waiting;
    expect(pdfs).toBeLessThan(PROVISIONAL.claimUploadsMaxInFlight);
    expect(pdfs).toBeLessThan(PROVISIONAL.driverApplicationUploadsMaxInFlight);
    expect(pdfs).toBeLessThan(PROVISIONAL.multipartMaxInFlight);
    // Nor all those of one address.
    expect(limits.perIp).toBeLessThan(PROVISIONAL.driverApplicationUploadsMaxInFlightPerIp);
    expect(limits.perIp).toBeLessThan(PROVISIONAL.contactReadsMaxInFlightPerIp);
  });

  it("SEC10: senders that leave free their places, in work or waiting, and the others go on", async () => {
    const copies = fake();
    const leaving = Array.from({ length: 5 }, () => new AbortController());
    const left = leaving.map((c) => refusal(copies.copy(say("hang"), { ended: c.signal })));
    const stays = copies.copy(say("wait 1"));
    expect(copies.load).toEqual({ running: 2, waiting: 4 });
    leaving.slice(2).forEach((c) => c.abort());
    expect(copies.load).toEqual({ running: 2, waiting: 1 });
    leaving.slice(0, 2).forEach((c) => c.abort());
    expect(await stays).not.toBeNull();
    expect(await Promise.all(left)).toEqual(left.map(() => ["PROVIDER_UNAVAILABLE", undefined]));
    await idle(copies);
    // One that left before its turn was asked takes no place.
    await refusal(copies.copy(say("hang"), { ended: AbortSignal.abort() }));
    expect(copies.load).toEqual({ running: 0, waiting: 0 });
  });

  it("SEC10: one address holds two places, running or waiting; the others still get in", async () => {
    const copies = fake();
    const from = (ip: string, does = "wait 300") => copies.copy(say(does), { ip });
    const full = ["TOO_MANY_ATTEMPTS", 5];
    // The same subscriber: an IPv6 network of 64 bits.
    const work = [from("2001:db8:1:2::1"), from("2001:db8:1:2:ffff::9")];
    expect(await refusal(from("2001:db8:1:2::3"))).toEqual(full);
    work.push(from("2001:db8:1:3::1"), from("10.0.0.1"), from("10.0.0.1"));
    expect(copies.load).toEqual({ running: 2, waiting: 3 });
    // Two that wait count as two that run.
    expect(await refusal(from("10.0.0.1"))).toEqual(full);
    for (const copy of await Promise.all(work)) expect(copy).not.toBeNull();
    // A place comes back when the upload ends, refused or not.
    expect(await from("10.0.0.1", "refused")).toBeNull();
    expect(await Promise.all([from("10.0.0.1"), from("10.0.0.1")])).not.toContain(null);
  });

  it("SEC10: an address gets its places back when its senders leave, in work or waiting", async () => {
    const copies = fake();
    const others = [copies.copy(say("wait 300"), { ip: "10.0.0.2" })];
    const leaving = [new AbortController(), new AbortController()];
    const left = leaving.map((c) =>
      refusal(copies.copy(say("hang"), { ip: "10.0.0.1", ended: c.signal })),
    );
    expect(copies.load).toEqual({ running: 2, waiting: 1 });
    leaving.forEach((c) => c.abort());
    await Promise.all(left);
    const again = [1, 2].map(() => copies.copy(say("wait 1"), { ip: "10.0.0.1" }));
    expect(await Promise.all([...again, ...others])).not.toContain(null);
    // A line that is full takes no place of the address.
    const short = fake({ atOnce: 1, waiting: 1 });
    const two = (ip: string) => [1, 2].map(() => short.copy(say("wait 100"), { ip }));
    const first = two("10.0.0.2");
    for (const one of two("10.0.0.1")) expect(await refusal(one)).toEqual(["TOO_MANY_ATTEMPTS", 5]);
    await Promise.all(first);
    expect(await Promise.all(two("10.0.0.1"))).not.toContain(null);
  });

  it("SEC10: the loop of the API keeps turning during the slowest copies", async () => {
    const parts = Array.from({ length: 160_000 }, (_, i) => `${i + 20} 0 obj 1 endobj\n`).join("");
    const objects = Buffer.concat([
      pdfOf().subarray(0, -6),
      Buffer.from(`\n${parts}`.slice(0, 4_000_000)),
    ]);
    const copies = new PdfCopies();
    let [longest, turns, last] = [0, 0, performance.now()];
    const timer = setInterval(() => {
      const now = performance.now();
      [longest, turns, last] = [Math.max(longest, now - last), turns + 1, now];
    }, 1);
    const from = performance.now();
    await Promise.all([1, 2, 3, 4].map(() => copies.copy(objects)));
    clearInterval(timer);
    if (process.env.PDF_TIMES)
      console.info(`held ${Math.round(longest)} ms of ${Math.round(performance.now() - from)}`);
    // Many times what it takes, for a busy machine.
    expect(longest).toBeLessThan(250);
    expect(turns).toBeGreaterThan(20);
  }, 60_000);
});
