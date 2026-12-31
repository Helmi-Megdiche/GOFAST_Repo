import { describe, expect, it } from "vitest";
import { cleanFileName } from "./file-name.ts";

describe("ESP-06 GH-413: the stored name of a claim attachment", () => {
  it.each([
    ["facture.pdf", "application/pdf", "facture.pdf"],
    ["صورة الطرد.jpg", "image/jpeg", "صورة الطرد.jpg"],
    ["photo.JPEG", "image/jpeg", "photo.JPEG"],
    ["../../x.exe", "application/pdf", "x.exe.pdf"],
    ["C:\\temp\\a.png", "image/png", "a.png"],
    ["facture\u202Efdp.exe", "application/pdf", "facturefdp.exe.pdf"],
    ["a\r\nSet-Cookie: x.png", "image/png", "aSet-Cookie: x.png"],
    ['il a dit "non".webp', "image/webp", 'il a dit "non".webp'],
    ["lone\uD800.pdf", "application/pdf", "lone.pdf"],
    ["  ...hidden.png  ", "image/png", "hidden.png"],
    ["photo.png", "image/jpeg", "photo.png.jpg"],
    ["", "application/pdf", "document.pdf"],
    ["dir/", "image/png", "document.png"],
    ["..\u200B.", "image/webp", "document.webp"],
  ] as const)("%j as %s is %j", (sent, type, stored) => {
    expect(cleanFileName(sent, type)).toBe(stored);
  });

  it("SEC8: at most 8 combining marks in a row, as in a typed text; Arabic with tashkeel is unchanged", () => {
    const marks = (n: number) => "\u0301".repeat(n);
    expect(cleanFileName(`re${marks(20)}cu.pdf`, "application/pdf")).toBe(`re${marks(8)}cu.pdf`);
    // A character that is removed does not start a new run.
    for (const gone of ["\u0001", "\u200d", "\u202e"])
      expect(cleanFileName(`a${marks(8)}${gone}${marks(8)}.pdf`, "application/pdf")).toBe(
        `a${marks(8)}.pdf`,
      );
    expect(cleanFileName("هَٰذَا ٱللَّٰهُ.pdf", "application/pdf")).toBe("هَٰذَا ٱللَّٰهُ.pdf");
  });

  it("no name is document.<ext>", () => {
    expect(cleanFileName(undefined, "image/jpeg")).toBe("document.jpg");
  });

  it("is at most 100 code points, extension included", () => {
    const long = cleanFileName(`${"a".repeat(300)}.pdf`, "application/pdf");
    expect(long).toBe(`${"a".repeat(96)}.pdf`);
    const astral = cleanFileName("😀".repeat(300), "image/webp");
    expect([...astral]).toHaveLength(100);
    expect(astral.endsWith("😀.webp")).toBe(true);
  });
});
