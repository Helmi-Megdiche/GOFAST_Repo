import { Logger } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import type { ApiError } from "../http/errors.ts";
import { FileStoreUnavailable } from "./file-store.ts";
import { SAMPLES, SCRIPT_PDF } from "./samples.ts";
import { ScanUnavailable } from "./scan.ts";
import { checkSingleFile, putOrForget, scanOrUnavailable } from "./upload.ts";

// T59 (ESP-06, FIN-05, DR31): a 503 of an upload names its cause, so that a screen says the right one.

const causeOf = async (call: Promise<unknown>) => {
  const e = (await call.then(
    () => {
      throw new Error("not refused");
    },
    (error: unknown) => error,
  )) as ApiError;
  return [e.status, e.code, e.fields];
};
const unavailable = (reason: string) => [503, "PROVIDER_UNAVAILABLE", [{ name: "file", reason }]];

describe("the steps of an upload", () => {
  it("SEC9 FE-05: a PDF with a script is 400 badType, like another type", async () => {
    const file = (bytes: Buffer) => [
      { field: "file", name: "a.pdf", size: bytes.length, bytes, sha256: "a".repeat(64) },
    ];
    expect(checkSingleFile(file(SAMPLES["application/pdf"])).type).toBe("application/pdf");
    expect(await causeOf((async () => checkSingleFile(file(SCRIPT_PDF)))())).toEqual([
      400,
      "VALIDATION_FAILED",
      [{ name: "file", reason: "badType" }],
    ]);
  });

  it("T59 ESP-06: a scanner that gives no verdict is 503 scanUnavailable", async () => {
    const scanner = { scan: () => Promise.reject(new ScanUnavailable()) };
    expect(await causeOf(scanOrUnavailable(scanner, Buffer.from("x")))).toEqual(
      unavailable("scanUnavailable"),
    );
  });

  it("T59 ESP-06: a store that is down is 503 storeUnavailable", async () => {
    const files = {
      put: () => Promise.reject(new FileStoreUnavailable()),
      delete: () => Promise.resolve(),
    };
    const call = putOrForget(files, "k", Buffer.from("x"), "image/png", new Logger("t"), "upload");
    expect(await causeOf(call)).toEqual(unavailable("storeUnavailable"));
  });
});
