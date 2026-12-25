import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Card, Icon, KeyValue, Ltr } from "@fastgo/ui";
import { DateTime, Money } from "@/components/money";
import type { OrderDetail } from "@/lib/data/account-orders";
import type { CashReceipt } from "@/lib/data/cash-receipts";

/**
 * LIV-08 "reçu au client": the cash given to the driver. `recipient` speaks to the holder of the
 * link, who only ever gets their own payments; `sender` names who paid.
 */
export function CashReceiptCard({
  receipts,
  audience,
  code,
  note,
}: {
  receipts: CashReceipt[];
  audience: "sender" | "recipient";
  /** The order number, where the page does not already show it next to the card. */
  code?: string;
  note?: ReactNode;
}) {
  const t = useTranslations("cashReceipt");
  if (receipts.length === 0) return null;
  return (
    <Card
      as="section"
      aria-labelledby="receipt-title"
      data-testid="cash-receipt"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h2 id="receipt-title" className="text-h4">
          {t("title")}
        </h2>
        {code ? (
          <Ltr mono className="text-sm text-muted">
            {code}
          </Ltr>
        ) : null}
      </div>
      <ul className="flex flex-col gap-3">
        {receipts.map((receipt) => (
          <li
            key={`${receipt.paidBy}-${receipt.paidAtUtc}`}
            className="flex flex-col gap-1 border-line not-first:border-t not-first:pt-3"
          >
            <p className="flex items-center gap-2 text-sm">
              <Icon name="ok" size="sm" className="shrink-0 text-success" />
              {audience === "recipient"
                ? t("youPaid")
                : t(receipt.paidBy === "sender" ? "atPickup" : "atDelivery")}
            </p>
            <p className="font-display text-[32px] leading-tight font-bold">
              <Money millimes={receipt.amountMillimes} />
            </p>
            <p className="text-sm text-muted">
              <DateTime value={receipt.paidAtUtc} />
            </p>
            {receipt.freightMillimes > 0 && receipt.codMillimes > 0 ? (
              <KeyValue
                className="mt-2"
                items={[
                  { term: t("freight"), value: <Money millimes={receipt.freightMillimes} /> },
                  { term: t("cod"), value: <Money millimes={receipt.codMillimes} /> },
                ]}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {note ? <p className="border-t border-line pt-3 text-sm text-muted">{note}</p> : null}
    </Card>
  );
}

/** The sender's card on an order. A failed read is only said when the order can have cash. */
export function SenderCashReceipt({
  order,
  onRetry,
}: {
  order: Pick<OrderDetail, "cashReceipts" | "paymentMode" | "codTotalMillimes">;
  onRetry: () => void;
}) {
  const t = useTranslations("cashReceipt");
  const retry = useTranslations("orders.detail.error");
  if (order.cashReceipts)
    return <CashReceiptCard audience="sender" receipts={order.cashReceipts} />;
  if (order.paymentMode === "account" && order.codTotalMillimes === 0) return null;
  return (
    <Card as="section" aria-labelledby="receipt-title" className="flex flex-col items-start gap-2">
      <h2 id="receipt-title" className="text-h4">
        {t("title")}
      </h2>
      <p className="text-sm text-muted">{t("failed")}</p>
      <Button size="sm" variant="secondary" onClick={onRetry}>
        {retry("retry")}
      </Button>
    </Card>
  );
}
