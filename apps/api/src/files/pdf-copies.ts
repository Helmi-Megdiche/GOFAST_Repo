import { type ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Logger } from "@nestjs/common";
import { ipKey } from "../auth/ip.ts";
import { ApiError } from "../http/errors.ts";
import { PROVISIONAL } from "../provisional.ts";
import { REFUSED } from "./pdf-exit.ts";

/** `PROVISIONAL.pdfCopy`. */
export type PdfCopyLimits = {
  maxPages: number;
  maxBytes: number;
  timeoutMs: number;
  heapMb: number;
  partBytes: number;
  atOnce: number;
  waiting: number;
  perIp: number;
  retryAfterSeconds: number;
};

/** In the built API the program stands beside the bundle that starts it; the tests run it from its source, which reads its packages. */
const fromSource = import.meta.url.endsWith(".ts");
const PROGRAM = fileURLToPath(
  new URL(fromSource ? "./pdf-rebuild-child.ts" : "./pdf-rebuild-child.js", import.meta.url),
);
const READS = fileURLToPath(new URL(fromSource ? "../../../../" : "./", import.meta.url));

/** The arguments of Node for the program: a heap limit, and no file but its own code, no other process, no thread. */
export const childArguments = (limits: PdfCopyLimits, program = PROGRAM): string[] => [
  `--max-old-space-size=${limits.heapMb}`,
  "--max-semi-space-size=8",
  "--permission",
  `--allow-fs-read=${READS}`,
  program,
  String(limits.maxPages),
  String(limits.partBytes),
];

const HEAD = Buffer.from("%PDF-");
/** A whole PDF of the program: its start and its last line. */
const isWhole = (copy: Buffer) =>
  copy.subarray(0, HEAD.length).equals(HEAD) && copy.subarray(-8).includes("%%EOF");

/** Who sent the file. `ended`: nobody waits for the answer any more. */
export type PdfSender = { ip?: string; ended?: AbortSignal };

type Turn = { start: () => void };

/**
 * SEC10 (FE-05, ESP-06, FE-06), PROVISIONAL: makes the copy of a PDF that is stored in its place (`pdf-rebuild.ts`). Each file is read by a
 * process of its own, with an empty environment, a limit on its memory and one on its time: whatever a file does there, the API gets a
 * copy, none, or 503 when the program itself does not work. A few run at once, a few wait, and one address holds only some of these places; past that the answer is 429, to send again
 * later.
 */
export class PdfCopies {
  private readonly log = new Logger("PdfCopies");
  private readonly limits: PdfCopyLimits;
  private readonly program: string | undefined;
  private readonly running = new Set<ChildProcess>();
  private readonly line: Turn[] = [];
  private busy = 0;
  /** The places each address holds, running or waiting; an entry at 0 is removed. */
  private readonly held = new Map<string, number>();

  /** `program`: the tests start their own. */
  constructor(limits: PdfCopyLimits = PROVISIONAL.pdfCopy, program?: string) {
    this.limits = limits;
    this.program = program;
    // The API ends its children with it. Killed itself, it cannot: its container ends them.
    process.once("exit", () => this.running.forEach((child) => child.kill("SIGKILL")));
  }

  /** What is in work and what waits. */
  get load(): { running: number; waiting: number } {
    return { running: this.busy, waiting: this.line.length };
  }

  /** The copy, or null when the file is refused. The work stops when the request of the sender has ended. */
  async copy(bytes: Buffer, { ip, ended }: PdfSender = {}): Promise<Buffer | null> {
    if (ip === undefined) return this.inTurn(bytes, ended);
    const address = ipKey(ip);
    const places = this.held.get(address) ?? 0;
    if (places >= this.limits.perIp) throw this.full();
    this.held.set(address, places + 1);
    try {
      return await this.inTurn(bytes, ended);
    } finally {
      const left = this.held.get(address)! - 1;
      if (left > 0) this.held.set(address, left);
      else this.held.delete(address);
    }
  }

