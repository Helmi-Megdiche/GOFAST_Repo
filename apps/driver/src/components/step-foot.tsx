import type { ReactNode } from "react";
import { Link } from "react-router";
import { Card } from "@fastgo/ui";
import { BigAmount } from "@/components/big-amount";

/**
 * DR1: the action of a step, always at the bottom of the screen where the thumb is. What stops the action (a refusal) goes in it too,
 * above the button, so it is read without scrolling. It sticks at the end of a `StepBody`, and only on a screen tall enough: with the
 * keyboard open or the phone on its side it stays at the end of the page. The height is in rem, so a large text counts.
 */
export function StepFoot({ children }: { children: ReactNode }) {
  return (
    <div
      data-step-foot
      className="bottom-0 z-20 -mx-4 mt-auto flex flex-col empty:hidden gap-2 border-t border-line bg-surface px-4 pt-3 pb-[calc(0.75rem+var(--inset-bottom))] [@media(min-height:30rem)]:sticky"
    >
      {children}
    </div>
  );
}

/** Classes of the block that holds a step and its `StepFoot` (a form or a div). */
export const STEP_BODY = "flex flex-1 flex-col gap-5 px-4 pt-4";

/** The way out of a step ("Livraison impossible"), as text under its action: never mistaken for it, still 48 px high. */
export function FootLink({
  to,
  danger,
  children,
}: {
  to: string;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <Link
      to={to}
      className={`flex min-h-12 items-center justify-center rounded-lg px-4 text-center font-semibold ${
        danger ? "text-danger" : "text-orange-dark"
      }`}
    >
      {children}
    </Link>
  );
}

/** LIV-08: the cash of the stop, the one amount to read before ringing. */
export function CashTile({ label, millimes }: { label: string; millimes: number }) {
  return (
    <Card tone="orange" className="flex items-center gap-3 px-4! py-3!">
      <span className="flex-none basis-24 text-sm">{label}</span>
      <BigAmount
        millimes={millimes}
        className="flex-1 text-end font-display text-2xl font-bold"
        testId="cash-tile"
      />
    </Card>
  );
}
