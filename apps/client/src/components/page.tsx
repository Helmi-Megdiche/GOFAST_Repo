import type { ReactNode } from "react";
import { Fragment } from "react";
import { Outlet } from "react-router";
import { cn } from "@fastgo/ui";
import { useSession } from "@/lib/data/use-session";
import { ScreenHeader, UNDER_CLOCK } from "./screen-header";

/** Layout route: nothing of the last person's screen stays when the account changes. */
export function PerAccount() {
  const accountId = useSession()?.accountId;
  return (
    <Fragment key={accountId}>
      <Outlet />
    </Fragment>
  );
}

/** A sub-screen: the back arrow and title on the surface colour, the content below on the page colour. */
export function Page({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-xl flex-col bg-page" data-app-page="">
      <div className={cn("flex-none bg-surface pt-[var(--inset-top)]", UNDER_CLOCK)}>
        <ScreenHeader title={title} />
      </div>
      <main id="main" className={cn("flex flex-1 flex-col", className)}>
        {children}
      </main>
    </div>
  );
}

/** The padding of a screen that holds a form or cards. */
export const PADDED = "px-4 pt-4 pb-[calc(1.5rem+var(--inset-bottom))]";
