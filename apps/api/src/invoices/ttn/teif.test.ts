import { describe, expect, it } from "vitest";
import {
  buildCreditNoteTeif,
  buildTeif,
  dinars,
  escapeXml,
  tunisDate,
  type TeifInput,
} from "./teif.ts";

const base: TeifInput = {
  number: "FAC-2027-0000001",
  issuedAt: "2027-03-10T10:00:00.000Z",
  netMillimes: 48500,
  vatMillimes: null,
  stampMillimes: null,
  totalMillimes: 48500,
  buyer: { name: "Société Test", address: "Rue Test, Tunis", taxNumber: "1234567ABC000" },
  lines: [
    {
      trackingNumber: "GF-TEST-1",
      kind: "freight",
      parcelIndex: null,
      service: "standard",
      netMillimes: 48500,
      vatRate: null,
    },
  ],
};
const seller = { taxId: "0000000AAA000" };

describe("FIN-03 TEIF: the file of an invoice", () => {
  it("FIN-03 has the header, the number, the date, the partners, the lines and the amounts", () => {
    const xml = buildTeif(base, seller);
    expect(
      xml.startsWith(
        '<?xml version="1.0" encoding="UTF-8"?><TEIF version="1.8.8" controlingAgency="TTN">',
      ),
    ).toBe(true);
    expect(xml).toContain(
      '<MessageSenderIdentifier type="I-01">0000000AAA000</MessageSenderIdentifier>',
    );
    expect(xml).toContain(
      '<MessageRecieverIdentifier type="I-01">1234567ABC000</MessageRecieverIdentifier>',
    );
    expect(xml).toContain(
      '<DocumentIdentifier>FAC-2027-0000001</DocumentIdentifier><DocumentType code="I-11"/>',
    );
    expect(xml).toContain('<DateText format="ddMMyy" functionCode="I-31">100327</DateText>');
    expect(xml).toContain('functionCode="I-62"');
    expect(xml).toContain(
      'functionCode="I-64"><Nad><PartyIdentifier type="I-01">1234567ABC000</PartyIdentifier><PartyName>Société Test</PartyName><PartyAddress>Rue Test, Tunis</PartyAddress>',
    );
    expect(xml).toContain("<ItemIdentifier>GF-TEST-1 freight</ItemIdentifier>");
    expect(xml).toContain(
      '<Moa amountTypeCode="I-176"><Amount currencyIdentifier="TND">48.500</Amount></Moa>',
    );
    expect(xml).toContain(
      '<Moa amountTypeCode="I-180"><Amount currencyIdentifier="TND">48.500</Amount></Moa>',
    );
  });

  it("FIN-03 leaves VAT and stamp out when the invoice has none, and copies them when it has (never computed)", () => {
    const none = buildTeif(base, seller);
    expect(none).not.toContain("I-181");
    expect(none).not.toContain("I-182");
    expect(none).not.toContain("<LinTax>");
    const some = buildTeif(
      {
        ...base,
        vatMillimes: 9215,
        stampMillimes: 1000,
        totalMillimes: 58715,
        lines: [{ ...base.lines[0]!, vatRate: 1900 }],
      },
      seller,
    );
    expect(some).toContain(
      '<Moa amountTypeCode="I-181"><Amount currencyIdentifier="TND">9.215</Amount></Moa>',
    );
    expect(some).toContain(
      '<Moa amountTypeCode="I-182"><Amount currencyIdentifier="TND">1.000</Amount></Moa>',
    );
    expect(some).toContain("<TaxRate>1900</TaxRate>");
  });

  it("FIN-03 escapes the text of the buyer and leaves the receiver empty without a tax number", () => {
    const xml = buildTeif(
      { ...base, buyer: { name: `A&B <"x"> 'y'`, address: null, taxNumber: null } },
      seller,
    );
    expect(xml).toContain("<PartyName>A&amp;B &lt;&quot;x&quot;&gt; &apos;y&apos;</PartyName>");
    expect(xml).not.toContain("<PartyAddress>");
    expect(xml).toContain('<MessageRecieverIdentifier type="I-01"></MessageRecieverIdentifier>');
  });

  it("FIN-03 names the parcel of a return fee and numbers the lines", () => {
    const xml = buildTeif(
      {
        ...base,
        lines: [
          base.lines[0]!,
          {
            trackingNumber: "GF-TEST-1",
            kind: "returnFee",
            parcelIndex: 2,
            service: "standard",
            netMillimes: 5,
            vatRate: null,
          },
        ],
      },
      seller,
    );
    expect(xml).toContain(
      "<LinNumber>2</LinNumber><ItemIdentifier>GF-TEST-1 returnFee 2</ItemIdentifier>",
    );
  });
});

