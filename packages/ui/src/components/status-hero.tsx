import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "../lib/cn";

/** Under way, failed (somebody has to choose), delivered, or closed another way (cancelled, returned, lost). */
export type StatusHeroTone = "way" | "warning" | "success" | "quiet";

const TONES: Record<StatusHeroTone, string> = {
  way: "border-hero-edge bg-hero text-on-inverse [--fg-muted:var(--fg-on-inverse-muted)]",
  warning: "border-transparent bg-warning-light text-ink [--fg-muted:var(--fg-ink)]",
  success: "border-transparent bg-success-light text-ink [--fg-muted:var(--fg-ink)]",
  quiet: "border-line bg-surface text-ink",
};

export type StatusHeroProps = Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  tone: StatusHeroTone;
  /** The line above the title: what the title is ("Your parcel arrives around"), or the badge of the status. */
  label?: ReactNode;
  /** The tracking number, left to right in every language. */
  code: ReactNode;
  /** The answer of the page: the time, or the sentence of the status. The page gives the element (h1, h2). */
  title: ReactNode;
};

/**
 * H1: the answer first. One card for the recipient link, the order page, the tracking page and the account home: the number, one
 * sentence, then what the page adds (`children`: a line, a StatusBar, one action).
 */
export function StatusHero({
  tone,
  label,
  code,
  title,
  className,
  children,
  ...props
}: StatusHeroProps) {
  return (
    <div
      {...props}
      data-inverse={tone === "way" ? "" : undefined}
      data-tone={tone}
      className={cn(
        "flex flex-col gap-2 rounded-2xl border px-5 py-4 sm:px-6 sm:py-5",
        TONES[tone],
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm text-muted">
        {/* A badge has the ground of the card: only its text shows, so it starts where the title starts. */}
        <span className={cn("min-w-0", (tone === "warning" || tone === "success") && "-ms-2.5")}>
          {label}
        </span>
        <span dir="ltr" className="ms-auto font-mono text-xs">
          {code}
        </span>
      </div>
      {title}
      {children}
    </div>
  );
}

/** The text of a title inside StatusHero, for the element that the page chooses. */
export const STATUS_HERO_TITLE = "font-display text-2xl leading-tight font-bold text-balance";

/**
 * How far the order is, as one line that fills once. Decoration: the card says the same in words, so a screen reader skips it.
 * The names of the steps show from 640 px of window.
 */
export function StatusBar({
  percent,
  steps,
  className,
}: {
  percent: number;
  steps: { key: string; label: ReactNode; reached: boolean }[];
  className?: string;
}) {
  const current = steps.findLastIndex((step) => step.reached);
  return (
    <div aria-hidden="true" className={cn("mt-1 flex flex-col gap-2", className)}>
      <div className="h-1.5 overflow-hidden rounded-full bg-inverse-line">
        <div
          className="h-full origin-left animate-fill rounded-full bg-orange rtl:origin-right"
          style={{ width: `${percent}%` }}
        />
      </div>
      <div className="hidden justify-between gap-2 text-2xs sm:flex">
        {steps.map((step, index) => (
          <span
            key={step.key}
            className={cn(index === current && "font-semibold", !step.reached && "text-muted")}
          >
            {step.label}
          </span>
        ))}
      </div>
    </div>
  );
}
