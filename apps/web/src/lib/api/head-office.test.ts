import { describe, expect, it } from "vitest";
import { createApiHeadOffice } from "./head-office";
import { createApiClient } from "./client";

const office = {
  address: { fr: "Rue A", ar: "نهج أ", en: "A Street" },
  point: { lat: 36.8065, lng: 10.1815 },
};
const port = (send: () => Response) =>
  createApiHeadOffice(createApiClient({ baseUrl: "http://api.test", fetch: async () => send() }));

describe("FE-12: the head office on the API", () => {
  it("FE-12: gives the address set, or null", async () => {
    expect(await port(() => Response.json({ head_office: office })).read()).toEqual(office);
    expect(await port(() => Response.json({ head_office: null })).read()).toBeNull();
  });

  it("FE-12: a failed or cut read is null, never an error", async () => {
    expect(await port(() => new Response("{}", { status: 500 })).read()).toBeNull();
    expect(
      await port(() => {
        throw new TypeError("cut");
      }).read(),
    ).toBeNull();
  });
});
