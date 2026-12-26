import { connect } from "node:net";

/**
 * GH-230 (#216): the virus scan of an uploaded file. A port, so the routes do not know ClamAV: the real one speaks clamd's INSTREAM
 * over TCP (infra/compose: the `clamav` service, port 3310, no host port), the tests use `FakeScanner`.
 */
export interface VirusScanner {
  /** `clean` or `infected`. Throws `ScanUnavailable` when no verdict could be had (the route answers 503, and stores nothing). */
  scan(bytes: Buffer): Promise<"clean" | "infected">;
}

/** Thrown when clamd cannot be reached, times out, or answers anything but a verdict: no verdict is never "clean". */
export class ScanUnavailable extends Error {
  constructor(cause?: unknown) {
    super("virus scan unavailable", { cause });
  }
}

export type ClamdConfig = { host: string; port: number };

/** The longest answer read from clamd (a verdict is a line of a few dozen bytes): more is a misbehaving peer, so no verdict. */
export const MAX_ANSWER_BYTES = 1024;

/** One chunk of the INSTREAM stream (clamd refuses a chunk over its StreamMaxLength, 25 MB by default; the files here are 5 MB at most). */
const CHUNK = 64 * 1024;

/**
 * Parses the one line clamd answers to `zINSTREAM` (ends with a NUL): `stream: OK`, `stream: <signature> FOUND` or
 * `<message> ERROR`. Anything else is no verdict.
 */
export function parseClamdAnswer(answer: string): "clean" | "infected" {
  // eslint-disable-next-line regexp/no-super-linear-move -- one answer of our own clamd, at most MAX_ANSWER_BYTES
  const line = answer.replace(/\0+$/, "").trim();
  if (/^stream: OK$/.test(line)) return "clean";
  if (/^stream: .+ FOUND$/.test(line)) return "infected";
  throw new ScanUnavailable(new Error(`clamd answered: ${line.slice(0, 200)}`));
}

/** The real scanner: one TCP connection per file. Short timeouts, so a dead clamd answers 503 quickly. */
export class ClamdScanner implements VirusScanner {
  constructor(
    private readonly config: ClamdConfig,
    private readonly timeouts: { connectMs: number; totalMs: number } = {
      connectMs: 2_000,
      totalMs: 30_000,
    },
  ) {}

  scan(bytes: Buffer): Promise<"clean" | "infected"> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const chunks: Buffer[] = [];
      const socket = connect({ host: this.config.host, port: this.config.port });
      const finish = (error: unknown, verdict?: "clean" | "infected") => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(totalTimer);
        socket.destroy();
        if (error) reject(error instanceof ScanUnavailable ? error : new ScanUnavailable(error));
        else resolve(verdict as "clean" | "infected");
      };
      const connectTimer = setTimeout(
        () => finish(new Error("clamd connect timeout")),
        this.timeouts.connectMs,
      );
      const totalTimer = setTimeout(
        () => finish(new Error("clamd scan timeout")),
        this.timeouts.totalMs,
      );
      socket.once("connect", () => {
        clearTimeout(connectTimer);
        socket.write("zINSTREAM\0");
        for (let at = 0; at < bytes.length; at += CHUNK) {
          const part = bytes.subarray(at, at + CHUNK);
          const size = Buffer.alloc(4);
          size.writeUInt32BE(part.length);
          socket.write(size);
          socket.write(part);
        }
        socket.write(Buffer.alloc(4)); // a zero-length chunk ends the stream
      });
      let received = 0;
      socket.on("data", (d: Buffer) => {
        received += d.length;
        if (received > MAX_ANSWER_BYTES) {
          finish(new Error("clamd answer too long"));
          return;
        }
        chunks.push(d);
        if (d.includes(0)) {
          try {
            finish(null, parseClamdAnswer(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            finish(error);
          }
        }
      });
      socket.once("end", () => {
        try {
          finish(null, parseClamdAnswer(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          finish(error);
        }
      });
      socket.once("error", (error) => finish(error));
    });
  }
}

/** The standard anti-virus test string (EICAR): harmless, and every scanner calls it a virus. */
export const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

/** For the tests: says `infected` for a file that holds the EICAR string, and fails like a dead clamd when `down`. */
export class FakeScanner implements VirusScanner {
  down = false;
  readonly scanned: Buffer[] = [];
  async scan(bytes: Buffer): Promise<"clean" | "infected"> {
    if (this.down) throw new ScanUnavailable();
    this.scanned.push(bytes);
    return bytes.includes(EICAR) ? "infected" : "clean";
  }
}
