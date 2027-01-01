// For the tests of `PdfCopies`: a program in the place of the real one. The text it receives says what it does.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";

const PDF = "%PDF-1.7\ncopy\n%%EOF\n";
let text = "";
for await (const chunk of process.stdin) text += chunk;
const [what, value] = text.replace("%PDF- ", "").split(" ");
const attempt = (work) => {
  try {
    work();
    return "allowed";
  } catch (error) {
    return error.code;
  }
};

if (what === "hang") for (;;);
if (what === "heap") for (const all = []; ;) all.push({ size: all.length });
if (what === "wait") setTimeout(() => process.stdout.write(PDF), Number(value));
if (what === "large") process.stdout.write(PDF.padStart(Number(value), "%PDF-"));
if (what === "text") process.stdout.write("not a document");
if (what === "half") process.stdout.write("%PDF-1.7\nhalf");
if (what === "nothing") process.exitCode = 0;
if (what === "refused") process.exitCode = 64;
if (what === "signal") process.kill(process.pid, "SIGSEGV");
if (what === "crash") throw new Error("not the file");
if (what === "code") {
  process.stdout.write(PDF);
  process.exitCode = 3;
}
if (what === "rights")
  process.stdout.write(
    `%PDF-${JSON.stringify({
      environment: Object.keys(process.env),
      folder: process.cwd(),
      file: attempt(() => readFileSync("/etc/hostname")),
      process: attempt(() => spawnSync("true")),
      thread: attempt(() => new Worker("", { eval: true })),
    })}\n%%EOF\n`,
  );
