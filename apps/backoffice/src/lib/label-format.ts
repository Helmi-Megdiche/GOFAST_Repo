/**
 * PRO-06 BO-08: the size of the printed labels, remembered on this device and not on the account: a label printer is attached to a
 * computer. Same key and rule as the merchant page (apps/web): missing, broken, unreadable or unknown all mean A6.
 */
export const LABEL_FORMATS = ["a6", "thermal"] as const;
export type LabelFormat = (typeof LABEL_FORMATS)[number];

const KEY = "fg.labelFormat.v1";

/** What was chosen in this tab when the storage is full or blocked; otherwise the storage alone says it. */
let chosen: LabelFormat | null = null;
const listeners = new Set<() => void>();

export function readLabelFormat(): LabelFormat {
  if (chosen) return chosen;
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "null");
    return LABEL_FORMATS.find((format) => format === value) ?? "a6";
  } catch {
    return "a6";
  }
}

export function writeLabelFormat(format: LabelFormat): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(format));
    chosen = null;
  } catch {
    chosen = format;
    // Full or blocked storage: the choice holds until the page is left.
  }
  for (const heard of listeners) heard();
}

/** Calls back at each choice, made in this tab or in another one. */
export function subscribeLabelFormat(heard: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== KEY) return;
    chosen = null;
    heard();
  };
  listeners.add(heard);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(heard);
    window.removeEventListener("storage", onStorage);
  };
}
