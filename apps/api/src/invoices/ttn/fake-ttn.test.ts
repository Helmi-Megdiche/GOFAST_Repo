import { describe, expect, it } from "vitest";
import { TtnRejectedError, TtnUnavailableError } from "./client.ts";
import { FakeTtn } from "./fake-ttn.ts";

const meta = (number: string) => ({ number, sellerTaxId: "0000000AAA000" });
const xml = '<Moa amountTypeCode="I-180"><Amount currencyIdentifier="TND">48.500</Amount></Moa>';

describe("FIN-03 fake TTN", () => {
  it("FIN-03 answers a reference and a QR with the number and the total, and records the number", async () => {
    const ttn = new FakeTtn();
    const a = await ttn.submit(xml, meta("FAC-1"));
    expect(a).toEqual({ reference: "TTN-FAKE-00000001", qr: "TTN-FAKE-00000001|FAC-1|48.500" });
    expect(ttn.received).toEqual(["FAC-1"]);
    expect(await ttn.find("FAC-1")).toEqual(a);
    expect(await ttn.find("FAC-2")).toBeNull();
  });

  it("R604 down: every call is unavailable and nothing is recorded", async () => {
    const ttn = new FakeTtn();
    ttn.down = true;
    await expect(ttn.submit(xml, meta("FAC-1"))).rejects.toBeInstanceOf(TtnUnavailableError);
    await expect(ttn.find("FAC-1")).rejects.toBeInstanceOf(TtnUnavailableError);
    expect(ttn.received).toEqual([]);
  });

  it("T23 a lost answer: the invoice is recorded, the call fails, find gives it back", async () => {
    const ttn = new FakeTtn();
    ttn.loseNextAnswer = true;
    await expect(ttn.submit(xml, meta("FAC-1"))).rejects.toBeInstanceOf(TtnUnavailableError);
    expect(ttn.received).toEqual(["FAC-1"]);
    expect((await ttn.find("FAC-1"))?.reference).toBe("TTN-FAKE-00000001");
  });

  it("T23 refuses a number already received, and rejectNext refuses once", async () => {
    const ttn = new FakeTtn();
    await ttn.submit(xml, meta("FAC-1"));
    await expect(ttn.submit(xml, meta("FAC-1"))).rejects.toMatchObject({ code: "duplicate" });
    ttn.rejectNext("bad-xml");
    const err = await ttn.submit(xml, meta("FAC-2")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TtnRejectedError);
    expect((err as TtnRejectedError).code).toBe("bad-xml");
    await expect(ttn.submit(xml, meta("FAC-2"))).resolves.toMatchObject({
      reference: "TTN-FAKE-00000002",
    });
    expect(ttn.received).toEqual(["FAC-1", "FAC-2"]);
  });
});
