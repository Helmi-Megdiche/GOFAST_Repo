import { describe, expect, it } from "vitest";
import { fileOf } from "../contact/multipart-form.ts";
import { SAMPLES, SCRIPT_PDF } from "../files/samples.ts";
import type { ApiError } from "../http/errors.ts";
import type { Upload } from "../http/multipart.ts";
import { PaymentProofsService } from "./proofs.service.ts";

// INV5 (FIN-05, DR26) RV-22: what the file alone decides is answered before any database call, scan or store.

const upload = (bytes: Buffer): Upload => ({
  field: "file",
  bytes,
  size: bytes.length,
  sha256: "x",
});
const refused = (uploads: Upload[]): ApiError => {
  try {
    PaymentProofsService.checkFile(uploads);
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("not refused");
};

describe("PaymentProofsService.checkFile", () => {
  it("FIN-05: a pdf, a jpeg and a png are taken, their type read from the first bytes", () => {
    for (const type of ["application/pdf", "image/jpeg", "image/png"] as const)
      expect(PaymentProofsService.checkFile([upload(fileOf(SAMPLES[type], 100))]).type).toBe(type);
  });

  it("FIN-05: a webp, a text, a file that only claims to be a pdf and a pdf with a script (SEC9) are 400 invalidType", () => {
    for (const bytes of [
      SAMPLES["image/webp"],
      Buffer.from("hello"),
      Buffer.from("x%PDF-1.7"),
      SCRIPT_PDF,
    ]) {
      const e = refused([upload(bytes)]);
      expect(e.code).toBe("VALIDATION_FAILED");
      expect(e.fields).toEqual([{ name: "file", reason: "invalidType" }]);
    }
  });

  it("FIN-05: over 5 MB is 400 tooLarge, no file is 400 required, two files are 400 tooMany", () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 1);
    expect(refused([upload(big)]).fields).toEqual([{ name: "file", reason: "tooLarge" }]);
    expect(refused([]).fields).toEqual([{ name: "file", reason: "required" }]);
    expect(
      refused([upload(SAMPLES["application/pdf"]), upload(SAMPLES["image/png"])]).fields,
    ).toEqual([{ name: "file", reason: "tooMany" }]);
  });
});
