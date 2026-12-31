import type { ATTACHMENT_TYPES } from "@fastgo/domain";

/** For the tests: the first bytes of a real file of each accepted type (GH-27). */
export const SAMPLES: Record<(typeof ATTACHMENT_TYPES)[number], Buffer> = {
  "image/jpeg": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]),
  "image/png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]),
  "image/webp": Buffer.concat([
    Buffer.from("RIFF"),
    Buffer.from([0x24, 0, 0, 0]),
    Buffer.from("WEBPVP8 "),
  ]),
  "application/pdf": Buffer.from("%PDF-1.7\n%âãÏÓ\n", "latin1"),
};

/** SEC9: a PDF that carries a script action, which no upload takes. */
export const SCRIPT_PDF = Buffer.concat([
  SAMPLES["application/pdf"],
  Buffer.from("1 0 obj\n<</Type/Catalog/OpenAction<</S/JavaScript/JS(1)>>>>\nendobj\n"),
]);