  private readonly full = () =>
    new ApiError("TOO_MANY_ATTEMPTS", [], this.limits.retryAfterSeconds);

  private async inTurn(bytes: Buffer, ended?: AbortSignal): Promise<Buffer | null> {
    await this.turn(ended);
    try {
      return await this.run(bytes, ended);
    } finally {
      this.busy -= 1;
      this.line.shift()?.start();
    }
  }

  private turn(ended?: AbortSignal): Promise<void> {
    if (ended?.aborted) return Promise.reject(gone());
    if (this.busy < this.limits.atOnce) {
      this.busy += 1;
      return Promise.resolve();
    }
    if (this.line.length >= this.limits.waiting) return Promise.reject(this.full());
    return new Promise((resolve, reject) => {
      const leave = () => {
        this.line.splice(this.line.indexOf(turn), 1);
        reject(gone());
      };
      const turn: Turn = {
        start: () => {
          ended?.removeEventListener("abort", leave);
          this.busy += 1;
          resolve();
        },
      };
      this.line.push(turn);
      ended?.addEventListener("abort", leave, { once: true });
    });
  }

  private run(bytes: Buffer, ended?: AbortSignal): Promise<Buffer | null> {
    if (ended?.aborted) return Promise.reject(gone());
    return new Promise((resolve, reject) => {
      /** The server's fault, not the file's. */
      const broken = (what: string) => {
        this.log.error(`the PDF program ${what}`);
        reject(new ApiError("PROVIDER_UNAVAILABLE"));
      };
      const reason = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "unknown";
      let child: ChildProcessByStdio<Writable, Readable, null>;
      try {
        child = spawn(process.execPath, childArguments(this.limits, this.program), {
          env: {},
          cwd: "/",
          shell: false,
          stdio: ["pipe", "pipe", "ignore"],
        });
      } catch (error) {
        return broken(`did not start: ${reason(error)}`);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      /** Why the child was stopped. */
      let stopped: "time" | "size" | "ended" | null = null;
      const stop = (why: "time" | "size" | "ended") => {
        stopped ??= why;
        child.kill("SIGKILL");
      };
      const leave = () => stop("ended");
      const timer = setTimeout(() => stop("time"), this.limits.timeoutMs);
      const done = () => {
        clearTimeout(timer);
        ended?.removeEventListener("abort", leave);
        this.running.delete(child);
      };
      // Before anything that may throw: an error that nobody hears ends the API.
      child.on("error", (error) => {
        done();
        broken(`did not start: ${reason(error)}`);
      });
      // Without a file descriptor left, the child has no pipe and its error follows.
      if (!(child.stdin as unknown) || !(child.stdout as unknown)) return;
      this.running.add(child);
      ended?.addEventListener("abort", leave, { once: true });

      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > this.limits.maxBytes) {
          chunks.length = 0;
          stop("size");
        } else if (!stopped) chunks.push(chunk);
      });
      // A child that ends before it has read everything: its exit says the rest.
      child.stdin.on("error", () => undefined);
      child.stdout.on("error", () => undefined);
      child.once("close", (code, signal) => {
        done();
        if (stopped === "ended") return reject(gone());
        // Node aborts at its heap limit.
        if (stopped || signal === "SIGABRT") {
          this.log.warn(`a PDF is refused: the program was stopped (${stopped ?? "memory"})`);
          return resolve(null);
        }
        if (code === REFUSED) return resolve(null);
        const copy = Buffer.concat(chunks, size);
        if (code !== 0) return broken(`ended with ${code ?? signal}`);
        if (!isWhole(copy)) return broken("gave no whole copy");
        resolve(copy);
      });
      child.stdin.end(bytes);
    });
  }
}

/** Read by nobody: the request has ended. */
const gone = () => new ApiError("PROVIDER_UNAVAILABLE");

let shared: PdfCopies | undefined;
/** The one of this process: every route shares its places. */
export const pdfCopies = (): PdfCopies => (shared ??= new PdfCopies());
