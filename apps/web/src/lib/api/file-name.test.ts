import { describe, expect, it } from "vitest";
import { wireName } from "./file-name";

describe("EX10: the file name as sent", () => {
  it("an apostrophe becomes the curly one, ; = double quotes and control characters an underscore", () => {
    expect(wireName("l'emballage d'ici.png")).toBe("l’emballage d’ici.png");
    expect(wireName('a;b=c"d.pdf')).toBe("a_b_c_d.pdf");
    expect(wireName("a\u0000b\tc\nd\r\u007f\u0085.png")).toBe("a_b_c_d___.png");
  });

  it("leaves Arabic, accents, spaces and other signs as they are", () => {
    for (const name of ["صورة الطرد.png", "reçu été (2) – n°3 [a] & b,c.pdf", "l’emballage.png"]) {
      expect(wireName(name)).toBe(name);
    }
  });
});
