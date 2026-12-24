"use client";

import { createContext, useContext, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Button, Card, Icon } from "@fastgo/ui";

export type PickedContact = { name: string; phone: string };

/** Set by the Android app around the order steps; the website has none and looks as it always did. */
export type AppChrome = { pickContact: (() => Promise<PickedContact | null>) | null };

const Chrome = createContext<AppChrome | null>(null);
export const OrderChromeProvider = Chrome.Provider;
export const useAppChrome = () => useContext(Chrome);

/** App only: the step's price, drawn in the bar of StepActions. */
const BarPrice = createContext<ReactNode>(null);

/** A step's form. In the app it fills the screen, so the bar reaches the bottom. */
export const formClass = (app: AppChrome | null) =>
  app ? "flex flex-1 flex-col gap-4" : "flex flex-col gap-4";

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
    <div className="grid items-start gap-6 md:grid-cols-[minmax(0,1fr)_320px]">
      <div className="flex min-w-0 flex-col gap-4">
        {heading}
        {children}
      </div>
      {price}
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

/** "Retour" and the main button. In the app: price and full-width button in a bottom bar. */
export function StepActions({
  back,
  start,
  onNext,
  disabled,
  id,
  children,
  above,
}: {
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
          <Button {...action} id={id} size="lg" fullWidth aria-disabled={disabled || undefined}>
            {children}
          </Button>
        </div>
      </>
    );
  return (
    <div className="flex flex-wrap-reverse items-center justify-between gap-3">
      {back ? (
        <Button variant="ghost" className="border-transparent text-orange-dark" onClick={back}>
          {c("back")}
        </Button>
      ) : (
        start
      )}
      <Button {...action} id={id} size="lg" aria-disabled={disabled || undefined}>
        {children}
        <Icon name="ar" />
      </Button>
    </div>
  );
}
