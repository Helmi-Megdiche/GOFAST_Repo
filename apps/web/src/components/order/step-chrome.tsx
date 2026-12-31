"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Card, Icon } from "@fastgo/ui";

export type PickedContact = { name: string; phone: string };

/** Set by the Android app around the order steps; the website has none. */
export type AppChrome = { pickContact: (() => Promise<PickedContact | null>) | null };

const Chrome = createContext<AppChrome | null>(null);
export const OrderChromeProvider = Chrome.Provider;
export const useAppChrome = () => useContext(Chrome);

/** The step's price, drawn in the bar of StepActions: always in the app, on a phone on the website (O2). */
const BarPrice = createContext<ReactNode>(null);
const InBar = createContext(false);
/** True for a price drawn in the website's bar. */
export const useInBar = () => useContext(InBar);

/** A step's form. In the app, and on a phone on the website, it fills the screen: the bar is at the bottom. */
export const formClass = (app: AppChrome | null) =>
  app ? "flex flex-1 flex-col gap-4" : "flex flex-col gap-4 max-md:flex-1";

export function StepBody({
  heading,
  price,
  children,
}: {
  heading: ReactNode;
  price: ReactNode;
  children: ReactNode;
}) {
  // The app's header holds the h1.
  if (useAppChrome())
    return (
      <div className="flex flex-1 flex-col gap-4">
        <BarPrice.Provider value={price}>{children}</BarPrice.Provider>
      </div>
    );
  return (
    <div className="step-page grid items-start gap-6 max-md:items-stretch md:grid-cols-[minmax(0,1fr)_320px]">
      <div className="flex min-w-0 flex-col gap-4">
        {heading}
        <BarPrice.Provider value={price}>{children}</BarPrice.Provider>
      </div>
      <div className="max-md:hidden md:sticky md:top-4">{price}</div>
    </div>
  );
}

/** The card around a step's fields; the app's screens have no frame. */
export function StepCard({ children }: { children: ReactNode }) {
  return useAppChrome() ? (
    <div className="flex flex-col gap-4">{children}</div>
  ) : (
    <Card className="flex flex-col gap-4">{children}</Card>
  );
}

/** "Retour" and the main button. On a phone the button and the price are in a bottom bar, and "Retour" is above it. */
export function StepActions({
  back,
  start,
  onNext,
  disabled,
  busyText,
  id,
  children,
  above,
}: {
  /** While set, the button says it instead of its label, and it is announced (polite). */
  busyText?: string;
  back?: () => void;
  /** In place of "Retour". */
  start?: ReactNode;
  /** Absent: the button submits its form. */
  onNext?: () => void;
  disabled?: boolean;
  id?: string;
  children: ReactNode;
  /** App only: what stands between the price and the button. */
  above?: ReactNode;
}) {
  const c = useTranslations("cmd");
  const app = useAppChrome();
  const price = useContext(BarPrice);
  const action = onNext ? { onClick: onNext } : { type: "submit" as const };
  const busy = busyText !== undefined;
  const announced = (
    <span aria-live="polite" className="sr-only">
      {busyText}
    </span>
  );
  if (app)
    return (
      <>
        {start}
        <div
          data-app-bar=""
          className="sticky bottom-0 z-20 -mx-4 mt-auto flex flex-col gap-3 border-t border-line bg-surface px-4 pt-3 pb-[calc(1rem+var(--inset-bottom))]"
        >
          {price}
          {above}
          <Button
            {...action}
            id={id}
            size="lg"
            fullWidth
            aria-disabled={disabled || busy || undefined}
          >
            {busyText ?? children}
          </Button>
          {announced}
        </div>
      </>
    );
  return (
    <div className="flex items-center justify-between gap-3 max-md:contents">
      <div className="max-md:self-start max-md:[&>button]:bg-transparent! max-md:[&>button]:px-0!">
        {back ? (
          <Button variant="ghost" className="border-transparent text-orange-dark" onClick={back}>
            {c("back")}
          </Button>
        ) : (
          start
        )}
      </div>
      <div className="step-bar flex items-center justify-between gap-3">
        <InBar.Provider value>
          <div className="flex-none md:hidden">{price}</div>
        </InBar.Provider>
        <Button
          {...action}
          id={id}
          size="lg"
          aria-disabled={disabled || busy || undefined}
          className="ms-auto max-md:h-auto! max-md:min-h-12 max-md:min-w-0 max-md:px-4! max-md:py-2! max-md:text-sm! max-md:whitespace-normal!"
        >
          {busyText ?? children}
          <Icon name="ar" className="max-md:hidden" />
        </Button>
        {announced}
      </div>
    </div>
  );
}
