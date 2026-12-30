"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "../lib/cn";

export type TabItem = { value: string; label: ReactNode; content: ReactNode };

export function Tabs({
  items,
  label,
  defaultValue,
  value,
  onChange,
  className,
}: {
  items: TabItem[];
  /** Accessible name of the tab list. */
  label: string;
  defaultValue?: string;
  /** The selected tab, when the caller holds it (in the address, say); `onChange` then hears each pick. */
  value?: string;
  onChange?: (value: string) => void;
  className?: string;
}) {
  const baseId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const [own, setOwn] = useState(defaultValue ?? items[0]?.value);
  const selected = value ?? own;
  // On a narrow screen the list scrolls: the selected tab is brought into it, the page itself never moves.
  useEffect(() => {
    const list = listRef.current;
    const tab = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !tab) return;
    const box = list.getBoundingClientRect();
    const own = tab.getBoundingClientRect();
    if (own.right > box.right) list.scrollLeft += own.right - box.right;
    else if (own.left < box.left) list.scrollLeft -= box.left - own.left;
  }, [selected]);
  function setSelected(next: string) {
    setOwn(next);
    if (next !== selected) onChange?.(next);
  }

  function focusTab(value: string) {
    setSelected(value);
    listRef.current?.querySelector<HTMLElement>(`[data-value="${CSS.escape(value)}"]`)?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const index = items.findIndex((item) => item.value === selected);
    if (index < 0) return;
    // In RTL the visual order is reversed: ArrowLeft moves to the next tab.
    const rtl = listRef.current ? getComputedStyle(listRef.current).direction === "rtl" : false;
    const forward = rtl ? "ArrowLeft" : "ArrowRight";
    const backward = rtl ? "ArrowRight" : "ArrowLeft";

    let next: number | null = null;
    if (event.key === forward) next = (index + 1) % items.length;
    else if (event.key === backward) next = (index - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    if (next === null) return;

    event.preventDefault();
    const target = items[next];
    if (target) focusTab(target.value);
  }

  return (
    <div className={className}>
      <div
        ref={listRef}
        role="tablist"
        aria-label={label}
        className="flex gap-1 overflow-x-auto overflow-y-hidden border-b border-line"
      >
        {items.map((item) => {
          const active = item.value === selected;
          return (
            <button
              key={item.value}
              type="button"
              role="tab"
              id={`${baseId}-tab-${item.value}`}
              data-value={item.value}
              aria-selected={active}
              aria-controls={`${baseId}-panel-${item.value}`}
              tabIndex={active ? 0 : -1}
              onClick={() => setSelected(item.value)}
              onKeyDown={onKeyDown}
              className={cn(
                "-mb-px cursor-pointer border-b-2 px-3.5 py-2.5 text-sm whitespace-nowrap",
                active
                  ? "border-orange font-semibold text-ink"
                  : "border-transparent font-medium text-muted",
              )}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      {items.map((item) => (
        <div
          key={item.value}
          role="tabpanel"
          id={`${baseId}-panel-${item.value}`}
          aria-labelledby={`${baseId}-tab-${item.value}`}
          hidden={item.value !== selected}
          tabIndex={0}
          className="pt-4"
        >
          {item.content}
        </div>
      ))}
    </div>
  );
}
