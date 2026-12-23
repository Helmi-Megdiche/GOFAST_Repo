"use client";

import { Fragment, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Card, KeyValue, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Money } from "@/components/format";
import type { InvoiceLine } from "@/lib/invoices";

function LineLabel({ line }: { line: InvoiceLine }) {
  const t = useTranslations("backoffice.invoices.detail");
  if (line.kind === "freight")
    return <>{t("lines.freight", { service: t(`services.${line.service}`) })}</>;
  if (line.kind === "returnFee")
    return line.parcel_index === null ? (
      <>{t("lines.returnFeeNoIndex")}</>
    ) : (
      <>{t("lines.returnFee", { index: line.parcel_index })}</>
    );
  if (line.kind === "cancelFee") return <>{t("lines.cancelFee")}</>;
  if (line.kind === "travelFee") return <>{t("lines.travelFee")}</>;
  if (line.kind === "retryFee") return <>{t("lines.retryFee")}</>;
  // A kind the screen does not know yet: never the freight or the cancellation label.
  return <>{t("lines.other")}</>;
}

/**
 * The lines and totals of an invoice (A20) or of a monthly draft (FIN-02), as the API gives them: VAT and stamp are `[TVA]` and `[TIMBRE]`
 * while null, nothing is computed here. A draft has no `due`: nothing is owed before it is issued.
 */
export function LinesCard({
  lines,
  net,
  vat,
  stamp,
  total,
  due,
}: {
  lines: readonly InvoiceLine[];
  net: number;
  vat: number | null;
  stamp: number | null;
  total: number;
  due?: number;
}) {
  const t = useTranslations("backoffice.invoices.detail");
  const totals = [
    { term: t("totals.net"), value: <Money millimes={net} /> },
    {
      term: t("totals.vat"),
      value: vat === null ? <span>{t("placeholders.vat")}</span> : <Money millimes={vat} />,
    },
    {
      term: t("totals.stamp"),
      value: stamp === null ? <span>{t("placeholders.stamp")}</span> : <Money millimes={stamp} />,
    },
    { term: <b className="text-ink">{t("totals.total")}</b>, value: <Money millimes={total} /> },
    ...(due === undefined
      ? []
      : [{ term: <b className="text-ink">{t("totals.due")}</b>, value: <Money millimes={due} /> }]),
  ];
  return (
    <Card flush className="flex min-w-0 flex-col">
      <h2 className="px-5 pt-5 pb-3 text-h4">{t("linesTitle")}</h2>
      <Table label={t("linesCaption")} caption={t("linesCaption")} stacked>
        <THead>
          <Tr>
            <Th>{t("columns.label")}</Th>
            <Th>{t("columns.tracking")}</Th>
            <Th alignEnd>{t("columns.net")}</Th>
          </Tr>
        </THead>
        <TBody>
          {lines.map((line, index) => {
            // CMD-10: `net_millimes` is after the promo code. A discounted line shows the transport before it, then the discount.
            const discount = line.discount_millimes ?? 0;
            const row = (label: ReactNode, amount: number, key: string) => (
              <Tr key={key}>
                <Td label={t("columns.label")}>{label}</Td>
                <Td label={t("columns.tracking")}>
                  <Ltr mono>{line.tracking_number}</Ltr>
                </Td>
                <Td alignEnd label={t("columns.net")}>
                  <Money millimes={amount} />
                </Td>
              </Tr>
            );
            return (
              <Fragment key={index}>
                {row(<LineLabel line={line} />, line.net_millimes + discount, "line")}
                {discount > 0 ? row(t("lines.discount"), -discount, "discount") : null}
              </Fragment>
            );
          })}
        </TBody>
      </Table>
      <div className="border-t border-line p-5">
        <KeyValue items={totals} className="ms-auto max-w-sm" />
      </div>
    </Card>
  );
}
