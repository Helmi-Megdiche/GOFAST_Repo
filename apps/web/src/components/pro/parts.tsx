"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { DateTime, Money } from "@/components/money";
import { leaveForSignInOnce } from "@/lib/api/unauthorized";
import { dayInstant } from "@/lib/data/merchant-math";
import type { MerchantDashboard } from "@/lib/data/merchant-money";

/** A YYYY-MM-DD of the API as a date (or a YYYY-MM as a month), never shifted by a day. */
export function Day({ value, month }: { value: string; month?: boolean }) {
  return <DateTime value={dayInstant(value)} style={month ? "month" : "date"} />;
}

/** `t.rich` helpers: `<amount></amount>` and `<date></date>` in a message. */
export function amountTag(millimes: number) {
  return function amount() {
    return <Money millimes={millimes} />;
  };
}
export function dayTag(value: string) {
  return function date() {
    return <Day value={value} />;
  };
}

/** When the COD to come arrives: what is already in a transfer has no date, only the rest waits for the Tuesday. */
export function CodDue({ cod }: { cod: NonNullable<MerchantDashboard["cod"]> }) {
  const t = useTranslations("merchantCod");
  const values = {
    date: dayTag(cod.next_payout_on),
    amount: amountTag(cod.to_transfer_millimes),
  };
  if (cod.to_transfer_millimes === 0) return t.rich("due.planned", values);
  return cod.to_prepare_millimes === 0 ? t("due.moving") : t.rich("due.both", values);
}

/** A 401 in an action: sign in again and come back to this page. */
export function signInAgain(locale: string) {
  leaveForSignInOnce(locale, window.location.pathname);
}

/** One reason of the returns: its label, a figure at the end of the line and a bar of `percent`. */
export function ShareBar({
  label,
  value,
  percent,
}: {
  label: ReactNode;
  value: ReactNode;
  percent: number;
}) {
  return (
    <li className="flex flex-col gap-1">
      <span className="flex justify-between gap-3 text-sm">
        <span>{label}</span>
        <span className="shrink-0 font-semibold whitespace-nowrap">{value}</span>
      </span>
      <span aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-fill">
        <span className="block h-full rounded-full bg-bar" style={{ width: `${percent}%` }} />
      </span>
    </li>
  );
}
