import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import { uploadAttachment } from "./claim-files";
import { wireName } from "./file-name";
import { uploadPaymentProof } from "./invoices";

describe("BO-12 FIN-05: the file name as sent", () => {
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

  it("the claim files and the payment proofs are sent under it", async () => {
    const names: string[] = [];
    const client = createApiClient({
      baseUrl: "http://bo.test",
      fetch: async (request) => {
        names.push(((await request.formData()).get("file") as File).name);
        return new Response("{}", { status: 201, headers: { "content-type": "application/json" } });
      },
    });
    const file = new File(["%PDF-1.4"], "l'avis;1=2.pdf", { type: "application/pdf" });
    await uploadAttachment(client, file, "k1");
    await uploadPaymentProof(client, "p1", file, "k2");
    expect(names).toEqual(["l’avis_1_2.pdf", "l’avis_1_2.pdf"]);
  });
});
