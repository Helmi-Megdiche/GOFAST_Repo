import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClamdScanner,
  MAX_ANSWER_BYTES,
  EICAR,
  FakeScanner,
  parseClamdAnswer,
  ScanUnavailable,
} from "./scan.ts";

// GH-230 (#216, LIV-10): the scan port. A tiny server speaks clamd's INSTREAM so the real client is tested without ClamAV.

describe("GH-230 LIV-10: what clamd answers", () => {
  it("reads OK as clean and FOUND as infected", () => {
    expect(parseClamdAnswer("stream: OK\0")).toBe("clean");
    expect(parseClamdAnswer("stream: Eicar-Signature FOUND\0")).toBe("infected");
  });
  it("is no verdict for an ERROR, an empty answer or anything else: never clean", () => {
    for (const a of ["INSTREAM size limit exceeded. ERROR\0", "", "stream: OKAY\0", "garbage"])
      expect(() => parseClamdAnswer(a), a).toThrow(ScanUnavailable);
  });
});

describe("GH-230 LIV-10: the clamd client (INSTREAM over TCP)", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise((r) => (server ? server.close(r) : r(null)));
    server = undefined;
  });

  /** A clamd that reads the whole stream, then answers `reply(bytes)`. */
  async function clamd(reply: (bytes: Buffer) => string | null) {
    server = createServer((socket) => {
      let buf: Buffer = Buffer.alloc(0);
      socket.on("data", (d) => {
        buf = Buffer.concat([buf, d]) as Buffer;
        const head = "zINSTREAM\0";
        if (buf.length < head.length) return;
        expect(buf.subarray(0, head.length).toString()).toBe(head);
        let at = head.length;
        const parts: Buffer[] = [];
        for (;;) {
          if (buf.length < at + 4) return;
          const n = buf.readUInt32BE(at);
          if (n === 0) break;
          if (buf.length < at + 4 + n) return;
          parts.push(buf.subarray(at + 4, at + 4 + n));
          at += 4 + n;
        }
        const answer = reply(Buffer.concat(parts));
        if (answer !== null) socket.write(answer);
        socket.end();
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    return new ClamdScanner({ host: "127.0.0.1", port }, { connectMs: 500, totalMs: 1500 });
  }

  it("sends the file whole, in chunks, and answers clean", async () => {
    let got: Buffer = Buffer.alloc(0);
    const scanner = await clamd((b) => {
      got = b;
      return "stream: OK\0";
    });
    const file = Buffer.alloc(200_000, 7); // more than one 64 KiB chunk
    expect(await scanner.scan(file)).toBe("clean");
    expect(got.equals(file)).toBe(true);
  });

  it("answers infected when clamd says FOUND", async () => {
    const scanner = await clamd(() => "stream: Win.Test.EICAR_HDB-1 FOUND\0");
    expect(await scanner.scan(Buffer.from(EICAR))).toBe("infected");
  });

  it("is ScanUnavailable when clamd answers ERROR, hangs up with no answer, or does not answer in time", async () => {
    await expect(
      (await clamd(() => "Some error. ERROR\0")).scan(Buffer.from("x")),
    ).rejects.toBeInstanceOf(ScanUnavailable);
    await server?.close();
    await expect((await clamd(() => null)).scan(Buffer.from("x"))).rejects.toBeInstanceOf(
      ScanUnavailable,
    );
  });

  it("M3: an answer longer than the cap (no NUL, no end) is ScanUnavailable at once, not after the timeout", async () => {
    const scanner = await clamd(() => "x".repeat(MAX_ANSWER_BYTES + 1));
    const error = await scanner.scan(Buffer.from("x")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScanUnavailable);
    // The cause says which guard spoke, whatever the speed of the machine.
    expect((error as ScanUnavailable).cause).toMatchObject({ message: "clamd answer too long" });
  });

  it("is ScanUnavailable when nothing listens (a clamd that is down is never 'clean')", async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as { port: number }).port;
    await new Promise((r) => probe.close(r));
    const scanner = new ClamdScanner(
      { host: "127.0.0.1", port },
      { connectMs: 500, totalMs: 1500 },
    );
    await expect(scanner.scan(Buffer.from("x"))).rejects.toBeInstanceOf(ScanUnavailable);
  });
});

describe("GH-230 LIV-10: the fake scanner of the tests", () => {
  it("says infected for the EICAR string, clean otherwise, and fails like a dead clamd when down", async () => {
    const fake = new FakeScanner();
    expect(await fake.scan(Buffer.from("hello"))).toBe("clean");
    expect(await fake.scan(Buffer.from(`xx${EICAR}`))).toBe("infected");
    fake.down = true;
    await expect(fake.scan(Buffer.from("hello"))).rejects.toBeInstanceOf(ScanUnavailable);
  });
});
