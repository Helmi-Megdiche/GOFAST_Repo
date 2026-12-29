import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, type LinkProps } from "react-router";
import { cn, Icon } from "@fastgo/ui";

/**
 * Where the shell shows the title of its screen: its navy top bar. Null until the bar is there, undefined with no shell around (a
 * screen alone in a unit test): the title then stays in place.
 */
export const TitleSlot = createContext<HTMLElement | null | undefined>(undefined);

/**
 * DR2: the top bar says where the driver is, with the way back, in place of the logo. Each screen of the shell gives its own; one that
 * gives none (the permissions) keeps the logo.
 */
export function TitleBar({
  back,
  end,
  focusKey,
  children,
}: {
  back?: ReactNode;
  end?: ReactNode;
  /** A step screen: when it opens and when this changes, it starts at its top and the title takes the focus, so that a screen reader says it. */
  focusKey?: string;
  children: ReactNode;
}) {
  const slot = useContext(TitleSlot);
  const bar = (
    <div data-inverse className={cn("flex w-full items-center gap-2 pe-4", back ? "ps-1" : "ps-4")}>
      {back}
      <Title focusKey={focusKey}>{children}</Title>
      {end}
    </div>
  );
  if (slot === undefined) return bar;
  return slot === null ? null : createPortal(bar, slot);
}

function Title({ focusKey, children }: { focusKey?: string; children: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusKey === undefined) return;
    ref.current?.focus();
    // The bar is always in view, so the focus moves nothing: without this, a mission opened from the end of a long list starts scrolled.
    window.scrollTo(0, 0);
  }, [focusKey]);
  return (
    <h1
      ref={ref}
      tabIndex={focusKey === undefined ? undefined : -1}
      className="min-w-0 flex-1 py-2 font-display text-lg leading-tight font-semibold break-words outline-none"
    >
      {children}
    </h1>
  );
}

/** The way back of a `TitleBar`; `label` says where it goes. */
export function BackArrow({ label, ...link }: { label: string } & Omit<LinkProps, "children">) {
  return (
    <Link
      {...link}
      aria-label={label}
      className="inline-flex size-12 flex-none items-center justify-center rounded-full aria-disabled:opacity-50"
    >
      <Icon name="al" />
    </Link>
  );
}

/** The short text at the end of a `TitleBar`: "Étape 2 sur 2". */
export function TitleNote({ children }: { children: ReactNode }) {
  return (
    <span className="max-w-[45%] flex-none text-end text-sm text-on-inverse-muted">{children}</span>
  );
}
