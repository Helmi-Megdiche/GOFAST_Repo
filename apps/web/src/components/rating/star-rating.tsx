"use client";

import type { ReactNode, Ref } from "react";
import { useId } from "react";
import { useTranslations } from "next-intl";
import { cn, Icon } from "@fastgo/ui";

const STARS = [1, 2, 3, 4, 5] as const;
// orange-dark, not orange: the filled and empty stars keep 3:1 on the card (orange is 2.9:1).
const star = (filled: boolean) => cn("size-8 text-orange-dark", filled && "fill-current");

/** ESP-07: one to five stars as native radios, so the arrows and the screen reader work as usual. */
export function StarRating({
  legend,
  value,
  onChange,
  error,
  firstRef,
}: {
  legend: ReactNode;
  value: number | null;
  onChange: (stars: number) => void;
  error?: string | null;
  /** The first star, to focus it when nothing is chosen. */
  firstRef?: Ref<HTMLInputElement>;
}) {
  const t = useTranslations("rating");
  const id = useId();
  return (
    <fieldset
      className="flex min-w-0 flex-col items-center gap-2"
      aria-describedby={error ? `${id}-error` : undefined}
    >
      <legend className="mx-auto mb-2 text-center font-semibold">{legend}</legend>
      <div className="flex justify-center gap-1">
        {STARS.map((n) => (
          <label key={n} className="cursor-pointer">
            <input
              ref={n === 1 ? firstRef : undefined}
              type="radio"
              name={id}
              value={n}
              checked={value === n}
              onChange={() => onChange(n)}
              className="peer sr-only"
            />
            <span className="flex size-11 items-center justify-center rounded-md peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-info-dark">
              <Icon name="star" className={star(value !== null && n <= value)} />
            </span>
            <span className="sr-only">{t("stars", { count: n })}</span>
          </label>
        ))}
      </div>
      {error ? (
        <p id={`${id}-error`} className="flex items-center gap-1.5 text-sm font-medium text-danger">
          <Icon name="warn" size="sm" />
          <span>{error}</span>
        </p>
      ) : null}
    </fieldset>
  );
}

/** The stars given, read only: the drawing is hidden and one text says the number. */
export function StarDisplay({ stars }: { stars: number }) {
  const t = useTranslations("rating");
  return (
    <p className="flex justify-center gap-1">
      {STARS.map((n) => (
        <Icon key={n} name="star" className={star(n <= stars)} />
      ))}
      <span className="sr-only">{t("outOf", { count: stars })}</span>
    </p>
  );
}