describe("T43 R505 TEIF: the travel fee", () => {
  it("is a line of its own, never the freight", () => {
    const line = { ...base.lines[0]!, kind: "travelFee" as const, netMillimes: 5000 };
    const xml = buildTeif({ ...base, lines: [base.lines[0]!, line] }, seller);
    expect(xml).toContain(
      `<LinNumber>2</LinNumber><ItemIdentifier>${line.trackingNumber} travelFee`,
    );
  });
});

describe("T43 R504 TEIF: the fee of a new delivery attempt", () => {
  it("T43 R504: ranks with the travel fee, before the return fee", () => {
    const freight = base.lines[0]!;
    const line = (kind: "returnFee" | "retryFee") => ({ ...freight, kind, netMillimes: 3000 });
    const xml = buildTeif(
      { ...base, lines: [line("returnFee"), line("retryFee"), freight] },
      seller,
    );
    expect(xml).toContain(
      `<LinNumber>2</LinNumber><ItemIdentifier>${freight.trackingNumber} retryFee`,
    );
  });
});

describe("FIN-03 TEIF: amounts and dates", () => {
  it("dinars writes millimes with 3 decimals by integer math", () => {
    expect(dinars(48500)).toBe("48.500");
    expect(dinars(0)).toBe("0.000");
    expect(dinars(5)).toBe("0.005");
    expect(dinars(1000)).toBe("1.000");
    expect(() => dinars(1.5)).toThrow();
    expect(() => dinars(-1)).toThrow();
  });

  it("the date is the day in Africa/Tunis (UTC+1) around midnight UTC", () => {
    expect(tunisDate("2027-03-10T22:59:59.000Z")).toBe("100327");
    expect(tunisDate("2027-03-10T23:00:00.000Z")).toBe("110327");
    expect(tunisDate("2027-12-31T23:30:00.000Z")).toBe("010128");
  });

  it("escapeXml drops the characters XML cannot carry", () => {
    expect(escapeXml("a\u0000b")).toBe("ab");
  });
});

describe("FIN-04 TEIF: the file of a credit note", () => {
  const note = {
    number: "AV-2027-0000001",
    issuedAt: "2027-03-12T23:30:00.000Z",
    totalMillimes: 4000,
    invoiceNumber: "FAC-2027-0000001",
    buyer: base.buyer,
  };

  it("FIN-04 has the AV number, I-12, one line naming the invoice and the total only (nothing computed)", () => {
    const xml = buildCreditNoteTeif(note, seller);
    expect(xml).toContain(
      '<DocumentIdentifier>AV-2027-0000001</DocumentIdentifier><DocumentType code="I-12"/>',
    );
    expect(xml).toContain('functionCode="I-31">130327</DateText>');
    expect(xml).toContain(
      "<LinSection><Lin><LinNumber>1</LinNumber><ItemIdentifier>FAC-2027-0000001</ItemIdentifier></Lin></LinSection>",
    );
    expect(xml).toContain(
      '<InvoiceMoa><Moa amountTypeCode="I-180"><Amount currencyIdentifier="TND">4.000</Amount></Moa></InvoiceMoa>',
    );
    for (const code of ["I-171", "I-176", "I-181", "I-182", "<LinTax>"])
      expect(xml).not.toContain(code);
  });
});
