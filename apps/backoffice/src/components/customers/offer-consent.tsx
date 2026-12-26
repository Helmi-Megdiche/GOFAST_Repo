"use client";

import { useTranslations } from "next-intl";
import type { CustomerRecord } from "@/lib/customers";
import { DateTime } from "../format";

type Consent = CustomerRecord["contacts"][number]["offers"];

/** BO-18: whether a person agrees to offers by SMS and e-mail, and since when. Read only: the choice is theirs alone. */
export function OfferConsent({ offers }: { offers: Consent }) {
  const t = useTranslations("backoffice.client.offers");
  const { agreed, changed_at: at, source } = offers;
  const key = agreed
    ? "agreedSince"
    : source === "one_click"
      ? "refusedByOneClick"
      : source === "message_link"
        ? "refusedByLink"
        : "refusedSince";
  return (
    <span data-offers className="text-sm text-muted">
      {at
        ? t.rich(key, { date: () => <DateTime value={at} style="date" /> })
        : t(agreed ? "agreedUndated" : "never")}
    </span>
  );
}
