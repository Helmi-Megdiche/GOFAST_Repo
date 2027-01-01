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

/** For the tests: a whole PDF of one page, of exactly `size` bytes when it is given (a comment fills it, which its copy does not keep). */
export function pdfOf(size?: number, more: { catalog?: string; text?: string } = {}): Buffer {
  const text = `BT /F1 12 Tf 20 20 Td (${more.text ?? "Bonjour"}) Tj ET`;
  const start = `%PDF-1.7
1 0 obj<</Type/Catalog/Pages 2 0 R${more.catalog ?? ""}>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length ${text.length}>>stream
${text}
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
%`;
  const end = "\ntrailer<</Root 1 0 R/Size 6>>\nstartxref\n0\n%%EOF\n";
  return Buffer.from(
    start + "x".repeat(Math.max(0, (size ?? 0) - start.length - end.length)) + end,
  );
}
