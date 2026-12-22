"use client";

import { useTranslations } from "next-intl";
import type { InvoiceDraft } from "@/lib/invoice-drafts";

/** FIN-02: says which amounts an invoice would be issued without (`[TVA]`, `[TIMBRE]`); nothing when all are given. */
export function MissingAmounts({
  drafts,
}: {
  drafts: readonly Pick<InvoiceDraft, "vat_millimes" | "stamp_millimes">[];
}) {
  const t = useTranslations("backoffice.invoices.drafts");
  const vat = drafts.some((d) => d.vat_millimes === null);
  const stamp = drafts.some((d) => d.stamp_millimes === null);
  if (!vat && !stamp) return null;
  return <p>{t(vat && stamp ? "missingBoth" : vat ? "missingVat" : "missingStamp")}</p>;
}
