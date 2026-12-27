import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import { cn, Icon } from "@fastgo/ui";
import { hasHistory, leaveStep } from "~/lib/back";
import { Heading } from "./heading";

/** The back arrow of a sub-screen, with its title when it has one (mockups AC03, AC22). */
export function ScreenHeader({
  title,
  heading,
  end,
  close = false,
  overlay = false,
}: {
  title?: string;
  /** In place of `title`. */
  heading?: ReactNode;
  end?: ReactNode;
  /** A cross in place of the arrow (AC15). */
  close?: boolean;
  /** Over a map (AC13): only the round button is seen. */
  overlay?: boolean;
}) {
  const t = useTranslations("driverApp.language");
  const words = useTranslations("claims.detail");
  const locale = useLocale();
  const navigate = useNavigate();
  return (
    <header
      className={cn(
        // With a large text size, what stands at the end goes on its own line before a word of the title is cut.
        "flex min-h-16 flex-none flex-wrap items-center gap-2 px-2",
        overlay && "absolute start-0 top-[var(--inset-top)] z-10",
      )}
    >
      <button
        type="button"
        aria-label={close ? words("close") : t("back")}
        onClick={() => {
          if (leaveStep()) return;
          // Opened directly (no history): home.
          void (hasHistory() ? navigate(-1) : navigate(`/${locale}`, { replace: true }));
        }}
        className={cn(
          "inline-flex size-12 flex-none cursor-pointer items-center justify-center rounded-full text-ink",
          overlay && "bg-surface shadow-card",
        )}
      >
        <Icon name={close ? "x" : "al"} />
      </button>
      {heading ??
        (title ? (
          <Heading className={cn("flex-1 basis-0 text-xl font-semibold", overlay && "sr-only")}>
            {title}
          </Heading>
        ) : null)}
      {end ? <div className="ms-auto flex-none ps-2 pe-4 text-sm text-muted">{end}</div> : null}
    </header>
  );
}

/**
 * A scrolled screen must not show under the phone's clock: a strip as high as the inset stays at the top, over the page. It takes
 * the background of its element, so put it on the one that has the screen's top colour.
 */
export const UNDER_CLOCK =
  "before:fixed before:inset-x-0 before:top-0 before:z-30 before:h-[var(--inset-top)] before:bg-inherit before:content-['']";

/** A full screen on the surface colour, with the insets. */
export const SCREEN = cn(
  "mx-auto flex min-h-dvh w-full max-w-xl flex-col bg-surface pt-[var(--inset-top)]",
  UNDER_CLOCK,
);

/** The bar that keeps the main button at the bottom. */
export const FOOTER =
  "sticky bottom-0 flex flex-none flex-col gap-2 bg-surface px-4 pt-3 pb-[calc(1rem+var(--inset-bottom))]";
