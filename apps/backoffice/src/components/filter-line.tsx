"use client";

import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { Button, cn, Icon, type IconName } from "@fastgo/ui";

/**
 * BO4: the filters of a list on one line, shared by the back-office screens. The screen puts its own controls in it; it wraps only when
 * the window is too narrow. It takes the focus when a reset button, which goes away with the filters, was used.
 */
export function FilterLine({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section
      aria-label={label}
      tabIndex={-1}
      className="flex min-h-12 flex-wrap items-center gap-x-1 gap-y-2 outline-none"
    >
      {children}
    </section>
  );
}

/** Shown only while a filter is on. `iconOnly`: a cross whose name is the text, where the line has no room for it. */
export function FilterReset({
  children,
  onReset,
  iconOnly = false,
}: {
  children: string;
  onReset: () => void;
  iconOnly?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={iconOnly ? children : undefined}
      title={iconOnly ? children : undefined}
      className={iconOnly ? "px-1.5!" : undefined}
      onClick={(event) => {
        event.currentTarget.closest("section")?.focus();
        onReset();
      }}
    >
      {iconOnly ? <Icon name="x" size="sm" /> : children}
    </Button>
  );
}

/**
 * A small control of the line that opens a panel under it. Escape closes it and gives the focus back to the button; a press or a Tab
 * outside closes it. The panel stays mounted while closed, so what was typed in it is kept.
 */
export function FilterMenu({
  open,
  onOpenChange,
  text,
  icon,
  panelLabel,
  active,
  describedBy,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The visible text of the button. */
  text: ReactNode;
  icon?: IconName;
  /** The accessible name of the panel. */
  panelLabel: string;
  /** Something is chosen in it: the button shows it. */
  active: boolean;
  /** The id of an error message about what it holds. */
  describedBy?: string;
  children: ReactNode;
}) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const change = useRef(onOpenChange);
  useEffect(() => {
    change.current = onOpenChange;
  });

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      change.current(false);
      trigger.current?.focus();
    };
    const onPress = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) change.current(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress);
    };
  }, [open]);

  // Pushed back inside the window when the button is near one of its sides (either direction of text).
  useLayoutEffect(() => {
    const node = panel.current;
    if (!open || !node) return;
    node.style.translate = "";
    const { left, right } = node.getBoundingClientRect();
    const edge = document.documentElement.clientWidth - 8;
    const shift = right > edge ? edge - right : left < 8 ? 8 - left : 0;
    if (shift) node.style.translate = `${shift}px`;
  }, [open]);

  return (
    <div
      ref={box}
      className="relative"
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (open && next && !event.currentTarget.contains(next)) onOpenChange(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={id}
        aria-describedby={describedBy}
        onClick={() => onOpenChange(!open)}
        className={cn(
          "inline-flex h-9 cursor-pointer items-center gap-1 rounded-full border px-2 text-xs font-medium whitespace-nowrap",
          active
            ? "border-selected-edge bg-selected text-on-selected"
            : "border-field-border bg-surface text-ink",
        )}
      >
        {icon ? <Icon name={icon} size="sm" /> : null}
        {text}
        {icon ? null : <Icon name="cd" size="sm" />}
      </button>
      <div
        ref={panel}
        id={id}
        role="group"
        aria-label={panelLabel}
        hidden={!open}
        className="absolute start-0 top-full z-30 mt-1 w-max max-w-[calc(100vw-16px)] rounded-lg border border-line bg-surface p-3 shadow-card"
      >
        {children}
      </div>
    </div>
  );
}

/** The message of a wrong filter, under the line; the control points at it with `aria-describedby`. */
export function FilterError({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p id={id} className="flex basis-full items-center gap-1.5 text-2xs font-medium text-danger">
      <Icon name="warn" size="sm" />
      <span>{children}</span>
    </p>
  );
}
