import { REFUSED } from "./pdf-exit.ts";
import { rebuildPdf } from "./pdf-rebuild.ts";

/**
 * SEC10: the program that rebuilds one PDF, started by `PdfCopies` for each file: the file received on its input, the copy on its output.
 * It ends with 0 only when the copy is whole, and with `REFUSED` for a file it cannot rebuild; Node ends with other numbers when the program
 * itself does not work. It is told nothing else than its two limits: `<pages> <bytes of one inflated part>`.
 */
const [maxPages, maxPartBytes] = process.argv.slice(2).map(Number) as [number, number];

// The heap limit of Node does not count the bytes of these arrays.
globalThis.Uint8Array = new Proxy(Uint8Array, {
  construct(target, args: unknown[], self) {
    if (typeof args[0] === "number" && args[0] > maxPartBytes)
      throw new RangeError("a part of the file is too large");
    return Reflect.construct(target, args, self) as Uint8Array;
  },
});
// The library writes there what it leaves out; the output is the copy only.
for (const name of ["log", "info", "warn", "error"] as const) console[name] = () => undefined;

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
let copy: Uint8Array | null = null;
try {
  copy = await rebuildPdf(Buffer.concat(chunks), maxPages);
} catch {
  // Whatever the library says of a file: damaged, encrypted, past a limit.
  process.exitCode = REFUSED;
}
if (copy) process.stdout.write(copy);
