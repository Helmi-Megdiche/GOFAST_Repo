import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "use-intl";
import { Icon } from "@fastgo/ui";
import { DRIVER_PIN_LENGTH } from "@fastgo/domain";

const KEY =
  "flex h-15 items-center justify-center rounded-lg border-0 bg-neutral-light text-2xl font-medium text-navy " +
  "cursor-pointer disabled:cursor-not-allowed disabled:opacity-50";

export type PinEntry = {
  /** Only the number of digits is state (the boxes show dots); the digits themselves stay in a ref until they are complete. */
  count: number;
  press: (digit: string) => void;
  erase: () => void;
  confirm: () => void;
  reset: () => void;
};

/**
 * The digits of one PIN being typed. The keypad and the physical keyboard share one source of truth, so a fast key repeat cannot
 * overtake a state update. `onComplete` gets the PIN when its last digit is typed (and again from the confirm key).
 */
export function usePinEntry(options: {
  blocked: () => boolean;
  onPress?: () => void;
  onComplete: (pin: string, reset: () => void) => void;
}): PinEntry {
  const [count, setCount] = useState(0);
  const pinRef = useRef("");
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  const reset = useCallback(() => {
    pinRef.current = "";
    setCount(0);
  }, []);

  const press = useCallback(
    (digit: string) => {
      if (latest.current.blocked() || pinRef.current.length >= DRIVER_PIN_LENGTH) return;
      latest.current.onPress?.();
      const next = pinRef.current + digit;
      pinRef.current = next;
      setCount(next.length);
      if (next.length === DRIVER_PIN_LENGTH) latest.current.onComplete(next, reset);
    },
    [reset],
  );

  const erase = useCallback(() => {
    if (latest.current.blocked()) return;
    pinRef.current = pinRef.current.slice(0, -1);
    setCount(pinRef.current.length);
  }, []);

  const confirm = useCallback(() => {
    if (!latest.current.blocked() && pinRef.current.length === DRIVER_PIN_LENGTH) {
      latest.current.onComplete(pinRef.current, reset);
    }
  }, [reset]);

  // Leaving the screen forgets the digits.
  useEffect(
    () => () => {
      pinRef.current = "";
    },
    [],
  );

  return { count, press, erase, confirm, reset };
}

/** The PIN boxes, their announcement, `children` (messages) and the numeric keypad of AL01. Digits stay left to right. */
export function PinPad({
  entry,
  busy,
  locked,
  children,
}: {
  entry: PinEntry;
  busy: boolean;
  locked: boolean;
  children?: ReactNode;
}) {
  const t = useTranslations("driverApp");
  const { count, press, erase, confirm } = entry;

  // Physical keyboard: digits, Backspace, and Enter (not when Enter is pressing a focused button). A layout effect: it listens as soon as
  // the pad is on screen, so a key pressed at once is not lost.
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (/^[0-9]$/.test(event.key)) press(event.key);
      else if (event.key === "Backspace") erase();
      else if (
        event.key === "Enter" &&
        !(event.target instanceof Element && event.target.closest("button, a"))
      )
        confirm();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [press, erase, confirm]);

  const digits = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

  return (
    <>
      <div
        role="group"
        aria-label={t("signIn.pinLabel", { length: String(DRIVER_PIN_LENGTH) })}
        dir="ltr"
        className="flex justify-center gap-2.5"
      >
        {Array.from({ length: DRIVER_PIN_LENGTH }, (_, index) => (
          <span
            key={index}
            aria-hidden="true"
            className={`flex h-16 w-14 items-center justify-center rounded-lg bg-white font-mono text-2xl text-navy ${
              index === count && !locked
                ? "border-2 border-orange"
                : "border-[1.5px] border-field-border"
            }`}
          >
            {index < count ? "•" : ""}
          </span>
        ))}
      </div>
      <p role="status" className="sr-only">
        {t("signIn.progress", { count: String(count), length: String(DRIVER_PIN_LENGTH) })}
      </p>
      {children}
      <div
        role="group"
        aria-label={t("signIn.keypad")}
        dir="ltr"
        className="mt-auto grid grid-cols-3 gap-2"
      >
        {digits.map((digit) => (
          <button
            key={digit}
            type="button"
            className={KEY}
            disabled={busy || locked}
            onClick={() => press(digit)}
          >
            {digit}
          </button>
        ))}
        <button
          type="button"
          className={KEY}
          disabled={busy || locked}
          aria-label={t("signIn.erase")}
          onClick={erase}
        >
          <Icon name="cl" directional={false} />
        </button>
        <button type="button" className={KEY} disabled={busy || locked} onClick={() => press("0")}>
          0
        </button>
        <button
          type="button"
          className="flex h-15 cursor-pointer items-center justify-center rounded-lg border-0 bg-orange text-navy-deep disabled:cursor-not-allowed disabled:opacity-50"
          disabled={busy || locked || count !== DRIVER_PIN_LENGTH}
          aria-label={t("signIn.submit")}
          onClick={confirm}
        >
          <Icon name="check" />
        </button>
      </div>
    </>
  );
}
