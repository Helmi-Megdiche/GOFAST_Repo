/**
 * FIN-03: the TEIF file (Tunisian Electronic Invoice Format, XML) of one invoice or credit note, as sent to TTN (El Fatoora).
 *
 * PROVISIONAL (INV8): the element names, codes and version below come from public descriptions of TEIF; they are confirmed or corrected
 * when TTN's specification is received. The shape (header, body, partners, lines, amounts) will not change.
 *
 * Pure: no clock, no I/O. Amounts are integer millimes written in dinars with 3 decimals by integer math (never floats). VAT and stamp are
 * COPIED from the invoice: when null the element is left out, never computed (reponses-gofast.md:30).
 */
export type TeifInput = {
  number: string;
  /** ISO UTC instant of the issue. */
  issuedAt: string;
  netMillimes: number;
  vatMillimes: number | null;
  stampMillimes: number | null;
  totalMillimes: number;
  buyer: { name: string; address: string | null; taxNumber: string | null };
  lines: {
    trackingNumber: string;
    kind: "freight" | "returnFee" | "cancelFee" | "travelFee" | "retryFee";
    parcelIndex: number | null;
    service: string;
    netMillimes: number;
    vatRate: number | null;
  }[];
};

/** A credit note stores one total, tax included: there is nothing else to write. */
export type CreditNoteTeifInput = {
  number: string;
  /** ISO UTC instant of the issue. */
  issuedAt: string;
  totalMillimes: number;
  /** The invoice it corrects. */
  invoiceNumber: string;
  buyer: TeifInput["buyer"];
};

/** 48500 -> "48.500". Integer math only. */
export function dinars(millimes: number): string {
  if (!Number.isSafeInteger(millimes) || millimes < 0)
    throw new Error("amount must be a non-negative integer of millimes");
  return `${Math.floor(millimes / 1000)}.${String(millimes % 1000).padStart(3, "0")}`;
}

export function escapeXml(text: string): string {
  return (
    text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;")
      // characters XML 1.0 cannot carry
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
  );
}

/** ddMMyy, the day in Africa/Tunis (R-time rule: stored in UTC, shown in Tunis). */
export function tunisDate(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Tunis",
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("day")}${get("month")}${get("year")}`;
}

const moa = (code: string, millimes: number) =>
  `<Moa amountTypeCode="${code}"><Amount currencyIdentifier="TND">${dinars(millimes)}</Amount></Moa>`;

export function buildTeif(input: TeifInput, seller: { taxId: string }): string {
  const e = escapeXml;
  // The order of the lines: the order's own, then the travel fees (R505) and the new attempts (R504), then the return fees (stable within
  // each).
  const rank = (kind: string) =>
    kind === "returnFee" ? 2 : kind === "travelFee" || kind === "retryFee" ? 1 : 0;
  const lines = [...input.lines]
    .sort((a, b) => rank(a.kind) - rank(b.kind))
    .map((l, i) => {
      const item = e(
        l.parcelIndex === null
          ? `${l.trackingNumber} ${l.kind}`
          : `${l.trackingNumber} ${l.kind} ${l.parcelIndex}`,
      );
      return (
        `<Lin><LinNumber>${i + 1}</LinNumber><ItemIdentifier>${item}</ItemIdentifier>` +
        `<ItemDescription>${e(l.service)}</ItemDescription>` +
        `<LinMoa>${moa("I-171", l.netMillimes)}</LinMoa>` +
        (l.vatRate === null ? "" : `<LinTax><TaxRate>${l.vatRate}</TaxRate></LinTax>`) +
        `</Lin>`
      );
    })
    .join("");
  return teif(
    { ...input, type: "I-11" },
    seller,
    lines,
    // PROVISIONAL (INV8): I-182 for the stamp is a guess; VAT and stamp are left out when the invoice has none.
    moa("I-176", input.netMillimes) +
      (input.vatMillimes === null ? "" : moa("I-181", input.vatMillimes)) +
      (input.stampMillimes === null ? "" : moa("I-182", input.stampMillimes)) +
      moa("I-180", input.totalMillimes),
  );
}

/**
 * PROVISIONAL (RA10): the document type I-12 comes from public descriptions of TEIF, not from TTN's specification, and the element that
 * references the corrected invoice is to be confirmed with it: here the one line's item carries the invoice number. No net, VAT or stamp
 * amount: the credit note stores only its total, and nothing is computed (reponses-gofast.md:30).
 */
export function buildCreditNoteTeif(input: CreditNoteTeifInput, seller: { taxId: string }): string {
  return teif(
    { ...input, type: "I-12" },
    seller,
    `<Lin><LinNumber>1</LinNumber><ItemIdentifier>${escapeXml(input.invoiceNumber)}</ItemIdentifier></Lin>`,
    moa("I-180", input.totalMillimes),
  );
}

/** The header, the partners and the frame that both documents share. */
function teif(
  doc: { number: string; type: string; issuedAt: string; buyer: TeifInput["buyer"] },
  seller: { taxId: string },
  lines: string,
  amounts: string,
): string {
  const e = escapeXml;
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<TEIF version="1.8.8" controlingAgency="TTN">` +
    `<InvoiceHeader>` +
    `<MessageSenderIdentifier type="I-01">${e(seller.taxId)}</MessageSenderIdentifier>` +
    `<MessageRecieverIdentifier type="I-01">${e(doc.buyer.taxNumber ?? "")}</MessageRecieverIdentifier>` +
    `</InvoiceHeader>` +
    `<InvoiceBody>` +
    `<Bgm><DocumentIdentifier>${e(doc.number)}</DocumentIdentifier><DocumentType code="${doc.type}"/></Bgm>` +
    `<Dtm><DateText format="ddMMyy" functionCode="I-31">${tunisDate(doc.issuedAt)}</DateText></Dtm>` +
    `<PartnerSection>` +
    `<PartnerDetails functionCode="I-62"><Nad><PartyIdentifier type="I-01">${e(seller.taxId)}</PartyIdentifier></Nad></PartnerDetails>` +
    `<PartnerDetails functionCode="I-64"><Nad>` +
    // PROVISIONAL (WA2): the buyer's tax number as the seller's; left out for a private customer, who has none.
    (doc.buyer.taxNumber === null
      ? ""
      : `<PartyIdentifier type="I-01">${e(doc.buyer.taxNumber)}</PartyIdentifier>`) +
    `<PartyName>${e(doc.buyer.name)}</PartyName>` +
    (doc.buyer.address === null ? "" : `<PartyAddress>${e(doc.buyer.address)}</PartyAddress>`) +
    `</Nad></PartnerDetails>` +
    `</PartnerSection>` +
    `<LinSection>${lines}</LinSection>` +
    `<InvoiceMoa>${amounts}</InvoiceMoa>` +
    `</InvoiceBody></TEIF>`
  );
}
