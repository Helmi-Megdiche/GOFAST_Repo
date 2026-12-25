import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import { messages } from "@fastgo/i18n";
import type { CashReceipt } from "@/lib/data/cash-receipts";
import { CashReceiptCard, SenderCashReceipt } from "./cash-receipt";

const COD: CashReceipt = {
  paidBy: "recipient",
  amountMillimes: 42_000,
  freightMillimes: 12_000,
  codMillimes: 30_000,
  paidAtUtc: "2026-11-04T10:00:00Z",
};
const PICKUP: CashReceipt = {
  paidBy: "sender",
  amountMillimes: 12_000,
  freightMillimes: 12_000,
  codMillimes: 0,
  paidAtUtc: "2026-11-04T08:00:00Z",
};
const t = messages.fr.cashReceipt;

const render = (element: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="fr" messages={messages.fr} timeZone="Africa/Tunis">
      {element}
    </NextIntlClientProvider>,
  ).replaceAll("&#x27;", "'");

const order = (
  cashReceipts: CashReceipt[] | null,
  paymentMode: "cashPickup" | "account" = "cashPickup",
  codTotalMillimes = 0,
) => ({ cashReceipts, paymentMode, codTotalMillimes });
const sender = (value: ReturnType<typeof order>) =>
  render(<SenderCashReceipt order={value} onRetry={() => {}} />);

describe("LIV-08 cash receipt", () => {
  it("gives the recipient the amount, the Tunis time, both parts and the order number", () => {
    const html = render(
      <CashReceiptCard audience="recipient" receipts={[COD]} code="FG-TEST-0001" />,
    );
    expect(html).toContain(t.title);
    expect(html).toContain(t.youPaid);
    expect(html).toContain("42,000");
    expect(html).toMatch(/11\s?h\s?00/);
    expect(html).toContain(t.freight);
    expect(html).toContain("12,000");
    expect(html).toContain(t.cod);
    expect(html).toContain("30,000");
    expect(html).toContain("FG-TEST-0001");
  });

  it("shows no breakdown when one part is 0", () => {
    const html = sender(order([PICKUP]));
    expect(html).toContain(t.atPickup);
    expect(html).not.toContain(t.cod);
    expect(html).not.toContain(t.youPaid);
  });

  it("tells the sender who paid at the delivery", () => {
    expect(sender(order([COD]))).toContain(t.atDelivery);
  });

  it("shows nothing without a receipt", () => {
    expect(sender(order([]))).toBe("");
    expect(render(<CashReceiptCard audience="recipient" receipts={[]} />)).toBe("");
  });

  it("says a failed read only when the order can have cash", () => {
    expect(sender(order(null))).toContain(t.failed);
    expect(sender(order(null, "account", 5_000))).toContain(t.failed);
    expect(sender(order(null, "account"))).toBe("");
  });
});
